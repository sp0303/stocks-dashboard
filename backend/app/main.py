"""FastAPI application entrypoint.

No authentication in Phase 1 (by request). Store backend auto-selects Mongo vs JSON.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.routers import (
    admin, ai, ai_live, ai_manager, auth, board, broker, clients, corporate_actions, market, orb, portfolio, screener,
    sectors, watchlists,
)
from app.seed import seed_if_empty
from app.services.alerts import run_alert_loop
from app.services.orb.engine import start_engine, stop_engine
from app.store import init_store


async def _backfill_manager_passwords(store) -> None:
    """Stamp the default password on any manager that has none yet, so existing managers can
    log in (with their email + the default password) once auth is enabled. Idempotent."""
    try:
        from app.services import auth
        managers = await store.list_managers()
        stamped = 0
        for m in managers:
            if not m.get("password_hash"):
                await store.update_manager(
                    m["id"], {"password_hash": auth.hash_password(settings.default_manager_password)})
                stamped += 1
        if stamped:
            import logging
            logging.getLogger("main").info("auth: stamped default password on %d manager(s)", stamped)
    except Exception:
        import logging
        logging.getLogger("main").exception("manager password backfill failed (non-fatal)")


@asynccontextmanager
async def lifespan(app: FastAPI):
    store = await init_store()
    # await seed_if_empty(store)  # Disabled: don't overwrite production data
    app.state.store_backend = "mongo" if settings.use_mongo else "json-file"
    await _backfill_manager_passwords(store)
    alert_task = asyncio.create_task(run_alert_loop(store))
    # Pre-warm the screener snapshot in the background so the first user doesn't pay the
    # cold fetch. Runs off the request path; never blocks startup or serving.
    from app.routers.screener import warm_screener
    warm_task = asyncio.create_task(warm_screener())
    # Pre-compute the manager/client performance series off the request path so the first
    # page load doesn't pay the O(trades^2) cold cost (served from Mongo daily history now).
    from app.routers.portfolio import warm_performance_cache
    perf_warm_task = asyncio.create_task(warm_performance_cache())
    # Tradebooks uploaded before the automatic check existed, or changed while it was down.
    from app.services.book_check import check_unchecked
    book_check_task = asyncio.create_task(check_unchecked(delay=120))
    # The ORB engine runs on its own threads (the websocket SDK is thread-based and
    # every Angel call blocks), and never raises into startup: a misconfigured engine
    # must not stop the dashboard from serving. No-op unless ORB_ENABLED=true.
    start_engine()
    yield
    stop_engine()
    warm_task.cancel()
    perf_warm_task.cancel()
    book_check_task.cancel()
    alert_task.cancel()
    await store.close()


app = FastAPI(title="Portfolio Intelligence Platform", version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if settings.cors_origins == "*" else settings.cors_origins.split(","),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(admin.router)
app.include_router(clients.router)
app.include_router(portfolio.router)
app.include_router(watchlists.router)
app.include_router(board.router)
app.include_router(market.router)
app.include_router(sectors.router)
app.include_router(screener.router)
app.include_router(broker.router)
app.include_router(corporate_actions.router)
app.include_router(orb.router)
app.include_router(auth.router)
app.include_router(ai.router)
app.include_router(ai_manager.router)
app.include_router(ai_live.manager_router)
app.include_router(ai_live.client_router)


@app.get("/api/health")
async def health():
    return {"status": "ok", "store": getattr(app.state, "store_backend", "unknown")}
