"""Axis Securities "Trade Book Report - Equity": detected by header, series and product
stripped from the scrip, ids lose their trailing apostrophe, known charges summed (R15:
unknown stays None), non-delivery products rejected (R9), and the engine folds the charges
into cost. Synthetic, anonymised file."""
import io
import sys
from pathlib import Path

import openpyxl

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.services import engine, ingestion

HEADER = [None, "Date & Time", "Settlement Date", "Scrip", "Product", "Buy/Sell", "Trade Qty",
          "Trade Price", "Trade value", "Brokerage", "CGST", "SGST", "STT", "Stamp duty",
          "Exchange Txn Charges", "SEBI Turnover Fees", "Other charge", "Order Source",
          "Order No", "Trade No"]


def _row(ts, scrip, side, qty, price, charges=(10, 0.9, 0.9, 10, 1.5, 0.3, 0.01, 0),
         product="Cash N Carry", order="1000000000000001'", trade="20260101000000001'"):
    return [None, ts, "", f"{scrip}-{product}", product, side, qty, price, qty * price,
            *charges, "Internet", order, trade]


def _axis_xlsx(rows):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append([])
    ws.append([None, "Trade Book Report - Equity"])
    ws.append([])
    ws.append([None, "Client ID", 1234567])
    ws.append([None, "Client Name", "TEST PERSON"])
    ws.append([None, "From Date", "01-Apr-2026"])
    ws.append([None, "To Date", "25-Nov-2026"])
    ws.append([None, "Pan", "XXXXX0000X"])
    ws.append([])
    ws.append([None, "Equity - Details"])
    ws.append([])
    ws.append(HEADER)
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf


def test_axis_rows_become_trades():
    p = ingestion.parse_tradebook(_axis_xlsx([
        _row("14-AUG-26 09:34:34", "ACMEEQ", "Buy", 10, 100, trade="20260814000000001'"),
        _row("15-AUG-26 10:00:00", "ACMEEQ", "Sell", 4, 120, trade="20260815000000002'"),
        _row("16-AUG-26 11:00:00", "WIDGETBE", "Buy", 5, 50, trade="20260816000000003'"),
    ]))
    assert p.errors == []
    assert (p.file_client_id, p.file_client_name) == ("1234567", "TEST PERSON")
    assert (p.date_from, p.date_to) == ("2026-04-01", "2026-11-25")
    t = p.trades
    assert [(x["symbol"], x["series"], x["trade_type"]) for x in t] == [
        ("ACME", "EQ", "buy"), ("ACME", "EQ", "sell"), ("WIDGET", "BE", "buy")]
    first = t[0]
    assert first["trade_date"] == "2026-08-14"
    assert first["order_execution_time"] == "2026-08-14 09:34:34"
    assert first["trade_id"] == "20260814000000001"
    assert first["order_id"] == "1000000000000001"
    assert (first["exchange"], first["segment"]) == ("NSE", "EQ")
    assert first["charges"] == 23.61
    assert len({x["fingerprint"] for x in t}) == 3


def test_axis_symbol_ending_in_series_letters_keeps_its_root():
    # Only the one trailing series Axis appends is stripped: "STEELBEEQ" -> "STEELBE".
    p = ingestion.parse_tradebook(_axis_xlsx([_row("14-AUG-26 09:34:34", "STEELBEEQ", "Buy", 1, 10)]))
    assert p.trades[0]["symbol"] == "STEELBE"


def test_axis_blank_charges_are_unknown_not_zero():
    p = ingestion.parse_tradebook(_axis_xlsx([
        _row("14-AUG-26 09:34:34", "ACMEEQ", "Buy", 1, 10, charges=("",) * 8)]))
    assert p.trades[0]["charges"] is None


def test_axis_non_delivery_product_is_rejected_per_row():
    p = ingestion.parse_tradebook(_axis_xlsx([
        _row("14-AUG-26 09:34:34", "ACMEEQ", "Buy", 1, 10),
        _row("14-AUG-26 09:35:00", "ACMEEQ", "Buy", 1, 10, product="Intraday", trade="2'"),
    ]))
    assert len(p.trades) == 1
    assert len(p.errors) == 1 and "Intraday" in p.errors[0]


def test_axis_charges_fold_into_cost_and_proceeds():
    p = ingestion.parse_tradebook(_axis_xlsx([
        _row("14-AUG-26 09:34:34", "ACMEEQ", "Buy", 10, 100, charges=(10, 0, 0, 0, 0, 0, 0, 0),
             trade="1'"),
        _row("15-AUG-26 10:00:00", "ACMEEQ", "Sell", 10, 120, charges=(5, 0, 0, 0, 0, 0, 0, 0),
             trade="2'"),
    ]))
    _, realized = engine.compute_positions(p.trades)
    # bought 1000 + 10 charges, sold 1200 - 5 charges -> realised 185
    assert round(realized, 2) == 185.0
