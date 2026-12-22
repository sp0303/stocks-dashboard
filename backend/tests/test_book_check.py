"""Automatic tradebook check (ADR-0012): second calculation, flags, AI review, storage, routes."""
import asyncio
import random
import time
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.services import analytics, gemini, market_data
from app.services import book_check as bc
from app.services import corporate_actions as ca
from app.services import ingestion
from app.services.engine import split_intraday

TODAY = date.today()
PRICES = {"AAA": 150.0, "BBB": 40.0, "SPL": 12.0, "CCC": 77.0, "DDD": 9.0}
_i = 0


def ago(n):
    return (TODAY - timedelta(days=n)).isoformat()


def T(sym, side, qty, price, day, **kw):
    global _i
    _i += 1
    return {"symbol": sym, "trade_type": side, "quantity": qty, "price": price, "trade_date": day,
            "exchange": "NSE", "segment": "EQ", "series": "EQ", "isin": "", "charges": 0.0,
            "trade_value": round(qty * price, 4), "order_execution_time": f"{day}T10:{_i // 60 % 60:02d}:{_i % 60:02d}",
            "fingerprint": f"f{_i}", "client_id": "c", "trade_id": f"TID{_i}", "order_id": f"OID{_i}", **kw}


SPLIT = {"key": "s", "symbol": "SPL", "isin": "", "type": "SPLIT", "qty_multiplier": 10, "ex_date": ago(300)}


@pytest.fixture(autouse=True)
def prices(monkeypatch):
    monkeypatch.setattr(analytics, "get_quotes",
                        lambda syms, *a, **k: {s: {"price": PRICES[s]} for s in syms if s in PRICES})
    monkeypatch.setattr(analytics, "classify", lambda s: {"sector": "S", "asset_class": "Equity", "cap": "Large"})
    monkeypatch.setattr(settings, "gemini_api_key", "")


def shown(raw, actions, dividends=None):
    delivery, intraday = split_intraday(raw)
    s = analytics.portfolio_summary(delivery, actions)
    h = analytics.build_holdings(delivery, True, actions)
    s.update({k: h["totals"][k] for k in ("invested_value", "market_value", "realized_pnl", "unrealized_pnl",
                                          "total_pnl", "open_positions")})
    s["intraday_realized_pnl"] = sum(r["pnl"] for r in intraday)
    s["xirr"] = analytics.portfolio_xirr(delivery, dividends or [], actions=actions)
    return s, h["holdings"]


def codes(groups, sym, side=None):
    return {f["code"] for g in groups if g["symbol"] == sym and side in (None, g["side"]) for f in g["flags"]}


# ── second calculation ────────────────────────────────────────────────────────

def test_second_calculation_golden():
    raw = [T("SPL", "buy", 10, 100, ago(800), charges=10), T("SPL", "sell", 50, 12, ago(100)),
           T("AAA", "buy", 10, 100, ago(700)), T("AAA", "sell", 15, 120, ago(200)),
           T("BBB", "buy", 5, 10, ago(50)), T("BBB", "sell", 5, 12, ago(50), charges=1),
           T("NOPRICE", "buy", 1, 500, ago(400))]
    r = bc.recalculate(raw, [SPLIT], PRICES)
    # SPL: 100 shares cost 1010; 50 sold for 600 -> +95. AAA: 10 of 15 matched -> +200.
    assert r["realized_pnl"] == pytest.approx(295)
    assert r["invested_value"] == pytest.approx(505) and r["market_value"] == pytest.approx(600)
    assert r["unpriced_invested"] == pytest.approx(500)
    assert r["unmatched_sell_value"] == pytest.approx(600) and r["no_buy"] == {"AAA": 5}
    assert r["intraday_realized_pnl"] == pytest.approx(9)
    assert r["peak_capital"] == pytest.approx(1010 + 1000 + 500)


def test_xirr_golden_and_under_a_year():
    r = bc.recalculate([T("AAA", "buy", 10, 100, ago(730))], [], {"AAA": 121.0})
    assert r["xirr"] == pytest.approx(0.10, abs=1e-4)
    assert bc.recalculate([T("AAA", "buy", 10, 100, ago(200))], [], {"AAA": 121.0})["xirr"] is None


@pytest.mark.parametrize("seed", range(40))
def test_second_calculation_agrees_with_the_dashboard(seed):
    rng = random.Random(seed)
    raw = [T(rng.choice(["AAA", "BBB", "SPL", "CCC", "DDD", "NOPRICE"]), rng.choice(["buy", "buy", "sell"]),
             rng.randint(1, 60), round(rng.uniform(5, 200), 2), ago(rng.randint(1, 900)),
             charges=round(rng.uniform(0, 20), 2)) for _ in range(rng.randint(3, 90))]
    divs = [{"symbol": "AAA", "ex_date": ago(90), "amount_per_share": 2, "quantity": 10}]
    s, holdings = shown(raw, [SPLIT], divs)
    figures = bc.compare(s, bc.recalculate(raw, [SPLIT], PRICES, divs), holdings)
    assert [f for f in figures if not f["ok"]] == []


def test_a_wrong_figure_is_caught():
    raw = [T("AAA", "buy", 10, 100, ago(800)), T("AAA", "sell", 4, 130, ago(100))]
    s, holdings = shown(raw, [])
    again = bc.recalculate(raw, [], PRICES)
    for key, bad in (("xirr", s["xirr"] + 0.05), ("realized_pnl", s["realized_pnl"] + 50), ("peak_capital", 0)):
        wrong = [f["key"] for f in bc.compare({**s, key: bad}, again, holdings) if not f["ok"]]
        assert wrong == [key]


# ── flags ─────────────────────────────────────────────────────────────────────

def test_flags():
    raw = [
        T("AAA", "buy", 10, 100, ago(50)), T("AAA", "sell", 10, 101, ago(50)),          # intraday
        T("BBB", "sell", 5, 40, ago(40)),                                               # listed after start: IPO
        T("CCC", "sell", 5, 70, ago(40)),                                               # old stock, no buy
        T("SPL", "buy", 10, 100, ago(400)), T("SPL", "sell", 100, 11, ago(30)),         # split applied
        T("DDD", "buy", 10, 9, ago(20), upload_id="u1"), T("DDD", "buy", 10, 9, ago(20), upload_id="u2"),
        T("NIFTY26JANFUT", "buy", 50, 25000, ago(10), segment="FO"),
        T("ODD", "buy", 1, 60, ago(9)), T("JUMP", "buy", 1, 500, ago(9)),
        T("DDD", "buy", 1, 9, ago(5), source="manual"),
    ]
    g = bc.flag_trades(raw, [SPLIT], listed={"BBB": ago(100), "CCC": "2001-01-01"}, unpriced={"ODD"},
                       closes={"ODD": {ago(9): 100}, "JUMP": {ago(9): 100}, "SPL": {ago(400): 10.0, ago(30): 11.0}})
    assert codes(g, "AAA") == {"intraday"}
    assert codes(g, "BBB") == {"no_buy", "ipo"}
    assert codes(g, "CCC") == {"no_buy"}
    assert codes(g, "SPL", "buy") == {"split_bonus"} and codes(g, "SPL", "sell") == set()
    assert codes(g, "DDD") == {"duplicate", "manual"}
    assert codes(g, "NIFTY26JANFUT") == {"fno"}
    assert codes(g, "ODD") == {"odd_price", "no_price"}
    assert codes(g, "JUMP") == {"missing_split"}


def test_fills_of_one_order_are_not_duplicates():
    raw = [T("AAA", "buy", 5, 100, ago(50), upload_id="u") for _ in range(4)]
    g = bc.flag_trades(raw, [])
    assert len(g) == 1 and g[0]["fills"] == 4 and g[0]["flags"] == []


# ── AI review ─────────────────────────────────────────────────────────────────

def _groups():
    return bc.flag_trades([T("AAA", "buy", 10, 100, ago(500)), T("AAA", "buy", 10, 1000, ago(400))], [])


def test_ai_gets_every_row_and_nothing_that_identifies(monkeypatch):
    raw = [T(f"S{i}", "buy", 1, 10 + i, ago(100)) for i in range(bc.BATCH + 20)]
    groups, sent = bc.flag_trades(raw, []), []

    async def fake(system, user, schema):
        sent.append(user)
        return {"issues": [], "summary": "All rows look right."}, 100
    monkeypatch.setattr(settings, "gemini_api_key", "x")
    monkeypatch.setattr(gemini, "generate_json", fake)
    out = asyncio.run(bc.ai_review(groups, [], 0))
    assert out["status"] == "done" and out["rows_read"] == len(groups) and len(sent) == 2
    text = "".join(sent)
    assert all(f",S{i}," in text for i in range(len(raw)))
    assert "TID" not in text and "OID" not in text and "client" not in text.lower()


def test_ai_remarks_are_checked():
    g = _groups()
    said = bc.apply_ai(g, {"issues": [
        {"row": 1, "code": "missing_split", "reason": "Price jumps from 100 to 1000 for the same stock."},
        {"row": 0, "code": "odd_price", "reason": "The true price was 4321."},            # invented number
        {"row": 0, "code": "other", "reason": "You should sell this stock."},             # advice
        {"row": 99, "code": "other", "reason": "No such row."},
        {"row": 0, "code": "intraday", "reason": "Not a code the model may set."},
        "junk"], "summary": "Return is really 987 percent."}, "row 100 1000")
    assert said is None
    assert g[0]["flags"] == []
    assert g[1]["flags"] == [{"code": "missing_split", "by": "ai",
                              "reason": "Price jumps from 100 to 1000 for the same stock."}]


@pytest.mark.parametrize("err,status", [(RuntimeError("ai_error"), "failed")])
def test_ai_failure_keeps_the_rest(monkeypatch, err, status):
    async def boom(*a):
        raise err
    monkeypatch.setattr(settings, "gemini_api_key", "x")
    monkeypatch.setattr(gemini, "generate_json", boom)
    assert asyncio.run(bc.ai_review(_groups(), [], 0))["status"] == status


def test_ai_budget_and_no_key(monkeypatch):
    assert asyncio.run(bc.ai_review(_groups(), [], 0))["status"] == "off"
    monkeypatch.setattr(settings, "gemini_api_key", "x")
    assert asyncio.run(bc.ai_review(_groups(), [], settings.ai_daily_tokens_check))["status"] == "limit"


# ── storage, routes, whole run ────────────────────────────────────────────────

@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "mongodb_url", "")
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "admin_password", "adminpass")
    monkeypatch.setattr(settings, "auth_secret", "test-secret")
    monkeypatch.setattr(settings, "book_check_auto", True)
    monkeypatch.setattr(ca, "fetch_for_symbols", lambda *a, **k: [dict(SPLIT)])
    monkeypatch.setattr(bc, "listing_dates", dict)
    monkeypatch.setattr(bc, "_actions_fetched", {})
    monkeypatch.setattr(market_data, "get_history", lambda *a, **k: {"points": []})
    batch = {"v": []}
    monkeypatch.setattr(ingestion, "parse_tradebook", lambda *_a, **_k: ingestion.ParsedTradebook(
        client_id="AB1234", date_from=ago(900), date_to=ago(1),
        trades=[dict(t) for t in batch["v"]], errors=[], file_client_id="AB1234"))
    from app.main import app
    with TestClient(app) as c:
        c.headers["Authorization"] = "Bearer " + c.post(
            "/api/auth/login", json={"role": "admin", "password": "adminpass"}).json()["data"]["token"]
        mid = c.post("/api/admin/managers", json={"name": "M", "email": "m@x.io"}).json()["data"]["id"]
        cid = c.post("/api/clients", json={"name": "C", "portfolio_manager_id": mid,
                                           "client_code": "AB1234"}).json()["data"]["id"]
        yield c, mid, cid, batch


def _wait(c, cid):
    for _ in range(100):
        d = c.get(f"/api/clients/{cid}/ai/check").json()["data"]
        if d["current"] and not d["running"]:
            return d
        time.sleep(0.05)
    raise AssertionError(d)


def _up(c, cid, body):
    r = c.post(f"/api/clients/{cid}/tradebooks", files={"file": ("tb.xlsx", body, "application/octet-stream")})
    assert r.status_code == 200, r.text
    return r.json()["data"]["upload"]["id"]


def test_upload_is_checked_by_itself(api, monkeypatch):
    c, mid, cid, batch = api
    monkeypatch.setattr(settings, "gemini_api_key", "x")

    async def fake(system, user, schema):
        return {"issues": [], "summary": "The rows look right."}, 1234
    monkeypatch.setattr(gemini, "generate_json", fake)
    assert c.get(f"/api/clients/{cid}/ai/check").json()["data"]["status"] == "none"

    batch["v"] = [T("SPL", "buy", 10, 100, ago(800)), T("SPL", "sell", 50, 12, ago(100)),
                  T("AAA", "buy", 5, 100, ago(60)), T("AAA", "sell", 5, 101, ago(60))]
    _up(c, cid, b"a")
    d = _wait(c, cid)
    assert d["status"] == "done" and d["wrong_figures"] == 0 and d["to_fix"] == 0
    assert d["ai"] == {"status": "done", "rows": 4, "rows_read": 4, "summary": "The rows look right."}
    # the split was fetched by the check itself, so the sale of 50 out of 10 is matched
    assert {f["code"]: f["count"] for f in d["flags"]} == {"intraday": 2, "split_bonus": 1}
    assert all("fps" not in i for i in d["items"])
    trades = c.get(f"/api/clients/{cid}/trades").json()["data"]
    assert {t["symbol"]: [f["code"] for f in t["flags"]] for t in trades if t["trade_type"] == "buy"} == {
        "SPL": ["split_bonus"], "AAA": ["intraday"]}

    batch["v"] = [T("CCC", "sell", 5, 70, ago(40))]
    second = _up(c, cid, b"b")
    d = _wait(c, cid)
    assert d["to_fix"] == 1 and d["trade_count"] == 5
    row = c.get(f"/api/managers/{mid}/ai/checks").json()["data"][0]
    assert row["client_id"] == cid and row["to_fix"] == 1 and row["ai"] == "done"

    c.delete(f"/api/clients/{cid}/tradebooks/{second}")
    d = _wait(c, cid)
    assert d["to_fix"] == 0 and d["trade_count"] == 4


def test_looking_while_it_runs_does_not_check_twice(api, monkeypatch):
    c, mid, cid, batch = api
    monkeypatch.setattr(settings, "gemini_api_key", "x")
    calls = []

    async def slow(system, user, schema):
        calls.append(1)
        await asyncio.sleep(0.4)
        return {"issues": [], "summary": ""}, 10
    monkeypatch.setattr(gemini, "generate_json", slow)
    batch["v"] = [T("AAA", "buy", 5, 100, ago(60))]
    _up(c, cid, b"a")
    saw_running = False
    for _ in range(100):  # both screens poll while the check runs
        saw_running |= c.get(f"/api/managers/{mid}/ai/checks").json()["data"][0]["running"]
        if not c.get(f"/api/clients/{cid}/ai/check").json()["data"]["running"]:
            break
        time.sleep(0.02)
    time.sleep(0.6)
    assert _wait(c, cid)["status"] == "done"
    assert saw_running and len(calls) == 1


def test_failed_check_never_breaks_the_upload(api, monkeypatch):
    c, _mid, cid, batch = api

    async def boom(_cid):
        raise ValueError("x")
    monkeypatch.setattr(bc, "run", boom)
    batch["v"] = [T("AAA", "buy", 5, 100, ago(60))]
    _up(c, cid, b"a")
    assert _wait(c, cid)["status"] == "failed"


def test_old_books_are_checked_and_deleted_clients_leave_nothing(api):
    from app.store import get_store
    c, mid, cid, _batch = api
    c.post(f"/api/clients/{cid}/manual-trades", json={"symbol": "AAA", "trade_type": "buy", "quantity": 1,
                                                      "price": 10, "trade_date": ago(30)})
    _wait(c, cid)
    c.portal.call(get_store().delete_book_check, cid)
    assert c.portal.call(bc.check_unchecked) == 1
    assert _wait(c, cid)["status"] == "done"
    c.delete(f"/api/clients/{cid}")
    assert c.portal.call(get_store().get_book_check, cid) is None
