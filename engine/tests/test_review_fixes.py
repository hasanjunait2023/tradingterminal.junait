"""Regression tests for the code and security review findings (C1, H1, M1, M2, M4, M5, L1-L8)."""
import asyncio
import base64
import math
import time

import pytest
from pydantic import ValidationError

from tt_engine import journal, montecarlo, optimize, planner, risk, statement
from tt_engine.backtest import StrategySpec
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import GroupMember, Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, Instrument, OrderRequest, RiskProfile, Side

from tests.test_risk import acct, check, ctx, info, req, state

NAN, INF = float("nan"), float("inf")
T0 = int(time.time() * 1000)
GOLD = Instrument(broker_symbol="XAUUSDm", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1.0,
                  contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)


def run(c):
    return asyncio.run(c)


def make_engine(**acct_kw):
    # The simulator clock starts when each engine is made: a time taken at import
    # goes stale once a long full-suite run reaches this file.
    global T0
    T0 = int(time.time() * 1000)
    sims = {}

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=T0, history_minutes=600, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        sims[cfg.id] = sim
        return InProcessWorker(sim)

    accounts = [AccountConfig(id="a0", name="A0", platform="sim", **acct_kw)]
    s = Settings(accounts=accounts, groups={"all": [GroupMember(account_id="a0")]})
    return Engine(s, Store(":memory:"), factory), sims


# ----- C1: NaN / inf never pass ------------------------------------------------------------------
@pytest.mark.parametrize("field", ["sl", "tp", "price", "volume", "max_volume"])
def test_order_request_rejects_nan_and_inf(field):
    for bad in (NAN, INF, -INF):
        with pytest.raises(ValidationError):
            req(**{field: bad, "type": "limit", "price": 2600.0} if field != "price" else {"price": bad, "type": "limit"})


def test_broker_order_rejects_nan():
    with pytest.raises(ValidationError):
        BrokerOrder(client_order_id="x", symbol="X", side=Side.BUY, type="market", volume=1.0, sl=NAN)
    with pytest.raises(ValidationError):
        BrokerOrder(client_order_id="x", symbol="X", side=Side.BUY, type="market", volume=0.0)


def test_check_order_fails_closed_on_non_finite_values():
    r = req()
    object.__setattr__(r, "sl", NAN)  # as if a caller skipped validation
    d = check(r)
    assert not d.allowed and any("invalid number" in x for x in d.reasons)


def test_other_request_models_reject_non_finite():
    with pytest.raises(ValidationError):
        planner.PlanRequest(side="buy", entry=NAN, sl=1.0)
    with pytest.raises(ValidationError):
        montecarlo.MonteCarloRequest(pnls=[1.0, 2.0, INF, 3.0, 4.0])
    with pytest.raises(ValidationError):
        optimize.Param(path="stop.atr", values=[1.0, NAN])
    with pytest.raises(ValidationError):
        StrategySpec(long={"left": {"src": "close"}, "op": ">", "right": {"value": 1}}, stop={"atr": 1}, spread=INF)


def test_modify_rejects_non_finite_stop():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        r = await eng.place(OrderRequest(client_order_id="ord-00000001", account_id="a0", symbol="XAUUSD", side=Side.BUY,
                                         risk_pct=1.0, sl=2645.2))
        assert r["ok"]
        ticket = eng.rt("a0").positions[0].ticket
        out = await eng.modify("a0", ticket, sl=NAN)
        assert not out["ok"] and "finite" in out["message"]
        assert eng.rt("a0").positions[0].sl == pytest.approx(2645.2)
    run(go())


# ----- H1: Monte Carlo size cap ------------------------------------------------------------------
def test_montecarlo_caps_total_cells():
    with pytest.raises(ValidationError):
        montecarlo.MonteCarloRequest(pnls=[1.0] * 20_000, runs=20_000)
    ok = montecarlo.MonteCarloRequest(pnls=[1.0, -1.0] * 1000, runs=2000)
    assert montecarlo.simulate(ok)["runs"] == 2000


# ----- M1: cooldown under the broker symbol name -----------------------------------------------
def test_cooldown_applies_under_either_symbol_name():
    a = acct(risk=RiskProfile(symbol_cooldown_minutes=15), symbol_map={"XAUUSD": "XAUUSDm"})
    s = risk.record_close(state(), a, "XAUUSDm", -40.0, close_ms=0, position_id=1)
    c = risk.MarketContext(tick=ctx().tick, instrument=GOLD)
    for name in ("XAUUSD", "XAUUSDm"):
        d = risk.check_order(req(symbol=name), a, info(), s, c, [], [], 5 * 60_000)
        assert not d.allowed and any("cooldown" in x for x in d.reasons), name


# ----- L8: two closes in the same millisecond -----------------------------------------------------
def test_two_losses_in_the_same_ms_both_count():
    a = acct(risk=RiskProfile(max_losses_in_row=2, pause_minutes=30))
    s = risk.record_close(state(), a, "XAUUSD", -5.0, close_ms=1000, position_id=1)
    s = risk.record_close(s, a, "XAUUSD", -5.0, close_ms=1000, position_id=2)
    assert s.loss_streak == 2 and s.pause_until_ms > 0
    assert risk.record_close(s, a, "XAUUSD", -5.0, close_ms=1000, position_id=2) == s  # replay


# ----- M2: losses count right away -----------------------------------------------------------------
def test_streak_counts_before_next_order_without_waiting_for_the_journal_loop():
    async def go():
        eng, sims = make_engine(risk=RiskProfile(max_losses_in_row=1, pause_minutes=60))
        await eng.start(poll=False)
        assert (await eng.place(OrderRequest(client_order_id="ord-00000001", account_id="a0", symbol="XAUUSD",
                                             side=Side.BUY, risk_pct=1.0, sl=2645.2)))["ok"]
        sims["a0"].set_time(T0 + 30_000)
        sims["a0"].set_price("XAUUSD", 2645.20, 2645.40)  # stop hit
        await eng.refresh("a0")  # the position disappears -> deal sync
        sims["a0"].set_price("XAUUSD", 2650.00, 2650.20)
        r = await eng.place(OrderRequest(client_order_id="ord-00000002", account_id="a0", symbol="XAUUSD",
                                         side=Side.BUY, risk_pct=1.0, sl=2645.2))
        assert not r["ok"] and any("losing trades in a row" in x for x in r["decision"]["reasons"])
    run(go())


# ----- L1: bulk close by side leaves pending orders alone -------------------------------------------
def test_close_buys_does_not_cancel_pendings():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        assert (await eng.place(OrderRequest(client_order_id="ord-00000001", account_id="a0", symbol="XAUUSD",
                                             side=Side.BUY, risk_pct=0.5, sl=2645.2)))["ok"]
        assert (await eng.place(OrderRequest(client_order_id="ord-00000002", account_id="a0", symbol="XAUUSD",
                                             side=Side.BUY, type="limit", price=2640.0, risk_pct=0.5, sl=2635.0)))["ok"]
        await eng.close_all("a0", which="buys")
        await eng.refresh("a0")
        assert eng.rt("a0").positions == [] and len(eng.rt("a0").pendings) == 1
    run(go())


# ----- L2: ceiling covers every risk setting ---------------------------------------------------------
def test_ceiling_covers_close_on_daily_limit_and_warning():
    ceil = RiskProfile(close_positions_on_daily_limit=True, warn_at_fraction=0.8)
    assert not RiskProfile(close_positions_on_daily_limit=False).is_not_looser_than(ceil)
    assert not RiskProfile(close_positions_on_daily_limit=True, warn_at_fraction=0.95).is_not_looser_than(ceil)
    assert RiskProfile(close_positions_on_daily_limit=True, warn_at_fraction=0.7).is_not_looser_than(ceil)


# ----- L4: bad optimize paths are a clear 400 --------------------------------------------------------
def test_optimize_bad_path_is_value_error():
    base = {"long": {"left": {"src": "close"}, "op": ">", "right": {"value": 1}}, "stop": {"atr": 1}}
    for path in ("long.left.src.x", "long.0"):
        with pytest.raises(ValueError):
            optimize._variant(base, {path: 1.0})


# ----- M4: walk-forward efficiency per bar -----------------------------------------------------------
def test_walk_forward_efficiency_is_per_bar_and_needs_enough_test_bars():
    from tests.test_optimize import BASE, INST, wave
    o = optimize.OptimizeSpec(params=[{"path": "target.r", "values": [2]}], mode="walk_forward", folds=3, min_trades=1)
    out = optimize.walk_forward(BASE, o, wave(3000), INST)
    eff = out["efficiency_pct"]
    # one fixed setting cannot be fitted, so per-bar efficiency should be near 100%, not ~25%
    assert eff is None or 40 <= eff <= 250
    with pytest.raises(ValueError, match="test"):
        optimize.walk_forward(BASE, optimize.OptimizeSpec(params=[{"path": "target.r", "values": [2]}], mode="walk_forward",
                                                          folds=6, in_sample_pct=90), wave(600), INST)


# ----- M5 + L3: hostile statements --------------------------------------------------------------------
def _report(profit="100.00", pid="1001", t1="2026.12.01 08:00:00"):
    return f"""<table><tr><th>Positions</th></tr>
<tr><td>Time</td><td>Position</td><td>Symbol</td><td>Type</td><td>Volume</td><td>Price</td><td>S / L</td><td>T / P</td>
<td>Time</td><td>Price</td><td>Commission</td><td>Swap</td><td>Profit</td></tr>
<tr><td>{t1}</td><td>{pid}</td><td>XAUUSD</td><td>buy</td><td>0.10</td><td>2650</td><td>2645</td><td></td>
<td>2026.12.01 09:00:00</td><td>2660</td><td>0</td><td>0</td><td>{profit}</td></tr>
<tr><td>2026.12.02 08:00:00</td><td>1002</td><td>XAUUSD</td><td>sell</td><td>0.10</td><td>2650</td><td></td><td></td>
<td>2026.12.02 09:00:00</td><td>2640</td><td>0</td><td>0</td><td>100</td></tr>
<tr><th>Orders</th></tr></table>"""


@pytest.mark.parametrize("kw", [{"profit": "nan"}, {"profit": "inf"}, {"profit": "1e400"}, {"pid": "1e400"},
                                {"pid": str(2 ** 64)}, {"t1": "9999.12.31 23:59:59"}, {"t1": "1960.01.01 00:00:00"}])
def test_hostile_statement_rows_are_skipped_not_stored(kw):
    trades = statement.parse(_report(**kw))
    assert [t["position_id"] for t in trades] == [1002]
    st = Store(":memory:")
    statement.import_report(st, "import:x", base64.b64encode(_report(**kw).encode()).decode())
    rows = journal.closed_between(st, None, 0, 10 ** 14)
    assert journal.stats(rows)["trades"] == 1 and journal.calendar(rows)["days"]


def test_csv_field_too_large_is_value_error():
    big = "Time,Position,Symbol,Type,Volume,Price,S / L,T / P,Time,Price,Commission,Swap,Profit\n" + '"' + "x" * 200_000 + '"\n'
    with pytest.raises(ValueError):
        statement.parse(big)


def test_journal_local_time_never_raises():
    for ms in (-10 ** 15, 0, 10 ** 15):
        journal._local(ms, -720)


# ----- L6: planner edges ----------------------------------------------------------------------------
def test_three_digit_gold_pip_is_still_ten_cents():
    g3 = Instrument(broker_symbol="XAUUSD", canonical="XAUUSD", digits=3, tick_size=0.001, tick_value=0.1, contract_size=100)
    assert planner.pip_size(g3) == pytest.approx(0.1)


def test_price_from_offset_refuses_bad_results():
    with pytest.raises(ValueError):
        planner.price_from_offset(GOLD, side=Side.SELL, entry=10.0, kind="pips", value=200, role="tp", volume=0.1, equity=1000)
    with pytest.raises(ValueError):
        planner.price_from_offset(GOLD, side=Side.BUY, entry=2650.0, kind="equity_pct", value=1, role="sl", volume=0.1, equity=0)


# ----- L5, L9 and busy limits on the HTTP side -----------------------------------------------------
from tests.test_server_ai import H, client  # noqa: E402,F401  (fixture)


def test_risk_update_keeps_pending_account_edits(client):  # noqa: F811
    eng = client.engine
    eng.settings.accounts = [a.model_copy(update={"name": "Renamed, waiting for restart"}) for a in eng.settings.accounts]
    r = client.put("/settings/accounts/paper/risk", headers=H, json={"risk_per_trade_pct": 0.5})
    assert r.status_code == 200
    a = eng.settings.accounts[0]
    assert a.name == "Renamed, waiting for restart" and a.risk.risk_per_trade_pct == 0.5


def test_playbook_list_is_capped(client):  # noqa: F811
    many = [{"name": f"p{i}", "rules": []} for i in range(51)]
    assert client.put("/journal/playbooks", headers=H, json=many).status_code == 422


def test_nan_in_json_body_is_rejected_not_500(client):  # noqa: F811
    body = '{"client_order_id":"ui-nan00001","account_id":"paper","symbol":"XAUUSD","side":"buy","volume":0.01,"sl":NaN}'
    r = client.post("/orders", headers={**H, "content-type": "application/json"}, content=body)
    assert r.status_code == 422
    assert client.get("/accounts/paper/positions", headers=H).status_code == 200


def test_heavy_jobs_answer_429_when_busy(client):  # noqa: F811
    from tt_engine import server as srv
    sem = srv.HEAVY_JOBS
    assert sem is not None
    srv.HEAVY_JOBS = asyncio.Semaphore(0)  # every slot taken
    try:
        r = client.post("/backtest/montecarlo", headers=H, json={"pnls": [1, -1, 2, -2, 3], "runs": 100})
        assert r.status_code == 429
    finally:
        srv.HEAVY_JOBS = sem


def test_swap_rollover_hour_is_configurable():
    from tt_engine.backtest import rollover_nights
    tue = 1_699_920_000_000  # 2023-11-14 00:00 UTC, Tuesday
    entry, exit_ = tue + 23 * 3_600_000, tue + (48 + 20) * 3_600_000  # Tue 23:00 -> Thu 20:00
    assert rollover_nights(entry, exit_, 2) == 4                 # 00:00 UTC rolls: Tue (1) + Wed (3)
    assert rollover_nights(entry, exit_, 2, rollover_utc_hour=22) == 3  # 22:00 UTC: only Wed 22:00 (3)
    StrategySpec(long={"left": {"src": "close"}, "op": ">", "right": {"value": 1}}, stop={"atr": 1}, rollover_utc_hour=22)
