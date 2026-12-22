"""Every headline number recomputed by hand on small books (R1, R4, R6, R7, R8, R9).

Each case is one that used to show a wrong number: a split, a stock with no live price,
F&O rows, and a stock closed in several pieces.
"""
import random
from datetime import date, timedelta

import pytest

from app.services import analytics
from app.services.engine import compute_positions, compute_round_trips, split_intraday

TODAY = date.today()


def day(ago: int) -> str:
    return (TODAY - timedelta(days=ago)).isoformat()


def tr(sym, ttype, qty, price, ago, **kw):
    return {"symbol": sym, "trade_type": ttype, "quantity": float(qty), "price": float(price),
            "trade_date": day(ago), "isin": "", "charges": 0.0, "segment": "EQ", "exchange": "NSE",
            "trade_value": qty * price, "fingerprint": f"{sym}{ttype}{ago}{qty}", **kw}


def split(sym, mult, ago, kind="SPLIT"):
    return {"symbol": sym, "isin": "", "type": kind, "ex_date": day(ago), "qty_multiplier": mult}


@pytest.fixture
def prices(monkeypatch):
    table: dict[str, float] = {}
    monkeypatch.setattr(analytics, "get_quotes",
                        lambda syms, *_a, **_k: {s: {"price": table[s]} for s in syms if s in table})
    monkeypatch.setattr(analytics, "classify", lambda s: {"sector": "S", "asset_class": "Equity", "cap": "Large"})
    return table


def test_round_trip_across_a_split():
    trades = [tr("A", "buy", 100, 1000, 500), tr("A", "sell", 1000, 110, 100)]
    actions = [split("A", 10, 300)]
    rows = compute_round_trips(trades, actions)
    assert sum(r["pnl"] for r in rows) == pytest.approx(10_000)
    assert sum(r["quantity"] for r in rows) == 1000
    assert rows[0]["buy_price"] == 100          # shown in the terms the shares were sold in


def test_xirr_after_a_split(prices):
    prices["A"] = 110.0
    trades = [tr("A", "buy", 100, 1000, 365)]
    assert analytics.portfolio_xirr(trades, actions=[split("A", 10, 200)]) == pytest.approx(0.10, abs=1e-4)


def test_xirr_leaves_out_a_stock_without_a_price(prices):
    """Its cost must go too: money in with no value out read as a total loss (R6)."""
    prices["A"] = 110.0
    trades = [tr("A", "buy", 100, 100, 365), tr("GONE", "buy", 100, 100, 365)]
    assert analytics.portfolio_xirr(trades) == pytest.approx(0.10, abs=1e-4)


def test_xirr_ignores_shares_sold_without_a_buy(prices):
    prices["A"] = 110.0
    trades = [tr("A", "buy", 100, 100, 365), tr("IPO", "sell", 50, 500, 30)]
    assert analytics.portfolio_xirr(trades) == pytest.approx(0.10, abs=1e-4)


def test_allocation_and_concentration_after_a_split(prices):
    prices.update(A=100.0, B=1000.0)
    trades = [tr("A", "buy", 10, 1000, 400), tr("B", "buy", 10, 1000, 400)]
    acts = [split("A", 10, 200)]
    assert {r["key"]: r["pct"] for r in analytics.allocation(trades, "stock", actions=acts)} == {"A": 50.0, "B": 50.0}
    assert analytics.concentration(trades, actions=acts)["largest_stock"]["pct"] == 50.0


def test_invested_allocation_ignores_shares_never_bought(prices):
    prices["A"] = 100.0
    trades = [tr("A", "buy", 10, 100, 400),
              tr("B", "sell", 50, 100, 390), tr("B", "buy", 10, 100, 380), tr("B", "sell", 10, 110, 370)]
    assert {r["key"]: r["value"] for r in analytics.allocation(trades, "stock", "invested")} == {"A": 1000.0, "B": 1000.0}


def test_stock_contribution_adds_up_every_piece(prices):
    trades = [tr("A", "buy", 100, 100, 400), tr("A", "sell", 50, 120, 300), tr("A", "sell", 50, 90, 200),
              tr("B", "buy", 10, 100, 400), tr("B", "sell", 10, 150, 100)]
    out = analytics.calculate_stock_contribution(trades)
    assert out["A"]["pnl"] == 500 and out["B"]["pnl"] == 500          # was the last piece only: -500
    assert out["A"]["contribution_pct"] == 50.0


def test_fno_rows_never_become_shares():
    trades = [tr("A", "buy", 10, 100, 40),
              tr("NIFTY26DECFUT", "buy", 75, 24000, 40, segment="FO"),
              tr("NIFTY26DECFUT", "sell", 75, 24100, 40, segment="FO")]
    delivery, intraday = split_intraday(trades)
    assert [t["symbol"] for t in delivery] == ["A"] and intraday == []


def test_unknown_segment_is_kept_as_shares():
    delivery, _ = split_intraday([tr("A", "buy", 10, 100, 40, segment=""), tr("B", "buy", 10, 100, 40, segment="T2T")])
    assert len(delivery) == 2


def test_intraday_leftover_keeps_the_charges_and_value_of_its_day():
    rows = [tr("A", "buy", 60, 100, 40, charges=6.0), tr("A", "buy", 40, 100, 40, charges=4.0),
            tr("A", "sell", 50, 110, 40, charges=5.0)]
    delivery, intraday = split_intraday(rows)
    assert delivery[0]["quantity"] == 50 and delivery[0]["charges"] == pytest.approx(5.0)
    assert delivery[0]["trade_value"] == pytest.approx(5000)
    assert intraday[0]["pnl"] == pytest.approx(50 * 10 - 5.0 - 5.0)


@pytest.mark.parametrize("seed", range(25))
def test_closed_trades_always_add_up_to_realised_profit(seed):
    """Property: two separate paths (positions, round trips) agree on any book with splits."""
    rnd = random.Random(seed)
    trades, actions = [], [split(s, rnd.choice([2, 5, 10, 1.5]), rnd.randint(50, 450), rnd.choice(["SPLIT", "BONUS"]))
                           for s in "ABC" if rnd.random() < .7]
    for ago in sorted(rnd.sample(range(1, 500), 60), reverse=True):
        trades.append(tr(rnd.choice("ABC"), rnd.choice(["buy", "buy", "sell"]), rnd.randint(1, 300),
                         rnd.randint(50, 900), ago, charges=rnd.choice([0.0, 12.5])))
    positions, realised = compute_positions(trades, actions)
    rows = compute_round_trips(trades, actions)
    assert sum(r["pnl"] for r in rows) == pytest.approx(realised, abs=0.02 * len(rows) + 0.5)
    sold = sum(p.total_sold_qty - p.unmatched_sell_qty for p in positions)
    assert sum(r["quantity"] for r in rows) == pytest.approx(sold, abs=1e-3)
