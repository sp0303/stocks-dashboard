"""Daily Gemini token budget per book (a manager's whole book, or one client's portfolio).

Usage is kept on the manager or client document as {"ai_usage": {"date", "tokens"}} and resets
at midnight IST. Requests for the same book run one at a time (one process in v1), so two
concurrent questions cannot both slip under the limit.
"""
from __future__ import annotations

import asyncio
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


async def used(kind: str, oid: str) -> int:
    u = ((await _doc(kind, oid)) or {}).get("ai_usage") or {}
    return int(u.get("tokens") or 0) if u.get("date") == today() else 0


async def _add(kind: str, oid: str, n: int) -> int:
    total = await used(kind, oid) + max(0, int(n))
    patch = {"ai_usage": {"date": today(), "tokens": total}}
    store = get_store()
    await (store.update_manager(oid, patch) if kind == "manager" else store.update_client(oid, patch))
    return total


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
