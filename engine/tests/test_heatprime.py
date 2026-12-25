"""Heatmap depth-history preload: recorded crypto book primes a fresh stream,
labelled recorded; stale/wrong/proxy sessions never prime; caps hold."""
from tt_engine.orderflow.core import Book, HeatmapHistory
from tt_engine.orderflow.heatprime import merge_prime, prime_cols
from tt_engine.orderflow.recorder import DELTA, SNAP, SessionWriter, pack_levels, session_path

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
