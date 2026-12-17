"""Katha AI trade notes: the chat only proposes; Save appends a dated line to the existing
note on the trade the Trade Log already shows. No overwrite, no new field, names never
sent to Gemini, access rules unchanged."""
from __future__ import annotations

import os
import sys
import uuid
from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings
from app.services import gemini, trade_notes
from app.store import get_store


def _t(cid, sym, typ, d, q, p, n):
    return {"client_id": cid, "symbol": sym, "exchange": "NSE", "trade_type": typ, "trade_date": d,
            "quantity": q, "price": p, "fingerprint": f"{cid}-{sym}-{n}", "segment": "EQ"}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "mongodb_url", os.environ.get("PI_TEST_MONGO_URL", ""))
    monkeypatch.setattr(settings, "mongodb_db", "pitest_" + uuid.uuid4().hex[:10])
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "admin_password", "adminpass")
    monkeypatch.setattr(settings, "auth_secret", "test-secret")
    monkeypatch.setattr(settings, "gemini_api_key", "k")
    from app.main import app
    with TestClient(app) as c:
        ah = {"Authorization": "Bearer " + c.post("/api/auth/login", json={"role": "admin", "password": "adminpass"}).json()["data"]["token"]}
        mid = c.post("/api/admin/managers", json={"name": "Mo", "email": "mo@t.co"}, headers=ah).json()["data"]["id"]
        other = c.post("/api/admin/managers", json={"name": "Ot", "email": "ot@t.co"}, headers=ah).json()["data"]["id"]
        ids = {}
        for n, code in (("Sumant Rao", "SR01"), ("Asha Iyer", "AI02")):
            ids[n] = c.post("/api/clients", json={"name": n, "client_code": code, "portfolio_manager_id": mid}, headers=ah).json()["data"]["id"]
        s, a = ids["Sumant Rao"], ids["Asha Iyer"]
        trades = [_t(s, "INFY", "buy", "2026-01-05", 30, 1400, 1), _t(s, "INFY", "buy", "2026-02-05", 20, 1450, 2),
                  _t(s, "INFY", "sell", "2026-12-12", 50, 1610, 3), _t(s, "TCS", "buy", "2026-03-01", 5, 3500, 4),
                  _t(a, "TCS", "buy", "2026-03-02", 4, 3510, 5), _t(a, "HDFCBANK", "buy", "2026-03-03", 4, 1700, 6),
                  _t(a, "HDFCLIFE", "buy", "2026-03-04", 4, 600, 7)]
        c.portal.call(get_store().insert_trades, trades)
        yield c, ah, mid, other, s, a


def _script(monkeypatch, steps):
    """Fake Gemini: each step is (name, args) for a call, or a str for the final answer."""
    seen = []

    async def fake_post(payload):
        seen.append(payload)
        st = steps[min(len(seen) - 1, len(steps) - 1)]
        part = {"text": st} if isinstance(st, str) else {"functionCall": {"name": st[0], "args": st[1]}}
        return {"candidates": [{"content": {"parts": [part]}}], "usageMetadata": {"totalTokenCount": 10}}

    monkeypatch.setattr(gemini, "_post", fake_post)
    return seen


def _mgr(c, h, mid, q):
    return c.post(f"/api/managers/{mid}/ai/chat", json={"messages": [{"role": "user", "text": q}]}, headers=h)


def _last_result(seen):
    return seen[-1]["contents"][-1]["parts"][0]["functionResponse"]["response"]["result"]


def test_line_format_and_append_never_overwrites():
    d = datetime(2026, 12, 17, 10, 0)
    assert trade_notes.make_line("sold", "  results   were weak ", d) == "Sold (17 Dec 2026): results were weak"
    assert trade_notes.make_line("bought", "x", d).startswith("Bought (")
    assert trade_notes.make_line("weird", "x", d).startswith("Note (")
    assert trade_notes.append("Breakout above 1,400", "Sold (17 Dec 2026): weak") == \
        "Breakout above 1,400\nSold (17 Dec 2026): weak"
    assert trade_notes.append("", "Sold: x") == "Sold: x"


def test_manager_proposal_does_not_save_and_hides_names(env, monkeypatch):
    c, ah, mid, _, s, _a = env
    c.patch(f"/api/clients/{s}/trades/{s}-INFY-2/note", json={"note": "Breakout above 1,400"}, headers=ah)
    seen = _script(monkeypatch, [("propose_note", {"client": "Client 1", "symbol": "infy", "kind": "sold",
                                                   "text": "results were weak, Client 1 wanted cash"}),
                                 "Ready. Press Save to add it."])
    r = _mgr(c, ah, mid, "Sumant Rao sold INFY because results were weak, add note")
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    [p] = d["proposals"]
    # Same buy lot the Trade Log row shows (latest buy among closed cycles).
    assert (p["client_id"], p["symbol"], p["fingerprint"], p["kind"]) == (s, "INFY", f"{s}-INFY-2", "sold")
    assert p["existing_note"] == "Breakout above 1,400"
    assert p["line"].startswith("Sold (") and p["line"].endswith("results were weak, Sumant Rao wanted cash")
    assert p["last_sell"]["date"] == "2026-12-12" and p["client"] == "Sumant Rao"
    assert _last_result(seen)["status"] == "awaiting_confirmation" and _last_result(seen)["saved"] is False
    for secret in ("Sumant", "Asha", "SR01"):
        assert secret not in str(seen)
    # Nothing written yet.
    j = c.portal.call(get_store().get_trade_journal, s)
    assert j[f"{s}-INFY-2"]["note"] == "Breakout above 1,400"
    # Save = append; shows in the Trade Log row's Notes cell.
    r = c.post(f"/api/clients/{s}/trades/{p['fingerprint']}/note/append", json={"line": p["line"]}, headers=ah)
    assert r.status_code == 200, r.text
    log = c.get(f"/api/managers/{mid}/trade-log", headers=ah).json()["data"]
    row = next(x for x in log if x["symbol"] == "INFY")
    assert row["reason"] == "Breakout above 1,400\n" + p["line"]
    # Pressing Save twice does not add the line twice.
    c.post(f"/api/clients/{s}/trades/{p['fingerprint']}/note/append", json={"line": p["line"]}, headers=ah)
    assert c.portal.call(get_store().get_trade_journal, s)[f"{s}-INFY-2"]["note"] == row["reason"]


def test_ambiguous_client_and_stock(env, monkeypatch):
    c, ah, mid, *_ = env
    seen = _script(monkeypatch, [("propose_note", {"symbol": "TCS", "kind": "bought", "text": "IT rebound"}), "Which client?"])
    d = _mgr(c, ah, mid, "add note for TCS: IT rebound").json()["data"]
    assert d["proposals"] == []
    res = _last_result(seen)
    assert res["status"] == "ambiguous" and res["clients_with_this_stock"] == ["Client 1", "Client 2"]
    seen = _script(monkeypatch, [("propose_note", {"client": "Client 2", "symbol": "HDFC", "kind": "bought", "text": "x"}), "Which?"])
    d = _mgr(c, ah, mid, "note for Asha HDFC").json()["data"]
    assert d["proposals"] == [] and _last_result(seen)["stocks"] == ["HDFCBANK", "HDFCLIFE"]
    seen = _script(monkeypatch, [("propose_note", {"client": "Client 2", "symbol": "WIPRO", "kind": "sold", "text": "x"}), "No."])
    d = _mgr(c, ah, mid, "note").json()["data"]
    assert d["proposals"] == [] and _last_result(seen)["status"] == "not_found"


def test_single_holder_is_picked_and_open_position_uses_latest_buy(env, monkeypatch):
    c, ah, mid, _, _s, a = env
    _script(monkeypatch, [("propose_note", {"symbol": "HDFCLIFE", "kind": "bought", "text": "cheap valuation"}), "Ok"])
    [p] = _mgr(c, ah, mid, "add note").json()["data"]["proposals"]
    assert (p["client_id"], p["fingerprint"], p["position"]) == (a, f"{a}-HDFCLIFE-7", "open")


def test_read_notes_tool_hides_names(env, monkeypatch):
    c, ah, mid, _, s, _a = env
    c.post(f"/api/clients/{s}/trades/{s}-INFY-2/note/append", json={"line": "Sold (1 Dec 2026): Sumant Rao needed cash"}, headers=ah)
    seen = _script(monkeypatch, [("trade_notes", {"symbol": "INFY"}), "Because Client 1 needed cash."])
    d = _mgr(c, ah, mid, "why did we sell INFY?").json()["data"]
    res = _last_result(seen)
    assert res["count"] == 1 and res["notes"][0]["client"] == "Client 1"
    assert res["notes"][0]["note"] == "Sold (1 Dec 2026): Client 1 needed cash"
    assert "Sumant" not in str(seen) and d["text"] == "Because Sumant Rao needed cash."


def test_append_endpoint_guards(env):
    c, ah, mid, other, s, a = env
    assert c.post(f"/api/clients/{s}/trades/nope/note/append", json={"line": "x"}, headers=ah).status_code == 404
    # A trade of another client is not reachable through this client's URL.
    assert c.post(f"/api/clients/{s}/trades/{a}-TCS-5/note/append", json={"line": "x"}, headers=ah).status_code == 404
    assert c.post(f"/api/clients/{s}/trades/{s}-TCS-4/note/append", json={"line": "   "}, headers=ah).status_code == 400
    assert c.post(f"/api/clients/{s}/trades/{s}-TCS-4/note/append", json={"line": "x"}).status_code in (401, 403)


def test_client_chat_proposes_for_own_trades(env, monkeypatch):
    c, ah, mid, _, s, _a = env
    _script(monkeypatch, [("propose_note", {"symbol": "TCS", "kind": "bought", "text": "long term"}), "Press Save."])
    r = c.post(f"/api/clients/{s}/ai/chat", json={"messages": [{"role": "user", "text": "note: bought TCS long term"}]}, headers=ah)
    assert r.status_code == 200, r.text
    [p] = r.json()["data"]["proposals"]
    assert (p["client_id"], p["fingerprint"]) == (s, f"{s}-TCS-4") and p["line"].startswith("Bought (")
    assert c.portal.call(get_store().get_trade_journal, s).get(f"{s}-TCS-4") is None  # not saved yet
