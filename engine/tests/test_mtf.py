"""Multi-timeframe conditions (ROADMAP 11): each operand may name its own timeframe; the other timeframe's series is
computed on its closed bars only and stepped onto the rule's bars, so there is no look-ahead; works in alerts and
the screener."""
import asyncio

import numpy as np
import pytest
from fastapi.testclient import TestClient

from tt_engine import conditions as cnd
from tt_engine import mtf
from tt_engine.alerts import AlertRule, AlertService
from tt_engine.db import Store

M = 60_000
H = 3_600_000
T0 = 1_766_397_600_000  # 2025-12-22 10:00 UTC, an hour boundary
assert T0 % H == 0


def bar(t, c, o=None, h=None, lo=None):
    o = c if o is None else o
    return {"time": t, "open": o, "high": max(o, c) if h is None else h, "low": min(o, c) if lo is None else lo,
            "close": c, "volume": 1}


def m5_series(closes, t0=T0):
    return [bar(t0 + i * 5 * M, c) for i, c in enumerate(closes)]


def to_h1(m5):
    out = {}
    for b in m5:
        k = b["time"] // H * H
        if k not in out:
            out[k] = dict(b, time=k)
        else:
            o = out[k]
            o.update(high=max(o["high"], b["high"]), low=min(o["low"], b["low"]), close=b["close"])
    return [out[k] for k in sorted(out)]


def run(coro):
    return asyncio.run(coro)


# ----- alignment ------------------------------------------------------------------------------------------------
def test_align_uses_last_closed_htf_bar_only():
    base = m5_series([1.0] * 36)  # 10:00 .. 12:55
    h1 = to_h1(base)  # 10:00, 11:00, 12:00
    now = T0 + 2 * H + 57 * M  # 12:57: the 12:00 H1 bar is still forming
    closed = mtf.closed_bars(h1, "60", now)
    assert [b["time"] for b in closed] == [T0, T0 + H]
    idx = mtf.align(base, "5", closed, "60", now)
    # M5 bars that close before 11:00 have no closed H1 bar yet
    assert list(idx[:11]) == [-1] * 11
    # the 10:55 bar closes at 11:00, the same instant the 10:00 H1 bar closes: that H1 bar is known
    assert idx[11] == 0
    assert idx[23] == 1  # 11:55 closes at 12:00
    assert idx[-1] == 1  # the forming 12:55 bar, evaluated at 12:57: the 12:00 H1 bar is not closed


def test_forming_htf_bar_never_changes_the_result():
    closes = [100.0 + i * 0.1 for i in range(36)]
    base = m5_series(closes)
    h1 = to_h1(base)
    now = T0 + 2 * H + 57 * M
    cond = {"left": {"src": "close", "tf": "60"}, "op": ">", "right": {"value": 101.0}}
    a = mtf.evaluate(base, "5", cond, {"60": h1}, now)
    spiked = [dict(b) for b in h1]
    spiked[-1].update(close=999.0, high=999.0)  # the forming H1 bar shoots up
    b = mtf.evaluate(base, "5", cond, {"60": spiked}, now)
    assert (a == b).all()
    # the value stepped in is the closed 11:00 H1 bar's close (its last M5 close, 100 + 23 * 0.1 = 102.3 > 101)
    assert a[-1] and a.dtype == bool and len(a) == len(base)
    # bars before 11:00 have only the 10:00 H1 bar (close 101.1 > 101) from 11:00 on, nothing before
    assert not a[:11].any() and a[11]
    assert cnd.TF_HOOK.get() is None  # the hook never leaks out of an evaluation


def test_htf_series_is_computed_on_htf_bars_and_stepped():
    rng = np.random.default_rng(1)
    closes = list(100 + np.cumsum(rng.normal(0, 0.3, 12 * 40)))
    base = m5_series(closes)
    h1 = to_h1(base)
    now = int(base[-1]["time"]) + 2 * M  # last M5 forming, last H1 forming
    probe = {"left": {"ind": "ema", "len": 5, "tf": "60"}, "op": ">", "right": {"value": -1e9}}
    truth = mtf.evaluate(base, "5", probe, {"60": h1}, now)
    closed = mtf.closed_bars(h1, "60", now)
    ema = cnd.ema(np.array([b["close"] for b in closed]), 5)
    idx = mtf.align(base, "5", closed, "60", now)
    expect = np.array([(i >= 0 and not np.isnan(ema[i])) for i in idx])
    assert (truth == expect).all() and truth[-1]


def test_rising_compares_one_htf_bar_ago_not_one_rule_bar_ago():
    # H1 closes step up each hour; inside the hour the M5 closes are flat, so a one-M5-bar shift would say "not rising"
    closes = []
    for h in range(30):
        closes += [100.0 + h] * 12
    base = m5_series(closes)
    h1 = to_h1(base)
    now = int(base[-1]["time"]) + 5 * M + 1  # every bar closed
    cond = {"left": {"src": "close", "tf": "60"}, "op": "rising"}
    out = mtf.evaluate(base, "5", cond, {"60": h1}, now)
    assert out[-30:].all()
    naive = {"left": {"src": "close", "tf": "60"}, "op": ">", "right": {"of": {"src": "close", "tf": "60"}, "shift": 1}}
    # spelled out by hand ("H1 close > H1 close one bar ago", the shift written around the H1 operand): same answer,
    # the shift is taken in the operand's timeframe (one H1 bar), never one M5 bar of a stepped series
    assert (mtf.evaluate(base, "5", naive, {"60": h1}, now) == out).all()
    outer = {"left": {"src": "close", "tf": "60"}, "op": ">", "right": {"of": {"src": "close"}, "shift": 1, "tf": "60"}}
    assert (mtf.evaluate(base, "5", outer, {"60": h1}, now) == out).all()
    falling = mtf.evaluate(base, "5", {"left": {"src": "close", "tf": "60"}, "op": "falling"}, {"60": h1}, now)
    assert not falling.any()


def test_mtf_ema_method_condition():
    rng = np.random.default_rng(7)
    closes = list(2600 + np.cumsum(rng.normal(0.05, 1.0, 12 * 80)))
    base = m5_series(closes)
    h1 = to_h1(base)
    now = int(base[-1]["time"]) + 5 * M
    trend = {"left": {"ind": "ema", "len": 50, "tf": "60"}, "op": "rising"}
    cross = {"left": {"ind": "ema", "len": 9}, "op": "crosses_above", "right": {"ind": "ema", "len": 21}}
    both = mtf.evaluate(base, "5", {"all": [trend, cross]}, {"60": h1}, now)
    a = mtf.evaluate(base, "5", trend, {"60": h1}, now)
    b = cnd.evaluate(base, cross)
    assert (both == (a & b)).all() and b.any()
    assert cnd.describe({"all": [trend, cross]}) == "(H1 EMA(50) rising) AND (EMA(9) crosses above EMA(21))"


def test_same_timeframe_operand_is_plain():
    base = m5_series([1.0 + i for i in range(40)])
    cond = {"left": {"ind": "sma", "len": 3, "tf": "5"}, "op": ">", "right": {"ind": "sma", "len": 10}}
    assert (mtf.evaluate(base, "5", cond, {}, T0 + 10 * H) ==
            cnd.evaluate(base, {"left": {"ind": "sma", "len": 3}, "op": ">", "right": {"ind": "sma", "len": 10}})).all()


def test_validation():
    ok = {"left": {"ind": "ema", "len": 50, "tf": "1h"}, "op": "rising"}
    mtf.validate(ok, "5")
    assert mtf.other_timeframes(ok, "5") == ["60"]
    for bad, msg in [
        ({"left": {"src": "close", "tf": "100T"}, "op": ">", "right": 1}, "tick"),
        ({"left": {"src": "close", "tf": "7x"}, "op": ">", "right": 1}, "unknown timeframe"),
        ({"left": {"ind": "ema", "src": {"src": "close", "tf": "15"}, "tf": "60"}, "op": ">", "right": 1}, "inside"),
        ({"left": {"src": "close"}, "op": ">", "right": 1, "tf": "60"}, "each operand"),
        ({"all": [{"left": {"src": "close", "tf": t}, "op": ">", "right": 1} for t in ("15", "30", "60", "240", "D")]}, "at most"),
        ({"left": {"src": "close"}, "op": "rising", "bars": 0}, "rising"),
    ]:
        with pytest.raises(cnd.ConditionError, match=msg):
            mtf.validate(bad, "5")
    # outside alerts and the screener (backtester, forward tests) a timeframe operand is refused, not mis-computed
    with pytest.raises(cnd.ConditionError, match="alerts and the screener"):
        cnd.evaluate(m5_series([1.0] * 5), ok)


def test_month_and_day_close_times():
    jan = 1_767_225_600_000  # 2026-01-01 00:00 UTC
    assert mtf.close_times([{"time": jan}], "M", 0)[0] == jan + 31 * 86_400_000
    feb_server = jan + 31 * 86_400_000 - 2 * H  # a GMT+2 server's February bar opens 22:00 UTC on 31 Jan
    assert mtf.close_times([{"time": feb_server}], "M", 0)[0] == feb_server + 28 * 86_400_000
    assert mtf.close_times([{"time": jan}], "1D", 0)[0] == jan + 86_400_000
    ticks = mtf.close_times([{"time": 10}, {"time": 50}], "100T", 70)
    assert list(ticks) == [50, 70]


def test_limits():
    cond = {"all": [{"left": {"ind": "ema", "len": 200, "tf": "240"}, "op": "rising"},
                    {"left": {"ind": "rsi", "len": 14}, "op": "<", "right": 30}]}
    assert mtf.base_limit(cond) == 150
    assert mtf.other_limit(cond, "240", "5", 600) <= mtf.MAX_HTF_BARS
    assert mtf.other_limit(cond, "240", "5", 600) >= mtf.warmup(201)


# ----- alerts ---------------------------------------------------------------------------------------------------
class Feed:
    def __init__(self):
        self.bars = {}
        self.calls = []

    async def fetch(self, acc, sym, tf, limit):
        self.calls.append((sym, tf, limit))
        return self.bars[tf]


def test_alert_fires_only_when_the_htf_bar_has_closed():
    feed = Feed()
    ev = []
    s = AlertService(Store(":memory:"), feed.fetch, ev.append)
    s.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="5", trigger="bar_close", frequency="every_time",
                     condition={"left": {"src": "close", "tf": "60"}, "op": ">", "right": {"value": 2650}}))
    closes = [2640.0] * 23 + [2660.0] * 3  # the 11:00 hour (forming) jumps above 2650 at 11:55..12:05
    base = m5_series(closes)  # 10:00 .. 12:05

    async def go():
        feed.bars["5"] = base[:24]  # last bar 11:55 forming
        feed.bars["60"] = to_h1(base[:24])
        now = T0 + H + 57 * M
        assert await s.check_all(now) == 0  # arms on the 11:50 bar
        feed.bars["5"] = base[:25]  # 12:00 bar forming; 11:55 closed (closes 12:00) and the 11:00 H1 bar closed
        feed.bars["60"] = to_h1(base[:25])
        assert await s.check_all(T0 + 2 * H + 1 * M) == 1
    run(go())
    assert len(ev) == 1
    assert ("XAUUSD", "60", mtf.other_limit({"left": {"src": "close", "tf": "60"}}, "60", "5", 24)) in feed.calls


def test_alert_forming_htf_spike_does_not_fire():
    feed = Feed()
    ev = []
    s = AlertService(Store(":memory:"), feed.fetch, ev.append)
    s.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="5", trigger="tick", frequency="every_time",
                     condition={"left": {"ind": "sma", "len": 1, "tf": "60"}, "op": ">", "right": {"value": 2650}}))
    base = m5_series([2640.0] * 20)  # 10:00 .. 11:35

    async def go():
        feed.bars["5"] = base
        feed.bars["60"] = to_h1(base)
        assert await s.check_all(T0 + H + 37 * M) == 0
        spiked = to_h1(base)
        spiked[-1].update(close=2700.0, high=2700.0)  # the forming 11:00 H1 bar is above the level
        feed.bars["60"] = spiked
        assert await s.check_all(T0 + H + 39 * M) == 0
    run(go())
    assert ev == []


def test_save_validates_mtf():
    s = AlertService(Store(":memory:"), Feed().fetch, lambda e: None)
    with pytest.raises(cnd.ConditionError):
        s.save(AlertRule(account_id="a", symbol="X", condition={"left": {"src": "close", "tf": "100T"}, "op": ">", "right": 1}))
    r = s.save(AlertRule(account_id="a", symbol="X", timeframe="5",
                         condition={"left": {"ind": "ema", "len": 50, "tf": "60"}, "op": "rising"}))
    assert s.list()[0]["description"] == "H1 EMA(50) rising" and r.id


# ----- screener -------------------------------------------------------------------------------------------------
def test_screener_with_mtf_condition():
    from tt_engine.brokers.sim import SimBroker
    from tt_engine.brokers.worker import InProcessWorker
    from tt_engine.config import Settings
    from tt_engine.db import now_ms
    from tt_engine.engine import Engine
    from tt_engine.models import AccountConfig
    from tt_engine.server import create_app

    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=60 * 24 * 3, seed=5)
    eng = Engine(Settings(accounts=[AccountConfig(id="a", name="A", platform="sim", kind="demo")]), Store(":memory:"),
                 lambda cfg: InProcessWorker(sim))
    tok = "s" * 32
    hdr = {"X-TT-Token": tok}
    cond = {"left": {"ind": "ema", "len": 20, "tf": "60"}, "op": "rising"}
    with TestClient(create_app(eng, tok)) as c:
        rows = c.post("/screener", headers=hdr, json={"account_id": "a", "symbols": ["XAUUSD", "EURUSD"], "timeframe": "5",
                                                       "condition": cond}).json()
        assert {r["symbol"] for r in rows} == {"XAUUSD", "EURUSD"}
        for r in rows:
            assert "match" in r, r
            b5 = c.get(f"/bars?account_id=a&symbol={r['symbol']}&timeframe=5&limit=300", headers=hdr).json()
            b60 = c.get(f"/bars?account_id=a&symbol={r['symbol']}&timeframe=60&limit=200", headers=hdr).json()
            assert r["match"] == mtf.match_last(b5, "5", cond, {"60": b60}, now_ms())
        bad = c.post("/screener", headers=hdr, json={"account_id": "a", "symbols": ["XAUUSD"], "timeframe": "5",
                                                      "condition": {"left": {"src": "close", "tf": "100T"}, "op": ">", "right": 1}})
        assert bad.status_code == 400 and "tick" in bad.text
