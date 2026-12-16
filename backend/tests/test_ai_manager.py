"""Manager-level Katha AI: same figures as the manager endpoints, no client names sent to
Gemini, manager scope enforced, and a hard daily token budget per book."""
from __future__ import annotations
import json

import os
import sys
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings
from app.routers import clients as C
from app.services import gemini

METRICS = {"totals": {"clients": 2, "invested_value": 150000.0, "market_value": 171234.56, "return_pct": 9.87,
                      "peak_capital": 160000.0, "unique_stocks": 2},
           "top_holding": {"symbol": "TCS", "value": 120000.0}}
HOLDINGS = {"holdings": [{"symbol": "TCS", "qty": 30.0, "buy_avg": 3500.0, "buy_value": 105000.0, "ltp": 4000.0,
                          "present_value": 120000.0, "pnl": 15000.0, "pnl_pct": 14.29, "holding_pct": 70.08,
                          "clients": [{"name": "Ravi Kumar", "qty": 20.0}, {"name": "Sita Rao", "qty": 10.0}]}],
            "totals": {"present_value": 171234.56}}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "mongodb_url", os.environ.get("PI_TEST_MONGO_URL", ""))
    monkeypatch.setattr(settings, "mongodb_db", "pitest_" + uuid.uuid4().hex[:10])
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "admin_password", "adminpass")
    monkeypatch.setattr(settings, "auth_secret", "test-secret")
    monkeypatch.setattr(settings, "gemini_api_key", "k")
    monkeypatch.setattr(settings, "ai_daily_tokens_manager", 1000)
    from app.main import app
    with TestClient(app) as c:
        ah = {"Authorization": "Bearer " + c.post("/api/auth/login", json={"role": "admin", "password": "adminpass"}).json()["data"]["token"]}
        mid = c.post("/api/admin/managers", json={"name": "Mo", "email": "mo@t.co"}, headers=ah).json()["data"]["id"]
        other = c.post("/api/admin/managers", json={"name": "Ot", "email": "ot@t.co"}, headers=ah).json()["data"]["id"]
        for n, code in (("Ravi Kumar", "RK01"), ("Sita Rao", "SR02")):
            c.post("/api/clients", json={"name": n, "client_code": code, "portfolio_manager_id": mid}, headers=ah)

        async def fake_metrics(m, _=None):
            rows = [{"id": cl["id"], "name": cl["name"], "status": "ACTIVE", "trade_count": 3, "peak_capital": 80000.0,
                     "invested": 75000.0, "market_value": 85617.28, "unrealized_pnl": 10617.28, "realized_pnl": 0.0}
                    for cl in await __import__("app.store", fromlist=["x"]).get_store().list_clients(m)]
            return {"data": {**METRICS, "by_client": rows}}

        async def fake_holdings(m, client_ids=None, _=None):
            return {"data": HOLDINGS}

        monkeypatch.setattr(C, "manager_metrics", fake_metrics)
        monkeypatch.setattr(C, "manager_holdings", fake_holdings)
        yield c, ah, mid, other


def _script(monkeypatch, steps, tokens=100):
    """Fake Gemini: each step is a functionCall name (str) or a final text (tuple)."""
    seen = []

    async def fake_post(payload):
        seen.append(payload)
        s = steps[min(len(seen) - 1, len(steps) - 1)]
        part = {"text": s[0]} if isinstance(s, tuple) else {"functionCall": {"name": s, "args": {}}}
        return {"candidates": [{"content": {"parts": [part]}}], "usageMetadata": {"totalTokenCount": tokens}}

    monkeypatch.setattr(gemini, "_post", fake_post)
    return seen


def _ask(c, h, mid, q):
    return c.post(f"/api/managers/{mid}/ai/chat", json={"messages": [{"role": "user", "text": q}]}, headers=h)


def test_figures_match_endpoints_and_names_never_sent(env, monkeypatch):
    c, ah, mid, _ = env
    seen = _script(monkeypatch, ["book_summary", "holdings", ("Client 1 holds 20 TCS; book value 171234.56.",)])
    r = _ask(c, ah, mid, "How much TCS does Ravi Kumar hold?")
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["looked_up"] == ["book_summary", "holdings"]
    # Alias in the answer is mapped back to the real name for the manager.
    assert d["text"].startswith("Ravi Kumar holds 20 TCS")
    sent = str(seen)
    for secret in ("Ravi", "Sita", "RK01", "SR02", "mo@t.co"):
        assert secret not in sent
    # contents is one growing list: [question, call, result, call, result]
    summ = seen[-1]["contents"][2]["parts"][0]["functionResponse"]["response"]["result"]
    assert summ["totals"]["market_value"] == 171234.56 and summ["totals"]["clients"] == 2   # unchanged
    hold = seen[-1]["contents"][4]["parts"][0]["functionResponse"]["response"]["result"]
    row = hold["holdings"][0]
    assert (row["qty"], row["market_value"], row["holding_pct"]) == (30.0, 120000.0, 70.08)
    assert row["held_by"] == [{"client": "Client 1", "qty": 20.0}, {"client": "Client 2", "qty": 10.0}]
    assert seen[0]["generationConfig"]["maxOutputTokens"] == 2048
    assert "ONLY from the tool results" in seen[0]["systemInstruction"]["parts"][0]["text"]


def test_clients_tool_counts(env, monkeypatch):
    c, ah, mid, _ = env
    seen = _script(monkeypatch, ["clients", ("You have 2 clients.",)])
    assert _ask(c, ah, mid, "how many clients?").status_code == 200
    res = seen[1]["contents"][-1]["parts"][0]["functionResponse"]["response"]["result"]
    assert res["count"] == 2 and [x["client"] for x in res["clients"]] == ["Client 1", "Client 2"]


def test_manager_scope_enforced(env, monkeypatch):
    c, ah, mid, other = env
    _script(monkeypatch, [("x",)])
    tok = c.post("/api/auth/login", json={"role": "manager", "manager_id": other}).json().get("data", {}).get("token")
    if tok:  # managers that can password-login: must not reach another manager's book
        assert _ask(c, {"Authorization": f"Bearer {tok}"}, mid, "clients?").status_code == 403
    assert _ask(c, {}, mid, "clients?").status_code == 401


def test_daily_token_budget(env, monkeypatch):
    c, ah, mid, other = env
    _script(monkeypatch, [("ok",)], tokens=600)
    r1 = _ask(c, ah, mid, "q1")
    assert r1.status_code == 200 and r1.json()["data"]["usage"] == {"used": 600, "limit": 1000}
    assert _ask(c, ah, mid, "q2").status_code == 200          # 600 < 1000: allowed, now 1200
    r3 = _ask(c, ah, mid, "q3")
    assert r3.status_code == 429 and "midnight IST" in r3.text
    assert c.get(f"/api/managers/{mid}/ai/usage", headers=ah).json()["data"]["used"] == 1200
    assert _ask(c, ah, other, "q").status_code == 200          # budgets are per book


def test_disabled_without_key(env, monkeypatch):
    c, ah, mid, _ = env
    monkeypatch.setattr(settings, "gemini_api_key", "")
    assert _ask(c, ah, mid, "q").status_code == 503


def test_closed_trades_sort_finds_old_big_loss(env, monkeypatch):
    c, ah, mid, _ = env
    rows = [{"client_id": "x", "symbol": f"S{i}", "pnl": 10.0, "sell_date": f"2026-09-{i % 28 + 1:02d}"} for i in range(60)]
    rows.append({"client_id": "x", "symbol": "OLDLOSS", "pnl": -999.0, "sell_date": "2024-01-01"})

    async def fake_log(m, _=None):
        return {"data": rows}

    monkeypatch.setattr(C, "manager_trade_log", fake_log)
    seen = []

    async def fake_post(payload):
        seen.append(payload)
        part = ({"functionCall": {"name": "closed_trades", "args": {"sort": "biggest_loss"}}} if len(seen) == 1
                else {"text": "done"})
        return {"candidates": [{"content": {"parts": [part]}}], "usageMetadata": {"totalTokenCount": 1}}

    monkeypatch.setattr(gemini, "_post", fake_post)
    assert _ask(c, ah, mid, "biggest losses?").status_code == 200
    res = seen[-1]["contents"][2]["parts"][0]["functionResponse"]["response"]["result"]
    assert res["trades"][0]["symbol"] == "OLDLOSS" and (res["count"], res["losers"], res["winners"]) == (61, 1, 60)


def test_holdings_sort_and_held_by_all(env, monkeypatch):
    c, ah, mid, _ = env

    async def fake_h(m, *_):
        mk = lambda s, pnl, pct, names: {"symbol": s, "pnl": pnl, "pnl_pct": pct, "present_value": 100,
                                         "clients": [{"name": n, "qty": 1} for n in names]}
        return {"data": {"holdings": [mk("BIG", 10, 1, ["Ravi Kumar", "Sita Rao"]),
                                      mk("LOSER", -500, -5, ["Ravi Kumar"]),
                                      mk("PCTLOSER", -50, -40, ["Ravi Kumar", "Sita Rao"])], "totals": {}}}

    monkeypatch.setattr(C, "manager_holdings", fake_h)
    for args, first, n in (({"sort": "biggest_loss"}, "LOSER", 3), ({"sort": "worst_pct"}, "PCTLOSER", 3),
                           ({"sort": "biggest_loss", "held_by_all": True}, "PCTLOSER", 2)):
        seen = []

        async def fake_post(payload, args=args):
            seen.append(payload)
            part = ({"functionCall": {"name": "holdings", "args": args}} if len(seen) == 1 else {"text": "ok"})
            return {"candidates": [{"content": {"parts": [part]}}], "usageMetadata": {"totalTokenCount": 1}}

        monkeypatch.setattr(gemini, "_post", fake_post)
        assert _ask(c, ah, mid, "q").status_code == 200
        res = seen[-1]["contents"][2]["parts"][0]["functionResponse"]["response"]["result"]
        assert res["holdings"][0]["symbol"] == first and res["stocks_held"] == n and res["clients_in_book"] == 2
        assert "Ravi" not in json.dumps(res)


def test_first_and_last_names_are_aliased(env, monkeypatch):
    c, ah, mid, _ = env
    seen = []

    async def fake_post(payload):
        seen.append(payload)
        return {"candidates": [{"content": {"parts": [{"text": "Client 2 is fine"}]}}],
                "usageMetadata": {"totalTokenCount": 1}}

    monkeypatch.setattr(gemini, "_post", fake_post)
    r = _ask(c, ah, mid, "compare ravi's book with Sita and RAO")
    sent = json.dumps(seen[0]["contents"])
    for name in ("Ravi", "ravi", "Sita", "RAO", "Kumar"):
        assert name not in sent
    assert "Client 1's" in sent and r.json()["data"]["text"] == "Sita Rao is fine"
