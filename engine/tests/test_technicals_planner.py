import asyncio
import math

import pytest

from tt_engine import planner, technicals
from tt_engine.models import Instrument, OrderRequest, Side

from test_engine import T0, make_engine

GOLD = Instrument(broker_symbol="XAUUSD", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1.0,
                  contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)
EURUSD = Instrument(broker_symbol="EURUSD", canonical="EURUSD", digits=5, tick_size=0.00001, tick_value=1.0,
                    contract_size=100000, min_lot=0.01, lot_step=0.01, max_lot=100)
USDJPY = Instrument(broker_symbol="USDJPY", canonical="USDJPY", digits=3, tick_size=0.001, tick_value=100000 * 0.001 / 155.0,
                    contract_size=100000, min_lot=0.01, lot_step=0.01, max_lot=100)


def bars_from(closes, spread=0.5):
    out = []
    for i, c in enumerate(closes):
        o = closes[i - 1] if i else c
        out.append({"time": T0 + i * 60_000, "open": o, "high": max(o, c) + spread, "low": min(o, c) - spread,
                    "close": c, "volume": 100 + i % 7})
    return out


# ----- technicals ------------------------------------------------------------------------------
def test_uptrend_rates_buy_and_downtrend_rates_sell():
    up = technicals.analyse(bars_from([100 + i * 0.5 + math.sin(i / 3) for i in range(300)]))
    down = technicals.analyse(bars_from([300 - i * 0.5 + math.sin(i / 3) for i in range(300)]))
    assert up["moving_averages"]["rating"] > 0.6
    assert down["moving_averages"]["rating"] < -0.6
    assert up["summary"]["rating"] > 0.1 > -0.1 > down["summary"]["rating"]
    assert up["summary"]["label"] in ("Buy", "Strong buy")
    assert len(up["oscillators"]["rows"]) == 11 and len(up["moving_averages"]["rows"]) == 15
    s = up["summary"]
    assert s["buy"] + s["neutral"] + s["sell"] == sum(1 for r in up["oscillators"]["rows"] + up["moving_averages"]["rows"]
                                                       if r["vote"] is not None)
    assert len(up["history"]) == 60 and up["history"][-1]["rating"] == pytest.approx(s["rating"], abs=1e-3)


def test_short_history_is_reported_not_guessed():
    assert "error" in technicals.analyse(bars_from([1.0] * 20))
    assert technicals.rating_only(bars_from([1.0] * 20)) is None
    # 200-bar averages stay empty on 100 bars instead of inventing a vote
    r = technicals.analyse(bars_from([100 + i for i in range(100)]))
    sma200 = next(x for x in r["moving_averages"]["rows"] if x["name"] == "SMA 200")
    assert sma200["vote"] is None and sma200["value"] is None


def test_labels_and_pivots():
    assert [technicals.label(v) for v in (0.8, 0.3, 0, -0.3, -0.8, None)] == \
        ["Strong buy", "Buy", "Neutral", "Sell", "Strong sell", "No data"]
    p = technicals.pivots(o=100, h=110, lo=90, c=105)
    pp = (110 + 90 + 105) / 3
    assert p["Classic"]["P"] == pytest.approx(pp)
    assert p["Classic"]["R1"] == pytest.approx(2 * pp - 90)
    assert p["Classic"]["S2"] == pytest.approx(pp - 20)
    assert p["Fibonacci"]["R2"] == pytest.approx(pp + 0.618 * 20)
    assert p["Camarilla"]["R4"] == pytest.approx(105 + 22 / 2)
    assert p["Woodie"]["P"] == pytest.approx((110 + 90 + 210) / 4)
    assert p["DM"]["P"] == pytest.approx((2 * 110 + 90 + 105) / 4)  # close above open
    daily = bars_from([100, 101, 102])
    assert technicals.pivots_from_daily(daily)["from_time_ms"] == daily[-2]["time"]


# ----- planner ---------------------------------------------------------------------------------
def test_gold_plan_sizes_by_risk_and_reports_levels():
    req = planner.PlanRequest(side=Side.BUY, entry=2650.0, sl=2640.0, targets=[planner.Target(price=2670.0)], risk_pct=1.0)
    r = planner.plan(req, GOLD, balance=10_000, leverage=100)
    assert r["ok"] and r["volume"] == pytest.approx(0.10)  # $100 / ($10 move * $100 per lot)
    assert r["risk_money"] == pytest.approx(100.0)
    assert r["reward_money"] == pytest.approx(200.0) and r["reward_risk"] == pytest.approx(2.0)
    assert r["margin"] == pytest.approx(0.10 * 100 * 2650 / 100)
    assert r["break_even"] == pytest.approx(2650.0)
    # 0% stop-out: the account is empty when price falls by balance / $10 per point
    assert r["stop_out"] == pytest.approx(2650 - 10_000 / 10)
    levels = [row["level"] for row in r["table"]]
    assert levels == ["Take profit", "Break-even", "Entry", "Stop loss", "Stop-out"] or \
        levels == ["Take profit", "Entry", "Break-even", "Stop loss", "Stop-out"]
    sl_row = next(x for x in r["table"] if x["level"] == "Stop loss")
    assert sl_row["pnl"] == pytest.approx(-100.0) and sl_row["balance_pct"] == pytest.approx(-1.0)


def test_commission_shrinks_size_and_moves_break_even():
    req = planner.PlanRequest(side=Side.SELL, entry=1.10000, sl=1.10200, risk_money=100, commission_per_lot=7.0)
    r = planner.plan(req, EURUSD, balance=10_000, leverage=500)
    # 20 pips * $10/pip/lot = $200 per lot + $7 -> 0.48 lots
    assert r["volume"] == pytest.approx(0.48)
    assert r["risk_money"] <= 100.0
    assert r["break_even"] < 1.10000  # a sell must fall to pay the commission back
    assert r["sl_pips"] == pytest.approx(20.0)
    assert r["pip_value"] == pytest.approx(0.48 * 10, rel=1e-6)


def test_margin_converts_quote_currency_to_account_currency():
    req = planner.PlanRequest(side=Side.BUY, entry=155.0, sl=154.5, volume=1.0)
    r = planner.plan(req, USDJPY, balance=10_000, leverage=100)
    assert r["notional"] == pytest.approx(100_000, rel=1e-6)  # 1 lot USDJPY = $100k
    assert r["margin"] == pytest.approx(1000, rel=1e-6)


def test_plan_rejects_wrong_side_levels_and_warns_on_stop_out():
    with pytest.raises(ValueError):
        planner.PlanRequest(side=Side.BUY, entry=100, sl=101)
    with pytest.raises(ValueError):
        planner.PlanRequest(side=Side.SELL, entry=100, sl=101, targets=[planner.Target(price=102)])
    with pytest.raises(ValueError):
        planner.PlanRequest(side=Side.BUY, entry=100, sl=99, targets=[planner.Target(price=101, pct=60), planner.Target(price=102, pct=60)])
    # tiny balance, big stop-out level: the broker closes the trade before the stop loss
    req = planner.PlanRequest(side=Side.BUY, entry=2650, sl=2600, volume=0.05, stop_out_pct=100)
    r = planner.plan(req, GOLD, balance=300, leverage=100)
    assert any("before your stop loss" in w for w in r["warnings"])


def test_split_targets_and_level_from_offset():
    req = planner.PlanRequest(side=Side.BUY, entry=2650, sl=2640, risk_pct=1,
                              targets=[planner.Target(price=2660, pct=50), planner.Target(price=2680, pct=50)])
    r = planner.plan(req, GOLD, balance=10_000, leverage=100)
    assert [t["r"] for t in r["targets"]] == [1.0, 3.0]
    assert r["reward_money"] == pytest.approx(50 + 150)
    assert planner.price_from_offset(EURUSD, Side.BUY, 1.1, "pips", 25, 1.0, 10_000, "sl") == pytest.approx(1.0975)
    assert planner.price_from_offset(GOLD, Side.SELL, 2650, "money", 50, 0.1, 10_000, "tp") == pytest.approx(2645)
    assert planner.price_from_offset(GOLD, Side.BUY, 2650, "equity_pct", 1, 0.1, 10_000, "sl") == pytest.approx(2640)
    with pytest.raises(ValueError):
        planner.price_from_offset(GOLD, Side.BUY, 2650, "money", 50, 0, 10_000, "sl")


# ----- engine wiring ---------------------------------------------------------------------------
def test_filtered_close_and_engine_routes():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        sim = sims["a0"]
        # the module's T0 is taken at import: in a long full run it is older than the 30 s stale-quote guard
        sim.set_time(int(__import__("time").time() * 1000))
        sim.set_price("EURUSD", 1.10000, 1.10002)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        await eng.place(OrderRequest(client_order_id="buy-00000001", account_id="a0", symbol="XAUUSD", side=Side.BUY,
                                     risk_pct=0.5, sl=2640.0))
        await eng.place(OrderRequest(client_order_id="sel-00000001", account_id="a0", symbol="EURUSD", side=Side.SELL,
                                     risk_pct=0.5, sl=1.1030))
        sim.set_price("XAUUSD", 2655.00, 2655.20)  # the gold buy is now in profit
        sim.set_price("EURUSD", 1.10100, 1.10102)  # the euro sell is losing
        rt = await eng.refresh("a0")
        assert len(rt.positions) == 2
        await eng.close_all("a0", which="profitable")
        rt = await eng.refresh("a0")
        assert [p.symbol for p in rt.positions] == ["EURUSD"]
        with pytest.raises(ValueError):
            await eng.close_all("a0", which="symbol")
        await eng.close_all("a0", which="symbol", symbol="EURUSD")
        assert (await eng.refresh("a0")).positions == []

        view = eng.account_view(rt)
        assert "margin" in view and "leverage" in view and "margin_level" in view
        info = await eng.instrument_info("a0", "XAUUSD")
        assert info["ask"] > info["bid"] and info["instrument"]["contract_size"] > 0
        p = await eng.plan("a0", "XAUUSD", planner.PlanRequest(side=Side.BUY, entry=2655.2, sl=2645.2, risk_pct=1))
        assert p["ok"] and p["volume"] > 0
        t = await eng.technicals("a0", "XAUUSD", "1")
        assert "summary" in t or "error" in t
        mtf = await eng.technicals_mtf("a0", "XAUUSD")
        assert [m["timeframe"] for m in mtf] == list(technicals.MTF_TIMEFRAMES)
    asyncio.run(go())


def test_fx_strength_and_mtf_panel():
    rows = technicals.fx_strength({"EURUSD": 1, "GBPUSD": 1, "USDJPY": -1, "EURGBP": 1, "AUDUSD": None})
    by = {r["currency"]: r for r in rows}
    assert by["EUR"]["score"] == 2 and by["USD"]["score"] == -3 and by["JPY"]["score"] == 1
    assert rows[0]["currency"] == "EUR" and rows[0]["rank"] == 1 and rows[-1]["currency"] == "USD"
    assert by["USD"]["label"] == "Weak" and by["AUD"]["label"] == "No data"
    up = technicals.mtf_trend({"1": 1, "5": 1, "15": 1, "60": 1, "240": 1}, 30)
    assert up["signal"] == "Buy" and up["score"] == 5
    assert technicals.mtf_trend({"1": 1, "5": 1, "15": 1, "60": 1, "240": 1}, 12)["signal"] == "Lean buy"
    assert technicals.mtf_trend({"1": -1, "5": 1, "15": -1, "60": 1, "240": None}, 40)["signal"] == "Wait"
    assert technicals.above_ema(bars_from([1.0] * 50), 200) is None


def test_dashboard_engine_calls():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        fx = await eng.fx_strength("a0", "60", 20)
        assert len(fx["rows"]) == 8 and fx["rows"][0]["rank"] == 1
        m = await eng.mtf_trend("a0", "XAUUSD", length=20)
        assert [r["timeframe"] for r in m["rows"]] == ["1", "5", "15", "60", "240"]
        assert m["signal"] in ("Buy", "Sell", "Lean buy", "Lean sell", "Wait")
    asyncio.run(go())


def test_pip_size_conventions():
    from tt_engine import planner
    from tt_engine.models import Instrument
    fx = Instrument(broker_symbol="EURUSD", canonical="EURUSD", digits=5, tick_size=0.00001, tick_value=1, contract_size=100000)
    jpy = Instrument(broker_symbol="USDJPY", canonical="USDJPY", digits=3, tick_size=0.001, tick_value=0.65, contract_size=100000)
    gold = Instrument(broker_symbol="XAUUSDm", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1, contract_size=100)
    index = Instrument(broker_symbol="US30", canonical="US30", digits=2, tick_size=0.01, tick_value=0.01, contract_size=1)
    assert planner.pip_size(fx) == pytest.approx(0.0001)
    assert planner.pip_size(jpy) == pytest.approx(0.01)
    assert planner.pip_size(gold) == pytest.approx(0.1)  # trader convention: $1 move on gold = 10 pips
    assert planner.pip_size(index) == pytest.approx(0.01)
