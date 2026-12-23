"""Alert messages with placeholders and watchlist alerts (ROADMAP 10)."""
import asyncio

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from tt_engine import alert_multi, alert_text
from tt_engine.alerts import AlertRule, AlertService
from tt_engine.db import Store

M = 60_000
T0 = 1_766_400_000_000  # 2025-12-22 10:40 UTC
NOW = T0 + 10 * M


def bar(t, o, h, lo, c, v=1):
    return {"time": t, "open": o, "high": h, "low": lo, "close": c, "volume": v}


def flat(n, price=2640.0, t0=T0):
    return [bar(t0 + i * M, price, price + 1, price - 1, price) for i in range(n)]


def run(coro):
    return asyncio.run(coro)


class Feed:
    def __init__(self):
        self.bars = {}  # (symbol, tf) -> bars
        self.calls = []
        self.fail = set()

    async def fetch(self, acc, sym, tf, limit):
        self.calls.append((sym, tf, limit))
        if sym in self.fail:
            raise RuntimeError(f"unknown symbol {sym}")
        return self.bars[(sym, tf)]


def svc(feed, store=None, ctx=None):
    ev = []
    s = AlertService(store or Store(":memory:"), feed.fetch, ev.append)
    if ctx is not None:
        async def context(acc, sym):
            return ctx.get(sym, {})
        s.context = context
    return s, ev


# ----- placeholders -------------------------------------------------------------------------------------------
def getter(**kw):
    base = dict(symbol="XAUUSD", name="", account="Exness demo", timeframe="5", watchlist="", condition={"left": {"src": "close"}, "op": ">", "right": {"value": 2650}},
                price=2655.123, bars=[bar(T0, 2640, 2656, 2639, 2654.5), bar(T0 + M, 2654.5, 2660, 2650, 2655.25)], level=2650.0,
                digits=2, now=T0, tz_min=360)
    base.update(kw)
    return alert_text.values(**base)


def test_render_whitelist_and_formatting():
    t = alert_text.render("{{symbol}} {{ close }} at {{time}} on {{timeframe}} ({{account}}) lvl {{level}} p {{price}}", getter())
    assert t == "XAUUSD 2655.25 at 2025-12-22 16:40:00 UTC+6 on M5 (Exness demo) lvl 2650.00 p 2655.12"
    fx = alert_text.render("{{close}}", getter(symbol="EURUSD", digits=5, bars=[bar(T0, 1.1, 1.2, 1.0, 1.04321)]))
    assert fx == "1.04321"
    assert alert_text.render("{{change_pct}}%", getter()) == "+0.03%"
    assert alert_text.render("{{rsi}}", getter()) == "—"  # not enough bars: a dash, never an error
    many = [bar(T0 + i * M, 100 + i, 101 + i, 99 + i, 100 + i) for i in range(40)]
    assert alert_text.render("{{rsi}}", getter(bars=many)) == "100.0"
    assert alert_text.render("{{condition}}", getter()) == "close > 2650"
    assert alert_text.render("{{time}}", getter(tz_min=-150)).endswith("UTC-2:30")


def test_unknown_kept_and_no_injection():
    t = alert_text.render("{{symbol}} {{bogus}} {{ __class__ }} {{close|upper}} {close}", getter())
    assert t == "XAUUSD {{bogus}} {{ __class__ }} {{close|upper}} {close}"
    assert alert_text.unknown("{{a}} {{symbol}} {{a}} {{b_2}}") == ["a", "b_2"]
    # a value that holds placeholder text is not filled in again; control characters are stripped
    t = alert_text.render("{{account}} / {{name}}", getter(account="{{close}}\x07\nx", name="{{price}}"))
    assert t == "{{close}} x / {{price}}"
    # nothing is evaluated: format specs, attribute access and expressions are just text
    for evil in ("{{symbol.__class__}}", "{{7*7}}", "{{close:.99f}}", "{{ symbol() }}", "{%for x in y%}"):
        assert alert_text.render(evil, getter()) == evil
    long = alert_text.render("{{symbol}}" * 400, getter())
    assert len(long) == alert_text.MAX_TEXT
    assert len(alert_text.render("{{account}}", getter(account="A" * 5000))) == alert_text.MAX_VALUE


def test_digits_from_bars_when_unknown():
    assert alert_text.infer_digits([bar(0, 1.1, 1.2, 1.0, 1.08765)]) == 5
    assert alert_text.render("{{close}}", getter(digits=None, bars=[bar(0, 2650.1, 2650.5, 2649.9, 2650.25)])) == "2650.25"


def test_alert_fires_with_filled_message_everywhere():
    feed = Feed()
    sent = []

    class Http:
        async def post(self, url, json):
            sent.append((url, json))

            class R:
                status_code = 200
            return R()

    store = Store(":memory:")
    ev = []
    s = AlertService(store, feed.fetch, ev.append, http=Http())

    async def context(acc, sym):
        return {"account": "Exness Pro", "digits": 2}
    s.context = context
    s.save(AlertRule(account_id="paper", symbol="XAUUSD", timeframe="1", frequency="every_time",
                     delivery=["app", "webhook"], webhook_url="https://example.invalid/hook",
                     message="{{symbol}} above {{level}} ({{price}}) on {{account}} {{oops}}",
                     condition={"left": {"src": "close"}, "op": ">", "right": {"value": 2650}}))
    feed.bars[("XAUUSD", "1")] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars[("XAUUSD", "1")] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2652)]
        assert await s.check_all(NOW + 2000) == 1
    run(go())
    want = "XAUUSD above 2650.00 (2652.00) on Exness Pro {{oops}}"
    assert ev[0]["message"] == want
    assert sent[0][1]["message"] == want
    assert s.log()[0]["message"] == want


def test_old_messages_unchanged():
    feed = Feed()
    s, ev = svc(feed)
    s.save(AlertRule(account_id="paper", symbol="XAUUSD", frequency="every_time", message="gold!",
                     condition={"left": {"src": "close"}, "op": ">", "right": {"value": 2650}}))
    feed.bars[("XAUUSD", "1")] = flat(5)

    async def go():
        await s.check_all(NOW)
        feed.bars[("XAUUSD", "1")] = flat(4) + [bar(T0 + 4 * M, 2640, 2655, 2639, 2652)]
        await s.check_all(NOW + 2000)
    run(go())
    assert ev[0]["message"] == "gold! @ 2652"


def test_preview_route():
    from tt_engine.brokers.sim import SimBroker
    from tt_engine.brokers.worker import InProcessWorker
    from tt_engine.config import Settings
    from tt_engine.db import now_ms
    from tt_engine.engine import Engine
    from tt_engine.models import AccountConfig
    from tt_engine.server import create_app

    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=300, seed=3)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    eng = Engine(Settings(accounts=[AccountConfig(id="a", name="My demo", platform="sim", kind="demo")]), Store(":memory:"),
                 lambda cfg: InProcessWorker(sim))
    tok = "p" * 32
    h = {"X-TT-Token": tok}
    with TestClient(create_app(eng, tok)) as c:
        names = [p["name"] for p in c.get("/alerts/placeholders", headers=h).json()]
        assert {"symbol", "close", "time", "account", "level", "rsi"} <= set(names)
        r = c.post("/alerts/preview", headers=h, json={
            "account_id": "a", "symbol": "XAUUSD", "timeframe": "5", "message": "{{symbol}} {{close}} {{account}} {{nope}}",
            "condition": {"left": {"src": "close"}, "op": ">", "right": {"value": 2700}}}).json()
        sym, close, acct, nope = r["text"].split(" ", 3)
        assert sym == "XAUUSD" and acct == "My" and nope == "demo {{nope}}" and len(close.split(".")[1]) == 2
        assert r["unknown"] == ["nope"]
        assert c.post("/alerts", headers=h, json={"account_id": "a", "symbol": "XAUUSD", "condition": {"left": {"src": "close"}, "op": ">", "right": 1},
                                                  "message": "x" * 501}).status_code == 422
        assert c.post("/alerts/preview", headers=h, json={"account_id": "zz", "symbol": "X", "condition": {}}).status_code == 404


# ----- watchlist alerts ---------------------------------------------------------------------------------------
SYMS = ["EURUSD", "GBPUSD", "USDJPY"]


def wrule(freq="every_time", syms=SYMS, **kw):
    kw.setdefault("condition", {"left": {"src": "close"}, "op": ">", "right": {"value": 1.5}})
    return AlertRule(account_id="paper", symbol="FX", symbols=syms, watchlist="FX majors", timeframe="1", frequency=freq, **kw)


def fx(n, price):
    return [bar(T0 + i * M, price, price + 0.0001, price - 0.0001, price) for i in range(n)]


def test_watchlist_symbols_fire_independently():
    feed = Feed()
    s, ev = svc(feed)
    s.save(wrule("once", message="{{symbol}} > {{level}} on {{watchlist}}"))
    for sym in SYMS:
        feed.bars[(sym, "1")] = fx(5, 1.2)

    async def go():
        assert await s.check_all(NOW) == 0  # arms every symbol
        feed.bars[("GBPUSD", "1")] = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.55)]
        assert await s.check_all(NOW + 2000) == 1
        assert await s.check_all(NOW + 4000) == 0  # GBPUSD done; the others still armed
        feed.bars[("EURUSD", "1")] = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.51)]
        assert await s.check_all(NOW + 6000) == 1
        row = s.list()[0]
        assert row["active"] and row["done_symbols"] == ["EURUSD", "GBPUSD"]
        feed.bars[("USDJPY", "1")] = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.7)]
        assert await s.check_all(NOW + 8000) == 1
    run(go())
    assert [e["symbol"] for e in ev] == ["GBPUSD", "EURUSD", "USDJPY"]
    assert ev[0]["message"] == "GBPUSD > 1.5000 on FX majors"  # digits read from the bars (no instrument here) and ev[0]["watchlist"] is True
    assert not s.list()[0]["active"]  # every symbol fired once: the rule switched itself off
    s.set_active(s.list()[0]["id"], True)  # resume re-arms every symbol
    assert s.list()[0]["done_symbols"] == []


def test_watchlist_once_survives_restart():
    feed = Feed()
    store = Store(":memory:")
    s, ev = svc(feed, store)
    s.save(wrule("once"))
    for sym in SYMS:
        feed.bars[(sym, "1")] = fx(5, 1.2)

    async def go(svc_):
        await svc_.check_all(NOW)
        feed.bars[("GBPUSD", "1")] = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.55)]
        return await svc_.check_all(NOW + 2000)
    assert run(go(s)) == 1
    feed.bars[("GBPUSD", "1")] = fx(5, 1.2)
    s2, ev2 = svc(feed, store)  # engine restart, same database
    assert run(go(s2)) == 0  # GBPUSD already fired once
    assert ("GBPUSD", "1", 150) not in feed.calls[-3:]  # done symbols are not even fetched


def test_watchlist_every_time_and_once_per_bar_per_symbol():
    feed = Feed()
    s, ev = svc(feed)
    s.save(wrule("once_per_bar", condition={"left": {"src": "close"}, "op": ">", "right": {"value": 1.5}}))
    for sym in SYMS:
        feed.bars[(sym, "1")] = fx(5, 1.2)

    async def go():
        await s.check_all(NOW)
        up = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.55)]
        down = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.45)]
        feed.bars[("EURUSD", "1")] = up
        feed.bars[("GBPUSD", "1")] = up
        assert await s.check_all(NOW + 2000) == 2
        feed.bars[("EURUSD", "1")] = down
        await s.check_all(NOW + 4000)
        feed.bars[("EURUSD", "1")] = up  # back above in the same bar: once per bar holds it
        assert await s.check_all(NOW + 6000) == 0
    run(go())
    assert sorted(e["symbol"] for e in ev) == ["EURUSD", "GBPUSD"]


def test_watchlist_caps_and_rotation():
    with pytest.raises(ValidationError, match="at most 60"):
        wrule(syms=[f"S{i:03d}" for i in range(61)])
    with pytest.raises(ValidationError, match="bad symbol"):
        wrule(syms=["EURUSD", "x y"])
    assert wrule(syms=[" EURUSD", "EURUSD", "GBPUSD", ""]).symbols == ["EURUSD", "GBPUSD"]

    feed = Feed()
    s, ev = svc(feed)
    syms = [f"P{i:02d}" for i in range(28)]
    for sym in syms:
        feed.bars[(sym, "1")] = fx(5, 1.2)
    s.save(wrule(syms=syms))

    async def go():
        seen = []
        for k in range(4):
            feed.calls.clear()
            await s.check_all(NOW + k * 2000)
            assert len(feed.calls) <= alert_multi.WATCH_BUDGET
            assert all(lim <= 600 for _, _, lim in feed.calls) and feed.calls[0][2] == 150
            seen += [c[0] for c in feed.calls]
        return seen
    seen = run(go())
    assert set(seen) == set(syms)  # every symbol checked within a few passes
    picks = alert_multi.WatchState(Store(":memory:")).pick([wrule(syms=syms) for _ in range(10)])
    assert len(picks) == 10 * alert_multi.MIN_SHARE  # many watchlist alerts: each still gets its share


def test_watchlist_bad_symbol_does_not_stop_others_and_logs_once(caplog):
    feed = Feed()
    s, ev = svc(feed)
    s.save(wrule())
    for sym in SYMS:
        feed.bars[(sym, "1")] = fx(5, 1.2)
    feed.fail.add("USDJPY")

    async def go():
        await s.check_all(NOW)
        await s.check_all(NOW + 2000)
        feed.bars[("EURUSD", "1")] = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.2, 1.55)]
        return await s.check_all(NOW + 4000)
    with caplog.at_level("WARNING"):
        assert run(go()) == 1
    assert sum("USDJPY" in r.message for r in caplog.records) == 1


def test_watchlist_wick_safe_level_still_wick_safe():
    feed = Feed()
    s, ev = svc(feed)
    s.save(wrule("every_time"))
    for sym in SYMS:
        feed.bars[(sym, "1")] = fx(5, 1.2)

    async def go():
        await s.check_all(NOW)
        # a spike through 1.5 and back on the forming bar: the close is back under, the high reached across
        feed.bars[("USDJPY", "1")] = fx(4, 1.2) + [bar(T0 + 4 * M, 1.2, 1.6, 1.19, 1.21)]
        assert await s.check_all(NOW + 2000) == 1
    run(go())
    assert ev[0]["symbol"] == "USDJPY" and ev[0]["wick"] is True


def test_watchlist_with_mtf_condition():
    feed = Feed()
    s, ev = svc(feed)
    cond = {"left": {"src": "close", "tf": "60"}, "op": ">", "right": {"value": 1.5}}
    s.save(wrule(condition=cond, trigger="bar_close"))
    for sym in SYMS:
        feed.bars[(sym, "1")] = fx(5, 1.2)
        feed.bars[(sym, "60")] = [bar(T0 - 2 * 3_600_000, 1.2, 1.2, 1.2, 1.2)]
    run(s.check_all(NOW))
    assert {(c[0], c[1]) for c in feed.calls} >= {(sym, "60") for sym in SYMS}
