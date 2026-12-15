"""Google sign-in/sign-up, investor isolation, admin member access, and Katha AI chat.
Isolated JsonStore; Google tokeninfo and Gemini are faked (no network)."""
import os
import sys
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import settings
from app.services import auth as auth_svc
from app.services import gemini


@pytest.fixture()
def c(tmp_path, monkeypatch):
    # PI_TEST_MONGO_URL=mongodb://127.0.0.1:27099 runs the same tests on MongoStore (fresh db each).
    monkeypatch.setattr(settings, "mongodb_url", os.environ.get("PI_TEST_MONGO_URL", ""))
    monkeypatch.setattr(settings, "mongodb_db", "pitest_" + uuid.uuid4().hex[:10])
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "admin_password", "adminpass")
    monkeypatch.setattr(settings, "auth_secret", "test-secret")
    monkeypatch.setattr(settings, "google_client_id", "cid.apps.googleusercontent.com")
    monkeypatch.setattr(settings, "admin_emails", "boss@t.co")
    monkeypatch.setattr(settings, "gemini_api_key", "")

    def fake_verify(cred):  # credential "g:<email>" -> verified claims
        if not cred.startswith("g:"):
            from fastapi import HTTPException
            raise HTTPException(401, "Google sign-in was not valid")
        email = cred[2:]
        return {"email": email, "sub": "sub-" + email, "name": email.split("@")[0], "email_verified": "true"}

    monkeypatch.setattr(auth_svc, "verify_google_credential", fake_verify)
    from app.main import app
    with TestClient(app) as client:
        yield client


def _g(c, email):
    r = c.post("/api/auth/google", json={"credential": "g:" + email})
    return r


def _h(tok):
    return {"Authorization": f"Bearer {tok}"}


def _admin(c):
    r = c.post("/api/auth/login", json={"role": "admin", "password": "adminpass"})
    return _h(r.json()["data"]["token"])


def test_config_is_public(c):
    d = c.get("/api/auth/config").json()["data"]
    assert d["google_client_id"] == "cid.apps.googleusercontent.com" and d["ai"] is False


def test_signup_creates_investor_with_own_book(c):
    r = _g(c, "ann@t.co")
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["role"] == "investor" and d["client"]["id"]
    me = c.get("/api/auth/me", headers=_h(d["token"])).json()["data"]
    assert me["role"] == "investor" and me["client"]["id"] == d["client"]["id"]
    # signing in again reuses the same member and book
    d2 = _g(c, "ann@t.co").json()["data"]
    assert d2["client"]["id"] == d["client"]["id"]
    assert c.post("/api/auth/google", json={"credential": "bad"}).status_code == 401


def test_investor_isolation(c):
    a = _g(c, "ann@t.co").json()["data"]
    b = _g(c, "ben@t.co").json()["data"]
    ha = _h(a["token"])
    assert c.get(f"/api/clients/{a['client']['id']}", headers=ha).status_code == 200
    assert c.get(f"/api/clients/{b['client']['id']}", headers=ha).status_code == 403
    assert c.get(f"/api/clients/{b['client']['id']}/watchlist", headers=ha).status_code == 403
    assert c.get(f"/api/clients/{b['client']['id']}/ai/summary", headers=ha).status_code == 403
    listed = c.get("/api/clients", headers=ha).json()["data"]
    assert [x["id"] for x in listed] == [a["client"]["id"]]
    assert c.get("/api/admin/members", headers=ha).status_code == 403
    assert c.post("/api/clients", json={"name": "x", "portfolio_manager_id": None}, headers=ha).status_code in (403, 422)


def test_admin_email_and_manager_email_link(c):
    assert _g(c, "boss@t.co").json()["data"]["role"] == "admin"
    ah = _admin(c)
    c.post("/api/admin/managers", json={"name": "Mo", "email": "mo@t.co"}, headers=ah)
    d = _g(c, "mo@t.co").json()["data"]
    assert d["role"] == "manager" and d["manager"]["email"] == "mo@t.co"


def test_member_panel_assign_disable_promote(c):
    ah = _admin(c)
    mid_mgr = c.post("/api/admin/managers", json={"name": "Mo", "email": "mo@t.co"}, headers=ah).json()["data"]["id"]
    a = _g(c, "ann@t.co").json()["data"]
    members = c.get("/api/admin/members", headers=ah).json()["data"]
    ann = next(m for m in members if m["email"] == "ann@t.co")
    # assign Ann's book to manager Mo -> Mo can now see it
    assert c.patch(f"/api/admin/members/{ann['id']}", json={"manager_id": mid_mgr}, headers=ah).status_code == 200
    mo = _g(c, "mo@t.co").json()["data"]
    assert c.get(f"/api/clients/{a['client']['id']}", headers=_h(mo["token"])).status_code == 200
    row = next(m for m in c.get("/api/admin/members", headers=ah).json()["data"] if m["email"] == "ann@t.co")
    assert row["assigned_manager_name"] == "Mo"
    # disabling ends the live session and blocks sign-in
    c.patch(f"/api/admin/members/{ann['id']}", json={"status": "DISABLED"}, headers=ah)
    assert c.get("/api/auth/me", headers=_h(a["token"])).status_code == 401
    assert _g(c, "ann@t.co").status_code == 403
    c.patch(f"/api/admin/members/{ann['id']}", json={"status": "ACTIVE"}, headers=ah)
    # promote to manager: gets a linked manager account; old investor token stops working
    a2 = _g(c, "ann@t.co").json()["data"]
    c.patch(f"/api/admin/members/{ann['id']}", json={"role": "manager"}, headers=ah)
    assert c.get("/api/auth/me", headers=_h(a2["token"])).status_code == 401
    d = _g(c, "ann@t.co").json()["data"]
    assert d["role"] == "manager" and d["manager"]["email"] == "ann@t.co"
    assert c.patch(f"/api/admin/members/{ann['id']}", json={"role": "boss"}, headers=ah).status_code == 400


def test_admin_cannot_lock_self_out(c):
    d = _g(c, "boss@t.co").json()["data"]
    me = next(m for m in c.get("/api/admin/members", headers=_h(d["token"])).json()["data"] if m["email"] == "boss@t.co")
    r = c.patch(f"/api/admin/members/{me['id']}", json={"status": "DISABLED"}, headers=_h(d["token"]))
    assert r.status_code == 400


def test_ai_chat_disabled_without_key(c):
    a = _g(c, "ann@t.co").json()["data"]
    r = c.post(f"/api/clients/{a['client']['id']}/ai/chat",
               json={"messages": [{"role": "user", "text": "how am I doing?"}]}, headers=_h(a["token"]))
    assert r.status_code == 503


def test_ai_chat_tool_loop(c, monkeypatch):
    """Gemini asks for a tool, gets its result, then answers; the tool error (no trades yet) is
    passed back to the model rather than failing the request."""
    monkeypatch.setattr(settings, "gemini_api_key", "k")
    a = _g(c, "ann@t.co").json()["data"]
    seen = []

    async def fake_post(payload):
        seen.append(payload)
        if len(seen) == 1:
            return {"candidates": [{"content": {"parts": [{"functionCall": {"name": "overview", "args": {}}}]}}]}
        return {"candidates": [{"content": {"parts": [{"text": "Upload a tradebook first."}]}}]}

    monkeypatch.setattr(gemini, "_post", fake_post)
    r = c.post(f"/api/clients/{a['client']['id']}/ai/chat",
               json={"messages": [{"role": "user", "text": "how am I doing?"}]}, headers=_h(a["token"]))
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["text"] == "Upload a tradebook first." and d["looked_up"] == ["overview"]
    fr = seen[1]["contents"][-1]["parts"][0]["functionResponse"]
    assert fr["name"] == "overview" and "error" in fr["response"]["result"]
    # no personal data in what goes to the model
    assert "ann@t.co" not in str(seen) and "ann" not in str(seen[0]["contents"])
