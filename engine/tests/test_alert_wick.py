"""Wick-safe alerts (ROADMAP: "Alerts never miss a wick"): a price-level crossing on `trigger: tick`
fires when the high/low since the last pass reached across the level, not only the close."""
import asyncio

from tt_engine import wick
from tt_engine.alerts import AlertRule, AlertService
from tt_engine.db import Store

M = 60_000
T0 = 1_766_400_000_000  # a minute boundary (2025-12-22 10:40 UTC)
NOW = T0 + 10 * M


def bar(t, o, h, lo, c):
    return {"time": t, "open": o, "high": h, "low": lo, "close": c, "volume": 1}


def flat(n, price=2640.0, t0=T0, step=M):
    return [bar(t0 + i * step, price, price + 1, price - 1, price) for i in range(n)]


class Feed:
    def __init__(self):
        self.bars = {}
        self.calls = []

    async def fetch(self, acc, sym, tf, limit):
        self.calls.append(tf)
        return self.bars[tf]


def svc(feed, store=None, tape=None):
    events = []
    s = AlertService(store or Store(":memory:"), feed.fetch, events.append, tape=tape)
    return s, events


def rule(op=">", level=2650.0, tf="1", freq="every_time", **kw):
    return AlertRule(account_id="paper", symbol="XAUUSD", timeframe=tf, frequency=freq,
                     condition={"left": {"src": "close"}, "op": op, "right": {"value": level}}, **kw)


def run(coro):
    return asyncio.run(coro)


def test_level_rule_detection():
    assert wick.leaves({"left": {"src": "close"}, "op": ">", "right": {"value": 1}})[0].op == ">"
    assert wick.leaves({"left": {"value": 1}, "op": "crosses_above", "right": {"src": "close"}})[0].op == "crosses_below"
    assert wick.leaves({"left": {"src": "close"}, "op": "<", "right": 5})[0].level(0) == 5
    assert len(wick.leaves({"any": [{"left": {"src": "close"}, "op": ">", "right": 2},
                                    {"left": {"src": "close"}, "op": "<", "right": 1}]})) == 2
    assert wick.leaves({"left": {"src": "close"}, "op": ">", "right": {"ind": "ema", "len": 20}}) is None
    assert wick.leaves({"all": [{"left": {"src": "close"}, "op": ">", "right": 2}]}) is None
    assert wick.leaves({"left": {"src": "high"}, "op": ">", "right": 2}) is None


def test_spike_through_and_back_between_passes_fires_once():
    feed = Feed()
    s, ev = svc(feed)
    s.save(rule(">", 2650.0))
    feed.bars["1"] = flat(5)

    async def go():
        assert await s.check_all(NOW) == 0  # arms
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2641)]  # same forming bar, spiked to 2655 and back
        assert await s.check_all(NOW + 2000) == 1
        assert await s.check_all(NOW + 4000) == 0  # same data: no double fire
        assert await s.check_all(NOW + 6000) == 0
    run(go())
    assert len(ev) == 1 and ev[0]["wick"] is True and "2655" in ev[0]["message"] and "now 2641" in ev[0]["message"]


def test_no_cross_no_fire_and_close_only_crossing_still_fires():
    feed = Feed()
    s, ev = svc(feed)
    s.save(rule(">", 2650.0))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2649.9, 2639, 2645)]
        assert await s.check_all(NOW + 2000) == 0
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2652, 2639, 2651)]
        assert await s.check_all(NOW + 4000) == 1
    run(go())
    assert ev[0]["wick"] is False and "@ 2651" in ev[0]["message"]


def test_both_directions_and_crosses():
    feed = Feed()
    s, ev = svc(feed)
    down = s.save(rule("<", 2630.0))
    cross = s.save(rule("crosses", 2650.0))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        # a new bar opened after the pass: its whole range counts; it dipped to 2628 and spiked to 2651
        feed.bars["1"] = flat(5) + [bar(T0 + 5 * M, 2640, 2651, 2628, 2640)]
        assert await s.check_all(NOW + 2000) == 2
    run(go())
    assert {e["alert_id"] for e in ev} == {down.id, cross.id}


def test_restart_does_not_fire_on_old_history():
    store = Store(":memory:")
    feed = Feed()
    s, _ = svc(feed, store)
    s.save(rule(">", 2650.0))
    feed.bars["1"] = flat(5)
    run(s.check_all(NOW))
    # engine restarts; the history now shows a spike that happened while it was down
    feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2660, 2639, 2641)]
    s2, ev2 = svc(feed, store)

    async def go():
        assert await s2.check_all(NOW + 60_000) == 0  # first pass after start only arms
        assert await s2.check_all(NOW + 62_000) == 0
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2661, 2639, 2641)]  # a new high after the pass
        assert await s2.check_all(NOW + 64_000) == 1
    run(go())
    assert len(ev2) == 1


def test_long_gap_between_passes_rearms_without_firing():
    feed = Feed()
    s, _ = svc(feed)
    s.save(rule(">", 2650.0))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(5) + [bar(T0 + 5 * M, 2640, 2660, 2639, 2641)]
        assert await s.check_all(NOW + wick.MAX_GAP_MS + 1) == 0
    run(go())


def test_higher_timeframe_rule_uses_m1_bars():
    feed = Feed()
    s, ev = svc(feed)
    s.save(rule(">", 2650.0, tf="60"))
    h1 = [bar(T0 - 3600_000 * (3 - i), 2640, 2641, 2639, 2640) for i in range(3)]
    # the forming H1 bar already reached 2655 earlier in the hour; the price is back at 2640
    feed.bars["60"] = h1 + [bar(T0, 2640, 2655, 2639, 2640)]
    feed.bars["1"] = flat(5)

    async def go():
        assert await s.check_all(NOW) == 0
        # between passes price went back up to 2652 inside a new minute: the H1 high (2655) did not move
        feed.bars["1"] = flat(5) + [bar(T0 + 5 * M, 2640, 2652, 2639, 2641)]
        feed.bars["60"] = h1 + [bar(T0, 2640, 2655, 2639, 2641)]
        assert await s.check_all(NOW + 2000) == 1
    run(go())
    assert "1" in feed.calls and "60" in feed.calls and "2652" in ev[0]["message"]


def test_tick_tape_catches_a_spike_inside_the_same_minute():
    feed = Feed()
    tape = wick.TickTape()
    s, ev = svc(feed, tape=tape)
    s.save(rule(">", 2650.0))
    # the forming minute already traded 2655 before the first pass
    feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2640)]

    async def go():
        assert await s.check_all(NOW) == 0
        for p in (2645.0, 2651.5, 2642.0):  # back up through 2650 and down again, below the minute's high
            tape.observe({"type": "tick", "account_id": "paper", "symbol": "XAUUSD", "bid": p, "ask": p + 0.2, "time_ms": T0 + 4 * M + 30_000})
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2642)]
        assert await s.check_all(NOW + 2000) == 1
        assert await s.check_all(NOW + 4000) == 0  # ticks already used
    run(go())
    assert "2651.5" in ev[0]["message"]


def test_tape_ignores_other_symbols_and_non_tick_events():
    tape = wick.TickTape()
    tape.observe({"type": "account", "bid": 1})
    tape.observe({"type": "tick", "account_id": "paper", "symbol": "EURUSD", "bid": 1.1, "ask": 1.2, "time_ms": 1})
    assert tape.pieces(("paper", "XAUUSD"), 0) == [] and len(tape.pieces(("paper", "EURUSD"), 0)) == 1


def test_once_per_bar_fires_once_per_bar_with_wicks():
    feed = Feed()
    s, ev = svc(feed)
    s.save(rule("crosses_above", 2650.0, freq="once_per_bar"))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2641)]
        assert await s.check_all(NOW + 2000) == 1
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2657, 2639, 2641)]  # second spike, same bar
        assert await s.check_all(NOW + 4000) == 0
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2657, 2639, 2641), bar(T0 + 5 * M, 2641, 2653, 2640, 2642)]
        assert await s.check_all(NOW + 6000) == 1  # next bar
    run(go())
    assert len(ev) == 2


def test_once_switches_off_after_a_wick():
    feed = Feed()
    s, _ = svc(feed)
    s.save(rule(">", 2650.0, freq="once"))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2641)]
        assert await s.check_all(NOW + 2000) == 1
        feed.bars["1"] = flat(5) + [bar(T0 + 5 * M, 2641, 2670, 2640, 2642)]
        assert await s.check_all(NOW + 4000) == 0
    run(go())
    assert s.list()[0]["active"] is False


def test_rule_already_past_the_level_does_not_fire_until_rearmed():
    feed = Feed()
    s, _ = svc(feed)
    s.save(rule(">", 2650.0))
    feed.bars["1"] = flat(5, price=2660.0)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(4, price=2660.0) + [bar(T0 + 4 * M, 2660, 2670, 2659, 2665)]
        assert await s.check_all(NOW + 2000) == 0  # it was already above: no edge
        feed.bars["1"] = flat(4, price=2660.0) + [bar(T0 + 4 * M, 2660, 2670, 2645, 2646)]
        assert await s.check_all(NOW + 4000) == 0  # back below: re-armed
        feed.bars["1"] = flat(4, price=2660.0) + [bar(T0 + 4 * M, 2660, 2671, 2645, 2646)]
        assert await s.check_all(NOW + 6000) == 1
    run(go())


def test_drawn_line_level_uses_the_line_at_the_bar_time():
    feed = Feed()
    s, ev = svc(feed)
    # a rising line: 2650 at T0, +1 per minute
    s.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="1", frequency="every_time",
                     condition={"left": {"src": "close"}, "op": "crosses_above", "right": {"line": [T0, 2650, T0 + M, 2651]}}))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(5) + [bar(T0 + 5 * M, 2640, 2654.5, 2639, 2641)]  # line is 2655 here: no
        assert await s.check_all(NOW + 2000) == 0
        feed.bars["1"] = flat(5) + [bar(T0 + 5 * M, 2640, 2655.5, 2639, 2641)]
        assert await s.check_all(NOW + 4000) == 1
    run(go())


def test_indicator_rule_keeps_close_only_check():
    feed = Feed()
    s, ev = svc(feed)
    s.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="1", frequency="every_time",
                     condition={"left": {"src": "close"}, "op": ">", "right": {"ind": "sma", "len": 3}}))
    feed.bars["1"] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars["1"] = flat(4) + [bar(T0 + 4 * M, 2640, 2700, 2639, 2640)]  # wick only: SMA rule ignores it
        assert await s.check_all(NOW + 2000) == 0
        assert "1" in feed.calls and feed.calls.count("1") == 2  # no extra M1 fetch for a 1-minute rule
    run(go())


def test_tape_drains_an_event_queue_without_waiting():
    q = asyncio.Queue()
    for p in (1.0, 2.0):
        q.put_nowait({"type": "tick", "account_id": "a", "symbol": "S", "bid": p, "ask": p, "time_ms": 1})
    q.put_nowait({"type": "account"})
    tape = wick.TickTape()
    assert tape.drain(q) == 3 and q.empty() and [x[1] for x in tape.pieces(("a", "S"), 0)] == [2.0, 1.0]
