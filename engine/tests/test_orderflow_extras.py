"""Order-flow recorder, replay, Binance backfill, footprint analytics and multi-venue aggregation.
No live network: Binance REST is a mocked httpx transport, venues and recordings use the simulator."""
import asyncio
import json
import time

import httpx
import pytest

from tt_engine.orderflow import analytics
from tt_engine.orderflow.backfill import Backfiller, BackfillError, fetch_agg_trades
from tt_engine.orderflow.core import Bar, Book, FootprintAggregator, HeatmapHistory, Trade
from tt_engine.orderflow.recorder import (DELTA, SNAP, Recorder, SessionReader, SessionWriter, diff_levels,
                                          list_sessions, pack_levels, pack_trades, prune, session_path, unpack_levels,
                                          unpack_trades)
from tt_engine.orderflow.replay import ReplayClock, ReplaySource, resolve_session
from tt_engine.orderflow.service import OrderFlowService
from tt_engine.orderflow.sources import SimSource
from tt_engine.orderflow.venues import (MultiVenueService, OkxBookSync, grouped_at, okx_inst, parse_bybit, parse_okx,
                                        reference_mid)


def mkbar(t, rows, o=None, c=None):
    """rows: {price: (bid, ask)}"""
    b = Bar(t=t)
    ps = sorted(rows)
    b.o = o if o is not None else ps[0]
    b.c = c if c is not None else ps[-1]
    b.h, b.l = ps[-1], ps[0]
    for p, (bid, ask) in rows.items():
        b.rows[p] = [float(bid), float(ask)]
        b.volume += bid + ask
        b.delta += ask - bid
    b.trades = 10
    return b


# ----- analytics ----------------------------------------------------------------------------------
def test_stacked_buy_imbalance_zone_and_its_end():
    # ask at 101,102,103 each >= 3x bid one row below; 104 is not
    b0 = mkbar(0, {100: (10, 0), 101: (5, 40), 102: (6, 30), 103: (4, 25), 104: (20, 10)})
    zones = analytics.stacked_imbalances([b0], 1.0, ratio=3, count=3)
    assert [(z["side"], z["lo"], z["hi"], z["rows"]) for z in zones] == [("buy", 101, 104, 3)]
    assert zones[0]["ended_t"] is None
    # a later bar trading below the zone's low ends it; one that stays above keeps it
    above = mkbar(60_000, {102: (5, 5), 103: (5, 5)})
    below = mkbar(120_000, {99: (5, 5), 100: (5, 5)})
    z = analytics.stacked_imbalances([b0, above], 1.0)[0]
    assert z["ended_t"] is None
    z = analytics.stacked_imbalances([b0, above, below], 1.0)[0]
    assert z["ended_t"] == 120_000
    # count 4 needs four rows: none
    assert analytics.stacked_imbalances([b0], 1.0, count=4) == []


def test_stacked_sell_imbalance_and_ratio():
    # bid at 100,101,102 vs ask one row above
    b = mkbar(0, {100: (50, 2), 101: (40, 3), 102: (33, 10), 103: (0, 10)})
    zones = analytics.stacked_imbalances([b], 1.0, ratio=3, count=3)
    sell = [z for z in zones if z["side"] == "sell"]
    assert [(z["lo"], z["hi"], z["rows"]) for z in sell] == [(100, 103, 3)]
    # a stricter ratio breaks the stack (40 vs 10 above at 101 is only 4x)
    assert not [z for z in analytics.stacked_imbalances([b], 1.0, ratio=5, count=3) if z["side"] == "sell"]


def test_naked_pocs_bar_and_day():
    day = 86_400_000
    b0 = mkbar(0, {100: (5, 5), 101: (50, 50), 102: (5, 5)})            # POC 101
    b1 = mkbar(60_000, {103: (5, 5), 104: (40, 40), 105: (5, 5)})       # POC 104, never revisited
    b2 = mkbar(120_000, {100: (1, 1), 101: (30, 30), 102: (1, 1)})      # touches 101 -> b0's POC is not naked
    b3 = mkbar(180_000, {98: (1, 1), 99: (9, 9)})                       # forming bar: skipped
    got = analytics.naked_pocs([b0, b1, b2, b3], 1.0, "bar")
    assert [(p["t"], p["price"]) for p in got] == [(120_000, 101), (60_000, 104)]  # newest first; b0's was touched
    # day scope: day 1's POC is 101 (100 traded there); day 2 never trades there
    d1 = [b0, b1]
    d2 = [mkbar(day + 60_000, {110: (5, 5), 111: (5, 5)}), mkbar(day + 120_000, {112: (1, 1)})]
    days = analytics.naked_pocs(d1 + d2, 1.0, "day")
    assert [(p["t"], p["price"]) for p in days] == [(0, 101)]
    d2b = [mkbar(day + 60_000, {100: (5, 5), 101: (1, 1)})]  # day 2 trades back through 101
    assert all(p["t"] != 0 for p in analytics.naked_pocs(d1 + d2b + [mkbar(2 * day, {104: (1, 1)})], 1.0, "day"))


def test_unfinished_auction():
    b0 = mkbar(0, {100: (3, 0), 101: (5, 5), 102: (2, 4)})  # high 102 traded both sides: unfinished
    b1 = mkbar(60_000, {100: (1, 1)})
    got = analytics.unfinished_auctions([b0, b1], 1.0)
    assert {(u["edge"], u["price"]) for u in got} == {("high", 102)}
    b2 = mkbar(120_000, {102: (1, 1), 103: (0, 1)})  # trades above b0's high: finished (and its own low is revisited)
    assert analytics.unfinished_auctions([b0, b2, b1], 1.0) == []


def test_liquidity_walls_need_size_and_persistence():
    book = Book()
    bids = [(100 - i, 1.0) for i in range(1, 30)]
    asks = [(100 + i, 1.0) for i in range(0, 30)]
    bids[4] = (95, 20.0)    # bid wall
    asks[7] = (107, 15.0)   # ask wall
    book.reset(bids, asks)
    walls = analytics.liquidity_walls(book, 1.0, [], mult=4.0)
    assert [(w["price"], w["side"]) for w in walls] == [(95, "bid"), (107, "ask")]
    assert walls[0]["persistent"] is False and walls[0]["ratio"] >= 4
    # with heatmap history: the bid wall stood 10 s, the ask wall only appeared in the last column
    heat = HeatmapHistory(every_ms=1000, rows=60)
    flash = Book()
    flash.reset(bids, [(p, 1.0) for p, _ in asks])
    for t in range(0, 10_000, 1000):
        heat.sample(t, flash, 1.0)
    heat.sample(10_000, book, 1.0)
    walls = analytics.liquidity_walls(book, 1.0, list(heat.cols), mult=4.0, persist_ms=5000)
    assert [(w["price"], w["side"]) for w in walls] == [(95, "bid")]
    assert walls[0]["since_ms"] == 1000 and walls[0]["persistent"]  # the first column is sampled at 1 s
    assert [w["price"] for w in analytics.liquidity_walls(book, 1.0, [], mult=4.0, min_size=18)] == [95]


def test_absorption_hint():
    bars = [mkbar(i * 60_000, {100 + (i % 3): (5, 5), 101 + (i % 3): (5, 5), 102 + (i % 3): (5, 5), 103 + (i % 3): (5, 5)})
            for i in range(20)]  # volume 40, range 4 rows
    # heavy selling (delta -60 of 120) in one row range of 2, closing in the upper half: buyers absorbing
    hit = mkbar(20 * 60_000, {100: (80, 10), 101: (10, 20)}, o=100.4, c=101)
    hit.h, hit.l = 101, 100
    got = analytics.absorption_hints(bars + [hit], 1.0)
    assert got and got[0]["side"] == "buy" and got[0]["price"] == 100 and got[0]["label"] == "absorption hint"
    # the same volume with price moving down (close at the low) is just selling, not absorption
    move = mkbar(20 * 60_000, {100: (80, 10), 101: (10, 20)}, o=101, c=100)
    move.h, move.l = 101, 100
    assert analytics.absorption_hints(bars + [move], 1.0) == []


def test_compute_bundle_on_aggregator():
    agg = FootprintAggregator(60_000, 1.0)
    t = 0
    for i in range(30):
        for k in range(20):
            agg.add(Trade(t, 100 + (k % 5), 1.0 + (k % 3), k % 2 == 0))
            t += 3000
    res = analytics.compute(list(agg.bars), 1.0, None, [])
    assert set(res) >= {"stacked", "naked_pocs", "unfinished", "walls", "absorption", "params"}
    with pytest.raises(ValueError):
        analytics.compute([], 0.0)


# ----- recorder -----------------------------------------------------------------------------------
def test_pack_round_trip():
    trades = [Trade(1_000 + i, 100.5 + i * 0.1, 0.25 * i + 0.001, i % 2 == 0) for i in range(500)]
    back = unpack_trades(pack_trades(trades))
    assert [(t.time_ms, t.price, t.qty, t.buy) for t in back] == [(t.time_ms, t.price, t.qty, t.buy) for t in trades]
    bids, asks = [(99.5, 1.0), (99.0, 2.5)], [(100.0, 3.0)]
    assert unpack_levels(pack_levels(bids, asks)) == (bids, asks)
    old = {1.0: 1.0, 2.0: 2.0}
    assert sorted(diff_levels(old, {1.0: 1.5, 3.0: 1.0})) == [(1.0, 1.5), (2.0, 0.0), (3.0, 1.0)]


def test_session_write_read_and_book_at(tmp_path):
    p = session_path(tmp_path, "SIM_SIMBTC_TEST")
    w = SessionWriter(p, {"source": "sim", "symbol": "SIMBTC", "kind": "live"})
    w.write([Trade(1000, 100, 1, True), Trade(1500, 101, 2, False)],
            [(1000, SNAP, pack_levels([(99, 5), (98, 4)], [(101, 3), (102, 2)])),
             (1200, DELTA, pack_levels([(99, 0), (97, 1)], [(101, 6)]))], [[1300, 100.5, 2.0, "SELL"]])
    w.write([Trade(2500, 102, 1, True)], [(3000, SNAP, pack_levels([(100, 1)], [(103, 1)]))], [])
    w.close()
    r = SessionReader(p)
    assert r.span() == (1000, 3000)
    assert [t.time_ms for t in r.trades(0, 10_000)] == [1000, 1500, 2500]
    assert [t.time_ms for t in r.trades(1500, 2500)] == [1500]
    b = r.book_at(1250)
    assert b.bids == {98: 4, 97: 1} and b.asks == {101: 6, 102: 2}
    assert r.book_at(3500).bids == {100: 1}
    assert r.book_at(500) is None
    assert r.liqs(0, 9999) == [[1300, 100.5, 2.0, "SELL"]]
    meta = r.meta()
    assert meta["trades"] == 3 and meta["status"] == "done" and meta["start_ms"] == 1000 and meta["end_ms"] == 3000
    r.close()
    assert [m["id"] for m in list_sessions(tmp_path)] == ["SIM_SIMBTC_TEST"]


def test_book_sampling_snapshots_then_deltas():
    from tt_engine.orderflow.recorder import Recording
    w = type("W", (), {"meta": {"trades": 0, "book_records": 0, "start_ms": 0, "end_ms": 0}, "max_bytes": 1})()
    rec = Recording("X", "sim", "S", w, depth=3, snap_every_ms=1000)
    rec.book.reset([(99, 1), (98, 1), (97, 1), (96, 1)], [(101, 1), (102, 1)])
    rec.book_changed = True
    rec.sample_book(10_000)
    rec.book.apply([(99, 2)], [(101, 0)])
    rec.book_changed = True
    rec.sample_book(10_250)
    rec.sample_book(10_500)  # unchanged: nothing written
    kinds = [k for _, k, _ in rec.book_buf]
    assert kinds == [SNAP, DELTA]
    bids, asks = unpack_levels(rec.book_buf[0][2])
    assert len(bids) == 3 and bids[0] == (99, 1)  # depth 3
    assert unpack_levels(rec.book_buf[1][2]) == ([(99, 2)], [(101, 0.0)])
    rec.sample_book(11_000)  # a full snapshot is due again
    assert rec.book_buf[-1][1] == SNAP


def test_recorder_with_simulator_round_trip(tmp_path):
    async def main():
        events = []
        rec = Recorder(tmp_path, lambda kind, sym: SimSource(sym, seed=4, speed=4), events.append)
        info = await rec.start("sim", "SIMBTC", depth=100)
        assert info["status"] in ("starting", "recording")
        assert (await rec.start("sim", "simbtc"))["id"] == info["id"]  # one recording per symbol
        await asyncio.sleep(2.4)
        done = await rec.stop(info["id"])
        assert done["trades"] > 20 and done["book_records"] >= 3
        with pytest.raises(ValueError):
            await rec.start("replay", "X")
        return info["id"]
    sid = asyncio.run(main())
    r = SessionReader(session_path(tmp_path, sid))
    lo, hi = r.span()
    assert lo and hi and hi > lo
    assert len(r.trades(lo, hi + 1)) > 20
    assert r.book_at(hi).bids
    assert r.meta()["status"] == "done"
    assert json.loads((tmp_path / "recorder.json").read_text())["active"] == []


def test_recorder_session_cap_stops_recording(tmp_path):
    async def main():
        rec = Recorder(tmp_path, lambda kind, sym: SimSource(sym, seed=5, speed=4), session_cap=2 * 1024 * 1024)
        info = await rec.start("sim", "SIMBTC", depth=400)
        rec.active[info["id"]].writer.max_bytes = 30_000  # tiny cap for the test
        for _ in range(60):
            await asyncio.sleep(0.1)
            if info["id"] not in rec.active:
                break
        return info["id"], rec
    sid, rec = asyncio.run(main())
    assert sid not in rec.active
    assert SessionReader(session_path(tmp_path, sid)).meta()["status"] == "capped"


def test_prune_retention_total_cap_and_protect(tmp_path):
    day = 86_400_000
    now = 100 * day
    for i, age in enumerate([40, 20, 10, 1]):
        w = SessionWriter(session_path(tmp_path, f"S{i}"), {"source": "sim", "symbol": "X"})
        w.write([Trade(now - age * day + k, 100, 1, True) for k in range(3000)], [], [])
        w.close()
    deleted = prune(tmp_path, retention_days=30, total_cap=10**9, now_ms=now)
    assert deleted == ["S0"]
    sizes = {m["id"]: m["bytes"] for m in list_sessions(tmp_path)}
    cap = sizes["S2"] + sizes["S3"] + 10
    deleted = prune(tmp_path, retention_days=30, total_cap=cap, protect={"S1"}, now_ms=now)
    assert deleted == ["S2"]  # S1 is protected (in replay), so the next oldest goes
    assert sorted(m["id"] for m in list_sessions(tmp_path)) == ["S1", "S3"]


# ----- replay -------------------------------------------------------------------------------------
class FakeWall:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def test_replay_clock_speed_pause_seek():
    w = FakeWall()
    c = ReplayClock(1_000_000, 1.0, wall=w)
    w.t = 2.0
    assert c.now() == 1_002_000
    c.set_speed(10)
    w.t = 3.0
    assert c.now() == 1_012_000
    c.pause()
    w.t = 9.0
    assert c.now() == 1_012_000
    c.play()
    w.t = 9.5
    assert c.now() == 1_017_000
    c.seek(1_000_500)
    assert c.now() == 1_000_500
    assert c.wall_seconds_until(1_001_500) == pytest.approx(0.1)
    with pytest.raises(ValueError):
        c.set_speed(500)


def make_session(root, sid="SIM_SIMBTC_REPLAY", n=600, t0=1_700_000_000_000, every=100):
    w = SessionWriter(session_path(root, sid), {"source": "sim", "symbol": "SIMBTC", "kind": "live"})
    trades = [Trade(t0 + i * every, 60_000 + (i % 40) * 5, 0.1 + (i % 7) * 0.05, i % 3 != 0) for i in range(n)]
    book = []
    for k in range(0, n * every, 1000):
        mid = 60_000 + (k // 1000 % 10) * 5
        book.append((t0 + k, SNAP if k % 5000 == 0 else DELTA,
                     pack_levels([(mid - 5 * j, 1.0 + j) for j in range(1, 40)],
                                 [(mid + 5 * j, 1.0 + j) for j in range(0, 40)])))
    for i in range(0, n, 50):
        w.write(trades[i:i + 50], [b for b in book if trades[i].time_ms <= b[0] < trades[i].time_ms + 50 * every], [])
    w.write([], [], [[t0 + 30_000, 60_100, 2.0, "SELL"]])
    w.close()
    return session_path(root, sid), trades


def test_replay_source_releases_in_session_time(tmp_path):
    path, trades = make_session(tmp_path)
    t0 = trades[0].time_ms
    wall = FakeWall()

    async def fake_sleep(s):
        await asyncio.sleep(0.001)

    async def settle():
        for _ in range(40):
            await asyncio.sleep(0.005)

    async def main():
        src = ReplaySource(path, speed=10, wall=wall, sleep=fake_sleep)
        got, books, statuses, liqs = [], [], [], []
        task = asyncio.create_task(src.run(lambda ts: got.extend(ts), lambda b, a, s: books.append(s),
                                           lambda st, d: statuses.append(st), liqs.append))
        await settle()
        assert got and max(t.time_ms for t in got) == t0  # only the first trade is due at session start
        wall.t = 1.0  # one wall second at 10x = 10 s of session
        await settle()
        assert max(t.time_ms for t in got) == t0 + 10_000
        assert all(t.time_ms <= t0 + 10_000 for t in got) and len(got) == 101
        src.clock.pause()
        wall.t = 50.0
        await settle()
        assert len(got) == 101  # paused: nothing more
        src.clock.set_speed(60)
        src.clock.play()
        wall.t = 52.0  # +2 s at 60x = +120 s: past the end of the 60 s session
        for _ in range(5):
            await settle()
        assert len(got) == len(trades)
        assert liqs and liqs[0][3] == "SELL"
        assert "ended" in statuses and books[0] is True
        task.cancel()
    asyncio.run(main())


def test_replay_through_service_with_seek(tmp_path):
    path, trades = make_session(tmp_path)
    t0 = trades[0].time_ms

    async def main():
        events = []
        svc = OrderFlowService(events.append, lambda kind, sym: ReplaySource(resolve_session(sym, tmp_path), speed=60))
        st = await svc.open("replay", "simbtc", bar_ms=5000, backfill_min=0)
        key = st["key"]
        assert key.startswith("replay:SIMBTC:")
        stream = svc.streams[key]
        src = stream.source
        src.bind(stream, svc.emit)
        # ~36 s of session at 60x; wait on the condition, not a fixed time (slow PCs, a loaded CI)
        for _ in range(200):
            if stream.agg is not None and len(stream.agg.bars) >= 5 and len(stream.heat.cols) >= 2:
                break
            await asyncio.sleep(0.05)
        assert stream.agg is not None and len(stream.agg.bars) >= 5
        assert stream.heat.cols and abs(stream.heat.cols[-1][0] - src.clock_ms()) < 2500  # heat in session time
        gaps = [b[0] - a[0] for a, b in zip(stream.heat.cols, list(stream.heat.cols)[1:])]
        assert gaps and max(gaps) <= 2000  # sampled at the recorded book times, not once per wall push
        assert any("cols" in e for e in events)
        st2 = await src.control("pause")
        assert st2["paused"]
        await src.control("seek", t0 + 20_000)
        reset = [e for e in events if e.get("reset")]
        assert reset, "seek pushes a full state"
        state = reset[-1]["reset"]
        assert state["replay"]["now_ms"] == t0 + 20_000
        bars = state["footprint"]["bars"]
        assert bars and bars[-1]["t"] <= t0 + 20_000 and bars[0]["t"] >= t0
        n_before = sum(1 for t in trades if t.time_ms < t0 + 20_000)
        assert sum(b["trades"] for b in bars) == n_before  # rebuilt exactly from the trades before the target
        assert state["heatmap"], "heatmap primed from the recorded book"
        assert state["book"]["bids"]
        st3 = await src.control("speed", 5)
        assert st3["speed"] == 5
        with pytest.raises(ValueError):
            await src.control("bogus")
        await svc.close_all()
    asyncio.run(main())


def test_resolve_session_by_symbol(tmp_path):
    make_session(tmp_path, "SIM_SIMBTC_A", n=10, t0=1_000_000)
    make_session(tmp_path, "SIM_SIMBTC_B", n=10, t0=2_000_000)
    assert resolve_session("SIMBTC", tmp_path).stem == "SIM_SIMBTC_B"  # newest
    assert resolve_session("sim_simbtc_a", tmp_path).stem == "SIM_SIMBTC_A"
    with pytest.raises(ValueError):
        resolve_session("ETHUSDT", tmp_path)
    with pytest.raises(ValueError):
        resolve_session("../../etc", tmp_path)


# ----- backfill -----------------------------------------------------------------------------------
def fake_binance(trades, *, rate_limit_once=False, calls=None):
    """aggTrades with Binance's semantics: startTime/endTime window or fromId, limit <= 1000."""
    state = {"limited": False}

    def handler(request: httpx.Request) -> httpx.Response:
        q = dict(request.url.params)
        if calls is not None:
            calls.append(q)
        if rate_limit_once and not state["limited"]:
            state["limited"] = True
            return httpx.Response(429, headers={"Retry-After": "2"}, json={"code": -1003, "msg": "Too many requests"})
        limit = int(q.get("limit", 500))
        if "fromId" in q:
            rows = [t for t in trades if t["a"] >= int(q["fromId"])]
        else:
            s, e = int(q["startTime"]), int(q["endTime"])
            assert e - s < 3_600_000, "Binance requires a window under one hour"
            rows = [t for t in trades if s <= t["T"] <= e]
        return httpx.Response(200, json=rows[:limit])
    return httpx.MockTransport(handler)


def synth_agg(start, n, every_ms):
    return [{"a": 1000 + i, "p": str(60_000 + i % 50), "q": "0.5", "f": i, "l": i, "T": start + i * every_ms, "m": i % 2 == 0}
            for i in range(n)]


def test_backfill_pages_by_from_id_and_cuts_the_range():
    start = 1_700_000_000_000
    rows = synth_agg(start - 60_000, 3500, 100)  # trades from a minute before the range
    calls, pages, slept = [], [], []

    async def sleep(s):
        slept.append(s)

    async def main():
        async with httpx.AsyncClient(transport=fake_binance(rows, calls=calls)) as c:
            return await fetch_agg_trades(c, "https://fapi.binance.com/fapi/v1", "BTCUSDT", start, start + 200_000,
                                          lambda tr, last: pages.append(tr), pace_s=0.6, sleep=sleep)
    res = asyncio.run(main())
    got = [t for p in pages for t in p]
    assert res["complete"] and res["trades"] == len(got)
    assert got[0].time_ms == start and got[-1].time_ms == start + 200_000
    assert len(got) == 2001 and all(start <= t.time_ms <= start + 200_000 for t in got)
    assert "startTime" in calls[0] and all("fromId" in c for c in calls[1:])
    assert int(calls[1]["fromId"]) == int(rows[600 + 999]["a"]) + 1 or int(calls[1]["fromId"]) > 1000
    assert got[0].buy == (not rows[600]["m"])
    assert slept and all(s == 0.6 for s in slept)


def test_backfill_skips_empty_hours_and_retries_rate_limit():
    start = 1_700_000_000_000
    rows = synth_agg(start + 2 * 3_600_000 + 5_000, 50, 1000)  # nothing in the first two hours
    calls, pages, slept = [], [], []

    async def sleep(s):
        slept.append(s)

    async def main():
        async with httpx.AsyncClient(transport=fake_binance(rows, rate_limit_once=True, calls=calls)) as c:
            return await fetch_agg_trades(c, "https://api.binance.com/api/v3", "BTCUSDT", start, start + 4 * 3_600_000,
                                          lambda tr, last: pages.append(tr), pace_s=0.1, sleep=sleep)
    res = asyncio.run(main())
    assert res["complete"] and res["trades"] == 50
    assert 2.0 in slept  # waited Retry-After
    windows = [int(c["startTime"]) for c in calls if "startTime" in c]
    assert windows[:3] == [start, start, start + 3_600_000]  # retry, then the next hour


def test_backfill_error_and_bad_range():
    def handler(request):
        return httpx.Response(400, json={"code": -1121, "msg": "Invalid symbol."})

    async def main():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            with pytest.raises(BackfillError, match="Invalid symbol"):
                await fetch_agg_trades(c, "https://x", "NOPE", 1, 1000, lambda *a: None, sleep=lambda s: asyncio.sleep(0))
            with pytest.raises(BackfillError):
                await fetch_agg_trades(c, "https://x", "NOPE", 1000, 1, lambda *a: None)
    asyncio.run(main())


def test_backfiller_job_writes_a_replayable_session(tmp_path):
    now = int(time.time() * 1000)
    start = now - 30 * 60_000
    rows = synth_agg(start, 2500, 500)

    async def nosleep(s):
        await asyncio.sleep(0)

    async def main():
        events = []
        bf = Backfiller(tmp_path, events.append, client_factory=lambda: httpx.AsyncClient(transport=fake_binance(rows)),
                        sleep=nosleep)
        job = bf.start("binance-futures", "btcusdt", start, start + 20 * 60_000)
        with pytest.raises(ValueError):
            bf.start("binance-futures", "BTCUSDT", start, start + 1000)  # one at a time
        await bf.jobs[job["id"]].task
        with pytest.raises(ValueError):
            bf.start("rithmic", "ES", start, start + 1000)
        with pytest.raises(ValueError):
            bf.start("binance-spot", "BTCUSDT", start - 8 * 86_400_000, start)
        return bf.jobs[job["id"]].info(), events
    info, events = asyncio.run(main())
    assert info["status"] == "done" and info["progress"] == 1.0 and info["trades"] == 2401
    assert any(e["type"] == "of_backfill" for e in events)
    r = SessionReader(session_path(tmp_path, info["session_id"]))
    assert r.meta()["kind"] == "backfill" and r.meta()["trades"] == 2401
    assert resolve_session(info["session_id"], tmp_path).exists()


# ----- venues -------------------------------------------------------------------------------------
def test_bybit_parsing():
    snap = {"topic": "orderbook.200.BTCUSDT", "type": "snapshot", "ts": 1,
            "data": {"s": "BTCUSDT", "b": [["100.5", "2"]], "a": [["101", "3"]], "u": 5, "seq": 9}}
    kind, (bids, asks, is_snap) = parse_bybit(snap)
    assert kind == "book" and is_snap and bids == [(100.5, 2.0)] and asks == [(101.0, 3.0)]
    delta = {"topic": "orderbook.200.BTCUSDT", "type": "delta", "data": {"b": [["100.5", "0"]], "a": [], "u": 6}}
    assert parse_bybit(delta)[1][2] is False
    restart = {"topic": "orderbook.200.BTCUSDT", "type": "delta", "data": {"b": [], "a": [], "u": 1}}
    assert parse_bybit(restart)[1][2] is True  # u=1 is a snapshot after a service restart
    tr = {"topic": "publicTrade.BTCUSDT", "type": "snapshot",
          "data": [{"T": 1700, "s": "BTCUSDT", "S": "Buy", "v": "0.01", "p": "100"}, {"T": 1701, "S": "Sell", "v": "1", "p": "99"}]}
    kind, trades = parse_bybit(tr)
    assert [(t.time_ms, t.price, t.qty, t.buy) for t in trades] == [(1700, 100, 0.01, True), (1701, 99, 1, False)]
    assert parse_bybit({"op": "pong", "success": True}) is None


def test_okx_parsing_contracts_and_sequence():
    sync = OkxBookSync()
    snap = {"arg": {"channel": "books", "instId": "BTC-USDT-SWAP"}, "action": "snapshot",
            "data": [{"asks": [["101", "10", "0", "2"]], "bids": [["100", "5", "0", "1"]], "ts": "1", "seqId": 10, "prevSeqId": -1}]}
    kind, (bids, asks, s) = parse_okx(snap, 0.01, sync)
    assert s and bids == [(100.0, 0.05)] and asks == [(101.0, 0.1)]  # 5 contracts x 0.01 BTC
    upd = {"arg": {"channel": "books"}, "action": "update", "data": [{"asks": [], "bids": [["100", "0", "0", "0"]], "seqId": 11, "prevSeqId": 10}]}
    assert parse_okx(upd, 0.01, sync)[1][2] is False
    gap = {"arg": {"channel": "books"}, "action": "update", "data": [{"asks": [], "bids": [], "seqId": 15, "prevSeqId": 13}]}
    with pytest.raises(ValueError, match="gap"):
        parse_okx(gap, 0.01, sync)
    tr = {"arg": {"channel": "trades"}, "data": [{"instId": "BTC-USDT-SWAP", "px": "100", "sz": "3", "side": "sell", "ts": "17"}]}
    t = parse_okx(tr, 0.01)[1][0]
    assert (t.time_ms, t.qty, t.buy) == (17, 0.03, False)
    assert okx_inst("BTCUSDT", True) == "BTC-USDT-SWAP" and okx_inst("ethusdc", False) == "ETH-USDC"
    with pytest.raises(ValueError):
        okx_inst("BTC", True)


def test_grouped_at_and_reference_mid():
    a, b = Book(), Book()
    a.reset([(99.5, 1), (98, 2)], [(100.5, 3)])
    b.reset([(99, 4)], [(101, 1), (102.2, 5)])
    assert grouped_at(a, 98, 1.0, 5) == [2, 1, 3, 0, 0]
    assert grouped_at(b, 98, 1.0, 5) == [0, 4, 0, 1, 5]
    assert reference_mid({"a": a, "b": b}) == pytest.approx((100.0 + 100.0) / 2)
    assert reference_mid({}) is None


def test_multi_venue_service_with_simulators():
    async def main():
        events = []
        svc = MultiVenueService(events.append, lambda v, sym: SimSource(sym, seed=len(v), speed=4))
        st = await svc.open("BTCUSDT", ["sim-perp", "sim-spot"], step=None, rows=50)
        key = st["key"]
        assert {v["id"]: v["kind"] for v in st["venues"]} == {"sim-perp": "perp", "sim-spot": "spot"}
        await asyncio.sleep(1.6)
        cols = [e["col"] for e in events if "col" in e]
        cvds = [e["cvd"] for e in events if "cvd" in e]
        assert cols and set(cols[-1][3]) == {"sim-perp", "sim-spot"}
        assert len(cols[-1][3]["sim-perp"]) == 101 and sum(cols[-1][3]["sim-spot"]) > 0
        assert len({c[2] for c in cols}) == 1  # the grid step stays fixed
        assert cvds and set(cvds[-1][1]) == {"sim-perp", "sim-spot"}
        assert svc.keepalive(key) and not svc.keepalive("nope")
        full = svc.state(key)
        assert full["cols"] and full["cvd"]
        with pytest.raises(ValueError):
            await svc.open("BTCUSDT", ["nyse"])
        await svc.close_all()
        assert not svc.streams
    asyncio.run(main())


# ----- routes -------------------------------------------------------------------------------------
def test_routes_end_to_end(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from tt_engine.config import Settings
    from tt_engine.db import Store
    from tt_engine.engine import Engine
    from tt_engine.orderflow import routes as of_routes
    from tt_engine.server import create_app

    monkeypatch.setenv("TT_DATA_DIR", str(tmp_path))
    token = "t" * 40
    H = {"X-TT-Token": token}
    eng = Engine(Settings(accounts=[]), Store(":memory:"))
    app = create_app(eng, token, start_engine=False)
    ex = app.state.orderflow_extras
    assert ex.root == tmp_path / "orderflow" / "recordings"
    make_session(ex.root, "SIM_SIMBTC_ROUTE", n=300)
    with TestClient(app) as c:
        assert c.get("/orderflow/recordings").status_code == 401
        r = c.get("/orderflow/recordings", headers=H).json()
        assert [s["id"] for s in r["sessions"]] == ["SIM_SIMBTC_ROUTE"] and r["active"] == []
        assert any(s["id"] == "replay" for s in c.get("/orderflow/sources", headers=H).json())
        st = c.post("/orderflow/open", headers=H, json={"source": "replay", "symbol": "SIM_SIMBTC_ROUTE", "bar_ms": 5000,
                                                         "backfill_min": 0}).json()
        key = st["key"]
        assert st["replay"]["session_id"] == "SIM_SIMBTC_ROUTE"  # bound on open
        s = c.get("/orderflow/replay", headers=H, params={"key": key}).json()
        assert s["session_id"] == "SIM_SIMBTC_ROUTE" and s["speed"] == 1
        s = c.post("/orderflow/replay/control", headers=H, json={"key": key, "action": "speed", "value": 30}).json()
        assert s["speed"] == 30
        assert c.post("/orderflow/replay/control", headers=H, json={"key": key, "action": "speed", "value": 999}).status_code == 400
        s = c.post("/orderflow/replay/control", headers=H, json={"key": key, "action": "seek", "value": s["start_ms"] + 15_000}).json()
        assert abs(s["now_ms"] - (s["start_ms"] + 15_000)) < 3000  # still playing at 30x
        a = c.get("/orderflow/analytics", headers=H, params={"key": key, "ratio": 2, "count": 2}).json()
        assert set(a) >= {"stacked", "naked_pocs", "walls", "absorption", "unfinished"}
        assert c.get("/orderflow/analytics", headers=H, params={"key": "nope"}).status_code == 404
        assert c.post("/orderflow/recordings/delete", headers=H, json={"id": "SIM_SIMBTC_ROUTE"}).status_code == 409
        assert c.post("/orderflow/recordings/delete", headers=H, json={"id": "../x"}).status_code == 400
        rec = c.post("/orderflow/recordings/start", headers=H, json={"source": "sim", "symbol": "SIMETH"}).json()
        assert rec["symbol"] == "SIMETH"
        assert c.post("/orderflow/recordings/start", headers=H, json={"source": "replay", "symbol": "X"}).status_code == 422
        # wait for the first written trades instead of a fixed sleep (slow PCs, a loaded CI)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            act = {a["id"]: a for a in c.get("/orderflow/recordings", headers=H).json()["active"]}
            if act.get(rec["id"], {}).get("trades", 0) > 0:
                break
            time.sleep(0.1)
        assert c.post("/orderflow/recordings/stop", headers=H, json={"id": rec["id"]}).json()["trades"] > 0
        cfg = c.post("/orderflow/recordings/settings", headers=H, json={"session_cap_mb": 50, "retention_days": 7}).json()
        assert cfg["session_cap"] == 50 * 1024 * 1024 and cfg["retention_days"] == 7
        assert c.post("/orderflow/backfill", headers=H, json={"source": "rithmic", "symbol": "ES", "start_ms": 1_700_000_000_000,
                                                               "end_ms": 1_700_000_100_000}).status_code == 422
        mv = c.post("/orderflow/venues/open", headers=H, json={"symbol": "BTCUSDT", "venues": ["sim-perp", "sim-spot"], "rows": 40}).json()
        assert mv["key"].startswith("mv:BTCUSDT:") and len(mv["venues"]) == 2
        assert c.post("/orderflow/venues/keepalive", headers=H, json={"key": mv["key"]}).json() == {"ok": True}
        assert c.post("/orderflow/venues/open", headers=H, json={"symbol": "BTCUSDT", "venues": ["nyse"]}).status_code == 400
        assert {v["id"] for v in c.get("/orderflow/venues", headers=H).json()["venues"]} >= {"binance-spot", "okx-swap"}
    assert isinstance(ex, of_routes.OrderFlowExtras)


def test_recorder_settings_persist_only_when_changed(tmp_path):
    rec = Recorder(tmp_path, lambda kind, sym: SimSource(sym))
    rec._save_state()
    assert json.loads((tmp_path / "recorder.json").read_text())["settings"] == {}  # defaults are not frozen
    rec.configure(session_cap=50 * 1024 * 1024, retention_days=3)
    again = Recorder(tmp_path, lambda kind, sym: SimSource(sym))
    assert again.load_state() == []
    assert again.session_cap == 50 * 1024 * 1024 and again.retention_days == 3
    assert again.total_cap == rec.total_cap  # untouched: still this version's default
    (tmp_path / "recorder.json").write_text(json.dumps({"settings": {"session_cap": "x"}, "active": [{"source": "sim", "symbol": "S"}]}))
    third = Recorder(tmp_path, lambda kind, sym: SimSource(sym))
    assert third.load_state() == [{"source": "sim", "symbol": "S"}]  # a bad value falls back to the default


def test_recordings_resume_after_restart_only_for_a_real_engine(tmp_path):
    from types import SimpleNamespace
    from tt_engine.orderflow.routes import OrderFlowExtras

    root = tmp_path / "orderflow" / "recordings"
    root.mkdir(parents=True)
    (root / "recorder.json").write_text(json.dumps({"settings": {}, "active": [{"source": "sim", "symbol": "SIMBTC", "depth": 50}]}))

    def stub(db):
        svc = OrderFlowService(lambda e: None, lambda kind, sym: SimSource(sym, seed=2))
        return SimpleNamespace(store=SimpleNamespace(path=db), orderflow=svc, emit=lambda e: None)

    async def main():
        test_engine = OrderFlowExtras(stub(":memory:"), root)
        test_engine.resume()
        await asyncio.sleep(0.2)
        assert test_engine.recorder.active == {}  # an in-memory (test) engine never starts streams by itself
        real = OrderFlowExtras(stub(str(tmp_path / "terminal.db")), root)
        real.resume()
        await asyncio.sleep(0.5)
        assert [r.symbol for r in real.recorder.active.values()] == ["SIMBTC"]
        await real.close()
        assert real.recorder.active == {}
        # closed by the engine stopping: remembered for the next start
        assert json.loads((root / "recorder.json").read_text())["active"][0]["symbol"] == "SIMBTC"
    asyncio.run(main())
