"""Client sign-in (ADR-0011): a manager links a Gmail to a client; that Google account opens that
book and nothing else, may view, ask Katha and upload its own tradebook, and may change nothing."""
import pytest
from fastapi.routing import APIRoute

from app.services import ingestion
from app.services.client_login import email_key
from tests.test_google_members_ai import _admin, _g, _h, c  # noqa: F401  (fixture)


def _mgr(c, email="m@t.co"):
    mid = c.post("/api/admin/managers", json={"name": "M", "email": email}, headers=_admin(c)).json()["data"]["id"]
    return mid, _h(_g(c, email).json()["data"]["token"])


def _client(c, h, mid, **kw):
    return c.post("/api/clients", json={"name": "Asha Rao", "portfolio_manager_id": mid, **kw}, headers=h)


def _file(monkeypatch, code=None, name=None, fp="fp1"):
    monkeypatch.setattr(ingestion, "parse_tradebook", lambda *_a, **_k: ingestion.ParsedTradebook(
        client_id=code, date_from="2026-10-06", date_to="2026-10-06", errors=[], file_client_id=code,
        file_client_name=name, trades=[{
            "symbol": "INFY", "exchange": "NSE", "segment": "EQ", "trade_date": "2026-10-06",
            "trade_type": "buy", "quantity": 1, "price": 1500.0, "trade_id": fp, "order_id": fp,
            "fingerprint": fp}]))


def _upload(c, h, cid, body=b"x"):
    return c.post(f"/api/clients/{cid}/tradebooks", files={"file": ("t.xlsx", body)}, headers=h)


def test_email_key():
    assert email_key(" Asha.Rao+x@GoogleMail.com ") == email_key("asharao@gmail.com") == "asharao@gmail.com"
    assert email_key("a.b@corp.in") == "a.b@corp.in"
    assert email_key("nope") is None and email_key("") is None and email_key("+x@gmail.com") is None


def test_linked_gmail_opens_the_managers_client(c):
    mid, mh = _mgr(c)
    r = _client(c, mh, mid, login_email="Asha.Rao@gmail.com")
    assert r.status_code == 200, r.text
    cid = r.json()["data"]["id"]
    d = _g(c, "asharao@gmail.com").json()["data"]
    assert d["role"] == "investor" and d["client"]["id"] == cid and d["client"]["managed"] is True
    h = _h(d["token"])
    assert c.get("/api/auth/me", headers=h).json()["data"]["client"]["managed"] is True
    assert c.get(f"/api/clients/{cid}", headers=h).status_code == 200
    other = _client(c, mh, mid, name="Other").json()["data"]["id"]
    assert c.get(f"/api/clients/{other}", headers=h).status_code == 403
    assert c.get(f"/api/managers/{mid}/clients", headers=h).status_code == 403
    assert [x["id"] for x in c.get("/api/clients", headers=h).json()["data"]] == [cid]
    # the manager can see that the client has signed in
    row = next(x for x in c.get(f"/api/managers/{mid}/clients", headers=mh).json()["data"] if x["id"] == cid)
    assert row["login_last_at"]


def test_contact_email_never_grants_access(c):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, email="asha@gmail.com").json()["data"]["id"]
    d = _g(c, "asha@gmail.com").json()["data"]
    assert d["client"]["id"] != cid and d["client"]["managed"] is False


def test_changing_the_gmail_ends_the_old_session(c):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, login_email="old@gmail.com").json()["data"]["id"]
    old = _h(_g(c, "old@gmail.com").json()["data"]["token"])
    # saving the form unchanged signs nobody out
    assert c.patch(f"/api/clients/{cid}", json={"name": "A", "login_email": "old@gmail.com"}, headers=mh).status_code == 200
    assert c.get(f"/api/clients/{cid}", headers=old).status_code == 200
    assert c.patch(f"/api/clients/{cid}", json={"login_email": "new@gmail.com"}, headers=mh).status_code == 200
    assert c.get(f"/api/clients/{cid}", headers=old).status_code == 401
    assert _g(c, "new@gmail.com").json()["data"]["client"]["id"] == cid
    assert _g(c, "old@gmail.com").json()["data"]["client"]["id"] != cid
    # clearing it
    new = _h(_g(c, "new@gmail.com").json()["data"]["token"])
    assert c.patch(f"/api/clients/{cid}", json={"login_email": ""}, headers=mh).status_code == 200
    assert c.get(f"/api/clients/{cid}", headers=new).status_code == 401
    assert _g(c, "new@gmail.com").json()["data"]["client"]["id"] != cid


def test_link_after_signup_and_back_to_own_book(c):
    mid, mh = _mgr(c)
    first = _g(c, "p@gmail.com").json()["data"]
    cid = _client(c, mh, mid, login_email="p@gmail.com").json()["data"]["id"]
    assert c.get("/api/auth/me", headers=_h(first["token"])).status_code == 401
    assert _g(c, "p@gmail.com").json()["data"]["client"]["id"] == cid
    c.patch(f"/api/clients/{cid}", json={"login_email": ""}, headers=mh)
    assert _g(c, "p@gmail.com").json()["data"]["client"]["id"] == first["client"]["id"]  # same book as before


def test_link_validation(c, monkeypatch):
    mid, mh = _mgr(c)
    assert _client(c, mh, mid, login_email="a.b@gmail.com").status_code == 200
    assert _client(c, mh, mid, login_email="not-an-email").status_code == 422
    assert _client(c, mh, mid, login_email="ab@gmail.com").status_code == 409     # same mailbox
    assert _client(c, mh, mid, login_email="m@t.co").status_code == 409           # a manager
    assert _client(c, mh, mid, login_email="boss@t.co").status_code == 409        # an admin
    # a person whose own book already has trades is never swapped
    me = _g(c, "solo@gmail.com").json()["data"]
    _file(monkeypatch, "SOLO1")
    assert _upload(c, _h(me["token"]), me["client"]["id"]).status_code == 200
    assert _client(c, mh, mid, login_email="solo@gmail.com").status_code == 409
    cid = _client(c, mh, mid).json()["data"]["id"]
    assert c.patch(f"/api/clients/{cid}", json={"login_email": "junk"}, headers=mh).status_code == 422
    assert c.patch(f"/api/clients/{cid}", json={"login_email": "ab@gmail.com"}, headers=mh).status_code == 409


def test_another_manager_cannot_set_the_login(c):
    mid, mh = _mgr(c)
    _, mh2 = _mgr(c, "m2@t.co")
    cid = _client(c, mh, mid).json()["data"]["id"]
    assert c.patch(f"/api/clients/{cid}", json={"login_email": "x@gmail.com"}, headers=mh2).status_code == 403


def test_managed_client_every_write_is_refused(c):
    """Walks the real route table, so a write endpoint added later is covered too."""
    from app.main import app
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, login_email="v@gmail.com").json()["data"]["id"]
    h = _h(_g(c, "v@gmail.com").json()["data"]["token"])
    seen = 0
    for r in app.routes:
        if not isinstance(r, APIRoute) or "/clients/{client_id}" not in r.path:
            continue
        for method in r.methods - {"GET", "HEAD"}:
            tail = r.path.split("{client_id}", 1)[1]
            if tail == "/tradebooks" or tail.startswith("/ai/"):
                continue
            path = r.path.replace("{client_id}", cid)
            while "{" in path:
                path = path[:path.index("{")] + "x" + path[path.index("}") + 1:]
            res = c.request(method, path, json={}, headers=h)
            assert res.status_code == 403, (method, path, res.status_code)
            seen += 1
    assert seen > 10


def test_self_serve_keeps_full_rights_even_with_a_manager(c):
    d = _g(c, "own@gmail.com").json()["data"]
    cid, h = d["client"]["id"], _h(d["token"])
    mid, _ = _mgr(c)
    member = next(m for m in c.get("/api/admin/members", headers=_admin(c)).json()["data"] if m["email"] == "own@gmail.com")
    assert c.patch(f"/api/admin/members/{member['id']}", json={"manager_id": mid}, headers=_admin(c)).status_code == 200
    assert c.patch(f"/api/clients/{cid}", json={"name": "Mine"}, headers=h).status_code == 200
    assert c.patch(f"/api/clients/{cid}", json={"login_email": "z@gmail.com"}, headers=h).status_code == 403


def test_super_admin_cannot_orphan_a_managed_client(c):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, login_email="q@gmail.com").json()["data"]["id"]
    _g(c, "q@gmail.com")
    member = next(m for m in c.get("/api/admin/members", headers=_admin(c)).json()["data"] if m["email"] == "q@gmail.com")
    assert c.patch(f"/api/admin/members/{member['id']}", json={"unassign": True}, headers=_admin(c)).status_code == 409
    assert c.get(f"/api/clients/{cid}", headers=mh).status_code == 200


def test_managed_client_uploads_only_their_own_tradebook(c, monkeypatch):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, client_code="AB1", login_email="u@gmail.com").json()["data"]["id"]
    _client(c, mh, mid, name="Secret Person", client_code="ZZ9")
    h = _h(_g(c, "u@gmail.com").json()["data"]["token"])
    _file(monkeypatch, "ZZ9", "Secret Person")
    r = _upload(c, h, cid)
    assert r.status_code == 422 and "Secret Person" not in r.json()["detail"]
    assert "your portfolio here is account AB1" in r.json()["detail"]  # worded for the client
    _file(monkeypatch, "AB1")
    assert _upload(c, h, cid).status_code == 200


@pytest.mark.parametrize("name,status", [("ASHA RAO", 200), ("Someone Else", 422), (None, 422)])
def test_upload_to_a_book_without_a_code_needs_the_holders_name(c, monkeypatch, name, status):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, login_email="n@gmail.com").json()["data"]["id"]
    _file(monkeypatch, "NEW1", name)
    r = _upload(c, _h(_g(c, "n@gmail.com").json()["data"]["token"]), cid)
    assert r.status_code == status, r.text


def test_upload_never_names_another_client(c, monkeypatch):
    mid, mh = _mgr(c)
    _client(c, mh, mid, name="Secret Person", client_code="ZZ9")
    d = _g(c, "s@gmail.com").json()["data"]
    _file(monkeypatch, "ZZ9", "Secret Person")
    r = _upload(c, _h(d["token"]), d["client"]["id"])
    assert r.status_code == 422 and "Secret Person" not in r.text


def test_deleted_client_ends_the_session(c):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, login_email="d@gmail.com").json()["data"]["id"]
    h = _h(_g(c, "d@gmail.com").json()["data"]["token"])
    assert c.delete(f"/api/clients/{cid}", headers=mh).status_code == 200
    assert c.get("/api/auth/me", headers=h).status_code == 401
    assert _g(c, "d@gmail.com").json()["data"]["client"]["managed"] is False


def test_katha_drafts_no_notes_for_a_managed_client():
    from app.routers import ai
    names = lambda w: {d["name"] for d, _ in ai._tools("x", [], w)}  # noqa: E731
    assert "propose_note" in names(True) and "propose_note" not in names(False) and "trade_notes" in names(False)


def test_managed_client_cannot_see_the_broker_connection(c):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, login_email="asha@gmail.com").json()["data"]["id"]
    h = _h(_g(c, "asha@gmail.com").json()["data"]["token"])
    assert c.get(f"/api/clients/{cid}/broker/kite/accounts", headers=h).status_code == 403
    assert c.get(f"/api/clients/{cid}/broker/kite/accounts", headers=mh).status_code == 200


def test_trade_span_without_the_rows(c, monkeypatch):
    mid, mh = _mgr(c)
    cid = _client(c, mh, mid, client_code="AB1").json()["data"]["id"]
    _file(monkeypatch, code="AB1")
    assert _upload(c, mh, cid).status_code == 200
    r = c.get(f"/api/clients/{cid}/trades?limit=0", headers=mh).json()
    assert r["data"] == [] and r["meta"] == {"total": 1, "first_date": "2026-10-06", "last_date": "2026-10-06"}
    assert len(c.get(f"/api/clients/{cid}/trades", headers=mh).json()["data"]) == 1
