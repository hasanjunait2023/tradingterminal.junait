"""Live equity guard (gap 1): floating equity against the prop firm's daily / max-loss floors in the
firm's own day, and the own daily limit when close_positions_on_daily_limit is on."""
import asyncio
import datetime as dt

import pytest

from tt_engine import engine as engine_mod, risk
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import (AccountConfig, AccountInfo, OrderRequest, OrderResult, OrderType, PropRules,
                              RiskProfile, Side)

UTC = dt.timezone.utc
LOOSE = RiskProfile(daily_loss_pct=50, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=50)


def run(coro):
    return asyncio.run(coro)


def make(prop=None, risk_profile=None, store=None):
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=300, seed=3)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    sims = {"p": sim}

    def factory(cfg):
        return InProcessWorker(sim)

    kind = "prop" if prop else "demo"
    acct = AccountConfig(id="p", name="P", platform="sim", kind=kind, prop=prop, risk=risk_profile or LOOSE)
    eng = Engine(Settings(accounts=[acct]), store or Store(":memory:"), factory)
    return eng, sims


def outside_trade(sim, side=Side.BUY, volume=1.0, sl=None, symbol="XAUUSD"):
    """A position opened outside the terminal (e.g. in MT5 itself): no pre-trade check stopped it."""
    return sim.send(BrokerOrder(client_order_id="outside-1", symbol=symbol, side=side, type=OrderType.MARKET,
                                volume=volume, sl=sl))


def events(eng, action=None):
    rows = eng.store.query("SELECT rule, action, detail FROM risk_events ORDER BY id")
    return [r for r in rows if action is None or r["action"] == action]


FTMO_LIKE = dict(firm="TestFirm", daily_loss_pct=5.0, max_loss_pct=10.0, initial_balance=10_000.0,
                 buffer_fraction=0.8, warn_at_fraction=0.6)


def test_prop_daily_guard_flattens_and_locks_once_at_the_buffer():
    async def go():
        eng, sims = make(PropRules(**FTMO_LIKE))
        await eng.start(poll=False)
        sim = sims["p"]
        outside_trade(sim, volume=1.0, sl=2500.0)  # 1 lot gold: $100 per $1
        sim.send(BrokerOrder(client_order_id="outside-2", symbol="XAUUSD", side=Side.BUY, type=OrderType.LIMIT,
                             volume=0.5, price=2600.0, sl=2590.0))
        await eng.refresh("p")
        assert len(eng.rt("p").positions) == 1 and len(eng.rt("p").pendings) == 1
        sim.set_price("XAUUSD", 2646.00, 2646.20)  # -420: 84% of the $500 daily limit, past the 80% buffer
        await eng.refresh("p")
        rt = eng.rt("p")
        assert rt.positions == [] and rt.pendings == []
        assert rt.state.locked and rt.state.lock_reason.startswith("prop daily")
        for _ in range(5):
            await eng.refresh("p")
        assert len(events(eng, "guard_flatten")) == 1
        assert len(events(eng, "close_all")) == 1
        r = await eng.place(OrderRequest(client_order_id="after-0001", account_id="p", symbol="XAUUSD",
                                         side=Side.BUY, risk_pct=0.5, sl=2640.0))
        assert not r["ok"] and any("locked" in x for x in r["decision"]["reasons"])
        view = eng.account_view(rt)
        daily = next(g for g in view["guard"] if g["rule"] == "prop_daily")
        assert daily["used"] >= 0.8 and daily["floor_equity"] == pytest.approx(10_000 - 400)
    run(go())


def test_prop_warning_goes_out_once_and_does_not_close():
    async def go():
        eng, sims = make(PropRules(**FTMO_LIKE))
        got = []
        q = eng.subscribe_events()
        await eng.start(poll=False)
        sim = sims["p"]
        outside_trade(sim, volume=1.0, sl=2500.0)
        await eng.refresh("p")
        sim.set_price("XAUUSD", 2646.80, 2647.00)  # -340: 68% of the daily limit
        for _ in range(4):
            await eng.refresh("p")
        while not q.empty():
            got.append(q.get_nowait())
        assert len(eng.rt("p").positions) == 1
        assert not eng.rt("p").state.locked
        warns = events(eng, "warn")
        assert len(warns) == 1 and "TestFirm daily loss" in warns[0]["rule"]
        assert sum(1 for e in got if e.get("type") == "notify" and e["kind"] == "drawdown") == 1
    run(go())


def test_live_guard_retries_are_bounded_then_gives_up():
    a = AccountConfig(id="p", name="P", platform="sim", kind="prop", prop=PropRules(**FTMO_LIKE), risk=LOOSE)
    st = risk.RiskState(day_key="d", day_start_balance=10_000, day_start_equity=10_000, peak_equity=10_000,
                        peak_balance=10_000, prop_day_key="d", prop_day_start_balance=10_000,
                        prop_day_start_equity=10_000)
    bad = AccountInfo(balance=10_000, equity=9_550)  # -450 = 90% of the daily limit
    t = 1_000_000
    st, acts = risk.live_guard(a, bad, st, t, n_open=2)
    assert [x["kind"] for x in acts] == ["breach"] and st.locked
    kinds = []
    for dt_ms in (1_000, 9_000, 10_000, 15_000, 20_000, 30_000, 40_000, 80_000):
        st, acts = risk.live_guard(a, bad, st, t + dt_ms, n_open=2)
        kinds += [x["kind"] for x in acts]
    assert kinds == ["retry", "retry", "gave_up"]  # three attempts in all, then one alarm, then silence
    st, acts = risk.live_guard(a, bad, st, t + 200_000, n_open=0)
    assert acts == [] and st.locked


def test_rejected_closes_never_storm_the_broker(monkeypatch):
    async def go():
        clock = [now_ms()]
        monkeypatch.setattr(engine_mod, "now_ms", lambda: clock[0])
        eng, sims = make(PropRules(**FTMO_LIKE))
        await eng.start(poll=False)
        sim = sims["p"]
        outside_trade(sim, volume=1.0, sl=2500.0)
        calls = []

        def refuse(ticket, volume=None, deviation_points=20):
            calls.append(ticket)
            return OrderResult(ok=False, retcode=10018, message="market closed")
        monkeypatch.setattr(sim, "close_position", refuse)
        sim.set_price("XAUUSD", 2645.00, 2645.20)
        for _ in range(100):  # 50 s of polling at 0.5 s
            await eng.refresh("p")
            clock[0] += 500
        assert len(calls) == risk.GUARD_MAX_TRIES
        assert len(events(eng, "guard_gave_up")) == 1
        assert eng.rt("p").state.locked
    run(go())


def test_prop_max_loss_trailing_floor_follows_peak_balance():
    a = AccountConfig(id="p", name="P", platform="sim", kind="prop", risk=LOOSE,
                      prop=PropRules(firm="T", max_loss_pct=6.0, max_loss_type="trailing", initial_balance=10_000,
                                     buffer_fraction=0.9))
    st = risk.RiskState(day_key="d", day_start_balance=11_000, day_start_equity=11_000, peak_equity=11_000,
                        peak_balance=11_000)
    lv = next(x for x in risk.guard_levels(a, AccountInfo(balance=11_000, equity=11_000), st) if x.rule == "prop_max")
    assert lv.floor_equity == pytest.approx(11_000 - 600 * 0.9)
    st1, acts = risk.live_guard(a, AccountInfo(balance=11_000, equity=10_470), st, 1, n_open=1)  # 88%: warn
    assert [x["kind"] for x in acts] == ["warn"] and not st1.locked
    st2, acts = risk.live_guard(a, AccountInfo(balance=11_000, equity=10_450), st1, 2, n_open=1)  # 92%
    assert [x["kind"] for x in acts] == ["breach"] and st2.lock_reason.startswith("prop max")
    _, acts = risk.live_guard(a, AccountInfo(balance=11_000, equity=10_450), st2, 3, n_open=0)
    assert acts == []


def test_firm_reset_time_zone():
    base = AccountConfig(id="p", name="P", platform="sim", kind="prop",
                         prop=PropRules(reset_tz_offset_min=60, reset_dst="eu", reset_hour=0))
    ms = lambda *a: int(dt.datetime(*a, tzinfo=UTC).timestamp() * 1000)  # noqa: E731
    # winter: CET = UTC+1, so 23:30 UTC is already the next firm day, which began at 23:00 UTC
    assert risk.firm_day(base, ms(2026, 12, 21, 23, 30)) == ("2026-12-22", ms(2026, 12, 21, 23, 0))
    assert risk.firm_day(base, ms(2026, 12, 21, 22, 30))[0] == "2026-12-21"
    # summer: CEST = UTC+2
    assert risk.firm_day(base, ms(2026, 7, 1, 22, 30)) == ("2026-07-02", ms(2026, 7, 1, 22, 0))
    ny_close = AccountConfig(id="p", name="P", platform="sim", kind="prop",
                             prop=PropRules(reset_tz_offset_min=120, reset_dst="us"))
    assert risk.firm_day(ny_close, ms(2026, 7, 1, 21, 30))[0] == "2026-07-02"  # UTC+3 in US summer time
    assert risk.firm_day(ny_close, ms(2026, 12, 1, 21, 30))[0] == "2026-12-01"  # UTC+2 in winter
    # no firm zone: the account's own broker day, as before
    old = AccountConfig(id="p", name="P", platform="sim", kind="prop", day_reset_utc_hour=22, prop=PropRules())
    assert risk.firm_day(old, ms(2026, 12, 21, 22, 30)) == ("2026-12-21", ms(2026, 12, 21, 22, 0))
    assert engine_mod.day_key(old, ms(2026, 12, 21, 22, 30)) == "2026-12-21"


def test_prop_daily_lock_lasts_until_the_firm_day_rolls():
    a = AccountConfig(id="p", name="P", platform="sim", kind="prop", risk=LOOSE,
                      prop=PropRules(**FTMO_LIKE, reset_tz_offset_min=60, reset_dst="eu"))
    info = AccountInfo(balance=9_500, equity=9_500)
    st = risk.RiskState(day_key="2026-12-21", day_start_balance=10_000, day_start_equity=10_000, peak_equity=10_000,
                        peak_balance=10_000, prop_day_key="2026-12-22", prop_day_start_balance=10_000,
                        prop_day_start_equity=10_000)
    st, acts = risk.live_guard(a, info, st, 1, n_open=0)
    assert st.locked and st.lock_reason.startswith("prop daily")
    # the broker day rolls first: the own-day roll must not free the account while the firm day still runs
    st = risk.update_state(st, info, "2026-12-22")
    st, _ = risk.live_guard(a, info, st, 2, n_open=0)
    assert st.locked and st.lock_reason.startswith("prop daily")
    st = risk.update_prop_day(st, info, "2026-12-23")
    assert not st.locked
    st, acts = risk.live_guard(a, info, st, 3, n_open=0)  # new firm day, new reference: nothing lost yet
    assert not st.locked and acts == []


def test_prop_day_start_uses_firm_day_in_pre_trade_check():
    a = AccountConfig(id="p", name="P", platform="sim", kind="prop", risk=LOOSE,
                      prop=PropRules(firm="T", daily_loss_pct=5.0, initial_balance=10_000, buffer_fraction=1.0,
                                     daily_loss_basis="balance"))
    # own day says the account started at 9 600, the firm day at 10 000: the firm's 500 limit counts from 10 000
    st = risk.RiskState(day_key="d", day_start_balance=9_600, day_start_equity=9_600, peak_equity=10_000,
                        peak_balance=10_000, prop_day_key="f", prop_day_start_balance=10_000,
                        prop_day_start_equity=10_000)
    assert risk.prop_day_reference(a.prop, st) == 10_000
    lv = next(x for x in risk.guard_levels(a, AccountInfo(balance=9_600, equity=9_600), st) if x.rule == "prop_daily")
    assert lv.loss == pytest.approx(400)


def test_own_daily_guard_flattens_only_when_enabled():
    async def go(flag):
        rp = RiskProfile(daily_loss_pct=2.0, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=50,
                         close_positions_on_daily_limit=flag)
        eng, sims = make(None, rp)
        await eng.start(poll=False)
        sim = sims["p"]
        outside_trade(sim, volume=1.0, sl=2500.0)
        await eng.refresh("p")
        sim.set_price("XAUUSD", 2647.70, 2647.90)  # -230: past the 2% = 200 limit
        for _ in range(3):
            await eng.refresh("p")
        rt = eng.rt("p")
        assert rt.state.locked and rt.state.lock_reason.startswith("daily loss")
        return len(rt.positions), len(events(eng, "guard_flatten")), len(events(eng, "close_all"))
    assert run(go(True)) == (0, 1, 1)
    assert run(go(False)) == (1, 0, 0)


def test_old_prop_settings_still_load():
    p = PropRules.model_validate({"firm": "F", "daily_loss_pct": 5, "buffer_fraction": 0.8})
    assert p.live_guard and p.reset_tz_offset_min is None and p.reset_hour == 0
    s = risk.RiskState.model_validate_json('{"day_key": "2026-12-20", "locked": false}')
    assert s.guard_fired == {} and s.prop_day_key == ""


def test_day_start_set_on_an_unconfirmed_clock_is_corrected_later(monkeypatch):
    """Open finding 11: started while the market is closed and the server offset unknown, the broker's
    deal window is wrong, so today's realized loss is missed. Once a fresh tick confirms the clock, the
    day start is recomputed for the moment it was set, and the missed loss counts against today."""
    async def go():
        eng, sims = make(None)
        sim = sims["p"]
        real = now_ms()
        start = engine_mod.day_start_ms(eng.settings.accounts[0], real)
        t_trade = max(start + 1_000, real - 600_000)
        if real - t_trade < 130_000:
            pytest.skip("too close to the UTC day boundary for this scenario")
        sim.set_time(t_trade)
        for sym, px in (("EURUSD", 1.045), ("BTCUSD", 98_000.0), ("XAUUSD", 2650.0)):
            sim.set_price(sym, px)  # every quote is old now
        outside_trade(sim, volume=0.1, sl=2000.0)
        sim.set_price("XAUUSD", 2640.00, 2640.20)
        sim.close_position(sim.positions()[0].ticket)  # a realized loss today, before the engine starts
        realized = sum(d.profit + d.commission for d in sim.deals(0, real + 1))
        assert realized < 0
        hidden = sim.deals
        monkeypatch.setattr(sim, "deals", lambda f, t: [])  # what a wrong offset does to the deal window
        await eng.start(poll=False)
        rt = eng.rt("p")
        assert rt.provisional and rt.clock_ok is False
        assert rt.state.day_start_balance == pytest.approx(sim.account_info().balance)  # loss missed
        monkeypatch.setattr(sim, "deals", hidden)
        sim.set_time(real)
        sim.set_price("XAUUSD", 2640.00, 2640.20)  # ticks resume
        rt.clock_checked_ms = 0
        await eng.refresh("p")
        assert not rt.provisional and rt.clock_ok is True
        assert rt.state.day_start_balance == pytest.approx(sim.account_info().balance - realized)
        assert events(eng, "day_start_corrected")
    run(go())


def test_prop_max_lock_is_not_overwritten_every_refresh_by_the_own_drawdown_lock():
    a = AccountConfig(id="p", name="P", platform="sim", kind="prop",
                      risk=RiskProfile(daily_loss_pct=50, max_dd_pct=5, max_open_risk_pct=50, risk_per_trade_pct=50),
                      prop=PropRules(firm="T", max_loss_pct=6.0, initial_balance=10_000, buffer_fraction=0.8))
    st = risk.RiskState(day_key="d", day_start_balance=10_000, day_start_equity=10_000, peak_equity=10_000,
                        peak_balance=10_000)
    bad = AccountInfo(balance=9_400, equity=9_400)
    st, _ = risk.breach_actions(a, bad, st)
    st, acts = risk.live_guard(a, bad, st, 1, n_open=0)
    assert st.lock_reason.startswith("prop max")
    for i in range(3):
        st, actions = risk.breach_actions(a, bad, st)
        st, acts = risk.live_guard(a, bad, st, 2 + i, n_open=0)
        assert actions == [] and acts == [] and st.lock_reason.startswith("prop max")
