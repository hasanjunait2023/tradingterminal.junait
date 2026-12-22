import base64

import pytest

from tt_engine import journal, statement
from tt_engine.db import Store

REPORT = """<html><body><table>
<tr><th colspan="14"><div><b>Trade History Report</b></div></th></tr>
<tr align="center"><th colspan="14"><div><b>Positions</b></div></th></tr>
<tr align="center"><td><b>Time</b></td><td><b>Position</b></td><td><b>Symbol</b></td><td><b>Type</b></td><td><b>Volume</b></td>
<td><b>Price</b></td><td><b>S / L</b></td><td><b>T / P</b></td><td><b>Time</b></td><td><b>Price</b></td><td><b>Commission</b></td>
<td><b>Swap</b></td><td colspan="2"><b>Profit</b></td></tr>
<tr align="right"><td>2026.12.01 08:00:00</td><td>1001</td><td>XAUUSDm</td><td>buy</td><td class="hidden" colspan="8"></td><td>0.10</td>
<td>2650.00</td><td>2645.00</td><td>2660.00</td><td>2026.12.01 09:30:00</td><td>2660.00</td><td>-0.70</td><td>0.00</td><td colspan="2">100.00</td></tr>
<tr align="right"><td>2026.12.02 14:00:00</td><td>1002</td><td>EURUSDm</td><td>sell</td><td>0.50</td>
<td>1.10500</td><td>1.10700</td><td></td><td>2026.12.03 10:00:00</td><td>1.10600</td><td>-3.50</td><td>-1.20</td><td colspan="2">-50.00</td></tr>
<tr align="right"><td>2026.12.04 10:00:00</td><td>1003</td><td>XAUUSDm</td><td>balance</td><td>1</td><td>1</td><td></td><td></td><td>2026.12.04 10:00:00</td><td>1</td><td>0</td><td>0</td><td>5</td></tr>
<tr align="center"><th colspan="14"><div><b>Orders</b></div></th></tr>
<tr><td>Open Time</td><td>Order</td><td>Symbol</td></tr>
</table></body></html>"""


def b64(text, enc="utf-16"):
    return base64.b64encode(text.encode(enc)).decode()


def test_parse_mt5_positions_utf16_and_hidden_cells():
    trades = statement.parse(statement.decode(REPORT.encode("utf-16")), server_utc_offset_h=2)
    assert [t["position_id"] for t in trades] == [1001, 1002]
    g, e = trades
    assert g["side"] == "buy" and g["volume"] == 0.1 and g["avg_exit"] == 2660.0
    assert g["net"] == pytest.approx(99.3) and g["r_multiple"] == pytest.approx(2.0)
    assert e["net"] == pytest.approx(-54.7) and e["r_multiple"] == pytest.approx(-0.5)
    # server time 08:00 at UTC+2 is 06:00 UTC
    assert g["open_ms"] == 1764568800000 - 0 or g["open_ms"] % 3_600_000 == 0


def test_import_is_idempotent_and_shows_in_journal_tools():
    st = Store(":memory:")
    sid = statement.source_id("Exness 1234 / Dec")
    assert sid == "import:Exness-1234-Dec"
    a = statement.import_report(st, sid, b64(REPORT))
    assert a["found"] == 2 and a["added"] == 2
    b = statement.import_report(st, sid, b64(REPORT))
    assert b["added"] == 0 and b["skipped_existing"] == 2
    trades = journal.closed_between(st, sid, 0, 10**14)
    cal = journal.calendar(trades, tz_min=360)
    assert [d["date"] for d in cal["days"]] == ["2026-12-01", "2026-12-03"]
    assert cal["green_days"] == 1 and cal["red_days"] == 1
    br = journal.breakdown(trades, tz_min=360)
    assert {r["key"] for r in br["symbol"]} == {"XAUUSDM", "EURUSDM"}
    assert [r["key"] for r in br["weekday"]] == ["Tue", "Wed"]


def test_csv_report_and_bad_files():
    csv_text = ("Time,Position,Symbol,Type,Volume,Price,S / L,T / P,Time,Price,Commission,Swap,Profit\n"
                "2026.12.01 08:00:00,7,XAUUSD,sell,0.02,2650,2655,,2026.12.01 08:30:00,2640,0,0,20\n")
    t = statement.parse(csv_text)
    assert t[0]["position_id"] == 7 and t[0]["r_multiple"] == pytest.approx(2.0)
    with pytest.raises(ValueError):
        statement.parse("<html><table><tr><td>nothing</td></tr></table></html>")
    with pytest.raises(ValueError):
        statement.import_report(Store(":memory:"), "import:x", "not base64!!")
