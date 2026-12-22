"""Local market-data store, backtest realism, look-ahead/repaint checker and paper forward tests."""
import asyncio
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from tt_engine import backtest as bt
from tt_engine import datastore as ds
from tt_engine import forward as fw
from tt_engine import realism, repaint
from tt_engine.brokers.base import Bar
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, Instrument

MIN = 60_000
T0 = int(time.time() * 1000) // MIN * MIN
H = {"x-tt-token": "tok"}


def run(coro):
    return asyncio.run(coro)


class HoleySim(SimBroker):
    """A simulator whose M1 history has a hole and one bad tick, and whose pages are capped like MT5's."""

    def __init__(self, hole=None, spike_at=None, cap=None, **kw):
        super().__init__(**kw)
        self.hole, self.spike_at, self.cap, self.calls = hole, spike_at, cap, 0

    def bars(self, symbol, timeframe, from_ms, to_ms, limit):
        self.calls += 1
        out = super().bars(symbol, timeframe, from_ms, to_ms, limit)
        if timeframe == "1":
            if self.hole:
                out = [b for b in out if not (self.hole[0] <= b.time <= self.hole[1])]
            if self.spike_at is not None:
                out = [Bar(time=b.time, open=b.open, high=b.high * 1.05, low=b.low, close=b.close, volume=b.volume)
                       if b.time == self.spike_at else b for b in out]
            if self.cap and from_ms is not None and len(out) > self.cap:
                out = out[-self.cap:]
        return out


def make(tmp_path=None, sim=None, platform="sim", **acc):
    sim = sim or SimBroker(auto_walk=False, now_ms=T0, history_minutes=6000, seed=3)
    cfg = AccountConfig(id="a0", name="A0", platform=platform, **acc)
    store = Store(tmp_path / "terminal.db") if tmp_path else Store(":memory:")
    eng = Engine(Settings(accounts=[cfg]), store, lambda c: InProcessWorker(sim))
    return eng, sim


# ----- data store ---------------------------------------------------------------------------------
def test_merge_intervals_and_aggregate_phase():
    assert ds.merge_intervals([(0, 10 * MIN), (11 * MIN, 20 * MIN), (40 * MIN, 50 * MIN)]) == [(0, 20 * MIN), (40 * MIN, 50 * MIN)]
    m1 = [{"time": i * MIN, "open": i, "high": i + 1, "low": i - 1, "close": i + .5, "volume": 1} for i in range(0, 600)]
    h4 = ds.aggregate(m1, 240, phase_ms=2 * 3_600_000)  # buckets start at 02:00, 06:00, ...
    assert [b["time"] for b in h4] == [-2 * 3_600_000, 2 * 3_600_000, 6 * 3_600_000]
    assert h4[1]["open"] == 120 and h4[1]["close"] == 359.5 and h4[1]["high"] == 360 and h4[1]["volume"] == 240


def test_backfill_pages_beyond_a_page_cap_and_history_matches_broker(tmp_path):
    sim = HoleySim(auto_walk=False, now_ms=T0, history_minutes=12_000, seed=4, cap=None)
    eng, _ = make(tmp_path, sim)

    async def go():
        await eng.start(poll=False)
        filler = ds.Backfiller(eng, ds.MarketStore(tmp_path / "marketdata.db"))
        filler.pause_s = 0
        n = await filler.fetch_m1("a0", "XAUUSD", T0 - 8 * 86_400_000 // 1, T0)
        assert n >= 11_000  # more than two broker pages
        assert sim.calls >= 3
        # the store answers the backtest's history; the broker's own answer is the same bars
        broker = await eng.history("a0", "XAUUSD", "15", T0 - 7 * 86_400_000, T0 - 3_600_000)
        eng.datastore = filler
        calls = sim.calls
        local = await eng.history("a0", "XAUUSD", "15", T0 - 7 * 86_400_000, T0 - 3_600_000)
        assert eng._hist_source[("a0", "XAUUSD", "15")] == "local store"
        assert sim.calls - calls <= 2  # at most the tail top-up, never the whole range again
        assert [b["time"] for b in local] == [b["time"] for b in broker]
        for a, b in zip(local, broker, strict=True):
            assert a["open"] == pytest.approx(b["open"]) and a["high"] == pytest.approx(b["high"])
            assert a["low"] == pytest.approx(b["low"]) and a["close"] == pytest.approx(b["close"])
        # a range older than the store's coverage falls back to the broker
        assert await filler.history("a0", "XAUUSD", "15", T0 - 9 * 86_400_000, T0) is None
        await eng.stop()

    run(go())


def test_quality_reports_gaps_and_spikes_without_fixing(tmp_path):
    hole = (T0 - 3000 * MIN, T0 - 2990 * MIN)
    spike = T0 - 1500 * MIN
    sim = HoleySim(auto_walk=False, now_ms=T0, history_minutes=5000, seed=5, hole=hole, spike_at=spike)
    eng, _ = make(tmp_path, sim)

    async def go():
        await eng.start(poll=False)
        store = ds.MarketStore(tmp_path / "md.db")
        filler = ds.Backfiller(eng, store)
        filler.pause_s = 0
        await filler.fetch_m1("a0", "XAUUSD", T0 - 4000 * MIN, T0)
        src = ds.source_key(eng.rt("a0").cfg)
        bars = store.m1(src, "XAUUSD", T0 - 4000 * MIN, T0)
        rep = ds.quality(bars, store.coverage(src, "XAUUSD"))
        gaps = [g for g in rep["gaps"] if g["kind"] != "edge of coverage"]
        assert len(gaps) == 1 and gaps[0]["from"] == hole[0] and gaps[0]["missing_minutes"] == 11
        assert any(s["time"] == spike for s in rep["spikes"])
        # reported, not repaired: the spiked bar is still stored as the broker sent it
        stored = [b for b in bars if b["time"] == spike][0]
        assert stored["high"] > stored["close"] * 1.03
        await eng.stop()

    run(go())


def test_gap_kinds():
    fri = 1_766_179_800_000  # a Friday, 21:30 UTC (2025-12-19)
    assert ds.gap_kind(fri, fri + 2 * 86_400_000 + 1_800_000) == "weekend"
    tue = fri - 3 * 86_400_000 - 30 * MIN  # Tuesday 21:00 UTC
    assert ds.gap_kind(tue, tue + 6 * MIN) == "daily break"
    assert ds.gap_kind(tue - 10 * 3_600_000, tue - 10 * 3_600_000 + 30 * MIN) == "gap"


def test_ticks_retention_and_quote_recorder(tmp_path):
    store = ds.MarketStore(tmp_path / "md.db")
    now = T0
    store.put_ticks("s", "X", now - 40 * 86_400_000, now, [(now - 35 * 86_400_000, 1.0, 1.1), (now - 1000, 1.0, 1.2)])
    store.save_settings(ds.DataSettings(ticks_days=30))
    pruned = store.prune(now=now)
    assert pruned["ticks"] == 1
    t, bid, ask = store.ticks("s", "X", 0, now)
    assert len(t) == 1 and ask[0] == pytest.approx(1.2)
    assert store.append_quotes("s", "X", [(now - 2000, 1, 1.1), (now + 5, 1.0, 1.15)]) == 1  # only newer ones


def test_data_routes(tmp_path):
    eng, sim = make(tmp_path)
    from tt_engine.server import create_app
    app = create_app(eng, "tok", start_engine=True)
    with TestClient(app) as c:
        app.state.datastore.pause_s = 0
        r = c.post("/data/backfill", headers=H, json={"account_id": "a0", "symbol": "XAUUSD", "timeframe": "15", "days": 3, "ticks_days": 0})
        assert r.status_code == 200, r.text
        for _ in range(100):
            st = c.get("/data/status", headers=H).json()
            if st["job"]["state"] != "running":
                break
            time.sleep(0.05)
        assert st["job"]["state"] == "done" and st["series"][0]["m1_bars"] > 4000
        q = c.get("/data/quality", headers=H, params={"account_id": "a0", "symbol": "XAUUSD", "days": 3}).json()
        assert q["summary"]["invalid"] == 0 and "gaps" in q
        src = c.get("/data/source", headers=H, params={"account_id": "a0", "symbol": "XAUUSD", "from_ms": T0 - 2 * 86_400_000, "to_ms": T0}).json()
        assert src["source"] == "local store"
        assert c.put("/data/settings", headers=H, json={"ticks_days": 7, "m1_days": 0, "use_for_backtests": True, "record_live_quotes": True}).status_code == 200
        assert c.post("/data/backfill", headers=H, json={"account_id": "nope", "symbol": "XAUUSD", "days": 1}).status_code == 404


# ----- realism ------------------------------------------------------------------------------------
INST = Instrument(broker_symbol="X", canonical="X", digits=2, tick_size=0.01, tick_value=1.0, contract_size=100,
                  min_lot=0.01, lot_step=0.01, max_lot=100)


def _bars(prices, start=0, step=15 * MIN):
    out = []
    for i, (o, h, lo, c) in enumerate(prices):
        out.append({"time": start + i * step, "open": o, "high": h, "low": lo, "close": c, "volume": 1})
    return out


def test_variable_spread_from_quotes_and_profile():
    bar_t = np.array([0, 3_600_000, 2 * 3_600_000], dtype=np.int64)
    qt = np.array([10_000, 20_000], dtype=np.int64)  # quotes only around the first bar
    qs = np.array([0.5, 0.7])
    prof = np.full(24, 0.2)
    prof[2] = 0.9
    sp, used = realism.bar_spreads(bar_t, qt, qs, prof, fixed=0.1)
    assert sp.tolist() == pytest.approx([0.6, 0.2, 0.9])
    assert used == {"quotes": 1, "profile": 2, "fixed": 0}
    sp2, used2 = realism.bar_spreads(bar_t, qt[:0], qs[:0], None, fixed=0.1)
    assert sp2.tolist() == [0.1, 0.1, 0.1] and used2["fixed"] == 3
    times = np.arange(0, 48 * 3_600_000, 60_000, dtype=np.int64)
    spreads = np.where((times // 3_600_000) % 24 == 21, 3.0, 1.0)
    p = realism.spread_profile(times, spreads)
    assert p[21] == 3.0 and p[5] == 1.0


def test_variable_spread_changes_the_entry_price_and_costs_are_reported():
    spec = bt.StrategySpec(long={"left": {"src": "close"}, "op": ">", "right": {"value": 0}}, stop={"points": 5},
                           target={"points": 5}, spread=0.1, magnifier=False, max_trades_per_day=1)
    bars = _bars([(100, 100.5, 99.5, 100)] * 5)
    fixed = bt.run(spec, bars, INST)
    var = bt.run(spec, bars, INST, spreads=np.array([0.1, 0.8, 0.8, 0.8, 0.8]))
    assert fixed.trades[0].entry == pytest.approx(100.1)
    assert var.trades[0].entry == pytest.approx(100.8) and var.trades[0].spread == pytest.approx(0.8)
    var.trades[0].exit_time, var.trades[0].reason = 1, "stop"
    c = realism.costs(var, spec, INST)
    assert c["spread"] == pytest.approx(0.8 * 100 * var.trades[0].volume, rel=1e-6)


def test_real_tick_fills_pick_the_real_order_and_the_gap_price():
    # bar 1 touches both levels; the ticks say the target came first. Bar magnifier off: bars alone say "stop".
    spec = bt.StrategySpec(long={"left": {"src": "close"}, "op": ">", "right": {"value": 0}}, stop={"points": 1},
                           target={"points": 1}, magnifier=False, max_trades_per_day=1)
    bars = _bars([(100, 100.2, 99.8, 100), (100, 101.5, 98.5, 100), (100, 100, 100, 100)])
    by_bars = bt.run(spec, bars, INST)
    assert by_bars.trades[0].reason == "stop"
    step = 15 * MIN
    tt = np.array([step + 1000, step + 2000, step + 3000], dtype=np.int64)
    px = np.array([100.4, 101.2, 98.6])
    hit = realism.make_tick_hit(np.array([b["time"] for b in bars], dtype=np.int64), step, tt, px)
    by_ticks = bt.run(spec, bars, INST, tick_hit=hit)
    assert by_ticks.trades[0].reason == "target" and by_ticks.trades[0].exit == pytest.approx(101.0)
    # a jump through the stop fills at the tick beyond it, not at the stop
    px2 = np.array([99.9, 98.6, 101.2])
    t2 = bt.run(spec, bars, INST, tick_hit=realism.make_tick_hit(np.array([b["time"] for b in bars], dtype=np.int64), step, tt, px2))
    assert t2.trades[0].reason == "stop" and t2.trades[0].exit == pytest.approx(98.6)
    # bars without ticks still use the bars
    assert hit(2, 1, 50.0, 150.0) is False


def test_backtest_route_variable_spread_and_tick_mode(tmp_path):
    eng, sim = make(tmp_path)
    from tt_engine.server import create_app
    app = create_app(eng, "tok", start_engine=True)
    strat = {"name": "t", "long": {"left": {"ind": "ema", "len": 5}, "op": "crosses_above", "right": {"ind": "ema", "len": 20}},
             "short": {"left": {"ind": "ema", "len": 5}, "op": "crosses_below", "right": {"ind": "ema", "len": 20}},
             "stop": {"atr": 2}, "target": {"r": 2}, "spread": 0.2}
    with TestClient(app) as c:
        filler = app.state.datastore
        filler.pause_s = 0

        async def fill():
            await filler.fetch_m1("a0", "XAUUSD", T0 - 3 * 86_400_000, T0)
            await filler.fetch_ticks("a0", "XAUUSD", T0 - 6 * 3_600_000, T0)
        c.portal.call(fill)
        body = {"account_id": "a0", "symbol": "XAUUSD", "timeframe": "5", "from_ms": T0 - 2 * 86_400_000, "to_ms": T0,
                "strategy": {**strat, "spread_mode": "variable", "fills": "ticks"}}
        r = c.post("/backtest", headers=H, json=body)
        assert r.status_code == 200, r.text
        out = r.json()
        assert out["realism"]["data_source"] == "local store"
        used = out["realism"]["spread_used"]
        assert used["quotes"] > 0 and used["profile"] > 0  # quotes for the last hours, the hour profile before them
        assert out["realism"]["ticks_used"] > 0
        assert set(out["costs"]) >= {"spread", "commission", "slippage", "swap", "total"}
        plain = c.post("/backtest", headers=H, json={**body, "strategy": strat}).json()
        assert plain["realism"]["spread_mode"] == "fixed"


# ----- repaint checker ----------------------------------------------------------------------------
def _walk(n=600, seed=1):
    rng = np.random.default_rng(seed)
    p = 100 + np.cumsum(rng.normal(0, 0.3, n))
    return [{"time": i * MIN, "open": float(p[i - 1] if i else p[0]), "high": float(max(p[i], p[i - 1] if i else p[0]) + 0.1),
             "low": float(min(p[i], p[i - 1] if i else p[0]) - 0.1), "close": float(p[i]), "volume": 1.0} for i in range(n)]


def test_clean_rule_strategy_has_no_repaint():
    bars = _walk()
    conds = {"long": {"left": {"ind": "sma", "len": 10}, "op": "crosses_above", "right": {"ind": "sma", "len": 30}},
             "short": {"left": {"ind": "rsi", "len": 14}, "op": "<", "right": {"value": 30}}}
    out = repaint.check(bars, conds, checks=30)
    assert out["ok"] and out["changed"] == [] and "no repaint" in out["summary"] and out["checks"] >= 27
    assert out["warmup"]["needed_bars"] is not None


def test_future_data_and_repaint_are_detected():
    bars = _walk()

    def peeks(bs, cond):  # uses the NEXT bar's close: look-ahead
        c = np.array([b["close"] for b in bs])
        out = np.zeros(len(c), bool)
        out[:-1] = c[1:] > c[:-1]
        return out

    out = repaint.check(bars, {"long": {"x": 1}}, checks=20, evaluate=peeks)
    assert not out["ok"] and out["repaint"] > 0
    assert all(ch["signal"] == "long" for ch in out["changed"])

    def centred(bs, cond):  # a centred pivot: needs two bars on each side, older bars change too
        lo = np.array([b["low"] for b in bs])
        out = np.zeros(len(lo), bool)
        for i in range(2, len(lo)):
            right = lo[i + 1:i + 3]
            out[i] = lo[i] <= lo[i - 2:i].min() and (len(right) == 0 or lo[i] <= right.min())
        return out

    out2 = repaint.check(bars, {"long": {"x": 1}}, checks=40, evaluate=centred)
    assert out2["future_data"] > 0 or out2["repaint"] > 0
    assert "found" in out2["summary"]


def test_repaint_route(tmp_path):
    eng, _ = make(tmp_path)
    from tt_engine.server import create_app
    app = create_app(eng, "tok", start_engine=True)
    with TestClient(app) as c:
        r = c.post("/backtest/repaint", headers=H, json={"account_id": "a0", "symbol": "XAUUSD", "timeframe": "15",
                   "from_ms": T0 - 3 * 86_400_000, "to_ms": T0, "checks": 20,
                   "strategy": {"long": {"left": {"ind": "ema", "len": 9}, "op": "crosses_above", "right": {"ind": "ema", "len": 21}}, "stop": {"atr": 2}}})
        assert r.status_code == 200, r.text
        assert r.json()["ok"] is True and r.json()["checks"] >= 17


# ----- forward tests ------------------------------------------------------------------------------
SPEC = {"name": "SMA cross", "long": {"left": {"ind": "sma", "len": 5}, "op": "crosses_above", "right": {"ind": "sma", "len": 20}},
        "short": {"left": {"ind": "sma", "len": 5}, "op": "crosses_below", "right": {"ind": "sma", "len": 20}},
        "stop": {"points": 0.8}, "target": {"r": 1.5}, "magnifier": False, "spread": 0.1}


class Replay(fw.ForwardRunner):
    """Reveals a fixed bar list one bar at a time (the last revealed bar is still forming)."""

    def __init__(self, engine, bars, upto):
        super().__init__(engine)
        self.all, self.upto = bars, upto
        self.clock = lambda: int(self.all[self.upto - 1]["time"]) + 1000

    async def fetch(self, t, since):
        return [dict(b) for b in self.all[:self.upto]]


def test_forward_test_matches_the_backtest_and_survives_restart(tmp_path):
    bars = [{"time": T0 - (900 - i) * 15 * MIN, **{k: v for k, v in b.items() if k != "time"}} for i, b in enumerate(_walk(900, seed=7))]
    eng, _ = make(tmp_path)
    run(eng.start(poll=False))
    r1 = Replay(eng, bars, 560)
    view = run(r1.create(fw.ForwardBody(account_id="a0", symbol="XAUUSD", timeframe="15", strategy=SPEC)))
    tid = view["id"]
    assert view["status"] == "running" and view["start_bar"] == bars[559]["time"]
    for k in range(561, 760):
        r1.upto = k
        run(r1.step(tid))
    # "restart": a new engine and runner on the same database pick the test up and catch up on missed bars
    run(eng.stop())
    eng2, _ = make(tmp_path)
    run(eng2.start(poll=False))
    r2 = Replay(eng2, bars, 900)
    assert r2.row(tid)["status"] == "running"
    assert run(r2.step(tid)) == 898 - 757  # bars 758..898 closed while it was off
    v = r2.view(tid, full=True)
    assert v["bars"] == 898 - 558  # bars 559..898
    # the same period backtested: identical trades, because the strategy uses only past bars
    spec = bt.StrategySpec.model_validate(SPEC)
    res = bt.run(spec, bars[:899], run(eng2.instrument(eng2.rt("a0"), "XAUUSD")), None, 15 * MIN, trade_from=559)
    back = [(t.entry_time, t.side, round(t.entry, 6), t.reason) for t in res.trades if t.exit_time]
    fwd = [(t["entry_time"], 1 if t["side"] == "long" else -1, round(t["entry"], 6), t["reason"]) for t in v["trades"]]
    assert fwd == back, (fwd, back)
    assert len(fwd) >= 3
    run(eng2.stop())


def test_forward_paper_mode_refused_on_broker_accounts_and_routes(tmp_path):
    eng, _ = make(tmp_path)
    from tt_engine.server import create_app
    app = create_app(eng, "tok", start_engine=True)
    with TestClient(app) as c:
        r = c.post("/forward", headers=H, json={"account_id": "a0", "symbol": "XAUUSD", "timeframe": "1", "mode": "paper", "strategy": SPEC})
        assert r.status_code == 200, r.text
        tid = r.json()["id"]
        assert c.post(f"/forward/{tid}/stop", headers=H).json()["status"] == "stopped"
        assert c.post(f"/forward/{tid}/start", headers=H).json()["status"] == "running"
        lst = c.get("/forward", headers=H).json()["tests"]
        assert lst[0]["id"] == tid and lst[0]["mode"] == "paper"
        cmp_ = c.get(f"/forward/{tid}/compare", headers=H).json()
        assert "ready" in cmp_
        assert c.delete(f"/forward/{tid}", headers=H).json()["ok"]
        assert c.get(f"/forward/{tid}", headers=H).status_code == 404
        assert c.post("/forward", headers=H, json={"account_id": "a0", "symbol": "XAUUSD", "strategy": {"stop": {"atr": 1}}}).status_code == 400
    # a demo MT5 account (a real broker) never takes a paper forward test
    eng2, _ = make(None, platform="mt5")
    runner = fw.ForwardRunner(eng2)
    eng2.accounts["a0"] = type("RT", (), {"cfg": AccountConfig(id="a0", name="x", platform="mt5")})()
    with pytest.raises(Exception) as e:
        run(runner.create(fw.ForwardBody(account_id="a0", symbol="XAUUSD", mode="paper", strategy=SPEC)))
    assert "simulator" in str(e.value.detail)


def test_forward_paper_mode_places_on_the_simulator(tmp_path):
    bars = [{"time": T0 - (300 - i) * 15 * MIN, **{k: v for k, v in b.items() if k != "time"}} for i, b in enumerate(_walk(300, seed=11))]
    eng, sim = make(tmp_path)
    run(eng.start(poll=False))
    sim.set_price("XAUUSD", bars[-1]["close"], bars[-1]["close"] + 0.2)
    rr = Replay(eng, bars, 120)
    tid = run(rr.create(fw.ForwardBody(account_id="a0", symbol="XAUUSD", timeframe="15", mode="paper",
                                       strategy={**SPEC, "stop": {"points": 50}, "target": {"points": 50}})))["id"]
    placed = []
    orig = eng.place

    async def spy(req, *a, **k):
        placed.append(req)
        return await orig(req, *a, **k)
    eng.place = spy
    for k in range(121, 300):
        rr.upto = k
        run(rr.step(tid))
    assert placed and all(p.account_id == "a0" and p.comment == "forward test" for p in placed)
    run(eng.stop())


def test_mt5_quote_ticks_returns_bid_and_ask_in_utc():
    from test_mt5_adapter import FakeMT5, broker

    class TickFake(FakeMT5):
        COPY_TICKS_ALL = -1

        def copy_ticks_range(self, sym, start, end, flags):
            self.flags = flags
            base = int(start.timestamp() * 1000)
            rows = [(base + 1000, 2650.0, 2650.3), (base + 2000, 0.0, 0.0), (base + 3000, 2650.1, 2650.2)]
            return np.array(rows, dtype=[("time_msc", "i8"), ("bid", "f8"), ("ask", "f8")])

    fake = TickFake(offset_s=7200)
    b = broker(fake)
    t0 = int(time.time() * 1000) - 60_000
    out = b.quote_ticks("XAUUSD", t0, t0 + 10_000, 0)
    assert fake.flags == -1 and len(out) == 2  # the empty quote is dropped
    assert out[0] == (t0 + 1000, 2650.0, 2650.3)  # server time converted back to UTC
