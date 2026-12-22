"""Trade notes from Katha AI chat: find the trade a note belongs to, read notes back, and
build the dated line that is appended to the existing note.

Nothing here writes. The chat only *proposes* a note; the user's Save calls the append
endpoint (portfolio router), which uses the same store call as the journal editor. Notes
live in the existing `trade_tags.note` field: no new table or column.

Which trade: the note goes on the same buy lot whose note the Trade Log already shows
(the latest buy lot among the stock's closed round trips), so it appears in that row at
once. A stock with no closed trade gets the note on its latest buy.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from starlette.concurrency import run_in_threadpool

from app.services.engine import compute_round_trips, split_intraday
from app.store import get_store

KINDS = {"bought": "Bought", "sold": "Sold", "note": "Note"}
MAX_TEXT = 300
MAX_NOTE = 4000
IST = timezone(timedelta(hours=5, minutes=30))


def today_label(now: datetime | None = None) -> str:
    d = (now or datetime.now(IST)).astimezone(IST)
    return f"{d.day} {d.strftime('%b')} {d.year}"


def make_line(kind: str, text: str, now: datetime | None = None) -> str:
    text = " ".join(str(text or "").split())[:MAX_TEXT]
    return f"{KINDS.get(kind, 'Note')} ({today_label(now)}): {text}"


def append(existing: str | None, line: str) -> str:
    existing = (existing or "").rstrip()
    return f"{existing}\n{line}" if existing else line


async def _delivery(client_id: str) -> list[dict]:
    delivery, _ = split_intraday(await get_store().list_trades(client_id))
    return delivery


def _match(symbols: set[str], query: str) -> list[str]:
    q = query.strip().upper()
    if not q:
        return []
    exact = [s for s in symbols if s.upper() == q]
    if exact:
        return exact
    return sorted(s for s in symbols if q in s.upper())


async def resolve(client_id: str, symbol: str) -> dict:
    """-> {status: 'ok', ...target} | {status: 'ambiguous', options} | {status: 'not_found'}"""
    trades = await _delivery(client_id)
    if not trades:
        return {"status": "not_found", "reason": "no trades uploaded"}
    found = _match({str(t.get("symbol") or "") for t in trades}, symbol)
    if not found:
        return {"status": "not_found", "reason": f"no trade in {symbol}"}
    if len(found) > 1:
        return {"status": "ambiguous", "options": found[:10]}
    sym = found[0]
    mine = [t for t in trades if t.get("symbol") == sym]
    actions = await get_store().list_corporate_actions(
        list({t["isin"] for t in mine if t.get("isin")}), [sym])
    rts = [r for r in await run_in_threadpool(compute_round_trips, trades, actions) if r.get("symbol") == sym]
    buys = [t for t in mine if str(t.get("trade_type", "")).lower() == "buy"]
    sells = [t for t in mine if str(t.get("trade_type", "")).lower() == "sell"]
    if rts:
        # Same rule as the manager Trade Log's row (latest buy lot among closed cycles).
        last = ""
        fp = None
        for r in rts:
            if (r.get("buy_date") or "") >= last:
                last, fp = r.get("buy_date") or "", r.get("buy_fingerprint")
        where = "closed"
    elif buys:
        b = max(buys, key=lambda t: str(t.get("trade_date") or ""))
        fp, where = b.get("fingerprint"), "open"
    else:
        return {"status": "not_found", "reason": f"no buy trade in {sym}"}
    if not fp:
        return {"status": "not_found", "reason": "trade has no id"}
    journal = await get_store().get_trade_journal(client_id)
    last_buy = max(buys, key=lambda t: str(t.get("trade_date") or ""), default=None)
    last_sell = max(sells, key=lambda t: str(t.get("trade_date") or ""), default=None)
    return {
        "status": "ok", "symbol": sym, "fingerprint": fp, "position": where,
        "existing_note": (journal.get(fp) or {}).get("note", "") or "",
        "last_buy": _brief(last_buy), "last_sell": _brief(last_sell),
    }


def _brief(t: dict | None) -> dict | None:
    if not t:
        return None
    return {"date": t.get("trade_date"), "qty": t.get("quantity"), "price": t.get("price")}


async def read(client_id: str, symbol: str | None = None) -> list[dict]:
    """Every saved note on this client's trades (optionally one stock), newest trade first."""
    journal = await get_store().get_trade_journal(client_id)
    if not journal:
        return []
    trades = await get_store().list_trades(client_id)
    by_fp = {t.get("fingerprint"): t for t in trades}
    rows = []
    for fp, j in journal.items():
        note = (j or {}).get("note") or ""
        t = by_fp.get(fp)
        if not note.strip() or not t:
            continue
        rows.append({"symbol": t.get("symbol"), "trade": str(t.get("trade_type", "")).lower(),
                     "trade_date": t.get("trade_date"), "note": note})
    if symbol:
        keep = set(_match({r["symbol"] for r in rows}, symbol))
        rows = [r for r in rows if r["symbol"] in keep]
    rows.sort(key=lambda r: str(r.get("trade_date") or ""), reverse=True)
    return rows[:40]


async def append_note(client_id: str, fingerprint: str, line: str) -> dict:
    """Append one line to the trade's existing note (never overwrites)."""
    store = get_store()
    if not any(t.get("fingerprint") == fingerprint for t in await store.list_trades(client_id)):
        raise LookupError("trade not found")
    line = " ".join(str(line or "").split())
    if not line:
        raise ValueError("empty note")
    current = ((await store.get_trade_journal(client_id)).get(fingerprint) or {}).get("note", "") or ""
    line = line[:MAX_TEXT + 40]
    if line in current.splitlines():  # a second Save of the same card is a no-op
        return {"note": current, "unchanged": True}
    note = append(current, line)
    if len(note) > MAX_NOTE:
        raise ValueError("note is too long")
    return await store.set_trade_note(client_id, fingerprint, note)
