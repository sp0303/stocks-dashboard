"""Sarey: live voice for Katha AI on the Gemini Live API.

  POST /api/managers/{manager_id}/ai/live/session  -> {token, ws_url, model, voice, session_id, max_seconds, used, limit}
  POST /api/managers/{manager_id}/ai/live/session/{session_id}/end  -> {used, limit}  (refunds unused seconds)
  POST /api/managers/{manager_id}/ai/live/tool     {name, args} -> {result, proposals}
  POST /api/clients/{client_id}/ai/live/session    (same, for one portfolio)
  POST /api/clients/{client_id}/ai/live/tool

The browser streams audio straight to Google with a one-use token whose setup is locked here.
When Sarey calls a tool, the browser runs it through /tool: the same tools as the text chat, so
every spoken figure is an engine figure (R5). Voice speaks real client names (owner decision,
17 Dec 2026, ADR-0010): the manager tools still work on "Client N" labels internally, and /tool
swaps names in on the way in and back out. Notes are only drafted; Save stays on the card.
Voice time is capped per book per day (ai_voice_seconds_*, 5 minutes): see ai_quota.voice_reserve.
"""
from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.config import settings
from app.routers import ai as client_ai
from app.routers import ai_manager
from app.services import ai_quota, gemini
from app.services.auth import Identity, require_client_access, require_manager_scope
from app.store import get_store

manager_router = APIRouter(prefix="/api/managers/{manager_id}/ai/live", tags=["ai"],
                           dependencies=[Depends(require_manager_scope)])
client_router = APIRouter(prefix="/api/clients/{client_id}/ai/live", tags=["ai"],
                          dependencies=[Depends(require_client_access)])

_RULE3 = ("3. Clients are labelled 'Client 1', 'Client 2' and so on. Always refer to a client by that exact "
          "label, never by any other name.\n")
assert _RULE3 in ai_manager.SYSTEM, "manager prompt changed; update the voice rule"
MANAGER_VOICE_SYSTEM = ai_manager.SYSTEM.replace(
    _RULE3, "3. Refer to clients by the names in the tool results; pass the name the user said to tools.\n"
) + gemini.VOICE_RULES
CLIENT_VOICE_SYSTEM = gemini.CHAT_SYSTEM + "\n" + gemini.NOTES_RULES + gemini.VOICE_RULES


class ToolCall(BaseModel):
    name: str
    args: dict = {}


def _voice_decls(tools: list[gemini.Tool]) -> list[dict]:
    s = json.dumps([d for d, _ in tools], ensure_ascii=False)
    return json.loads(s.replace("Client label, e.g. 'Client 3'", "Client name").replace("Client label", "Client name"))


async def _session(kind: str, oid: str, system: str, decls: list[dict]) -> dict:
    if not gemini.enabled():
        raise HTTPException(503, "Katha AI is not configured")
    grant = await ai_quota.voice_reserve(kind, oid)
    try:
        out = await gemini.live_session(system, decls, grant["max_seconds"])
    except RuntimeError as e:
        await ai_quota.voice_end(kind, oid, grant["session_id"])  # nothing was spoken: refund
        if str(e) == "rate_limited":
            raise HTTPException(429, "Sarey is busy; try again in a minute")
        raise HTTPException(502, "Sarey could not start right now")
    return {"data": {**out, **grant}}


async def _book(manager_id: str) -> ai_manager.Book:
    store = get_store()
    if not await store.get_manager(manager_id):
        raise HTTPException(404, "manager not found")
    return ai_manager.Book(manager_id, await store.list_clients(manager_id))


@manager_router.post("/session")
async def manager_session(manager_id: str):
    book = await _book(manager_id)
    return await _session("manager", manager_id, MANAGER_VOICE_SYSTEM, _voice_decls(ai_manager._tools(book)))


@manager_router.post("/session/{session_id}/end")
async def manager_session_end(manager_id: str, session_id: str):
    return {"data": await ai_quota.voice_end("manager", manager_id, session_id)}


@manager_router.post("/tool")
async def manager_tool(manager_id: str, body: ToolCall):
    if not gemini.enabled():
        raise HTTPException(503, "Katha AI is not configured")
    book = await _book(manager_id)
    runners = {d["name"]: run for d, run in ai_manager._tools(book)}
    if body.name not in runners:
        raise HTTPException(400, "unknown tool")
    args = json.loads(book.hide(json.dumps(body.args, ensure_ascii=False)))
    out = await gemini.run_tool(runners, body.name, args)
    shown = json.loads(book.show(json.dumps(out, ensure_ascii=False)))
    return {"data": {"result": shown, "proposals": book.proposals}}


@client_router.post("/session")
async def client_session(client_id: str, ident: Identity = Depends(require_client_access)):
    system = CLIENT_VOICE_SYSTEM + (client_ai.VIEW_ONLY_RULE if ident.view_only else "")
    return await _session("client", client_id, system,
                          _voice_decls(client_ai._tools(client_id, can_write=not ident.view_only)))


@client_router.post("/session/{session_id}/end")
async def client_session_end(client_id: str, session_id: str):
    return {"data": await ai_quota.voice_end("client", client_id, session_id)}


@client_router.post("/tool")
async def client_tool(client_id: str, body: ToolCall, ident: Identity = Depends(require_client_access)):
    if not gemini.enabled():
        raise HTTPException(503, "Katha AI is not configured")
    proposals: list[dict] = []
    runners = {d["name"]: run for d, run in client_ai._tools(client_id, proposals, not ident.view_only)}
    if body.name not in runners:
        raise HTTPException(400, "unknown tool")
    out = await gemini.run_tool(runners, body.name, body.args)
    return {"data": {"result": out, "proposals": proposals}}
