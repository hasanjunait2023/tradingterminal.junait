"""What-if on past trades (ROADMAP 13): each closed trade replayed on M1 bars with other exit rules.

Synthetic M1 bars with known paths, so each rule's outcome is known exactly: fixed SL/TP in R and pips,
break-even, trailing (pips, ATR), time stop, his own exit, same-bar SL and TP (stop first), spread on
sells, no data, aggregates by setup and session, and the route (filters, 429 while the slot is busy)."""
import asyncio

import pytest
from fastapi.testclient import TestClient

from tt_engine import server as srv
from tt_engine import whatif as wi
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig

MIN = 60_000
T0 = 1_766_397_600_000  # 2025-12-22 10:00 UTC (London session, a Monday)
PIP = 0.1  # gold


def bars_from(closes, t0=T0 + MIN, spread_hl=0.0, highs=None, lows=None):
    """One M1 bar per price; open = previous close, high/low = max/min(open, close) +- spread_hl unless given."""
    out = []
    prev = closes[0]
    for i, c in enumerate(closes):
        o = prev
        h = highs[i] if highs and highs[i] is not None else max(o, c) + spread_hl
        lo = lows[i] if lows and lows[i] is not None else min(o, c) - spread_hl
        out.append({"time": t0 + i * MIN, "open": o, "high": h, "low": lo, "close": c, "volume": 1.0})
        prev = c
    return out


def trade(side="buy", entry=2000.0, sl=1990.0, tp=None, close_after=30, exit=None, **kw):
    return {"side": side, "entry": entry, "sl": sl, "tp": tp, "open_ms": T0, "close_ms": T0 + close_after * MIN,
            "exit": exit if exit is not None else entry, **kw}


def R(**kw):
    return wi.WhatIfRules(**kw)


# ----- one trade, one rule ---------------------------------------------------------------------------
def test_fixed_tp_in_r_hits_before_his_exit():
    # price climbs 1 per minute from 2000: +20 (2R on a 10-point stop) after 20 minutes
    bars = bars_from([2000 + i for i in range(1, 61)])
    out = wi.simulate(trade(exit=2005.0, close_after=5), bars, R(tp={"mode": "r", "value": 2}, exit="rules"), PIP)
    assert out["status"] == "ok" and out["reason"] == "take profit"
    assert out["r"] == pytest.approx(2.0) and out["exit_price"] == pytest.approx(2020.0)
    assert out["actual_r"] == pytest.approx(0.5)  # he took +5 on a 10-point risk


def test_fixed_sl_in_pips_and_r():
    bars = bars_from([2000 - i for i in range(1, 30)])  # straight down
    tight = wi.simulate(trade(), bars, R(sl={"mode": "pips", "value": 50}, exit="rules"), PIP)  # 5.0 below entry
    assert tight["reason"] == "stop loss" and tight["r"] == pytest.approx(-0.5)
    half = wi.simulate(trade(), bars, R(sl={"mode": "r", "value": 0.5}, exit="rules"), PIP)
    assert half["r"] == pytest.approx(-0.5) and half["exit_price"] == pytest.approx(1995.0)
    own = wi.simulate(trade(), bars, R(exit="rules"), PIP)
    assert own["r"] == pytest.approx(-1.0)


def test_break_even_at_1r_then_back_to_entry():
    # up to +12 (1.2R), then all the way down through the entry and his stop
    path = [2000 + i for i in range(1, 13)] + [2012 - 2 * i for i in range(1, 20)]
    bars = bars_from(path)
    be = wi.simulate(trade(close_after=60, exit=1990.0), bars,
                     R(break_even={"trigger_r": 1.0, "offset_pips": 0}, exit="actual"), PIP)
    assert be["reason"] == "break-even stop" and be["r"] == pytest.approx(0.0)
    assert be["actual_r"] == pytest.approx(-1.0)
    with_offset = wi.simulate(trade(close_after=60, exit=1990.0), bars,
                              R(break_even={"trigger_r": 1.0, "offset_pips": 10}, exit="actual"), PIP)
    assert with_offset["r"] == pytest.approx(0.1)  # 10 pips on gold = 1.0 = 0.1R


def test_break_even_waits_for_the_next_bar():
    # one bar spikes +15 then closes 1 above the entry; the next bar dips 1 below the entry
    bars = bars_from([2001, 1999, 2005], highs=[2015, None, None], lows=[None, 1999, None])
    out = wi.simulate(trade(close_after=10, exit=2005.0), bars, R(break_even={"trigger_r": 1.0}, exit="actual"), PIP)
    assert out["reason"] == "break-even stop" and out["r"] == pytest.approx(0.0)
    assert out["exit_ms"] == bars[1]["time"]


def test_trailing_pips_locks_profit():
    path = [2000 + i for i in range(1, 21)] + [2020 - i for i in range(1, 30)]  # +20 then down
    bars = bars_from(path)
    out = wi.simulate(trade(close_after=120, exit=1990.0), bars,
                      R(trailing={"mode": "pips", "distance_pips": 50}, exit="rules"), PIP)
    # trails 5.0 under the close; the best close is 2020, so the stop sits at 2015
    assert out["reason"] == "trailing stop" and out["exit_price"] == pytest.approx(2015.0)
    assert out["r"] == pytest.approx(1.5)


def test_trailing_atr_uses_closed_bars_of_its_timeframe():
    # flat 2000 +- 1 bars before the entry give ATR 2 on M1; then up 1 per bar, then down
    pre = [{"time": T0 - (40 - i) * MIN, "open": 2000.0, "high": 2001.0, "low": 1999.0, "close": 2000.0, "volume": 1}
           for i in range(40)]
    path = [2000 + i for i in range(1, 16)] + [2015 - i for i in range(1, 20)]
    bars = pre + bars_from(path, spread_hl=0.5)
    rules = R(trailing={"mode": "atr", "atr_mult": 1.5, "atr_period": 14, "timeframe": "1"}, exit="rules")
    out = wi.simulate(trade(close_after=120, exit=1990.0), bars, rules, PIP)
    assert out["reason"] == "trailing stop"
    assert 2009.0 < out["exit_price"] < 2014.0 and out["r"] > 0.9


def test_time_stop_closes_at_the_open_after_n_hours():
    bars = bars_from([2000 + 0.01 * i for i in range(1, 400)])
    out = wi.simulate(trade(close_after=600, exit=2001.0), bars, R(tp={"mode": "none"}, time_stop_hours=4, exit="rules"), PIP)
    assert out["reason"] == "time stop" and out["exit_ms"] == T0 + 240 * MIN
    assert out["exit_price"] == pytest.approx(bars[238]["close"])  # the open of the 10:00+4h bar


def test_his_own_exit_when_nothing_else_happens():
    bars = bars_from([2000 + 0.1 * i for i in range(1, 60)])
    out = wi.simulate(trade(close_after=30, exit=2003.0), bars, R(break_even={"trigger_r": 1.0}, exit="actual"), PIP)
    assert out["reason"] == "your exit" and out["r"] == pytest.approx(0.3) and out["r"] == out["actual_r"]


def test_same_bar_sl_and_tp_counts_the_stop():
    bars = bars_from([2000, 2001], highs=[2001, 2030], lows=[1999, 1985])
    out = wi.simulate(trade(), bars, R(tp={"mode": "r", "value": 2}, exit="rules"), PIP)
    assert out["reason"] == "stop loss" and out["r"] == pytest.approx(-1.0) and out["same_bar"] is True


def test_gap_through_the_stop_fills_at_the_open():
    bars = bars_from([2000, 1985, 1984])  # second bar opens at 2000... make a real gap below
    bars[1]["open"], bars[1]["high"] = 1986.0, 1987.0
    out = wi.simulate(trade(), bars, R(exit="rules"), PIP)
    assert out["exit_price"] == pytest.approx(1986.0) and out["r"] == pytest.approx(-1.4)


def test_sell_exits_pay_the_spread():
    # bid bars; a sell's stop is hit when the ask (bid + spread) reaches it
    bars = bars_from([2000, 2008.5, 2009.6], highs=[2000, 2008.5, 2009.6])
    t = trade(side="sell", entry=2000.0, sl=2010.0, exit=2000.0, close_after=10)
    no_spread = wi.simulate(t, bars, R(exit="actual"), PIP, spread=0.0)
    assert no_spread["reason"] == "your exit" and no_spread["r"] == pytest.approx(0.0)
    with_spread = wi.simulate(t, bars, R(exit="actual"), PIP, spread=0.5)
    assert with_spread["reason"] == "stop loss" and with_spread["r"] == pytest.approx(-1.0)


def test_entry_minute_is_skipped():
    # a wick in the minute he entered (before his fill) must not stop him out
    bars = [{"time": T0, "open": 2000.0, "high": 2001.0, "low": 1980.0, "close": 2000.0, "volume": 1}] + bars_from([2001, 2002])
    out = wi.simulate(trade(close_after=5, exit=2002.0), bars, R(exit="actual"), PIP)
    assert out["reason"] == "your exit"


def test_no_data_and_no_stop():
    assert wi.simulate(trade(), [], R(), PIP)["status"] == "no_data"
    # bars stop an hour before his exit (not a weekend): a hole, not a result
    short = bars_from([2000 + 0.1 * i for i in range(1, 10)])
    assert wi.simulate(trade(close_after=120), short, R(exit="actual"), PIP)["status"] == "no_data"
    nosl = wi.simulate(trade(sl=None), bars_from([2001, 2002]), R(), PIP)
    assert nosl["status"] == "no_stop"
    assumed = wi.simulate(trade(sl=None, close_after=3, exit=2002.0), bars_from([2001, 2002, 2003]), R(exit="actual"), PIP,
                          fallback_risk_pips=100)
    assert assumed["status"] == "ok" and assumed["assumed_stop"] and assumed["r"] == pytest.approx(0.2)
    nopip = wi.simulate(trade(), bars_from([2001]), R(sl={"mode": "pips", "value": 10}), None)
    assert nopip["status"] == "no_data" and "pip" in nopip["detail"]


def test_weekend_gap_is_not_a_hole():
    fri = 1_766_181_600_000  # 2025-12-19 22:00 UTC, a Friday
    bars = bars_from([2000.0, 2000.5], t0=fri - 2 * MIN)  # nothing after Friday 22:00 until his close on Sunday night
    t = {"side": "buy", "entry": 2000.0, "sl": 1990.0, "tp": None, "open_ms": fri - 3 * MIN,
         "close_ms": fri + 48 * 3_600_000 + 2 * MIN, "exit": 2002.0}
    assert wi.simulate(t, bars, R(exit="actual"), PIP)["status"] == "ok"


def test_commission_counts_on_both_sides():
    bars = bars_from([2000 + i for i in range(1, 40)])
    out = wi.simulate(trade(exit=2005.0, close_after=5, commission_r=0.05), bars, R(tp={"mode": "r", "value": 2}, exit="rules"), PIP)
    assert out["r"] == pytest.approx(1.95) and out["actual_r"] == pytest.approx(0.45)


def test_rules_validation():
    with pytest.raises(ValueError):
        R(sl={"mode": "r"})  # no value
    with pytest.raises(ValueError):
        R(tp={"mode": "pips", "value": -1})
    with pytest.raises(ValueError):
        R(break_even={"trigger_r": 1, "trigger_pips": 10})
    assert [p["name"] for p in wi.PRESETS] == ["BE at 1R", "TP 2R fixed", "Trail 1.5 ATR", "Time stop 4h"]
    for p in wi.PRESETS:
        R(**p)


# ----- many trades: aggregates ----------------------------------------------------------------------
def _prepared():
    up = bars_from([2000 + i for i in range(1, 61)])
    down = bars_from([2000 - i for i in range(1, 61)])
    rows = [
        {**trade(exit=2005.0, close_after=5), "key": "a:1", "symbol": "XAUUSD", "setup": "breakout", "bars": up, "pip": PIP, "spread": 0.0},
        {**trade(exit=1990.0, close_after=10), "key": "a:2", "symbol": "XAUUSD", "setup": "breakout", "bars": down, "pip": PIP, "spread": 0.0},
        {**trade(exit=2010.0, close_after=10, open_ms=T0 + 4 * 3_600_000, close_ms=T0 + 4 * 3_600_000 + 10 * MIN),
         "key": "a:3", "symbol": "XAUUSD", "setup": None,
         "bars": bars_from([2000 + i for i in range(1, 61)], t0=T0 + 4 * 3_600_000 + MIN), "pip": PIP, "spread": 0.0},
        {**trade(), "key": "a:4", "symbol": "XAUUSD", "setup": "breakout", "bars": [], "pip": PIP, "spread": 0.0, "error": "no bars"},
    ]
    return rows


def test_report_aggregates_and_groups():
    rep = wi.report(_prepared(), [R(name="TP 2R", tp={"mode": "r", "value": 2}, exit="rules")])
    assert rep["counts"] == {"trades": 4, "used": 3, "no_data": 1, "no_stop": 0}
    act, alt = rep["actual"], rep["alts"][0]
    assert act["net_r"] == pytest.approx(0.5 - 1.0 + 1.0) and act["trades"] == 3
    assert alt["net_r"] == pytest.approx(2.0 - 1.0 + 2.0) and alt["win_rate"] == pytest.approx(2 / 3, abs=1e-4)
    assert alt["expectancy_r"] == pytest.approx(1.0) and alt["max_dd_r"] == pytest.approx(1.0)
    assert act["max_dd_r"] == pytest.approx(1.0)
    setups = {g["key"]: g for g in rep["by_setup"]}
    assert setups["breakout"]["trades"] == 2 and setups["(no setup)"]["trades"] == 1
    assert setups["breakout"]["alt_net_r"][0] == pytest.approx(1.0) and setups["breakout"]["actual_net_r"] == pytest.approx(-0.5)
    sessions = {g["key"] for g in rep["by_session"]}
    assert sessions == {"London", "New York"}
    assert len(rep["equity"]) == 3 and rep["equity"][-1]["actual"] == pytest.approx(0.5) and rep["equity"][-1]["alts"][0] == pytest.approx(3.0)
    nd = [t for t in rep["trades"] if t["key"] == "a:4"][0]
    assert nd["alts"][0]["status"] == "no_data" and "no bars" in nd["alts"][0]["detail"]
    assert "stop first" in rep["notes"]["same_bar"]


def test_stats_helper():
    s = wi.stats([1.0, -1.0, 2.0, -0.5, -0.5])
    assert s["trades"] == 5 and s["net_r"] == pytest.approx(1.0) and s["win_rate"] == pytest.approx(0.4)
    assert s["max_dd_r"] == pytest.approx(1.0) and s["profit_factor"] == pytest.approx(1.5)
    assert wi.stats([])["trades"] == 0


# ----- the route ----------------------------------------------------------------------------------
def _engine(tmp_path):
    def factory(cfg):
        sim = SimBroker(seed=3, auto_walk=False)
        sim.set_price("XAUUSD", 2000.00, 2000.20)
        return InProcessWorker(sim)

    s = Settings(accounts=[AccountConfig(id="paper", name="Paper", platform="sim")])
    return Engine(s, Store(tmp_path / "terminal.db"), factory)


def _seed(store, pid, side, entry, exit, open_ms, close_ms, sl, setup=None, account="paper", tp=None):
    sign = 1 if side == "buy" else -1
    store.execute("INSERT INTO trades(account_id,position_id,symbol,side,status,open_ms,close_ms,avg_entry,avg_exit,volume,gross,"
                  "costs,net,initial_risk,r_multiple,duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  (account, pid, "XAUUSD", side, "closed", open_ms, close_ms, entry, exit, 0.1, (exit - entry) * sign * 10, 0, 0,
                   abs(entry - sl) * 10 if sl else None, None, close_ms - open_ms))
    store.execute("INSERT INTO deals(account_id,deal_id,position_id,symbol,side,entry,volume,price,time_ms,commission) "
                  "VALUES(?,?,?,?,?,?,?,?,?,?)", (account, pid * 10, pid, "XAUUSD", side, "in", 0.1, entry, open_ms, -0.5))
    if sl:
        store.execute("INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,price,sl,tp,status,"
                      "source,position_ticket,risk_money,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                      (f"ord-wi-{pid:05d}", account, "XAUUSD", "XAUUSD", side, "market", 0.1, entry, sl, tp, "filled", "manual",
                       pid, abs(entry - sl) * 10, open_ms))
    if setup:
        store.execute("INSERT INTO journal_entries(account_id,position_id,setup) VALUES(?,?,?)", (account, pid, setup))


def test_route_runs_filters_and_reports(tmp_path):
    eng = _engine(tmp_path)
    app = srv.create_app(eng, "tok", start_engine=False)
    asyncio.run(eng.start(poll=False))
    _seed(eng.store, 1, "buy", 2000.0, 2005.0, T0, T0 + 5 * MIN, 1990.0, "breakout")
    _seed(eng.store, 2, "buy", 2000.0, 1990.0, T0 + 3_600_000, T0 + 3_600_000 + 10 * MIN, 1990.0, "pullback")
    _seed(eng.store, 3, "buy", 2000.0, 2001.0, T0 + 7_200_000, T0 + 7_200_000 + 10 * MIN, None)  # no stop known
    calls = []

    async def history(account_id, symbol, timeframe, from_ms, to_ms, max_bars=200_000):
        calls.append((account_id, symbol, timeframe, from_ms, to_ms))
        if from_ms < T0 + 1_800_000:  # trade 1: up
            return bars_from([2000 + i for i in range(1, 120)])
        if from_ms < T0 + 5_400_000:  # trade 2: down
            return bars_from([2000 - i for i in range(1, 120)], t0=T0 + 3_600_000 + MIN)
        return bars_from([2000 + 0.1 * i for i in range(1, 120)], t0=T0 + 7_200_000 + MIN)

    eng.history = history
    H = {"X-TT-Token": "tok"}
    with TestClient(app) as c:
        body = {"rules": {"name": "TP 2R", "tp": {"mode": "r", "value": 2}, "exit": "rules", "horizon_hours": 1}, "since": 0}
        r = c.post("/journal/whatif", headers=H, json=body)
        assert r.status_code == 200, r.text
        rep = r.json()
        assert rep["counts"]["trades"] == 3 and rep["counts"]["no_stop"] == 1 and rep["counts"]["used"] == 2
        assert rep["alts"][0]["net_r"] == pytest.approx(2.0 - 1.0 - 2 * 0.005, abs=1e-6)  # commission 0.5 on 100 risk
        assert all(c_[2] == "1" for c_ in calls)
        assert rep["spread"]["source"] in ("fixed", "stored")
        # filter by setup, several rule sets, presets listed
        r2 = c.post("/journal/whatif", headers=H, json={**body, "rules": [body["rules"], {"name": "BE", "break_even": {"trigger_r": 1}}],
                                                         "filters": {"setup": "breakout"}})
        assert r2.status_code == 200 and r2.json()["counts"]["trades"] == 1 and len(r2.json()["alts"]) == 2
        assert c.get("/journal/whatif/presets", headers=H).json()["presets"][0]["name"] == "BE at 1R"
        # the fallback stop makes the trade without an order usable
        r3 = c.post("/journal/whatif", headers=H, json={**body, "fallback_risk_pips": 100})
        assert r3.json()["counts"]["no_stop"] == 0 and r3.json()["counts"]["used"] == 3
        # bad bodies
        assert c.post("/journal/whatif", headers=H, json={"rules": []}).status_code == 422
        assert c.post("/journal/whatif", headers=H, json={"rules": {"tp": {"mode": "r"}}}).status_code == 422
        assert c.post("/journal/whatif", json=body).status_code == 401


def test_route_refuses_while_another_heavy_job_runs(tmp_path):
    eng = _engine(tmp_path)
    app = srv.create_app(eng, "tok", start_engine=False)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        async def hold():
            await srv.HEAVY_JOBS.acquire()
        c.portal.call(hold)  # the one-at-a-time slot is taken (an optimization is running)
        try:
            r = c.post("/journal/whatif", headers={"X-TT-Token": "tok"}, json={"rules": {"name": "x"}})
            assert r.status_code == 429 and "still running" in r.json()["detail"]
        finally:
            async def free():
                srv.HEAVY_JOBS.release()
            c.portal.call(free)
        r = c.post("/journal/whatif", headers={"X-TT-Token": "tok"}, json={"rules": {"name": "x"}})
        assert r.status_code == 200 and r.json()["counts"]["trades"] == 0


def test_trailing_swing_on_a_sell_uses_five_minute_highs():
    path = [2000 - i for i in range(1, 21)] + [1980 + i for i in range(1, 30)]  # down 20, then back up
    bars = bars_from(path, t0=T0 + 4 * MIN)  # starts on a 5-minute boundary + 4
    t = trade(side="sell", entry=2000.0, sl=2010.0, close_after=120, exit=2010.0)
    rules = R(trailing={"mode": "swing", "swing_bars": 2, "timeframe": "5"}, exit="rules")
    out = wi.simulate(t, bars, rules, PIP, spread=0.2)
    assert out["reason"] == "trailing stop" and 0.5 < out["r"] < 1.6
    # the stop only ever moves down for a sell, never up again
    assert out["exit_price"] < 1990.0
