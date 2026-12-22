"""Condition language, backtester (with the bar magnifier), alerts and market data."""
import asyncio
import json

import httpx
import numpy as np
import pytest

from tt_engine import backtest as bt
from tt_engine import conditions as cnd
from tt_engine import market
from tt_engine.alerts import AlertRule, AlertService
from tt_engine.db import Store
from tt_engine.models import Instrument

H = 3_600_000


def bars_from(closes, t0=1_700_000_000_000, step=H, spread=0.5):
    out = []
    for i, c in enumerate(closes):
        o = closes[i - 1] if i else c
        out.append({"time": t0 + i * step, "open": o, "high": max(o, c) + spread, "low": min(o, c) - spread, "close": c, "volume": 100})
    return out


# ----- conditions ---------------------------------------------------------------------------
def test_ema_and_rsi_match_naive():
    x = np.array([44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64])
    e = cnd.ema(x, 5)
    ref = x[:5].mean()
    for v in x[5:]:
        ref = v * 2 / 6 + ref * 4 / 6
    assert abs(e[-1] - ref) < 1e-12
    r = cnd.rsi(x, 14)
    d = np.diff(x)
    up, dn = np.maximum(d, 0)[:14].mean(), np.maximum(-d, 0)[:14].mean()
    for k in range(14, len(d)):
        up = (up * 13 + max(d[k], 0)) / 14
        dn = (dn * 13 + max(-d[k], 0)) / 14
    assert abs(r[-1] - (100 - 100 / (1 + up / dn))) < 1e-9


def test_crosses_and_logic():
    b = bars_from([1, 2, 3, 2, 1, 2, 3])
    up = cnd.evaluate(b, {"left": {"src": "close"}, "op": "crosses_above", "right": {"value": 2.5}})
    assert list(up) == [False, False, True, False, False, False, True]
    both = cnd.evaluate(b, {"all": [{"left": {"src": "close"}, "op": ">", "right": 1.5}, {"not": {"left": {"src": "close"}, "op": ">=", "right": 3}}]})
    assert list(both) == [False, True, False, True, False, True, False]


def test_drawn_line_and_shift():
    b = bars_from([10, 10, 10, 10])
    t0, t3 = b[0]["time"], b[3]["time"]
    line = cnd.series(b, {"line": [t0, 9, t3, 12]})
    assert list(line) == [9, 10, 11, 12]
    prev = cnd.series(b, {"of": {"src": "close"}, "shift": 1})
    assert np.isnan(prev[0]) and prev[1] == 10


def test_session_filter_utc():
    b = [{"time": 1_700_000_000_000 - (1_700_000_000_000 % 86_400_000) + h * H, "open": 1, "high": 1, "low": 1, "close": 1} for h in range(24)]
    london = cnd.evaluate(b, {"session": "London"})
    assert [h for h in range(24) if london[h]] == list(range(7, 16))
    sydney = cnd.evaluate(b, {"session": "Sydney"})
    assert sydney[22] and sydney[3] and not sydney[12]


def test_bad_conditions_are_rejected():
    b = bars_from([1, 2, 3])
    for bad in ({"left": {"ind": "evil"}, "op": ">", "right": 1}, {"left": {"src": "close"}, "op": "~", "right": 1},
                {"left": {"ind": "sma", "len": 10**9}, "op": ">", "right": 1}):
        with pytest.raises(cnd.ConditionError):
            cnd.evaluate(b, bad)


# ----- backtester --------------------------------------------------------------------------
INST = Instrument(broker_symbol="X", canonical="X", digits=2, tick_size=0.01, tick_value=1.0, contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)


def test_entry_next_open_stop_and_target():
    closes = [100, 100, 100, 101, 102, 103, 104, 105, 106, 107, 100, 99, 98]
    b = bars_from(closes)
    spec = bt.StrategySpec(long={"left": {"src": "close"}, "op": "crosses_above", "right": {"value": 100.5}},
                           stop={"points": 2}, target={"r": 2}, magnifier=False)
    res = bt.run(spec, b, INST)
    t = res.trades[0]
    assert t.entry_time == b[4]["time"] and t.entry == b[4]["open"] == 101  # signal on bar 3, entry at bar 4 open
    assert t.sl == 99 and t.tp == 105
    assert t.reason == "target" and t.exit == 105
    # 1% of 10 000 = 100 at risk over a 2.0 move: 100 / (2 * 100 per lot) = 0.5 lot
    assert t.volume == 0.5 and abs(t.pnl - 200) < 1e-9 and abs(t.r - 2) < 1e-9
    m = res.metrics()
    assert m["trades"] >= 1 and m["net"] > 0


def test_magnifier_decides_which_level_came_first():
    t0 = 1_700_000_000_000
    b = [
        {"time": t0, "open": 100, "high": 100.2, "low": 99.8, "close": 100.6, "volume": 1},
        {"time": t0 + H, "open": 100.6, "high": 101, "low": 100.4, "close": 100.8, "volume": 1},
        {"time": t0 + 2 * H, "open": 101, "high": 104, "low": 98, "close": 101, "volume": 1},  # touches both
    ]
    spec = dict(long={"left": {"src": "close"}, "op": ">", "right": {"value": 100.5}}, stop={"points": 1.5}, target={"points": 2}, max_trades_per_day=1)
    no_mag = bt.run(bt.StrategySpec(**spec, magnifier=False), b, INST)
    assert no_mag.trades[0].reason == "stop"  # pessimistic without minute data
    # minute path inside bar 2: up to the target first, then down through the stop
    m1 = [{"time": t0 + 2 * H + k * 60_000, "open": o, "high": hh, "low": ll, "close": c, "volume": 1}
          for k, (o, hh, ll, c) in enumerate([(101, 101.5, 100.9, 101.4), (101.4, 103.2, 101.3, 103.0), (103.0, 103.1, 98, 98.5)])]
    m1 = [{"time": t0 + H + k * 60_000, "open": 100.6, "high": 100.7, "low": 100.5, "close": 100.6, "volume": 1} for k in range(60)] + m1
    mag = bt.run(bt.StrategySpec(**spec, magnifier=True), b, INST, m1, H)
    assert mag.trades[0].entry == 100.6 and mag.trades[0].reason == "target"


def test_spec_validation():
    with pytest.raises(ValueError):
        bt.StrategySpec(stop={"points": 1})  # no entry rule
    with pytest.raises(ValueError):
        bt.StrategySpec(long={"left": {"src": "close"}, "op": ">", "right": 1}, stop={"points": 1, "atr": 2})
    with pytest.raises(ValueError):
        bt.StrategySpec(long={"left": {"src": "close"}, "op": ">", "right": 1}, stop={"points": 1}, risk_pct=10)


# ----- alerts -------------------------------------------------------------------------------
def test_alert_fires_on_edge_once_and_delivers_webhook():
    store = Store(":memory:")
    feed = {"bars": bars_from([100, 100.5, 100.8])}
    events, posted = [], []

    async def fetch(acc, sym, tf, limit):
        return feed["bars"]

    def handler(req: httpx.Request) -> httpx.Response:
        posted.append(json.loads(req.content))
        return httpx.Response(200)

    svc = AlertService(store, fetch, events.append, http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    rule = svc.save(AlertRule(account_id="paper", symbol="XAUUSD", condition={"left": {"src": "close"}, "op": ">", "right": {"value": 101}},
                              delivery=["app", "webhook"], webhook_url="https://example.invalid/hook"))

    async def go():
        assert await svc.check_all() == 0  # first pass arms the rule (false)
        feed["bars"] = bars_from([100, 100.5, 100.8, 101.3])
        assert await svc.check_all() == 1
        assert await svc.check_all() == 0  # 'once': switched off
    asyncio.run(go())
    assert events and events[0]["type"] == "alert" and "101.3" in events[0]["message"]
    assert posted and posted[0]["symbol"] == "XAUUSD"
    row = svc.list()[0]
    assert row["active"] is False and row["fired_count"] == 1 and row["id"] == rule.id


def test_alert_rule_validation():
    with pytest.raises(ValueError):
        AlertRule(account_id="a", symbol="X", condition={}, webhook_url="http://insecure")
    with pytest.raises(ValueError):
        AlertRule(account_id="a", symbol="X", condition={}, delivery=["sms"])


# ----- market data --------------------------------------------------------------------------
def test_calendar_to_news_lock_events():
    cal = market.parse_calendar([
        {"title": "Non-Farm Employment Change", "country": "USD", "date": "2026-01-09T08:30:00-05:00", "impact": "High"},
        {"title": "German Buba Report", "country": "EUR", "date": "2026-01-09T05:00:00-05:00", "impact": "Low"},
    ])
    assert cal[1]["time_ms"] == 1767965400000  # 13:30 UTC
    ev = market.news_events(cal, ["XAUUSD", "EURUSD", "GBPJPY"])
    assert len(ev) == 1 and set(ev[0].symbols) == {"XAUUSD", "EURUSD"}


def test_rss_parsing_keeps_only_https_links():
    xml = """<rss><channel>
      <item><title>Gold &amp; dollar</title><link>https://example.com/a</link><pubDate>Mon, 21 Dec 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Text&lt;/p&gt;</description></item>
      <item><title>Bad</title><link>javascript:alert(1)</link></item></channel></rss>"""
    items = market.parse_rss(xml, "example.com")
    assert len(items) == 1 and items[0]["title"] == "Gold & dollar" and items[0]["summary"] == "Text"


def test_currency_strength_and_rating():
    s = market.currency_strength({"EURUSD": 0.5, "GBPUSD": 0.3, "USDJPY": -0.2})
    assert s["USD"] < 0 < s["EUR"]
    up = bars_from([100 + i for i in range(250)])
    assert market.technical_rating(up) > 0  # every MA votes buy; flat oscillators may not


TUE = 1_699_920_000_000  # 2023-11-14 00:00 UTC, a Tuesday


def _hold_spec(**kw):
    return bt.StrategySpec(long={"left": {"src": "close"}, "op": "crosses_above", "right": {"value": 100.5}},
                           exit_long={"left": {"src": "close"}, "op": "crosses_below", "right": {"value": 100.5}},
                           stop={"points": 2}, magnifier=False, **kw)


def test_swap_charged_per_night_with_triple_wednesday():
    b = bars_from([100] * 3 + [101] * 64 + [100] * 3, t0=TUE)
    t = bt.run(_hold_spec(swap_long=-7.0), b, INST).trades[0]
    # in Tue 04:00, out Thu 20:00: Tue->Wed rollover once, Wed->Thu three times = 4 nights
    assert t.nights == 4 and t.swap == pytest.approx(-14.0)
    assert t.pnl == pytest.approx(-50.0 - 14.0)
    assert bt.run(_hold_spec(swap_long=-7.0, triple_swap_weekday=4), b, INST).trades[0].nights == 2


def test_slippage_hits_market_entry_and_exit_not_targets():
    b = bars_from([100] * 3 + [101] * 64 + [100] * 3, t0=TUE)
    t = bt.run(_hold_spec(slippage=0.1), b, INST).trades[0]
    assert t.entry == pytest.approx(101.1) and t.exit == pytest.approx(99.9)
    assert t.pnl == pytest.approx((99.9 - 101.1) * 100 * t.volume)
