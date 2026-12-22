"""Exposure guard (gap P1 #9): per-currency net risk, asset-class risk, correlated groups, trades per day,
prop max lots; caps off by default and only tighter than the ceiling."""
import asyncio

import pytest
from pydantic import ValidationError

from tt_engine import exposure, risk
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine, new_client_order_id
from tt_engine.models import (
    AccountConfig, AccountInfo, Instrument, OrderRequest, Position, PropRules, RiskProfile, Side, Tick,
)


def inst(sym, digits=5, ts=0.00001, tv=1.0, cs=100000):
    return Instrument(broker_symbol=sym, canonical=sym, digits=digits, tick_size=ts, tick_value=tv, contract_size=cs)


EUR, GBP, CHF = inst("EURUSD"), inst("GBPUSD"), inst("USDCHF")
GOLD = inst("XAUUSD", 2, 0.01, 1.0, 100)
SILVER = inst("XAGUSD", 3, 0.001, 5.0, 5000)
QUOTES = {"EURUSD": (1.04500, 1.04506), "GBPUSD": (1.26500, 1.26508), "USDCHF": (0.89000, 0.89006),
          "XAUUSD": (2650.00, 2650.20), "XAGUSD": (30.500, 30.512)}
INSTS = {"EURUSD": EUR, "GBPUSD": GBP, "USDCHF": CHF, "XAUUSD": GOLD, "XAGUSD": SILVER}


def ctx_for(sym, open_syms=()):
    bid, ask = QUOTES[sym]
    others = {s: (INSTS[s], *QUOTES[s]) for s in open_syms if s != sym}
    return risk.MarketContext(tick=Tick(symbol=sym, bid=bid, ask=ask, time_ms=0), instrument=INSTS[sym], others=others)


def pos(sym, side, volume, sl, ticket=1):
    bid, ask = QUOTES[sym]
    return Position(ticket=ticket, symbol=sym, side=side, volume=volume, open_price=ask if side is Side.BUY else bid, sl=sl)


EUR_LONG_1PCT = pos("EURUSD", Side.BUY, 1.0, 1.04400)  # 10 pips x $10 = $100 = 1% of 10k


def acct(prop=None, **risk_kw):
    base = dict(max_open_risk_pct=10, daily_loss_pct=10)
    base.update(risk_kw)
    return AccountConfig(id="a", name="A", platform="sim", risk=RiskProfile(**base), prop=prop)


def check(account, sym, side, sl, positions=(), volume=None, risk_pct=1.0, counts=None):
    r = OrderRequest(client_order_id="test-0001", account_id="a", symbol=sym, side=side, sl=sl,
                     **({"volume": volume} if volume else {"risk_pct": risk_pct}))
    st = risk.RiskState(day_key="d", day_start_balance=10_000, day_start_equity=10_000, peak_equity=10_000, peak_balance=10_000)
    return risk.check_order(r, account, AccountInfo(balance=10_000, equity=10_000), st,
                            ctx_for(sym, [p.symbol for p in positions]), list(positions), [], 0, None, trade_counts=counts)


# ----- pure helpers ------------------------------------------------------------------------------------------
def test_symbol_parsing_and_classes():
    assert exposure.currencies("EURUSDm") == ("EUR", "USD")
    assert exposure.currencies("XAUUSD.r") == ("XAU", "USD")
    assert exposure.currencies("US30") is None
    assert exposure.asset_class("EURUSDz") == "fx"
    assert exposure.asset_class("XAUUSD") == "metals"
    assert exposure.asset_class("BTCUSD") == "crypto"
    assert exposure.asset_class("DOGEUSDT") == "crypto"
    assert exposure.asset_class("USOIL") == "energy"
    assert exposure.asset_class("NAS100") == "indices"
    assert exposure.asset_class("ESZ6") == "indices"
    assert exposure.asset_class("GCG7") == "metals"
    assert exposure.asset_class("AAPL") == "other"


def test_currency_net_two_usd_shorts():
    items = [exposure.Item("EURUSD", Side.BUY, 100), exposure.Item("GBPUSD", Side.BUY, 100)]
    net = exposure.currency_net(items)
    assert net == {"EUR": 100, "GBP": 100, "USD": -200}


# ----- caps off by default ------------------------------------------------------------------------------------
def test_caps_off_by_default_nothing_changes():
    d = check(acct(), "GBPUSD", Side.BUY, 1.26400, [EUR_LONG_1PCT])
    assert d.allowed, d.reasons


# ----- per-currency cap ---------------------------------------------------------------------------------------
def test_same_side_usd_risk_is_refused_with_clear_reason():
    d = check(acct(max_currency_risk_pct=1.5), "GBPUSD", Side.BUY, 1.26400, [EUR_LONG_1PCT])
    assert not d.allowed
    assert any("USD exposure would be short 1.9" in r and "1.5% per-currency cap" in r for r in d.reasons), d.reasons


def test_offsetting_trade_is_allowed():
    # short GBPUSD is USD long: the USD net goes to zero; GBP short 1% is under the cap
    d = check(acct(max_currency_risk_pct=1.5), "GBPUSD", Side.SELL, 1.26608, [EUR_LONG_1PCT])
    assert d.allowed, d.reasons


def test_reducing_an_over_cap_exposure_is_never_blocked():
    big = pos("EURUSD", Side.BUY, 3.0, 1.04400)  # 3% EUR long, USD short (opened before the cap)
    d = check(acct(max_currency_risk_pct=1.5, max_open_risk_pct=10), "GBPUSD", Side.SELL, 1.26608, [big])
    assert d.allowed, d.reasons  # USD short shrinks from 3% to 2%, GBP short 1% is under 1.5%


# ----- asset class cap ----------------------------------------------------------------------------------------
def test_metals_class_cap():
    gold = pos("XAUUSD", Side.BUY, 0.2, 2645.00)  # 5.00 x $100 x 0.2 = $100 = 1%
    a = acct(asset_class_risk_pct={"metals": 1.5})
    d = check(a, "XAGUSD", Side.BUY, 30.400, [gold])
    assert not d.allowed and any("metals risk would be 1.9" in r for r in d.reasons), d.reasons
    # an fx order is not counted against metals
    assert check(a, "EURUSD", Side.BUY, 1.04400, [gold]).allowed


def test_unknown_asset_class_is_rejected():
    with pytest.raises(ValidationError):
        RiskProfile(asset_class_risk_pct={"stonks": 1})


# ----- correlated groups --------------------------------------------------------------------------------------
def test_correlated_group_same_direction_refused_inverse_member():
    a = acct(max_correlated_risk_pct=1.5)
    # short USDCHF moves with long EURUSD (inverse member of the built-in group)
    d = check(a, "USDCHF", Side.SELL, 0.89106, [EUR_LONG_1PCT])
    assert not d.allowed and any("correlated group" in r and "1.5% cap" in r for r in d.reasons), d.reasons
    # long USDCHF offsets: allowed
    assert check(a, "USDCHF", Side.BUY, 0.88900, [EUR_LONG_1PCT]).allowed


def test_own_groups_and_builtin_switch():
    a = acct(max_correlated_risk_pct=1.5, use_builtin_correlation=False)
    assert check(a, "USDCHF", Side.SELL, 0.89106, [EUR_LONG_1PCT]).allowed
    a = acct(max_correlated_risk_pct=1.5, use_builtin_correlation=False, correlation_groups={"mine": ["EURUSD", "GBPUSD"]})
    assert not check(a, "GBPUSD", Side.BUY, 1.26400, [EUR_LONG_1PCT]).allowed


def test_a_single_trade_alone_never_trips_the_group_cap():
    # nothing open yet in the group: the per-trade rule is the one that limits a single trade
    assert check(acct(max_correlated_risk_pct=0.5), "EURUSD", Side.BUY, 1.04400).allowed


# ----- trades per day -----------------------------------------------------------------------------------------
def test_trades_per_day_and_per_symbol():
    a = acct(max_trades_per_day=3, max_trades_per_symbol_per_day=1)
    c = exposure.TradeCounts(total=3, by_symbol={"EURUSD": 1})
    d = check(a, "GBPUSD", Side.BUY, 1.26400, counts=c)
    assert not d.allowed and any("limit is 3 per day" in r for r in d.reasons)
    d = check(a, "EURUSD", Side.BUY, 1.04400, counts=exposure.TradeCounts(total=1, by_symbol={"EURUSD": 1}))
    assert not d.allowed and any("1 per symbol per day" in r for r in d.reasons)
    assert check(a, "GBPUSD", Side.BUY, 1.26400, counts=exposure.TradeCounts(total=1, by_symbol={"EURUSD": 1})).allowed
    # a modify (no counts passed) is never refused by the per-day cap
    assert check(a, "GBPUSD", Side.BUY, 1.26400, counts=None).allowed


def test_engine_counts_entries_of_the_day():
    async def go():
        sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=60, seed=3)
        sim.set_price("EURUSD", 1.04500, 1.04506)
        cfg = AccountConfig(id="a", name="A", platform="sim",
                            risk=RiskProfile(max_open_risk_pct=10, daily_loss_pct=10, max_trades_per_day=2))
        eng = Engine(Settings(accounts=[cfg]), Store(":memory:"), lambda c: InProcessWorker(sim))
        await eng.start(poll=False)
        results = []
        for _ in range(3):
            r = OrderRequest(client_order_id=new_client_order_id(), account_id="a", symbol="EURUSD", side=Side.BUY,
                             risk_pct=0.5, sl=1.04400)
            results.append(await eng.place(r))
        assert results[0]["ok"] and results[1]["ok"]
        assert not results[2]["ok"] and any("limit is 2 per day" in x for x in results[2]["decision"]["reasons"])
        assert len(eng.rt("a").positions) == 2
        await eng.stop()
    asyncio.run(go())


# ----- prop max lots / weekend -------------------------------------------------------------------------------------
def test_prop_max_lots_per_order():
    a = acct(prop=PropRules(firm="X", max_lots=0.5), risk_per_trade_pct=10, max_open_risk_pct=50)
    d = check(a, "EURUSD", Side.BUY, 1.04400, volume=0.6)
    assert not d.allowed and any("at most 0.5 lots" in r for r in d.reasons)
    assert check(a, "EURUSD", Side.BUY, 1.04400, volume=0.5).allowed


def test_weekend_warning_on_friday_evening():
    import datetime as dt
    fri = int(dt.datetime(2026, 12, 18, 19, 0, tzinfo=dt.timezone.utc).timestamp() * 1000)
    a = acct(prop=PropRules(firm="X", weekend_holding_allowed=False))
    r = OrderRequest(client_order_id="test-0001", account_id="a", symbol="EURUSD", side=Side.BUY, risk_pct=1, sl=1.04400)
    st = risk.RiskState(day_key="d", day_start_balance=10_000, day_start_equity=10_000, peak_equity=10_000)
    c = ctx_for("EURUSD")
    c = c.model_copy(update={"tick": c.tick.model_copy(update={"time_ms": fri})})
    d = risk.check_order(r, a, AccountInfo(balance=10_000, equity=10_000), st, c, [], [], fri)
    assert d.allowed and any("weekend" in w for w in d.warnings)


# ----- ceiling: only tighter ----------------------------------------------------------------------------------------
def test_ceiling_only_tightens_exposure_caps():
    ceil = RiskProfile(max_currency_risk_pct=2, asset_class_risk_pct={"crypto": 1}, max_trades_per_day=5,
                       max_correlated_risk_pct=2)
    assert RiskProfile(max_currency_risk_pct=1.5, asset_class_risk_pct={"crypto": 0.5}, max_trades_per_day=4,
                       max_correlated_risk_pct=2).is_not_looser_than(ceil)
    assert not RiskProfile(max_currency_risk_pct=0, asset_class_risk_pct={"crypto": 1}, max_trades_per_day=5,
                           max_correlated_risk_pct=2).is_not_looser_than(ceil)  # 0 switches the cap off
    assert not RiskProfile(max_currency_risk_pct=2, asset_class_risk_pct={}, max_trades_per_day=5,
                           max_correlated_risk_pct=2).is_not_looser_than(ceil)
    assert not RiskProfile(max_currency_risk_pct=2, asset_class_risk_pct={"crypto": 1}, max_trades_per_day=6,
                           max_correlated_risk_pct=2).is_not_looser_than(ceil)
    assert not RiskProfile(max_currency_risk_pct=2, asset_class_risk_pct={"crypto": 1}, max_trades_per_day=5,
                           max_correlated_risk_pct=2, use_builtin_correlation=False).is_not_looser_than(ceil)
    # the default ceiling has every cap off: any cap is tighter
    assert RiskProfile(max_currency_risk_pct=1).is_not_looser_than(RiskProfile())


def test_summary_for_the_ui():
    items = [exposure.Item("EURUSD", Side.BUY, 100), exposure.Item("XAUUSD", Side.SELL, 50)]
    s = exposure.summary(acct(), AccountInfo(balance=10_000, equity=10_000), items)
    assert s["currency"]["USD"] == pytest.approx(-0.5)  # -1% from EURUSD long, +0.5% from gold short
    assert s["asset_class"] == {"fx": 1.0, "metals": 0.5}


def test_exposure_route_shows_currency_and_class():
    from fastapi.testclient import TestClient
    from tt_engine.server import create_app
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=60, seed=3)
    sim.set_price("EURUSD", 1.04500, 1.04506)
    cfg = AccountConfig(id="a", name="A", platform="sim", risk=RiskProfile(max_open_risk_pct=10, daily_loss_pct=10))
    eng = Engine(Settings(accounts=[cfg]), Store(":memory:"), lambda c: InProcessWorker(sim))
    app = create_app(eng, "e" * 32, start_engine=False)
    with TestClient(app) as c:
        c.portal.call(eng.start, False)
        r = OrderRequest(client_order_id=new_client_order_id(), account_id="a", symbol="EURUSD", side=Side.BUY,
                         risk_pct=1, sl=1.04400)
        sim.set_time(now_ms())  # SEC-05: market orders need a tick fresher than 5 s
        sim.set_price("EURUSD", 1.04500, 1.04506)  # re-stamp the quote at the fresh sim time
        assert c.portal.call(eng.place, r)["ok"]
        ex = c.get("/exposure/a", headers={"X-TT-Token": "e" * 32}).json()
        assert ex["currency"]["EUR"] == pytest.approx(1.0, abs=0.1)
        assert ex["currency"]["USD"] == pytest.approx(-1.0, abs=0.1)
        assert ex["asset_class"]["fx"] == pytest.approx(1.0, abs=0.1)
        assert any(g["group"].startswith("USD majors") for g in ex["groups"])
        c.portal.call(eng.stop)
