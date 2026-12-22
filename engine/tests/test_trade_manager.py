"""Trade-management engine (gap 8): break-even, trailing (pips / ATR / swing), partial take-profits,
OCO pairs. Tighten-only, persisted, idempotent across a restart, no loop on broker rejections."""
import asyncio

import pytest
from fastapi.testclient import TestClient

from tt_engine import trade_manager as tm
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderResult, OrderType, RiskProfile, Side
from tt_engine.server import create_app
from tt_engine.trade_manager import ManageRules

LOOSE = RiskProfile(daily_loss_pct=50, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=50)
TOKEN = "k" * 32
H = {"X-TT-Token": TOKEN}


def run(coro):
    return asyncio.run(coro)


def new_sim():
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=400, seed=5)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    return sim


def engine_on(sim, store=None):
    acct = AccountConfig(id="a", name="A", platform="sim", kind="demo", risk=LOOSE)
    return Engine(Settings(accounts=[acct]), store or Store(":memory:"), lambda cfg: InProcessWorker(sim))


def open_pos(sim, side=Side.BUY, volume=1.0, sl=2645.20, tp=None, cid="pos-1"):
    r = sim.send(BrokerOrder(client_order_id=cid, symbol="XAUUSD", side=side, type=OrderType.MARKET, volume=volume,
                             sl=sl, tp=tp))
    assert r.ok
    return r.position_ticket


async def step(eng, n=1):
    for _ in range(n):
        await eng.refresh("a")
        assert await eng.manager.run_once()
    await eng.refresh("a")
    return eng.rt("a")


def pos_of(eng, ticket):
    return next((p for p in eng.rt("a").positions if p.ticket == ticket), None)


def logs(eng, action=None, ok=None):
    rows = eng.store.query("SELECT action, ok, detail FROM manage_log ORDER BY id")
    return [r for r in rows if (action is None or r["action"] == action) and (ok is None or r["ok"] == ok)]


def test_break_even_triggers_once_with_offset():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim)  # buy at 2650.20, SL 2645.20: 1 R = 5.00
        await eng.manager.set_rules("a", t, ManageRules.model_validate({"break_even": {"trigger_r": 1, "offset_pips": 2}}))
        sim.set_price("XAUUSD", 2654.00, 2654.20)  # +3.80: not yet
        await step(eng)
        assert pos_of(eng, t).sl == pytest.approx(2645.20)
        sim.set_price("XAUUSD", 2655.30, 2655.50)  # +5.10 >= 1 R
        await step(eng)
        assert pos_of(eng, t).sl == pytest.approx(2650.40)  # entry + 2 pips (gold pip = 0.10)
        sim.set_price("XAUUSD", 2660.00, 2660.20)
        await step(eng, 3)
        sim.set_price("XAUUSD", 2652.00, 2652.20)
        await step(eng, 2)
        assert pos_of(eng, t).sl == pytest.approx(2650.40)
        assert len(logs(eng, "break_even", 1)) == 1
        assert eng.manager.get("a", t)["state"]["be_done"]
    run(go())


def test_trailing_by_pips_only_tightens_buy():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, sl=2640.00)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"trailing": {"mode": "pips", "distance_pips": 10, "step_pips": 1}}))
        seen = []
        for bid, want in ((2652.00, 2651.00), (2651.50, 2651.00), (2655.00, 2654.00), (2654.05, 2654.00),
                          (2654.50, 2654.00), (2648.00, 2654.00)):
            sim.set_price("XAUUSD", bid, bid + 0.20)
            await step(eng)
            p = pos_of(eng, t)
            if p is None:  # 2648 is through the stop: the broker stop closed it, as it must
                assert bid <= 2654.00
                break
            seen.append(p.sl)
            assert p.sl == pytest.approx(want)
        assert seen == sorted(seen)  # never loosened
    run(go())


def test_trailing_sell_moves_down_only_and_respects_a_tighter_manual_stop():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, side=Side.SELL, sl=2660.00)  # sell at bid 2650.00
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"trailing": {"mode": "pips", "distance_pips": 10}}))
        sim.set_price("XAUUSD", 2648.00, 2648.20)
        await step(eng)
        assert pos_of(eng, t).sl == pytest.approx(2649.20)  # ask + 1.00
        sim.set_price("XAUUSD", 2648.80, 2649.00)
        await step(eng)
        assert pos_of(eng, t).sl == pytest.approx(2649.20)  # would be 2650.00: looser, so no change
        sim.set_price("XAUUSD", 2646.80, 2647.00)
        assert (await eng.modify("a", t, sl=2647.50))["ok"]  # the trader tightens by hand, past the trail
        sim.set_price("XAUUSD", 2646.90, 2647.10)  # trail wants 2648.10: looser than his 2647.50
        await step(eng)
        assert pos_of(eng, t).sl == pytest.approx(2647.50)
    run(go())


def test_trailing_atr_and_swing_levels():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        bars = await eng.bars("a", "XAUUSD", "1", None, None, 300)
        top = max(b["high"] for b in bars)
        sim.set_price("XAUUSD", round(top + 30, 2), round(top + 30.2, 2))
        t1 = open_pos(sim, sl=round(top - 300, 2), cid="pos-atr")
        t2 = open_pos(sim, sl=round(top - 300, 2), cid="pos-swing")
        await eng.manager.set_rules("a", t1, ManageRules.model_validate(
            {"trailing": {"mode": "atr", "atr_mult": 1.5, "atr_period": 14, "timeframe": "1"}}))
        await eng.manager.set_rules("a", t2, ManageRules.model_validate(
            {"trailing": {"mode": "swing", "swing_bars": 3, "timeframe": "1", "buffer_pips": 5}}))
        await step(eng)
        closed = (await eng.bars("a", "XAUUSD", "1", None, None, 60))[:-1]
        a = tm.atr(closed[-43:], 14)
        bid = eng.rt("a").positions[0].open_price - 0.20
        assert pos_of(eng, t1).sl == pytest.approx(round(bid - 1.5 * a, 2), abs=0.011)
        assert pos_of(eng, t2).sl == pytest.approx(round(min(b["low"] for b in closed[-3:]) - 0.5, 2), abs=0.011)
    run(go())


def test_partial_take_profits_close_the_right_volumes_once_across_a_restart():
    async def go():
        sim, store = new_sim(), Store(":memory:")
        eng = engine_on(sim, store)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)  # 1 R = 5.00
        await eng.manager.set_rules("a", t, ManageRules.model_validate({"take_profits": [
            {"r": 1, "percent": 50}, {"r": 2, "percent": 30}, {"r": 3, "percent": 20}]}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await step(eng, 3)
        assert pos_of(eng, t).volume == pytest.approx(0.5)
        # restart: a new engine on the same database and broker resumes, and never closes level 1 again
        eng2 = engine_on(sim, store)
        await eng2.start(poll=False)
        await step(eng2, 3)
        assert pos_of(eng2, t).volume == pytest.approx(0.5)
        sim.set_price("XAUUSD", 2660.30, 2660.50)
        await step(eng2, 3)
        assert pos_of(eng2, t).volume == pytest.approx(0.2)
        sim.set_price("XAUUSD", 2665.30, 2665.50)
        await step(eng2, 2)
        assert pos_of(eng2, t) is None
        outs = [d.volume for d in sim.deals(0, now_ms() + 10_000) if d.entry == "out"]
        assert outs == pytest.approx([0.5, 0.3, 0.2])
        assert not eng2.manager.get("a", t)["active"]
    run(go())


def test_a_partial_sent_before_a_crash_is_confirmed_not_repeated():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate({"take_profits": [{"r": 1, "percent": 50}]}))
        row = eng.manager._row("a", t)
        st = tm.ManageState.model_validate_json(row["state"])
        st.tp_pending = {"index": 0, "volume_before": 1.0, "t": now_ms()}  # recorded, sent, then the crash
        eng.manager._save_state("a", t, st)
        sim.close_position(t, 0.5)  # the broker did fill it
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await step(eng, 3)
        assert pos_of(eng, t).volume == pytest.approx(0.5)
        assert eng.manager.get("a", t)["state"]["tps_done"] == [0]
        assert len([d for d in sim.deals(0, now_ms() + 10_000) if d.entry == "out"]) == 1
    run(go())


def test_sl_to_break_even_after_tp1():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"take_profits": [{"price": 2653.00, "percent": 40}], "sl_to_be_after_tp1": True}))
        sim.set_price("XAUUSD", 2653.10, 2653.30)
        await step(eng, 2)
        p = pos_of(eng, t)
        assert p.volume == pytest.approx(0.6) and p.sl == pytest.approx(2650.20)
    run(go())


def test_oco_fill_cancels_the_twin():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        a = sim.send(BrokerOrder(client_order_id="oco-buy", symbol="XAUUSD", side=Side.BUY, type=OrderType.STOP,
                                 volume=0.1, price=2655.00, sl=2645.00)).order_ticket
        b = sim.send(BrokerOrder(client_order_id="oco-sell", symbol="XAUUSD", side=Side.SELL, type=OrderType.STOP,
                                 volume=0.1, price=2645.00, sl=2655.00)).order_ticket
        with pytest.raises(ValueError):
            await eng.manager.add_oco("a", a, a)
        with pytest.raises(ValueError):
            await eng.manager.add_oco("a", a, 999_999)
        pair = await eng.manager.add_oco("a", a, b)
        with pytest.raises(ValueError):
            await eng.manager.add_oco("a", b, a)  # already paired
        await step(eng)
        assert len(eng.rt("a").pendings) == 2
        sim.set_price("XAUUSD", 2655.50, 2655.70)  # the buy stop fills
        await step(eng, 2)
        rt = eng.rt("a")
        assert rt.pendings == [] and len(rt.positions) == 1 and rt.positions[0].side is Side.BUY
        done = eng.manager.oco(pair["id"])
        assert done["status"] == "done" and done["detail"]["cancelled"] == b
    run(go())


def test_broker_rejection_of_a_modify_backs_off_and_stops(monkeypatch):
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, sl=2640.00)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"trailing": {"mode": "pips", "distance_pips": 10}}))
        calls = []

        def refuse(ticket, sl, tp):
            calls.append(sl)
            return OrderResult(ok=False, retcode=10016, message="Invalid stops")
        monkeypatch.setattr(sim, "modify_position", refuse)
        clock = [now_ms()]
        monkeypatch.setattr(tm, "now_ms", lambda: clock[0])
        notes = []
        q = eng.subscribe_events()
        for _ in range(400):  # 400 s of passes, one a second
            sim.set_time(clock[0])
            sim.set_price("XAUUSD", 2652.00, 2652.20)
            await eng.refresh("a")
            await eng.manager.run_once()
            clock[0] += 1_000
        while not q.empty():
            e = q.get_nowait()
            if e.get("type") == "notify":
                notes.append(e)
        assert len(calls) == tm.MAX_FAILS  # 0, 5, 15, 35, 75, 155 s: then switched off for this position
        st = eng.manager.get("a", t)["state"]
        assert "sl" in st["disabled"] and "Invalid stops" in st["last_error"]
        assert len([n for n in notes if n["kind"] == "manage"]) == 1
        assert pos_of(eng, t).sl == pytest.approx(2640.00)  # the broker stop stays as it was
    run(go())


def test_tighten_only_modify_and_rule_validation():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim, sl=2645.00)
        r = await eng.modify("a", t, sl=2644.00, tighten_only=True)
        assert not r["ok"] and "not tighter" in r["message"]
        r = await eng.modify("a", t, sl=2646.00, tighten_only=True)
        assert r["ok"]
        t2 = open_pos(sim, sl=None, cid="pos-nosl")
        with pytest.raises(ValueError, match="1 R"):
            await eng.manager.set_rules("a", t2, ManageRules.model_validate({"break_even": {"trigger_r": 1}}))
        await eng.manager.set_rules("a", t2, ManageRules.model_validate({"break_even": {"trigger_pips": 30}}))
        with pytest.raises(ValueError, match="profit side"):
            await eng.manager.set_rules("a", t, ManageRules.model_validate(
                {"take_profits": [{"price": 2600.0, "percent": 50}]}))
        with pytest.raises(ValueError):
            ManageRules.model_validate({"take_profits": [{"r": 1, "percent": 70}, {"r": 2, "percent": 40}]})
        with pytest.raises(ValueError):
            ManageRules.model_validate({})
        with pytest.raises(ValueError):
            ManageRules.model_validate({"take_profits": [{"r": 1, "percent": 10}] * 6})
        # a position without a stop gets one from break-even: tightening from "none"
        sim.set_price("XAUUSD", 2653.30, 2653.50)
        await step(eng)
        assert pos_of(eng, t2).sl == pytest.approx(2650.20)
    run(go())


def test_passes_never_overlap():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        async with eng.manager._lock:
            assert await eng.manager.run_once() is False
        assert await eng.manager.run_once() is True
        eng.kick_manager()
        first = eng._manage_task
        eng.kick_manager()
        assert eng._manage_task is first  # the running pass is not doubled
        await first
    run(go())


def test_default_rules_attach_to_new_positions_only():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        old = open_pos(sim, cid="pos-old")
        sim.set_time(now_ms() + 1_000)
        eng.manager.set_defaults("a", ManageRules.model_validate({"break_even": {"trigger_r": 1}}))
        sim.set_time(now_ms() + 2_000)
        new = open_pos(sim, cid="pos-new")
        await step(eng)
        assert eng.manager.get("a", old) is None
        assert eng.manager.get("a", new)["active"]
    run(go())


def test_manage_routes():
    sim = new_sim()
    eng = engine_on(sim)
    app = create_app(eng, TOKEN, start_engine=False)
    asyncio.run(eng.start(poll=False))
    t = open_pos(sim)
    a = sim.send(BrokerOrder(client_order_id="r-buy", symbol="XAUUSD", side=Side.BUY, type=OrderType.STOP,
                             volume=0.1, price=2660.0, sl=2650.0)).order_ticket
    b = sim.send(BrokerOrder(client_order_id="r-sell", symbol="XAUUSD", side=Side.SELL, type=OrderType.STOP,
                             volume=0.1, price=2640.0, sl=2650.0)).order_ticket
    with TestClient(app) as c:
        body = {"break_even": {"trigger_r": 1, "offset_pips": 1},
                "take_profits": [{"r": 2, "percent": 50}], "trailing": {"mode": "pips", "distance_pips": 20}}
        r = c.put(f"/positions/a/{t}/manage", headers=H, json=body)
        assert r.status_code == 200, r.text
        assert r.json()["active"] and r.json()["state"]["risk_dist"] == pytest.approx(5.0)
        assert c.get(f"/positions/a/{t}/manage", headers=H).json()["rules"]["trailing"]["distance_pips"] == 20
        assert len(c.get("/manage", headers=H).json()["positions"]) == 1
        assert c.put(f"/positions/a/{t}/manage", headers=H, json={"break_even": {}}).status_code == 422
        assert c.put("/positions/a/123456/manage", headers=H, json=body).status_code == 400
        assert c.put(f"/positions/zz/{t}/manage", headers=H, json=body).status_code == 404
        r = c.post("/orders/oco", headers=H, json={"account": "a", "ticket_a": a, "ticket_b": b})
        assert r.status_code == 200 and r.json()["status"] == "active"
        assert c.post("/orders/oco", headers=H, json={"account": "a", "ticket_a": a, "ticket_b": b}).status_code == 400
        assert len(c.get("/orders/oco", headers=H).json()) == 1
        assert c.put("/manage/defaults/a", headers=H, json={"break_even": {"trigger_pips": 50}}).status_code == 200
        assert c.get("/manage/defaults/a", headers=H).json()["rules"]["break_even"]["trigger_pips"] == 50
        assert c.delete("/manage/defaults/a", headers=H).json() == {"ok": True}
        assert c.delete(f"/positions/a/{t}/manage", headers=H).json() == {"ok": True}
        assert c.get("/manage", headers=H).json()["positions"] == []
        assert c.get("/manage").status_code == 401


def test_poll_loop_runs_the_manager():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        eng.market._cal = (__import__("time").time(), [])  # no network
        await eng.start(poll=True)
        t = open_pos(sim, sl=2640.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"trailing": {"mode": "pips", "distance_pips": 10}}))
        sim.set_price("XAUUSD", 2652.00, 2652.20)
        for _ in range(40):
            await asyncio.sleep(0.1)
            p = pos_of(eng, t)
            if p and p.sl and p.sl > 2650:
                break
        await eng.stop()
        assert eng.manager.passes > 0 and pos_of(eng, t).sl == pytest.approx(2651.0)
    run(go())
