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
