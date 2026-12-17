"""Daily Gemini token budget per book (a manager's whole book, or one client's portfolio).

Usage is kept on the manager or client document as {"ai_usage": {"date", "tokens", "voice_s"}}
and resets at midnight IST. Sarey voice has its own daily allowance in seconds (voice_s). Requests for the same book run one at a time (one process in v1), so two
concurrent questions cannot both slip under the limit.
"""
from __future__ import annotations

import asyncio
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import HTTPException

from app.config import settings
from app.store import get_store

IST = ZoneInfo("Asia/Kolkata")
_locks: dict[str, asyncio.Lock] = {}


def today() -> str:
    return datetime.now(IST).date().isoformat()


def limit(kind: str) -> int:
    return settings.ai_daily_tokens_manager if kind == "manager" else settings.ai_daily_tokens_client


async def _doc(kind: str, oid: str) -> dict | None:
    store = get_store()
    return await (store.get_manager(oid) if kind == "manager" else store.get_client(oid))


async def _today(kind: str, oid: str) -> dict:
    u = ((await _doc(kind, oid)) or {}).get("ai_usage") or {}
    return u if u.get("date") == today() else {}


async def _save(kind: str, oid: str, u: dict) -> None:
    patch = {"ai_usage": {**u, "date": today()}}
    store = get_store()
    await (store.update_manager(oid, patch) if kind == "manager" else store.update_client(oid, patch))


async def used(kind: str, oid: str) -> int:
    return int((await _today(kind, oid)).get("tokens") or 0)


async def _add(kind: str, oid: str, n: int) -> int:
    u = await _today(kind, oid)
    u["tokens"] = int(u.get("tokens") or 0) + max(0, int(n))
    await _save(kind, oid, u)
    return u["tokens"]


@asynccontextmanager
async def budget(kind: str, oid: str):
    """Refuse when today's budget is spent; yields a recorder for the tokens a call used."""
    lock = _locks.setdefault(f"{kind}:{oid}", asyncio.Lock())
    async with lock:
        cap = limit(kind)
        if cap <= 0 or await used(kind, oid) >= cap:
            raise HTTPException(429, "Today's Katha AI limit is used up. It resets at midnight IST.")
        state = {"used": None, "limit": cap}

        async def record(tokens: int) -> dict:
            state["used"] = await _add(kind, oid, tokens)
            return {"used": state["used"], "limit": cap}

        yield record


# ── Sarey voice: seconds per day ─────────────────────────────────────────────────
# Audio goes straight from the browser to Google, so the server cannot meter it. Instead a
# session reserves all of today's remaining seconds when it starts; ending it refunds what the
# server's own clock says was not used. A session that never reports its end keeps the whole
# reservation (errs toward the limit), and so does one open across a restart.
MIN_VOICE_SECONDS = 10
_voice_open: dict[str, tuple[str, str, str, int, float]] = {}  # sid -> kind, oid, date, granted, t0


def voice_limit(kind: str) -> int:
    return settings.ai_voice_seconds_manager if kind == "manager" else settings.ai_voice_seconds_client


async def voice_used(kind: str, oid: str) -> int:
    return int((await _today(kind, oid)).get("voice_s") or 0)


async def voice_reserve(kind: str, oid: str) -> dict:
    async with _locks.setdefault(f"{kind}:{oid}", asyncio.Lock()):
        cap = voice_limit(kind)
        u = await _today(kind, oid)
        left = cap - int(u.get("voice_s") or 0)
        if cap <= 0 or left < MIN_VOICE_SECONDS:
            mins = cap // 60
            raise HTTPException(429, f"Today's {mins} minutes of Sarey voice are used up. They reset at midnight IST.")
        u["voice_s"] = cap
        await _save(kind, oid, u)
        sid = uuid.uuid4().hex
        _voice_open[sid] = (kind, oid, today(), left, time.monotonic())
        return {"session_id": sid, "max_seconds": left, "used": cap - left, "limit": cap}


async def voice_end(kind: str, oid: str, sid: str) -> dict:
    async with _locks.setdefault(f"{kind}:{oid}", asyncio.Lock()):
        cap = voice_limit(kind)
        rec = _voice_open.get(sid)
        if rec and rec[:2] == (kind, oid):
            _voice_open.pop(sid)
            _, _, day, granted, t0 = rec
            spent = min(granted, int(time.monotonic() - t0 + 0.999))
            u = await _today(kind, oid)
            if day == today() and u:
                u["voice_s"] = max(0, int(u.get("voice_s") or 0) - (granted - spent))
                await _save(kind, oid, u)
        return {"used": await voice_used(kind, oid), "limit": cap}
