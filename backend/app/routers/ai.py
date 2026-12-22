"""Katha AI: portfolio chat and AI summary for one client (same access rule as the dashboard).

  GET  /api/clients/{client_id}/ai/summary   -> {summary, source}
  POST /api/clients/{client_id}/ai/chat      {messages:[{role,text}]} -> {text, looked_up}

Tools reuse the portfolio endpoints, so a chat figure is the dashboard's figure (R5).
"""
from __future__ import annotations

from collections import OrderedDict

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from app.routers import portfolio as P
from app.services import ai_quota, analytics, book_check, gemini, trade_notes
from app.services.auth import Identity, require_client_access

router = APIRouter(prefix="/api/clients/{client_id}/ai", tags=["ai"],
                   dependencies=[Depends(require_client_access)])

MAX_ROWS = 25


@router.get("/check")
async def read_check(client_id: str):
    """The last automatic check of this tradebook; starts one when the trades changed since."""
    return {"data": book_check.public(await book_check.state(client_id))}


@router.post("/check")
async def run_check(client_id: str):
    """Check the tradebook again now (in the background)."""
    book_check.schedule(client_id)
    return {"data": book_check.public(await book_check.state(client_id, start=False))}


def _shrink(x, depth=0):
    """Keep tool output small: cap lists, drop deep nesting and private keys."""
    if isinstance(x, dict):
        return {k: _shrink(v, depth + 1) for k, v in x.items()
                if not str(k).startswith("_") and depth < 4}
    if isinstance(x, list):
        return [_shrink(v, depth + 1) for v in x[:MAX_ROWS]]
    if isinstance(x, float):
        return round(x, 4)
    return x


async def _overview(cid: str) -> dict:
    s = (await P.portfolio(cid))["data"]
    s = {k: v for k, v in s.items() if not isinstance(v, (list, dict))}
    m = (await P.metrics(cid, Response()))["data"]
    x = (await P.xirr(cid))["data"]
    return {"summary": s, "risk_and_return": m, "xirr_and_cagr": x,
            "note": "_pct fields are percentages, other ratios decimals; cagr and xirr null under 365 days"}


async def _holdings(cid: str) -> dict:
    d = (await P.holdings(cid))["data"]
    rows = d.get("holdings") if isinstance(d, dict) else d
    if isinstance(rows, list):
        rows = sorted(rows, key=lambda r: -(r.get("market_value") or r.get("current_value") or 0))
        d = {**(d if isinstance(d, dict) else {}), "holdings": rows}
    return _shrink(d)


async def _allocation(cid: str, by: str) -> dict:
    by = by if by in ("sector", "asset", "stock", "cap") else "sector"
    return _shrink((await P.allocation(cid, by=by, basis="current"))["data"])


async def _monthly(cid: str) -> dict:
    """Month-by-month time-weighted return from the daily NAV (R2, R11)."""
    trades = await P._trades_or_404(cid)
    actions = await P._actions_for(trades)
    nav = analytics.twr_series(await P.cached_performance_series(cid, trades, actions))
    months: OrderedDict[str, float] = OrderedDict()
    for row in nav:
        months[row["date"][:7]] = row["nav"]
    out, prev = [], 100.0
    for mon, end in months.items():
        out.append({"month": mon, "return": round(end / prev - 1, 4) if prev else None})
        prev = end
    return {"months": out[-24:], "note": "time-weighted, decimals"}


async def _trades(cid: str) -> dict:
    return _shrink((await P.trade_analytics(cid))["data"])


async def _risk(cid: str) -> dict:
    return _shrink((await P.risk_monitoring(cid))["data"])


async def _realised(cid: str) -> dict:
    d = (await P.pnl_calendar(cid))["data"]
    return _shrink({k: v for k, v in d.items() if k != "days"})


def _note_tools(cid: str, proposals: list[dict], can_write: bool = True) -> list[gemini.Tool]:
    async def read(a):
        rows = await trade_notes.read(cid, a.get("symbol"))
        return {"count": len(rows), "notes": rows,
                "note": "saved journal notes in the user's own words; quote them, do not invent reasons"}

    async def propose(a):
        sym, text = str(a.get("symbol") or "").strip(), str(a.get("text") or "").strip()
        if not sym or not text:
            return {"status": "need_more", "error": "need the stock and the reason"}
        r = await trade_notes.resolve(cid, sym)
        if r["status"] == "not_found":
            return {"status": "not_found", "error": r.get("reason")}
        if r["status"] == "ambiguous":
            return {"status": "ambiguous", "question": "which stock?", "stocks": r["options"]}
        kind = str(a.get("kind") or "note")
        line = trade_notes.make_line(kind, text)
        proposals.append({"client_id": cid, "client": None, "symbol": r["symbol"], "fingerprint": r["fingerprint"],
                          "kind": kind if kind in trade_notes.KINDS else "note", "line": line,
                          "existing_note": r["existing_note"], "position": r["position"],
                          "last_buy": r["last_buy"], "last_sell": r["last_sell"]})
        return {"status": "awaiting_confirmation", "symbol": r["symbol"], "line": line, "saved": False}

    tools = gemini.note_tool_decls(read, propose, with_client=False)
    return tools if can_write else tools[:1]  # a manager's client reads notes only


def _tools(cid: str, proposals: list[dict] | None = None, can_write: bool = True) -> list[gemini.Tool]:
    def t(name, desc, run, params=None):
        decl = {"name": name, "description": desc}
        if params:
            decl["parameters"] = params
        return decl, run

    return [
        t("overview", "Headline figures: capital deployed, current value, P&L, return, XIRR, CAGR, "
          "volatility, Sharpe, max drawdown, beta/alpha vs Nifty 50.", lambda a: _overview(cid)),
        t("holdings", "Open positions with quantity, cost, value and unrealised P&L, largest first.",
          lambda a: _holdings(cid)),
        t("allocation", "Weights of the current portfolio by sector, asset class, stock or market cap.",
          lambda a: _allocation(cid, a.get("by", "sector")),
          {"type": "object", "properties": {"by": {"type": "string", "enum": ["sector", "asset", "stock", "cap"]}}}),
        t("monthly_returns", "Time-weighted portfolio return for each month (last 24 months).",
          lambda a: _monthly(cid)),
        t("trade_quality", "Closed-trade statistics: win rate, profit factor, best and worst trades, holding periods.",
          lambda a: _trades(cid)),
        t("risk", "Concentration, health score and risk alerts.", lambda a: _risk(cid)),
        t("realised_pnl", "Realised P&L summary: total, win and loss days, best and worst day.",
          lambda a: _realised(cid)),
        *_note_tools(cid, proposals if proposals is not None else [], can_write),
    ]


VIEW_ONLY_RULE = (
    " This user is a manager's client: they can read notes but cannot add or change them, and "
    "propose_note is not available. If they ask to save a note, say their manager can add it."
)


class Msg(BaseModel):
    role: str
    text: str


class ChatBody(BaseModel):
    messages: list[Msg]


@router.post("/chat")
async def chat(client_id: str, body: ChatBody, ident: Identity = Depends(require_client_access)):
    if not gemini.enabled():
        raise HTTPException(503, "Katha AI is not configured")
    msgs = [m.model_dump() for m in body.messages if m.role in ("user", "assistant") and m.text.strip()]
    if not msgs or msgs[-1]["role"] != "user":
        raise HTTPException(400, "the last message must be a question")
    async with ai_quota.budget("client", client_id) as record:
        try:
            proposals: list[dict] = []
            out = await gemini.chat(msgs, _tools(client_id, proposals, not ident.view_only),
                                    system=gemini.CHAT_SYSTEM + "\n" + gemini.NOTES_RULES
                                    + (VIEW_ONLY_RULE if ident.view_only else ""))
        except RuntimeError as e:
            if str(e) == "rate_limited":
                raise HTTPException(429, "Katha AI is busy; try again in a minute")
            raise HTTPException(502, "Katha AI could not answer right now")
        use = await record(out.pop("tokens", 0) or 0)
    return {"data": {**out, "usage": use, "proposals": proposals}}


SUMMARY_SYSTEM = (
    "You are Katha AI. Write a 3-4 sentence plain-language story of this investor's portfolio from "
    "the figures given: how it has done in absolute terms and against Nifty 50, what drove it, and "
    "the main risk worth watching. Fields ending in _pct (and pct, win_rate) are already percentages; "
    "other ratios are decimals, show them as percentages. Use only the "
    "figures given. No advice, tips or buy/sell language. Plain prose, no headers."
)


@router.get("/summary")
async def summary(client_id: str):
    import json

    try:
        facts = {"overview": await _overview(client_id),
                 "top_holdings": (await _holdings(client_id)),
                 "sectors": await _allocation(client_id, "sector"),
                 "last_months": (await _monthly(client_id))["months"][-6:]}
    except HTTPException as e:
        if e.status_code == 404:
            return {"data": {"summary": None, "source": None}}
        raise
    text = await gemini.generate_text(SUMMARY_SYSTEM, json.dumps(facts, default=str)[:20000])
    return {"data": {"summary": text, "source": "gemini" if text else None}}
