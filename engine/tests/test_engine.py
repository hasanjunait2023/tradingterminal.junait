import asyncio

import pytest

from tt_engine import journal
from tt_engine.brokers.sim import SimBroker, aggregate
from tt_engine.brokers.worker import InProcessWorker, ProcessWorker
from tt_engine.config import GroupMember, Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, PropRules, Side

import time

T0 = int(time.time() * 1000)  # sim clock = now (deal-sync window and tick-age guard use the real clock)


def make_engine(n_accounts=1, **acct_kw):
    # The sim clock starts when each engine is made: a time taken at import goes stale (> 30 s tick-age
    # guard) once a long full-suite run reaches this file, and orders are then refused.
    global T0
    T0 = int(time.time() * 1000)
    sims = {}

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=T0, history_minutes=600, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        sims[cfg.id] = sim
        return InProcessWorker(sim)

    accounts = [AccountConfig(id=f"a{i}", name=f"A{i}", platform="sim", **acct_kw) for i in range(n_accounts)]
    s = Settings(accounts=accounts, groups={"all": [GroupMember(account_id=a.id) for a in accounts]})
    eng = Engine(s, Store(":memory:"), factory)
    return eng, sims


def order(cid="ord-00000001", account="a0", **kw):
    base = dict(client_order_id=cid, account_id=account, symbol="XAUUSD", side=Side.BUY, risk_pct=1.0, sl=2645.20,
                tp=2660.20)
    base.update(kw)
    return OrderRequest(**base)


def run(coro):
    return asyncio.run(coro)


def test_market_order_fill_sl_and_journal_r_multiple():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order())
        assert r["ok"], r
        assert r["decision"]["volume"] == pytest.approx(0.20)
        rt = eng.rt("a0")
        assert len(rt.positions) == 1
        sims["a0"].set_time(T0 + 30_000)
        sims["a0"].set_price("XAUUSD", 2645.20, 2645.40)  # stop hit exactly
        await eng.refresh("a0")
        assert rt.positions == []
        await eng.sync_deals("a0")  # refresh already read the closing deal when the position disappeared
        trades = journal.list_trades(eng.store, "a0")
        assert len(trades) == 1
        t = trades[0]
        assert t["status"] == "closed"
        assert t["net"] == pytest.approx(-100.0)
        assert t["r_multiple"] == pytest.approx(-1.0)
        assert t["mae"] >= 100.0 - 1e-6
    run(go())


def test_duplicate_client_order_id_never_sends_twice():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        r1 = await eng.place(order(cid="dup-00000001"))
        r2 = await eng.place(order(cid="dup-00000001"))
        assert r1["ok"] and r2.get("duplicate")
        assert len(eng.rt("a0").positions) == 1
    run(go())


def test_blocked_order_is_logged_and_not_sent():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order(sl=None, risk_pct=None, volume=0.1))
        assert not r["ok"]
        assert eng.rt("a0").positions == []
        ev = eng.store.query("SELECT * FROM risk_events")
        assert ev and ev[0]["action"] == "blocked"
    run(go())


def test_modify_cannot_remove_or_widen_beyond_limit():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        await eng.place(order())
        p = eng.rt("a0").positions[0]
        assert not (await eng.modify("a0", p.ticket, None, None))["ok"]
        assert not (await eng.modify("a0", p.ticket, 2630.0, None))["ok"]  # 4x the risk
        r = await eng.modify("a0", p.ticket, 2649.0, None)  # tighter is fine
        assert r["ok"], r
    run(go())


def test_group_order_sizes_each_account_and_respects_prop_flag():
    async def go():
        eng, _ = make_engine(n_accounts=2)
        eng.settings.accounts[1].kind = "prop"
        eng.settings.accounts[1].prop = PropRules(firm="F", allow_group_orders=False)
        await eng.start(poll=False)
        out = await eng.place_group("all", order(cid="grp-00000001"))
        assert out[0]["ok"] is True
        assert out[1]["ok"] is False and "group" in out[1]["message"]
    run(go())


def test_kill_switch_blocks_and_close_all():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="ks-000000001"))
        await eng.set_kill_switch("a0", True, close_positions=True)
        assert eng.rt("a0").positions == []
        r = await eng.place(order(cid="ks-000000002"))
        assert not r["ok"]
    run(go())


def test_pending_limit_triggers_in_sim():
    sim = SimBroker(auto_walk=False, now_ms=T0, history_minutes=10)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    from tt_engine.brokers.base import BrokerOrder
    r = sim.send(BrokerOrder(client_order_id="x", symbol="XAUUSD", side=Side.BUY, type=OrderType.LIMIT, volume=0.1,
                             price=2645.0, sl=2640.0))
    assert r.ok and len(sim.pending_orders()) == 1
    sim.set_price("XAUUSD", 2644.80, 2645.00)
    assert sim.pending_orders() == [] and len(sim.positions()) == 1


def test_aggregate_m1_to_h1():
    m1 = [[i * 60_000, 1.0 + i, 2.0 + i, 0.5 + i, 1.5 + i, 1.0] for i in range(120)]
    bars = aggregate(m1, 60, None, None, 0)
    assert len(bars) == 2
    assert bars[0].open == 1.0 and bars[0].close == 1.5 + 59 and bars[0].volume == 60
    assert bars[1].time == 3_600_000


def test_process_worker_runs_sim_in_child_process():
    w = ProcessWorker({"platform": "sim", "options": {"auto_walk": False, "history_minutes": 50}})
    info = w.start()
    try:
        assert info.balance == 10_000.0
        assert "XAUUSD" in w.call("symbols")
        t = w.call("tick", "XAUUSD")
        assert t.ask > t.bid
        with pytest.raises(Exception):
            w.call("instrument", "NOPE")
        assert w.healthy
    finally:
        w.stop()
    assert not w.alive()


def test_widening_pending_order_sl_is_risk_checked():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order(cid="pend-0000001", type=OrderType.LIMIT, price=2640.0, sl=2635.0, tp=None))
        assert r["ok"], r
        o = eng.rt("a0").pendings[0]
        bad = await eng.modify("a0", o.ticket, 2400.0, "keep")
        assert bad["ok"] is False and "per-trade" in bad["message"]
        good = await eng.modify("a0", o.ticket, 2636.0, "keep")
        assert good["ok"], good
    run(go())


def test_widening_position_sl_respects_daily_limit():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="dl-000000001", risk_pct=0.5, sl=2645.2))
        rt = eng.rt("a0")
        # pretend the day started 4.6% higher: little room left today
        rt.state = rt.state.model_copy(update={"day_start_balance": 10_480.0, "day_start_equity": 10_480.0,
                                               "peak_equity": 10_480.0})
        p = rt.positions[0]
        r = await eng.modify("a0", p.ticket, 2640.2, "keep")  # doubles the risk
        assert r["ok"] is False and "today" in r["message"]
    run(go())


def test_modify_tp_only_keeps_sl():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="tp-000000001"))
        p = eng.rt("a0").positions[0]
        r = await eng.modify("a0", p.ticket, "keep", 2670.0)
        assert r["ok"], r
        p2 = eng.rt("a0").positions[0]
        assert p2.sl == p.sl and p2.tp == 2670.0
    run(go())


def test_max_volume_sizes_down_instead_of_refusing():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        d = await eng.preview(order(cid="mv-000000001"))
        sims["a0"].set_price("XAUUSD", 2650.10, 2650.30)  # one adverse tick after the preview
        r = await eng.place(order(cid="mv-000000002", max_volume=d.volume))
        assert r["ok"], r
        assert r["decision"]["volume"] <= d.volume and r["decision"]["risk_pct"] <= 1.0 + 1e-9
    run(go())


def test_stale_price_blocks_orders():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        sims["a0"].set_time(T0 - 120_000)
        sims["a0"].set_price("XAUUSD", 2650.00, 2650.20)  # quote stamped two minutes ago
        r = await eng.place(order(cid="st-000000001"))
        assert not r["ok"] and any("old" in x for x in r["decision"]["reasons"])
    run(go())


def test_symbol_cooldown_after_a_stopped_out_trade():
    from tt_engine.models import RiskProfile

    async def go():
        eng, sims = make_engine(risk=RiskProfile(symbol_cooldown_minutes=30, max_losses_in_row=1, pause_minutes=60))
        await eng.start(poll=False)
        assert (await eng.place(order()))["ok"]
        sims["a0"].set_time(T0 + 30_000)
        sims["a0"].set_price("XAUUSD", 2645.20, 2645.40)  # stop hit
        await eng.refresh("a0")
        await eng.sync_deals("a0")
        st = eng.rt("a0").state
        assert st.loss_streak == 1 and st.pause_until_ms > 0 and "XAUUSD" in st.cooldown_until_ms
        sims["a0"].set_price("XAUUSD", 2650.00, 2650.20)
        r = await eng.place(order(cid="ord-00000002"))
        assert not r["ok"]
        text = " ".join(r["decision"]["reasons"])
        assert "losing trades in a row" in text and "cooldown" in text
        await eng.sync_deals("a0")  # a second sync must not count the same loss again
        assert eng.rt("a0").state.loss_streak == 1
    run(go())


def test_dead_worker_restarts_whatever_status_and_symbols_fall_back_to_cache():
    """Boss 2026-12-24 9:20 PM: 'account worker is not running' frontline forever.
    Supervisor must restart a dead worker even if status still reads connected,
    and symbols() must serve the last-good list while it recovers."""
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        rt = eng.rt("a0")
        syms = await eng.symbols("a0")
        assert syms and rt.symbols_cache == syms
        rt.worker.stop()  # worker dies; status deliberately left "connected"
        assert rt.status == "connected" and not rt.worker.alive()
        assert await eng.symbols("a0") == syms  # cache, no frontline failure
        await eng._poll_account(rt)  # supervisor pass restarts it
        assert rt.worker.alive() and rt.status == "connected"
        assert await eng.symbols("a0") == syms
    run(go())
