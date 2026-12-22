"""Katha AI for a manager's whole book.

  POST /api/managers/{manager_id}/ai/chat   {messages:[{role,text}]} -> {text, looked_up, usage}

Every tool calls the same endpoint function the manager pages call, so an answer's figures are
the figures on screen (R5). Client names and codes never go to Gemini: clients are relabelled
"Client N" for the request (names in the question are swapped in, the labels in the answer are
swapped back). The day's token budget per book is enforced by ai_quota.
"""
from __future__ import annotations

import json
import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.routers import ai as client_ai
from app.routers import clients as C
from app.services import ai_quota, book_check, gemini, trade_notes
from app.services.auth import require_manager_scope
from app.store import get_store

router = APIRouter(prefix="/api/managers/{manager_id}/ai", tags=["ai"],
                   dependencies=[Depends(require_manager_scope)])



async def _checks(manager_id: str, rerun: bool) -> dict:
    rows = []
    for c in await get_store().list_clients(manager_id):
        if rerun:
            book_check.schedule(c["id"])
        p = book_check.public(await book_check.state(c["id"], start=not rerun))
        if p["stored_trades"]:
            rows.append({"client_id": c["id"], "name": c.get("name"), **{k: p[k] for k in (
                "status", "running", "current", "finished_at", "to_fix", "wrong_figures")},
                "ai": p["ai"].get("status")})
    return {"data": rows}


@router.get("/checks")
async def read_checks(manager_id: str):
    """One line per client tradebook: is it checked, and what needs a person."""
    return await _checks(manager_id, rerun=False)


@router.post("/checks")
async def run_checks(manager_id: str):
    """Check every tradebook in this book again (in the background, one after another)."""
    return await _checks(manager_id, rerun=True)


MAX_HOLDINGS = 60
MAX_TRADES = 40

SYSTEM = (
    "You are Katha AI inside a portfolio manager's dashboard. You answer ONLY questions about this "
    "manager's own book of clients, and ONLY from the tool results. Strict rules:\n"
    "1. Call a tool before stating any figure, count, stock or client. Never answer from memory.\n"
    "2. Every number you state must appear in a tool result. You may round it or write it in ₹ "
    "lakh/crore, but never add, average, estimate or derive a new figure. If the figure asked for is "
    "not in the tool results, say it is not available here.\n"
    "3. Clients are labelled 'Client 1', 'Client 2' and so on. Always refer to a client by that exact "
    "label, never by any other name.\n"
    "4. If the tools do not contain the answer, reply exactly: I don't have that in your portfolio data.\n"
    "5. Never use outside knowledge: no company news, fundamentals, sector or market views, forecasts, "
    "or prices not in the tool results.\n"
    "6. Never give buy, sell or hold advice, targets or tips; say you can explain the book but cannot advise.\n"
    "7. Decline anything unrelated to this book in one sentence.\n"
    "Ranking questions (most, least, biggest, worst, best, top) are answerable: call the tool with the "
    "matching sort and name the first rows. Picking a row from a sorted result is not deriving a figure. "
    "'Losing' means negative P&L. If the question is ambiguous (rupees vs %, whole book vs held by every "
    "client), answer the clearest reading and state which one you used.\n"
    "Units: fields ending in _pct and pct are already percentages (12.5 = 12.5%). Money is Indian "
    "rupees. Capital deployed is peak_capital; current invested is invested or invested_value.\n"
    "If a tool result says a figure is not shown (for example XIRR under a year), say so and why, "
    "instead of rule 4's sentence.\n"
    "Plain text, no markdown tables or headers. At most 120 words, or a short list of up to 15 items.\n"
    + gemini.NOTES_RULES
)


class Book:
    """One request's view of the manager's book: aliases plus memoised endpoint results."""

    def __init__(self, manager_id: str, clients: list[dict]):
        self.mid = manager_id
        self.alias = {c["id"]: f"Client {i + 1}" for i, c in enumerate(clients)}
        self.name = {c["id"]: c.get("name") or self.alias[c["id"]] for c in clients}
        self.by_alias = {a.lower(): cid for cid, a in self.alias.items()}
        by_label: dict[str, str] = {}
        for c in clients:
            for label in (c.get("name"), c.get("client_code")):
                if label and len(label.strip()) >= 3:
                    by_label[label.strip()] = self.alias[c["id"]]
        # Single first or last names ("Bharat", "Nair") when exactly one client has them.
        owners: dict[str, set] = {}
        for c in clients:
            for w in re.findall(r"[^\W\d_]{3,}", c.get("name") or ""):
                owners.setdefault(w.lower(), set()).add(c["id"])
        for w, ids in owners.items():
            if len(ids) == 1 and w not in {k.lower() for k in by_label}:
                by_label[w] = self.alias[next(iter(ids))]
        # Longest first so "Ravi Kumar" is replaced before "Ravi".
        self._labels = sorted(by_label.items(), key=lambda kv: -len(kv[0]))
        self._cache: dict[str, object] = {}
        self.proposals: list[dict] = []

    def hide(self, text: str) -> str:
        for label, alias in self._labels:
            text = re.sub(rf"(?<!\w){re.escape(label)}(?!\w)", alias, text, flags=re.IGNORECASE)
        return text

    def show(self, text: str) -> str:
        def sub(m):
            cid = self.by_alias.get(m.group(0).lower())
            return self.name.get(cid, m.group(0)) if cid else m.group(0)
        return re.sub(r"\bClient \d+\b", sub, text)

    def name_alias(self, name: str) -> str:
        for cid, n in self.name.items():
            if n == name:
                return self.alias[cid]
        return "unknown client"

    async def _get(self, key, make):
        if key not in self._cache:
            self._cache[key] = await make()
        return self._cache[key]

    async def metrics(self) -> dict:
        return await self._get("metrics", lambda: _data(C.manager_metrics(self.mid, None)))

    async def holdings(self) -> dict:
        return await self._get("holdings", lambda: _data(C.manager_holdings(self.mid, None, None)))

    async def trade_log(self) -> list:
        return await self._get("trades", lambda: _data(C.manager_trade_log(self.mid, None)))


async def _data(coro):
    return (await coro)["data"]


def _r(x):
    return round(x, 2) if isinstance(x, float) else x


def _tools(b: Book) -> list[gemini.Tool]:
    async def book_summary(a):
        m = await b.metrics()
        t = {k: _r(v) for k, v in (m.get("totals") or {}).items()}
        out = {"totals": t}
        for k in ("most_invested_stock", "favourite_stock", "top_holding", "best_performer", "worst_performer"):
            out[k] = m.get(k)
        out["note"] = "totals.clients is the number of clients; return_pct is a percentage on capital deployed"
        return out

    async def clients(a):
        m = await b.metrics()
        rows = [{"client": b.alias.get(r["id"], "unknown client"), "status": r.get("status"),
                 "trades": r.get("trade_count"), "peak_capital": _r(r.get("peak_capital")),
                 "invested": _r(r.get("invested")), "market_value": _r(r.get("market_value")),
                 "unrealized_pnl": _r(r.get("unrealized_pnl")), "realized_pnl": _r(r.get("realized_pnl")),
                 "total_pnl": _r(r.get("total_pnl")), "return_pct": _r(r.get("return_pct"))}
                for r in m.get("by_client") or []]
        order = str(a.get("sort") or "market_value")
        if order not in {"market_value", "return_pct", "total_pnl", "unrealized_pnl", "realized_pnl",
                         "trades", "peak_capital", "invested"}:
            order = "market_value"
        rows.sort(key=lambda r: -(r.get(order) or 0))
        return {"count": len(rows), "active": sum(1 for r in rows if r["status"] == "ACTIVE"),
                "clients": rows, "sorted_by": order + " (largest first)",
                "note": "return_pct is total P&L on capital deployed (peak_capital), same as each client's dashboard"}

    async def holdings(a):
        h = await b.holdings()
        rows = h.get("holdings") or []
        sym = str(a.get("symbol") or "").strip().upper()
        if sym:
            rows = [r for r in rows if sym in str(r.get("symbol", "")).upper()]
        n_clients = len(b.alias)
        if a.get("held_by_all"):
            rows = [r for r in rows if len(r.get("clients") or []) >= n_clients]
        order = str(a.get("sort") or "value")
        keys = {"biggest_loss": lambda r: r.get("pnl") or 0, "biggest_gain": lambda r: -(r.get("pnl") or 0),
                "worst_pct": lambda r: r.get("pnl_pct") or 0, "best_pct": lambda r: -(r.get("pnl_pct") or 0)}
        if order in keys:
            rows = sorted(rows, key=keys[order])
        else:
            order = "value"
        out_rows = [{"symbol": r["symbol"], "qty": _r(r.get("qty")), "buy_avg": _r(r.get("buy_avg")),
                     "invested": _r(r.get("buy_value")), "ltp": _r(r.get("ltp")),
                     "market_value": _r(r.get("present_value")), "pnl": _r(r.get("pnl")),
                     "pnl_pct": _r(r.get("pnl_pct")), "holding_pct": _r(r.get("holding_pct")),
                     "held_by_count": len(r.get("clients") or []),
                     "held_by": [{"client": b.name_alias(c["name"]), "qty": _r(c.get("qty"))}
                                 for c in r.get("clients") or []]}
                    for r in rows[:MAX_HOLDINGS]]
        return {"stocks_held": len(rows), "shown": len(out_rows), "clients_in_book": n_clients,
                "sorted_by": order,
                "totals": {k: _r(v) for k, v in (h.get("totals") or {}).items()},
                "holdings": out_rows, "note": "open positions across the book, in sorted_by order (value = largest "
                "market value first); pnl is unrealised P&L in rupees"}

    async def client_portfolio(a):
        cid = b.by_alias.get(str(a.get("client") or "").strip().lower())
        if not cid:
            return {"error": "unknown client label; use the labels from the clients tool"}
        try:
            out = {"client": b.alias[cid], "overview": await client_ai._overview(cid),
                   "holdings": await client_ai._holdings(cid)}
            return json.loads(b.hide(json.dumps(out, default=str, ensure_ascii=False)))  # no names in nested fields
        except HTTPException:
            return {"client": b.alias[cid], "error": "this client has no trades uploaded"}

    async def closed_trades(a):
        rows = await b.trade_log()
        sym = str(a.get("symbol") or "").strip().upper()
        cl = str(a.get("client") or "").strip().lower()
        if sym:
            rows = [r for r in rows if sym in str(r.get("symbol", "")).upper()]
        n_clients = len(b.alias)
        if a.get("held_by_all"):
            rows = [r for r in rows if len(r.get("clients") or []) >= n_clients]
        order = str(a.get("sort") or "value")
        keys = {"biggest_loss": lambda r: r.get("pnl") or 0, "biggest_gain": lambda r: -(r.get("pnl") or 0),
                "worst_pct": lambda r: r.get("pnl_pct") or 0, "best_pct": lambda r: -(r.get("pnl_pct") or 0)}
        if order in keys:
            rows = sorted(rows, key=keys[order])
        else:
            order = "value"
        if cl:
            rows = [r for r in rows if b.alias.get(r.get("client_id"), "").lower() == cl]
        order = str(a.get("sort") or "recent")
        if order == "biggest_loss":
            rows = sorted(rows, key=lambda r: r.get("pnl") or 0)
        elif order == "biggest_profit":
            rows = sorted(rows, key=lambda r: -(r.get("pnl") or 0))
        else:
            order = "recent"
            rows = sorted(rows, key=lambda r: r.get("sell_date") or "", reverse=True)
        return {"count": len(rows), "total_pnl": round(sum(r.get("pnl") or 0 for r in rows), 2),
                "winners": sum(1 for r in rows if (r.get("pnl") or 0) > 0),
                "win_rate_pct": round(sum(1 for r in rows if (r.get("pnl") or 0) > 0) / len(rows) * 100, 2)
                if rows else None,
                "losers": sum(1 for r in rows if (r.get("pnl") or 0) < 0), "sorted_by": order,
                "shown": min(len(rows), MAX_TRADES),
                "trades": [{"client": b.alias.get(r.get("client_id"), "unknown client"),
                            "symbol": r.get("symbol"), "quantity": r.get("quantity"),
                            "buy_price": r.get("buy_price"), "sell_price": r.get("sell_price"),
                            "days_held": r.get("days"), "sell_date": r.get("sell_date"),
                            "pnl": r.get("pnl"), "pnl_pct": r.get("pnl_pct")} for r in rows[:MAX_TRADES]],
                "note": "closed (sold) trades; only the first rows in sorted_by order are listed"}

    async def trade_notes_tool(a):
        cl = str(a.get("client") or "").strip().lower()
        ids = [b.by_alias[cl]] if cl in b.by_alias else list(b.alias)
        if cl and cl not in b.by_alias:
            return {"error": "unknown client label; use the labels from the clients tool"}
        out = []
        for cid in ids:
            for r in await trade_notes.read(cid, a.get("symbol")):
                out.append({"client": b.alias[cid], **r, "note": b.hide(r["note"])})
        out.sort(key=lambda r: str(r.get("trade_date") or ""), reverse=True)
        return {"count": len(out), "notes": out[:40],
                "note": "saved journal notes in the user's own words; quote them, do not invent reasons"}

    async def propose_note(a):
        sym = str(a.get("symbol") or "").strip()
        text = str(a.get("text") or "").strip()
        kind = str(a.get("kind") or "note")
        if not sym or not text:
            return {"status": "need_more", "error": "need the stock and the reason"}
        cl = str(a.get("client") or "").strip().lower()
        if cl and cl not in b.by_alias:
            return {"status": "need_more", "error": "unknown client label; ask which client"}
        if cl:
            cands = [b.by_alias[cl]]
        else:
            cands = list(b.alias)
        hits = []
        for cid in cands:
            r = await trade_notes.resolve(cid, sym)
            if r["status"] != "not_found":
                hits.append((cid, r))
        if not hits:
            return {"status": "not_found", "error": f"no trade in {sym}" + (f" for {b.alias[cands[0]]}" if cl else "")}
        if len(hits) > 1:
            return {"status": "ambiguous", "question": "which client?",
                    "clients_with_this_stock": [b.alias[c] for c, _ in hits]}
        cid, r = hits[0]
        if r["status"] == "ambiguous":
            return {"status": "ambiguous", "question": "which stock?", "stocks": r["options"]}
        line = trade_notes.make_line(kind, b.show(text))
        b.proposals.append({"client_id": cid, "client": b.name.get(cid), "symbol": r["symbol"],
                            "fingerprint": r["fingerprint"], "kind": kind if kind in trade_notes.KINDS else "note",
                            "line": line, "existing_note": r["existing_note"], "position": r["position"],
                            "last_buy": r["last_buy"], "last_sell": r["last_sell"]})
        return {"status": "awaiting_confirmation", "client": b.alias[cid], "symbol": r["symbol"],
                "line": b.hide(line), "saved": False}

    return [
        ({"name": "book_summary", "description": "Whole book: number of clients, capital deployed, current invested, "
          "market value, realised/unrealised/total P&L, return %, unique stocks, top holding, most invested, "
          "most traded, best and worst performing stock."}, book_summary),
        ({"name": "clients", "description": "Every client with status, trade count, capital deployed, invested, "
          "market value, unrealised, realised and total P&L, return %.", "parameters": {"type": "object", "properties": {
              "sort": {"type": "string", "enum": ["market_value", "return_pct", "total_pnl", "unrealized_pnl",
                                                  "realized_pnl", "trades", "peak_capital", "invested"],
                       "description": "Rank clients by this field, largest first"}}}}, clients),
        ({"name": "holdings", "description": "Stocks currently held across the book (optionally one symbol): "
          "quantity, average cost, value, P&L, weight in the book and which clients hold it.",
          "parameters": {"type": "object", "properties": {
              "symbol": {"type": "string"},
              "sort": {"type": "string", "enum": ["value", "biggest_loss", "biggest_gain", "worst_pct", "best_pct"],
                       "description": "biggest_loss/biggest_gain rank by rupee P&L, worst_pct/best_pct by P&L %"},
              "held_by_all": {"type": "boolean", "description": "Only stocks held by every client"}}}}, holdings),
        ({"name": "client_portfolio", "description": "One client's own dashboard figures: returns, XIRR, risk, "
          "and holdings.", "parameters": {"type": "object", "properties": {
              "client": {"type": "string", "description": "Client label, e.g. 'Client 3'"}}, "required": ["client"]}},
         client_portfolio),
        ({"name": "closed_trades", "description": "Closed (sold) trades across the book, optionally for one symbol "
          "and/or one client: count, winners, losers, total P&L, and per trade buy and sell price, days held, P&L.",
          "parameters": {"type": "object", "properties": {
              "symbol": {"type": "string"}, "client": {"type": "string", "description": "Client label"},
              "sort": {"type": "string", "enum": ["recent", "biggest_loss", "biggest_profit"],
                       "description": "Use biggest_loss / biggest_profit for largest losing / winning trades"}}}},
         closed_trades),
        *gemini.note_tool_decls(trade_notes_tool, propose_note, with_client=True),
    ]


class Msg(BaseModel):
    role: str
    text: str


class ChatBody(BaseModel):
    messages: list[Msg]


@router.get("/usage")
async def usage(manager_id: str):
    return {"data": {"used": await ai_quota.used("manager", manager_id),
                     "limit": ai_quota.limit("manager")}}


@router.post("/chat")
async def chat(manager_id: str, body: ChatBody):
    if not gemini.enabled():
        raise HTTPException(503, "Katha AI is not configured")
    msgs = [m.model_dump() for m in body.messages if m.role in ("user", "assistant") and m.text.strip()]
    if not msgs or msgs[-1]["role"] != "user":
        raise HTTPException(400, "the last message must be a question")
    store = get_store()
    if not await store.get_manager(manager_id):
        raise HTTPException(404, "manager not found")
    book = Book(manager_id, await store.list_clients(manager_id))
    hidden = [{"role": m["role"], "text": book.hide(m["text"])} for m in msgs]
    async with ai_quota.budget("manager", manager_id) as record:
        try:
            out = await gemini.chat(hidden, _tools(book), system=SYSTEM)
        except RuntimeError as e:
            if str(e) == "rate_limited":
                raise HTTPException(429, "Katha AI is busy; try again in a minute")
            raise HTTPException(502, "Katha AI could not answer right now")
        use = await record(out.get("tokens") or 0)
    return {"data": {"text": book.show(out["text"]), "looked_up": out["looked_up"], "usage": use,
                     "proposals": book.proposals}}
