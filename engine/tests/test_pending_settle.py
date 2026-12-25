"""Pending orders must settle: a fill, a cancel and a failed MT5 history read.

Each case failed before the 2026-12-25 bug hunt: a filled limit stayed 'placed', so the daily
trade cap counted it twice and the journal never saw the planned risk; a cancel still counted
as a trade; tightening a pending stop was refused while the account was locked.
"""
import asyncio
import time

import pytest

from tt_engine import exposure
from tt_engine.brokers.base import BrokerError
from tt_engine.brokers.mt5 import MT5Broker
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, RiskProfile, Side
from tt_engine.trade_manager import ManageRules

from test_mt5_adapter import FakeMT5, broker
from test_trade_manager import engine_on, new_sim, open_pos, pos_of, step


def run(coro):
    return asyncio.run(coro)


def make(risk=None):
    t0 = int(time.time() * 1000)
    sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=120, seed=1)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    acct = AccountConfig(id="a0", name="A0", platform="sim", risk=risk or RiskProfile())
    eng = Engine(Settings(accounts=[acct]), Store(":memory:"), lambda cfg: InProcessWorker(sim))
    return eng, sim


def req(cid, **kw):
    base = dict(client_order_id=cid, account_id="a0", symbol="XAUUSD", side=Side.BUY, risk_pct=0.5,
                sl=2640.0, tp=2660.0)
    base.update(kw)
    return OrderRequest(**base)


def test_filled_limit_settles_once_and_the_journal_gets_the_planned_risk():
    async def go():
        eng, sim = make(RiskProfile(max_trades_per_day=2))
        await eng.start(poll=False)
        placed = await eng.place(req("lim-fill-0001", type=OrderType.LIMIT, price=2645.0, sl=2640.0, tp=None))
        assert placed["ok"], placed
        assert eng.store.one("SELECT status, position_ticket FROM orders WHERE client_order_id=?",
                             ("lim-fill-0001",))["status"] == "placed"
        sim.set_price("XAUUSD", 2644.80, 2645.00)
        await eng.refresh("a0")
        row = eng.store.one("SELECT status, position_ticket, broker_ticket FROM orders WHERE client_order_id=?",
                            ("lim-fill-0001",))
        assert row["status"] == "filled"
        assert row["position_ticket"] and row["position_ticket"] != row["broker_ticket"]
        await eng.sync_deals("a0")
        trade = eng.store.one("SELECT initial_risk FROM trades WHERE account_id=? AND position_id=?",
                              ("a0", row["position_ticket"]))
        assert trade and trade["initial_risk"]
        counts = exposure.count_today(eng.store, eng.rt("a0"), 0)
        assert counts.total == 1
        second = await eng.place(req("mkt-after-0001", sl=2640.0))
        assert second["ok"], second
    run(go())


def test_cancelled_limit_does_not_count_against_the_daily_cap():
    async def go():
        eng, _ = make(RiskProfile(max_trades_per_day=1))
        await eng.start(poll=False)
        placed = await eng.place(req("lim-can-0001", type=OrderType.LIMIT, price=2645.0, sl=2640.0, tp=None))
        assert placed["ok"], placed
        ticket = eng.rt("a0").pendings[0].ticket
        cancelled = await eng.cancel("a0", ticket)
        assert cancelled["ok"], cancelled
        row = eng.store.one("SELECT status FROM orders WHERE client_order_id=?", ("lim-can-0001",))
        assert row["status"] == "cancelled"
        assert exposure.count_today(eng.store, eng.rt("a0"), 0).total == 0
        nxt = await eng.place(req("mkt-after-can1", sl=2645.2))
        assert nxt["ok"], nxt
    run(go())


def test_tightening_a_pending_stop_is_allowed_while_locked_and_widening_is_not():
    async def go():
        eng, _ = make()
        await eng.start(poll=False)
        placed = await eng.place(req("lim-lock-0001", type=OrderType.LIMIT, price=2640.0, sl=2630.0, tp=None))
        assert placed["ok"], placed
        ticket = eng.rt("a0").pendings[0].ticket
        rt = eng.rt("a0")
        rt.state = rt.state.model_copy(update={"locked": True, "lock_reason": "daily loss"})
        tighter = await eng.modify("a0", ticket, 2635.0, "keep")
        assert tighter["ok"], tighter
        wider = await eng.modify("a0", ticket, 2620.0, "keep")
        assert wider["ok"] is False
        wrong = await eng.modify("a0", ticket, 2641.0, "keep")
        assert wrong["ok"] is False and "wrong side" in wrong["message"]
    run(go())


def test_failed_deal_history_does_not_roll_the_day_as_a_flat_day():
    async def go():
        eng, sim = make()
        await eng.start(poll=False)
        rt = eng.rt("a0")
        rt.state = rt.state.model_copy(update={"day_key": "1999-01-01", "locked": True, "lock_reason": "daily loss"})

        def boom(*_a, **_k):
            raise BrokerError("history down")

        sim.deals = boom
        with pytest.raises(BrokerError):
            await eng.refresh("a0")
        assert eng.rt("a0").state.day_key == "1999-01-01"
        assert eng.rt("a0").state.locked
    run(go())


def test_mt5_failed_deal_history_is_an_error_not_an_empty_day():
    class Flaky(FakeMT5):
        def last_error(self):
            return (-10004, "No IPC connection")

        def history_deals_get(self, *a, **kw):
            return None

    b = MT5Broker(terminal_path=r"C:\MT5\t.exe", login=123, server="Exness-MT5Real", password="p", mt5_module=Flaky())
    b.connect()
    with pytest.raises(BrokerError):
        b.deals(0, now_ms())

    class FlakyBook(Flaky):
        def positions_get(self, ticket=None):
            return None

        def orders_get(self, ticket=None):
            return None

    book = MT5Broker(terminal_path=r"C:\MT5\t.exe", login=123, server="Exness-MT5Real", password="p", mt5_module=FlakyBook())
    book.connect()
    with pytest.raises(BrokerError):
        book.close_position(55)
    with pytest.raises(BrokerError):
        book.modify_position(55, 2648.0, None)
    with pytest.raises(BrokerError):
        book.move_pending(55, 2640.0, 2635.0, None)

    class EmptyOk(FakeMT5):
        def last_error(self):
            return (1, "ok")

        def history_deals_get(self, *a, **kw):
            return None

    ok = broker(EmptyOk())
    assert ok.deals(0, now_ms()) == []


def test_market_fill_survives_a_failed_position_lookup():
    class FlakyDeal(FakeMT5):
        def last_error(self):
            return (-10004, "No IPC connection")

        def history_deals_get(self, *a, **kw):
            if "ticket" in kw:
                return None
            return []

    from tt_engine.brokers.base import BrokerOrder
    b = broker(FlakyDeal())
    res = b.send(BrokerOrder(client_order_id="tt-abc", symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                             volume=0.2, sl=2645.2, tp=2660.2))
    assert res.ok and res.position_ticket is None


def test_tp_slice_below_the_minimum_lot_is_not_rounded_up():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, volume=0.02)
        await eng.manager.set_rules("a", t, ManageRules.model_validate({"take_profits": [
            {"r": 1, "percent": 25}, {"r": 2, "percent": 75}]}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await step(eng, 2)
        assert pos_of(eng, t).volume == pytest.approx(0.02)
        assert eng.manager.get("a", t)["state"]["tps_done"] == [0]
        assert [d for d in sim.deals(0, now_ms() + 10_000) if d.entry == "out"] == []
    run(go())


def test_quote_is_a_whole_phrase():
    from tt_engine.ai.memory import quote_in_user_text
    assert quote_in_user_text("10", ["risk 10 percent"])
    assert not quote_in_user_text("10", ["risk 100 percent"])
    assert not quote_in_user_text("no", ["do not chase"])
    assert quote_in_user_text("gold", ["only gold today"])


def test_connect_backoff_grows_and_clears():
    eng, _ = make()
    rt = eng.accounts.get("a0")
    # start() was not called; build a runtime the same way the engine does
    from tt_engine.engine import AccountRuntime
    rt = AccountRuntime(cfg=eng.settings.accounts[0], worker=InProcessWorker(SimBroker(auto_walk=False)))
    eng._note_connect_result(rt, False)
    first = rt.next_connect_ms
    assert rt.connect_fails == 1 and first > now_ms()
    eng._note_connect_result(rt, False)
    assert rt.connect_fails == 2 and rt.next_connect_ms >= first
    eng._note_connect_result(rt, True)
    assert rt.connect_fails == 0 and rt.next_connect_ms == 0
