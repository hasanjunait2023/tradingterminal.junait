"""Regression tests for the security and money-safety review of improvement round 2 (alert placeholders, watchlist
alerts, multi-timeframe conditions, what-if, setup checklist)."""
import asyncio
import json

import httpx

from tt_engine import alert_multi, alert_text, remote
from tt_engine import whatif as wi
from tt_engine.alerts import AlertRule, AlertService
from tt_engine.db import Store

from test_alert_messages import NOW, Feed, fx, wrule
from test_whatif import MIN, T0, _engine, _seed, bars_from


# ----- watchlist alerts: a pass never fans out past MAX_PER_PASS, however many watchlist alerts there are --------
def test_watchlist_pass_has_a_hard_ceiling_and_every_alert_gets_its_turn():
    syms = [f"S{i:02d}" for i in range(60)]
    rules = [wrule(syms=syms) for _ in range(200)]
    ws = alert_multi.WatchState(Store(":memory:"))
    seen: set[str] = set()
    for _ in range(10):
        picks = ws.pick(rules)
        assert 0 < len(picks) <= alert_multi.MAX_PER_PASS
        seen |= {r.id for r, _ in picks}
    assert seen == {r.id for r in rules}  # the alerts take turns: none is starved
    # a few alerts are not throttled by the ceiling: each gets its share every pass, as before
    few = [wrule(syms=syms) for _ in range(10)]
    assert len(alert_multi.WatchState(Store(":memory:")).pick(few)) == 10 * alert_multi.MIN_SHARE


def test_watchlist_check_all_fetches_are_bounded():
    feed = Feed()
    s = AlertService(Store(":memory:"), feed.fetch, lambda e: None)
    syms = [f"P{i:02d}" for i in range(60)]
    for sym in syms:
        feed.bars[(sym, "1")] = fx(5, 1.2)
    for _ in range(100):
        s.save(wrule(syms=syms))
    asyncio.run(s.check_all(NOW))
    assert len(feed.calls) <= alert_multi.MAX_PER_PASS


# ----- placeholders: plain text to Telegram (no parse mode), values cleaned, the whole message capped ---------------
def test_telegram_alert_is_plain_text_and_capped(monkeypatch):
    sent = []

    def handler(req):
        sent.append(req)
        return httpx.Response(200, json={"ok": True})

    feed = Feed()
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    s = AlertService(Store(":memory:"), feed.fetch, lambda e: None, http=http)
    monkeypatch.setattr("tt_engine.alerts.get_secret", lambda ref: "123:TOKEN")
    r = AlertRule(account_id="paper", symbol="EURUSD", name="<b>x</b>\n*bold*\x00", timeframe="1",
                  condition={"left": {"src": "close"}, "op": ">", "right": {"value": 1.5}},
                  delivery=["telegram"], telegram_chat_id="42", message=("{{name}} {{close}} " * 60)[:500])
    asyncio.run(s._fire(r, 1.6, NOW, sym="EURUSD", bars=fx(3, 1.6)))
    body = json.loads(sent[0].content)
    assert set(body) == {"chat_id", "text"}  # no parse_mode: Markdown / HTML in a value is never interpreted
    assert body["chat_id"] == "42"
    assert len(body["text"]) <= alert_text.MAX_TEXT
    assert "\x00" not in body["text"] and "\n" not in body["text"]


# ----- what-if: the minute bars one run holds are bounded -----------------------------------------------------------
def test_whatif_bars_per_trade_and_per_run_are_capped(tmp_path, monkeypatch):
    eng = _engine(tmp_path)
    asyncio.run(eng.start(poll=False))
    day = 86_400_000
    _seed(eng.store, 1, "buy", 2000.0, 2005.0, T0, T0 + 60 * day, 1990.0)  # held 60 days: too long to replay
    for pid in range(2, 6):
        o = T0 - pid * day
        _seed(eng.store, pid, "buy", 2000.0, 2005.0, o, o + 10 * MIN, 1990.0)
    calls = []

    async def history(account_id, symbol, timeframe, from_ms, to_ms, max_bars=200_000):
        calls.append((from_ms, to_ms, max_bars))
        return bars_from([2000 + i * 0.1 for i in range(1, 12)], t0=from_ms + MIN)

    eng.history = history
    monkeypatch.setattr(wi, "MAX_RUN_BARS", 25)  # room for two short trades only
    body = wi.WhatIfBody(rules={"name": "x"})
    prepared = asyncio.run(wi.prepare(eng, body, wi._closed(eng.store, body)))
    by = {p["position_id"]: p for p in prepared}
    assert "too long" in by[1]["error"] and not by[1]["bars"]
    assert sum(1 for p in prepared if p["bars"]) == 2
    assert sum(1 for p in prepared if "left out" in (p.get("error") or "")) == 2
    assert len(calls) == 2 and all(mb <= wi.MAX_TRADE_BARS for _, _, mb in calls)
    for a, z, mb in calls:
        assert mb >= (z - a) // MIN  # never fewer bars than the window holds: no truncated replay


# ----- setup checklist: ?fresh=true can't start the doctor checks on every request ---------------------------------
def test_checklist_fresh_is_throttled(tmp_path):
    from tt_engine import checklist, doctor
    eng = _engine(tmp_path)
    n = {"bl": 0}

    def bl():
        n["bl"] += 1
        return doctor.Check("bitlocker", "OK", "on")

    cl = checklist.Checklist(eng, platform="linux", bitlocker=bl)
    for _ in range(5):
        cl.build(fresh=True)
    assert n["bl"] == 1
    cl._fresh_at -= cl.FRESH_MIN_S + 1  # ten seconds later "Check again" runs them again
    cl.build(fresh=True)
    assert n["bl"] == 2


# ----- remote policy: the new write routes ---------------------------------------------------------------------------
def test_round2_routes_from_the_phone():
    assert remote.blocked_reason("POST", "/setup/telegram-test", allow_trading=True)
    assert remote.blocked_reason("POST", "/setup/telegram-test/", allow_trading=True)
    # alert writes are allowed from the phone today (pause, delete, create); watchlist alerts and the preview follow
    for m, p in [("POST", "/alerts"), ("POST", "/alerts/preview"), ("POST", "/journal/whatif")]:
        assert remote.blocked_reason(m, p, allow_trading=False) is None
