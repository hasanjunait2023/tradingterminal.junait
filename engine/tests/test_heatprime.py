"""Heatmap depth-history preload: recorded crypto book primes a fresh stream,
labelled recorded; stale/wrong/proxy sessions never prime; caps hold."""
import logging
from types import SimpleNamespace

from tt_engine.orderflow import heatprime
from tt_engine.orderflow.core import Book, HeatmapHistory
from tt_engine.orderflow.heatprime import merge_prime, prime_cols
from tt_engine.orderflow.recorder import (
    DELTA, SNAP, SessionReader, SessionWriter, pack_levels, session_path)
from tt_engine.orderflow.service import Stream

T0 = 1_700_000_000_000


def _session(root, sid, source="binance-futures", symbol="BTCUSDT", start=T0, n=10):
    w = SessionWriter(session_path(root, sid), {"source": source, "symbol": symbol, "kind": "live"})
    book = [(start, SNAP, pack_levels([(99.0, 5.0), (98.0, 4.0)], [(101.0, 3.0), (102.0, 2.0)]))]
    for i in range(1, n):
        book.append((start + i * 500, DELTA, pack_levels([(99.0, 5.0 + i)], [])))
    w.write([], book, [])
    w.close()
    return start + (n - 1) * 500  # last book record time


def test_prime_from_recorded_session(tmp_path):
    end = _session(tmp_path, "BINANCE-FUTURES_BTCUSDT_T")
    cols, info = prime_cols(tmp_path, "binance-futures", "BTCUSDT", step=1.0, rows=5,
                            every_ms=500, before_ms=end + 500, max_cols=1200)
    assert info["kind"] == "recorded" and info["session"] == "BINANCE-FUTURES_BTCUSDT_T"
    assert info["cols"] == len(cols) >= 10
    assert [c[0] for c in cols] == sorted(c[0] for c in cols)
    assert all(c[0] < end + 500 for c in cols)
    assert info["from_ms"] == cols[0][0] and info["to_ms"] == cols[-1][0]
    # delta applied: the 99 bid grew from 5 to 5+9 in the last column's band
    assert max(cols[-1][3]) >= 14.0


def test_prime_rejects_stale_wrong_and_proxy(tmp_path):
    end = _session(tmp_path, "BINANCE-FUTURES_BTCUSDT_T")
    # session ended long before the prime window: no stale depth painted as recent
    cols, info = prime_cols(tmp_path, "binance-futures", "BTCUSDT", 1.0, 5, 500,
                            before_ms=end + 3_600_000, max_cols=1200)
    assert cols == [] and info is None
    # wrong symbol / wrong venue
    assert prime_cols(tmp_path, "binance-futures", "ETHUSDT", 1.0, 5, 500, end + 500, 1200)[1] is None
    assert prime_cols(tmp_path, "bybit-linear", "BTCUSDT", 1.0, 5, 500, end + 500, 1200)[1] is None
    # proxy/sim/replay books are never primed by this path
    _session(tmp_path, "RITHMIC_GC_T", source="rithmic", symbol="GC")
    assert prime_cols(tmp_path, "rithmic", "GC", 0.1, 5, 500, end + 500, 1200)[1] is None
    assert prime_cols(tmp_path, "sim", "BTCUSDT", 1.0, 5, 500, end + 500, 1200)[1] is None


def test_prime_bounded_by_max_cols(tmp_path):
    end = _session(tmp_path, "BINANCE-FUTURES_BTCUSDT_T", n=40)
    cols, info = prime_cols(tmp_path, "binance-futures", "BTCUSDT", 1.0, 5, 500,
                            before_ms=end + 500, max_cols=8)
    assert len(cols) == 8 and info["cols"] == 8
    assert cols[-1][0] == end  # newest kept, oldest dropped


def test_merge_prime_live_wins_and_cap_holds():
    heat = HeatmapHistory(every_ms=500, max_cols=6, rows=2)
    book = Book()
    book.reset([(99.0, 1.0)], [(101.0, 1.0)])
    for t in (10_000, 10_500):  # two live columns
        heat.sample(t, book, 1.0)
    primed = [(t, 97.0, 1.0, [0.0] * 5, [100.0, 1.0, 1.0])
              for t in range(7_000, 11_000, 500)]  # overlaps the live columns
    added = merge_prime(heat, primed)
    times = [c[0] for c in heat.cols]
    assert times == sorted(times) and len(times) == 6  # cap holds
    assert times[-2:] == [10_000, 10_500]              # live columns kept, no dupes
    assert added == 4 and all(t < 10_000 for t in times[:-2])
    # re-merging the same prime adds nothing (panel reopen)
    assert merge_prime(heat, primed) == 0
    assert [c[0] for c in heat.cols] == times


def test_prime_truncation_keeps_newest_and_reaches_live_edge(tmp_path, monkeypatch, caplog):
    # Busy window: far more book records than the cap. The cap binds in SQL and
    # keeps the NEWEST records, so primed columns still reach before_ms instead
    # of stopping at the earliest slice; the dropped span is a visible gap.
    monkeypatch.setattr(heatprime, "PRIME_MAX_RECORDS", 10)
    end = _session(tmp_path, "BINANCE-FUTURES_BTCUSDT_T", n=100)
    with caplog.at_level(logging.INFO, logger="tt_engine.orderflow.heatprime"):
        cols, info = prime_cols(tmp_path, "binance-futures", "BTCUSDT", step=1.0, rows=5,
                                every_ms=500, before_ms=end + 500, max_cols=1200)
    assert info["kind"] == "recorded"  # labelling unchanged by truncation
    assert cols[-1][0] == end and info["to_ms"] == end  # reaches the live edge
    assert cols[0][0] > T0 + 80 * 500  # earliest records dropped, not the newest
    assert len(cols) <= 10
    # anchored on the true book: the 99 bid still carries every delta (5 + 99)
    assert max(cols[-1][3]) >= 104.0
    assert "keeping newest" in caplog.text


def test_book_records_limit_applied_at_source(tmp_path):
    end = _session(tmp_path, "BINANCE-FUTURES_BTCUSDT_T", n=20)
    r = SessionReader(session_path(tmp_path, "BINANCE-FUTURES_BTCUSDT_T"))
    try:
        newest = r.book_records(T0, end + 1, limit=3, newest=True)
        assert [t for t, *_ in newest] == [end - 1000, end - 500, end]  # chronological
        earliest = r.book_records(T0, end + 1, limit=3)
        assert [t for t, *_ in earliest] == [T0, T0 + 500, T0 + 1000]
        assert r.book_records(T0, end + 1, limit=0) == []
    finally:
        r.close()


def test_book_at_delta_replay_capped(tmp_path):
    end = _session(tmp_path, "BINANCE-FUTURES_BTCUSDT_T", n=50)
    r = SessionReader(session_path(tmp_path, "BINANCE-FUTURES_BTCUSDT_T"))
    try:
        # replay longer than the cap: no book rather than a truncated-delta book
        assert r.book_at(end, max_records=10) is None
        book = r.book_at(end, max_records=100)
        assert book is not None and book.bids[99.0] == 5.0 + 49
        assert r.book_at(end).bids[99.0] == 5.0 + 49  # uncapped default unchanged
    finally:
        r.close()


def test_prime_tried_marker_defaults_off_and_stays_out_of_state():
    # P3: one prime attempt per stream; the marker is internal, never labelled state
    st = Stream(key="k", source=SimpleNamespace(name="binance-futures", symbol="BTCUSDT"),
                bar_ms=60_000, step=1.0)
    assert st.heat_preload_tried is False and st.heat_preload is None
    assert "heat_preload" not in st.state() and "heat_preload_tried" not in st.state()
