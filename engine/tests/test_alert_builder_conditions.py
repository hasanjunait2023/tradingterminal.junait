"""UX-12 acceptance: the exact condition shape the desktop builder emits
(price crosses 2650 AND RSI(14) < 30) fires once; an expired rule never fires."""
import asyncio

from tt_engine.alerts import AlertRule, AlertService
from tt_engine.db import Store


def bars(closes):
    return [{"time": i * 300_000, "open": c, "high": c, "low": c, "close": c, "volume": 1}
            for i, c in enumerate(closes)]


# falling series keeps RSI low, last bar crosses 2650 upward
CLOSES = [2720 - 2 * i for i in range(36)] + [2651]  # falls to 2650 (RSI ~0), then crosses up
COND = {"all": [{"left": {"src": "close"}, "op": "crosses_above", "right": {"value": 2650}},
                {"left": {"ind": "rsi", "len": 14}, "op": "<", "right": {"value": 30}}]}


def make(feed):
    events = []

    async def fetch(acc, sym, tf, limit):
        return feed["bars"]

    return AlertService(Store(":memory:"), fetch, events.append), events


def test_builder_two_condition_alert_fires_once():
    feed = {"bars": bars(CLOSES[:-1])}
    svc, events = make(feed)
    svc.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="5", condition=COND,
                       trigger="bar_close", frequency="once", delivery=["app"]))

    async def go():
        assert await svc.check_all() == 0
        feed["bars"] = bars(CLOSES + [2653])
        assert await svc.check_all() == 1
        assert await svc.check_all() == 0  # once: switched itself off
    asyncio.run(go())
    assert len(events) == 1 and events[0]["type"] == "alert"


def test_expired_alert_never_fires_and_switches_off():
    feed = {"bars": bars(CLOSES + [2653])}
    svc, events = make(feed)
    svc.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="5", condition=COND,
                       trigger="bar_close", frequency="once", delivery=["app"], expires_ms=1_000))
    assert asyncio.run(svc.check_all(now=2_000)) == 0
    assert events == []
    assert svc.list()[0]["active"] is False


def _bars(closes, vols=None, start=0):
    return [{"time": start + i * 60_000, "open": c, "high": c, "low": c, "close": c,
             "volume": (vols[i] if vols else 100)} for i, c in enumerate(closes)]


def test_alert_catalog_conditions():
    from tt_engine import conditions as cnd
    # channel enter/exit
    b = _bars([90, 100, 110, 100])
    assert list(cnd.evaluate(b, {"channel": {"upper": {"value": 105}, "lower": {"value": 95}}, "mode": "enter"})) == [False, True, False, True]
    assert list(cnd.evaluate(b, {"channel": {"upper": {"value": 105}, "lower": {"value": 95}}, "mode": "exit"})) == [False, False, True, False]
    # % move, volume spike, touch
    assert cnd.evaluate(_bars([100, 101]), {"move": {"pct": 0.5, "bars": 1, "dir": "up"}})[-1]
    assert cnd.evaluate(_bars([1]*5, [10, 10, 10, 10, 100]), {"volume_spike": {"mult": 2, "len": 5}})[-1]
    assert cnd.evaluate(_bars([100.04]), {"touch": {"line": [0, 100, 60_000, 100], "tol_pct": 0.05}})[-1]
    # session open edge (London 07:00 UTC) + time alert
    b = _bars([1, 1], start=6 * 3600_000 + 59 * 60_000)
    assert list(cnd.evaluate(b, {"session_event": {"session": "London", "edge": "open"}})) == [False, True]
    assert list(cnd.evaluate(b, {"time_alert": {"utc": "07:00"}})) == [False, True]
    # context events: no context = False, with context = truth
    assert not cnd.evaluate(b, {"event": {"kind": "signals_go", "symbol": "USDJPY"}}).any()
    ctx = {"signals_go": ["USD/JPY"], "spread_pips": 3, "news_minutes": 10,
           "position_near_sl_pct": 0.05, "orderflow": {"absorption": 50}}
    for cond in ({"event": {"kind": "signals_go", "symbol": "USDJPY"}},
                 {"event": {"kind": "spread", "min_pips": 2}},
                 {"event": {"kind": "news", "within_min": 30}},
                 {"event": {"kind": "position_near", "level": "sl", "within_pct": 0.1}},
                 {"event": {"kind": "orderflow", "metric": "absorption", "min": 10}}):
        assert cnd.evaluate(b, cond, context=ctx).all(), cond
        assert cnd.describe(cond)
