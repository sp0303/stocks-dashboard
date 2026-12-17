"""Sarey live voice: the server locks the Live setup into a one-use token and runs tool calls
through the same tools as the text chat. Voice speaks real names (ADR-0010 item 7); notes are
still only drafted."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings
from app.routers import ai_live
from app.services import ai_quota, gemini
from app.store import get_store
from tests.test_chat_notes import env  # noqa: F401  (fixture)


class _Resp:
    def __init__(self, code, body):
        self.status_code, self._b, self.text = code, body, str(body)

    def json(self):
        return self._b


def _fake_token(monkeypatch, code=200):
    sent = []

    class C:
        def __init__(self, *a, **k): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, url, json=None, headers=None):
            sent.append((url, json, headers))
            return _Resp(code, {"name": "auth_tokens/abc"})

    monkeypatch.setattr(gemini.httpx, "AsyncClient", C)
    return sent


def test_manager_session_locks_setup_and_charges_budget(env, monkeypatch):  # noqa: F811
    c, ah, mid, _, s, a = env
    sent = _fake_token(monkeypatch)
    r = c.post(f"/api/managers/{mid}/ai/live/session", headers=ah)
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["token"] == "auth_tokens/abc" and d["ws_url"].startswith("wss://") and "Constrained" in d["ws_url"]
    [(url, body, headers)] = sent
    assert url == gemini.LIVE_TOKEN_API and headers["x-goog-api-key"] == "k" and body["uses"] == 1
    setup = body["bidiGenerateContentSetup"]
    assert setup["model"] == f"models/{settings.gemini_live_model}"
    assert setup["generationConfig"]["responseModalities"] == ["AUDIO"]
    prompt = setup["systemInstruction"]["parts"][0]["text"]
    assert "Sarey" in prompt and "Refer to clients by the names" in prompt and "'Client 1'" not in prompt
    names = {d["name"] for d in setup["tools"][0]["functionDeclarations"]}
    assert {"book_summary", "holdings", "propose_note"} <= names
    assert "Client label" not in str(setup["tools"])
    assert d["max_seconds"] == 300 and d["limit"] == 300 and d["session_id"]
    assert c.portal.call(ai_quota.voice_used, "manager", mid) == 300  # whole allowance reserved
    assert c.portal.call(ai_quota.used, "manager", mid) == 0          # text tokens untouched


def test_session_errors(env, monkeypatch):  # noqa: F811
    c, ah, mid, _, s, _a = env
    _fake_token(monkeypatch, 429)
    assert c.post(f"/api/managers/{mid}/ai/live/session", headers=ah).status_code == 429
    _fake_token(monkeypatch, 500)
    assert c.post(f"/api/clients/{s}/ai/live/session", headers=ah).status_code == 502
    assert c.post(f"/api/clients/{s}/ai/live/session").status_code in (401, 403)
    # A failed start refunds the reservation.
    assert c.portal.call(ai_quota.voice_used, "client", s) == 0
    monkeypatch.setattr(settings, "ai_voice_seconds_manager", 0)
    assert c.post(f"/api/managers/{mid}/ai/live/session", headers=ah).status_code == 429


def test_voice_minutes_cap_per_day(env, monkeypatch):  # noqa: F811
    c, ah, mid, _, s, _a = env
    _fake_token(monkeypatch)
    clock = [1000.0]
    monkeypatch.setattr(ai_quota.time, "monotonic", lambda: clock[0])
    url = f"/api/managers/{mid}/ai/live/session"
    d = c.post(url, headers=ah).json()["data"]
    assert d["max_seconds"] == 300
    # One session at a time: the open one holds today's allowance.
    assert c.post(url, headers=ah).status_code == 429
    clock[0] += 120.2  # talked ~2 minutes
    assert c.post(f"{url}/{d['session_id']}/end", headers=ah).json()["data"] == {"used": 121, "limit": 300}
    # Ending twice, or with someone else's id, changes nothing.
    assert c.post(f"{url}/{d['session_id']}/end", headers=ah).json()["data"]["used"] == 121
    d2 = c.post(url, headers=ah).json()["data"]
    assert d2["max_seconds"] == 179
    assert c.post(f"/api/clients/{s}/ai/live/session/{d2['session_id']}/end", headers=ah).json()["data"]["used"] == 0
    clock[0] += 9999  # left open far past the allowance: charged at most what was granted
    assert c.post(f"{url}/{d2['session_id']}/end", headers=ah).json()["data"]["used"] == 300
    r = c.post(url, headers=ah)
    assert r.status_code == 429 and "5 minutes" in r.json()["detail"]
    # Text chat has its own budget and still works.
    assert c.portal.call(ai_quota.used, "manager", mid) == 0


def test_manager_tool_uses_real_names_both_ways(env):  # noqa: F811
    c, ah, mid, _, s, a = env
    r = c.post(f"/api/managers/{mid}/ai/live/tool", json={"name": "clients", "args": {}}, headers=ah)
    assert r.status_code == 200, r.text
    out = str(r.json()["data"]["result"])
    assert "Sumant Rao" in out and "Asha Iyer" in out and "Client 1" not in out
    # The user says a name; the tool gets the label and the reply comes back with the name.
    r = c.post(f"/api/managers/{mid}/ai/live/tool",
               json={"name": "propose_note", "args": {"client": "Sumant", "symbol": "TCS", "kind": "bought", "text": "long term"}},
               headers=ah)
    d = r.json()["data"]
    assert d["result"]["status"] == "awaiting_confirmation", d
    [p] = d["proposals"]
    assert p["client_id"] == s and p["fingerprint"] == f"{s}-TCS-4"
    assert c.portal.call(get_store().get_trade_journal, s).get(f"{s}-TCS-4") is None  # draft only
    assert c.post(f"/api/managers/{mid}/ai/live/tool", json={"name": "nope"}, headers=ah).status_code == 400


def test_client_tool_is_scoped_to_its_own_portfolio(env):  # noqa: F811
    c, ah, mid, _, s, a = env
    r = c.post(f"/api/clients/{s}/ai/live/tool",
               json={"name": "propose_note", "args": {"symbol": "HDFCBANK", "kind": "bought", "text": "x"}}, headers=ah)
    assert r.json()["data"]["result"]["status"] == "not_found"  # HDFCBANK is Asha's, not Sumant's
    r = c.post(f"/api/clients/{s}/ai/live/tool", json={"name": "trade_notes", "args": {}}, headers=ah)
    assert r.status_code == 200 and r.json()["data"]["result"]["count"] == 0


def test_voice_prompt_tracks_manager_prompt():
    assert ai_live._RULE3 not in ai_live.MANAGER_VOICE_SYSTEM
    assert gemini.VOICE_RULES in ai_live.CLIENT_VOICE_SYSTEM
