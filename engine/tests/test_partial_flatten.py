"""SEC-04: partial fills are recorded/reported as partial, and close_all / kill-flatten
retry (bounded), verify the book is flat, and report failure honestly with an alarm."""
import asyncio
import sqlite3
import time

import pytest

from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderResult, Side

T0 = int(time.time() * 1000)


def make_engine():
    global T0
    T0 = int(time.time() * 1000)
    sims = {}

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=T0, history_minutes=600, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        sims[cfg.id] = sim
        return InProcessWorker(sim)

    eng = Engine(Settings(accounts=[AccountConfig(id="a0", name="A0", platform="sim")]),
                 Store(":memory:"), factory)
    eng.FLATTEN_RETRY_DELAY_S = 0.0  # tests never wait out the backoff
    return eng, sims


def order(cid="ord-00000001", **kw):
    base = dict(client_order_id=cid, account_id="a0", symbol="XAUUSD", side=Side.BUY,
                risk_pct=1.0, sl=2645.20, tp=2660.20)
    base.update(kw)
    return OrderRequest(**base)


def run(coro):
    return asyncio.run(coro)


def test_partial_fill_recorded_and_reported_as_partial():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        sim = sims["a0"]
        real_send = sim.send

        def partial_send(border):
            # broker fills only 0.08 of the requested 0.20 (IOC partial, retcode 10010);
            # it reports the filled volume but does not set any partial flag
            res = real_send(border.model_copy(update={"volume": 0.08}))
            return res.model_copy(update={"retcode": 10010, "volume": 0.08})

        sim.send = partial_send
        r = await eng.place(order(cid="pf-000000001"))
        assert r["ok"] and r["status"] == "partially_filled", r
        assert r["partial"] is True
        assert r["filled_volume"] == pytest.approx(0.08)
        assert r["result"]["filled_volume"] == pytest.approx(0.08)
        assert r["result"]["partial"] is True
        row = eng.store.one("SELECT * FROM orders WHERE client_order_id='pf-000000001'")
        assert row["status"] == "partially_filled"
        assert row["volume"] == pytest.approx(0.20)          # requested, unchanged
        assert row["filled_volume"] == pytest.approx(0.08)   # what the broker actually filled
        assert row["partial"] == 1
        assert eng.rt("a0").positions[0].volume == pytest.approx(0.08)
        ev = eng.store.query("SELECT * FROM risk_events WHERE action='partial_fill'")
        assert ev and "0.08" in ev[0]["detail"] and "0.2" in ev[0]["detail"]
    run(go())


def test_full_fill_still_filled_with_filled_volume():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order(cid="ff-000000001"))
        assert r["ok"] and r["status"] == "filled" and r["partial"] is False
        row = eng.store.one("SELECT * FROM orders WHERE client_order_id='ff-000000001'")
        assert row["filled_volume"] == pytest.approx(row["volume"]) and row["partial"] == 0
    run(go())


def test_orders_schema_migration_adds_filled_volume_and_partial(tmp_path):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    # the pre-SEC-04 orders table, exactly as an older version created it
    conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, client_order_id TEXT NOT NULL UNIQUE, "
                 "account_id TEXT NOT NULL, symbol TEXT NOT NULL, broker_symbol TEXT NOT NULL, "
                 "side TEXT NOT NULL, type TEXT NOT NULL, volume REAL NOT NULL, price REAL, sl REAL, tp REAL, "
                 "status TEXT NOT NULL, source TEXT NOT NULL, proposal_id TEXT, group_id TEXT, "
                 "risk_money REAL, risk_pct REAL, broker_ticket INTEGER, position_ticket INTEGER, "
                 "retcode INTEGER, message TEXT, fill_price REAL, t_ui INTEGER, t_engine INTEGER, "
                 "t_broker_ack INTEGER, created_ms INTEGER NOT NULL)")
    conn.execute("INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,"
                 "status,source,created_ms) VALUES('old-00000001','a0','XAUUSD','XAUUSD','buy','market',"
                 "0.2,'filled','manual',1)")
    conn.commit()
    conn.close()
    store = Store(path)  # opening an old database migrates it in place
    cols = {r["name"] for r in store.query("PRAGMA table_info(orders)")}
    assert {"filled_volume", "partial"} <= cols
    row = store.one("SELECT * FROM orders WHERE client_order_id='old-00000001'")
    assert row["filled_volume"] is None and row["partial"] == 0  # migration-safe defaults
    store.close()


def test_close_all_retries_requotes_then_verifies_flat():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="rq-000000001"))
        sim = sims["a0"]
        real_close = sim.close_position
        calls = {"n": 0}

        def requote_twice(ticket, volume=None, **kw):
            calls["n"] += 1
            if calls["n"] <= 2:
                return OrderResult(ok=False, retcode=10004, message="requote")
            return real_close(ticket, volume, **kw)

        sim.close_position = requote_twice
        out = await eng.close_all("a0")
        assert calls["n"] == 3
        assert len(out) == 1 and out[0]["ok"] is True and out[0]["attempts"] == 3
        assert out[0]["verified"] is True
        assert eng.rt("a0").positions == []
    run(go())


def test_close_all_partial_close_retries_the_remainder():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="pc-000000001"))
        sim = sims["a0"]
        real_close = sim.close_position
        calls = {"n": 0}

        def half_then_rest(ticket, volume=None, **kw):
            calls["n"] += 1
            if calls["n"] == 1:  # broker closes only half of the position
                pos = sim.positions()[0]
                res = real_close(ticket, pos.volume / 2, **kw)
                return res.model_copy(update={"retcode": 10010, "partial": True,
                                              "filled_volume": pos.volume / 2})
            return real_close(ticket, volume, **kw)

        sim.close_position = half_then_rest
        out = await eng.close_all("a0")
        assert calls["n"] == 2
        assert out[0]["ok"] is True and out[0]["verified"] is True
        assert eng.rt("a0").positions == []
    run(go())


def test_kill_flatten_always_rejected_reports_failure_and_alarms():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="kf-000000001"))
        ticket = eng.rt("a0").positions[0].ticket
        sims["a0"].close_position = lambda t, volume=None, **kw: OrderResult(
            ok=False, retcode=10004, message="requote")
        q = eng.subscribe_events()
        r = await eng.set_kill_switch("a0", True, close_positions=True)
        assert r["ok"] is False and r["kill_switch"] is True
        assert r["remaining"] == [ticket]
        assert r["results"][0]["ok"] is False and r["results"][0]["attempts"] == eng.FLATTEN_MAX_ATTEMPTS
        assert [p.ticket for p in eng.rt("a0").positions] == [ticket]  # still listed, not hidden
        ev = eng.store.query("SELECT * FROM risk_events WHERE action='flatten_failed'")
        assert ev and str(ticket) in ev[0]["detail"]
        events = []
        while not q.empty():
            events.append(q.get_nowait())
        assert any(e.get("type") == "flatten_failed" and ticket in e.get("remaining", []) for e in events)
    run(go())


def test_kill_flatten_success_reports_ok_and_flat():
    async def go():
        eng, _ = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="ks-000000009"))
        r = await eng.set_kill_switch("a0", True, close_positions=True)
        assert r["ok"] is True and r["remaining"] == []
        assert eng.rt("a0").positions == []
    run(go())


def test_manual_close_retries_requote_and_reports_partial_close_volume():
    async def go():
        eng, sims = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="mc-000000001"))
        ticket = eng.rt("a0").positions[0].ticket
        sim = sims["a0"]
        real_close = sim.close_position
        calls = {"n": 0}

        def requote_once(t, volume=None, **kw):
            calls["n"] += 1
            if calls["n"] == 1:
                return OrderResult(ok=False, retcode=10020, message="price changed")
            return real_close(t, volume, **kw)

        sim.close_position = requote_once
        r = await eng.close("a0", ticket, 0.10)  # intentional partial close of 0.10 of 0.20
        assert r["ok"] is True and r["attempts"] == 2
        assert r["filled_volume"] == pytest.approx(0.10) and r["partial"] is False
        assert eng.rt("a0").positions[0].volume == pytest.approx(0.10)  # remainder stays, by design
    run(go())
