"""Watchlist day-change data: /screener rows carry prev_close so the UI can show
live Chg/Chg% vs the previous daily close (never an invented price)."""
from tt_engine.market import screen_row


def _bars(closes):
    return [{"time": i * 86_400_000, "open": c, "high": c, "low": c, "close": c}
            for i, c in enumerate(closes)]


def test_screen_row_prev_close_and_change():
    row = screen_row("GBPUSD", _bars([1.28] * 40 + [1.27974]))
    assert row["prev_close"] == 1.28
    assert abs(row["change"] - (1.27974 - 1.28)) < 1e-12
    assert row["day_open"] == 1.27974
    assert abs(row["change_pct"] - round((1.27974 / 1.28 - 1) * 100, 3)) < 1e-9


def test_screen_row_no_data_is_honest():
    assert screen_row("XXX", _bars([1.0])) == {"symbol": "XXX", "error": "no data"}
