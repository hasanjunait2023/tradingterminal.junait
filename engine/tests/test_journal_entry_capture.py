"""UX-13: setup/plan captured in the ticket at entry lands pre-tagged in the journal."""
import asyncio
import time

from tt_engine import journal
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, Side


def make_engine():
    t0 = int(time.time() * 1000)
    sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=600, seed=1)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    eng = Engine(Settings(accounts=[AccountConfig(id="a0", name="A0", platform="sim")]),
                 Store(":memory:"), lambda cfg: InProcessWorker(sim))
    return eng, sim, t0


def order(cid, **kw):
    base = dict(client_order_id=cid, account_id="a0", symbol="XAUUSD", side=Side.BUY,
                risk_pct=1.0, sl=2645.20, tp=2660.20)
    base.update(kw)
    return OrderRequest(**base)


def test_market_order_setup_and_note_pre_tagged_in_journal():
    async def go():
        eng, sim, t0 = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order("cap-00000001", journal_setup="London breakout",
                                  journal_note="plan: retest of 2650, out if back inside"))
        assert r["ok"], r
        await eng.sync_deals("a0")
        trades = journal.list_trades(eng.store, "a0")
        assert len(trades) == 1
        assert trades[0]["setup"] == "London breakout"
        assert trades[0]["strategy"] == "London breakout"
        assert trades[0]["notes"].startswith("plan: retest")
    asyncio.run(go())


def test_pending_order_capture_applies_when_it_fills():
    async def go():
        eng, sim, t0 = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order("cap-00000002", type=OrderType.LIMIT, price=2640.0, sl=2635.0, tp=None,
                                  journal_setup="Pullback", journal_note="limit at demand"))
        assert r["ok"] and r["status"] == "placed", r
        sim.set_price("XAUUSD", 2639.80, 2640.00)  # limit fills
        await eng.refresh("a0")
        await eng.sync_deals("a0")
        trades = journal.list_trades(eng.store, "a0")
        assert len(trades) == 1
        assert trades[0]["setup"] == "Pullback"
        assert trades[0]["notes"] == "limit at demand"
    asyncio.run(go())


def test_capture_never_overwrites_trader_edit():
    async def go():
        eng, sim, t0 = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order("cap-00000003", journal_setup="Breakout", journal_note="entry note"))
        assert r["ok"], r
        pid = eng.rt("a0").positions[0].ticket
        journal.upsert_entry(eng.store, "a0", pid, {"setup": "Corrected later", "notes": "review note"})
        assert journal.apply_entry_capture(eng.store, "a0", pid) is False
        t = journal.list_trades(eng.store, "a0")
        await eng.sync_deals("a0")
        t = journal.list_trades(eng.store, "a0")
        assert t[0]["setup"] == "Corrected later" and t[0]["notes"] == "review note"
    asyncio.run(go())


def test_order_without_capture_leaves_journal_untouched():
    async def go():
        eng, sim, t0 = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order("cap-00000004"))
        assert r["ok"], r
        await eng.sync_deals("a0")
        t = journal.list_trades(eng.store, "a0")
        assert t[0]["setup"] is None and t[0]["notes"] is None
    asyncio.run(go())
