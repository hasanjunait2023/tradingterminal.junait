"""Named bracket templates (NinjaTrader ATM-style): stored per account or global, picked on an order, attached by
the trade manager on fill. The order is still sized and checked by the risk engine; a template always has a stop
loss; partial closes happen once across a restart; stops only tighten."""
import asyncio
import json

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from tt_engine import brackets as bk
from tt_engine import remote
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, RiskProfile, Side
from tt_engine.server import create_app
from tt_engine.trade_manager import ManageRules

LOOSE = RiskProfile(daily_loss_pct=50, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=50)
TOKEN = "b" * 32
H = {"X-TT-Token": TOKEN}


def run(coro):
    return asyncio.run(coro)


def new_sim():
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=600, seed=7)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    return sim


def engine_on(sim, store=None, risk=LOOSE):
    accs = [AccountConfig(id="a", name="A", platform="sim", kind="demo", risk=risk),
            AccountConfig(id="b", name="B", platform="sim", kind="demo", risk=risk)]
    return Engine(Settings(accounts=accs), store or Store(":memory:"), lambda cfg: InProcessWorker(sim))


SCALP = {"name": "Scalp", "sl_mode": "pips", "sl_pips": 50,
         "targets": [{"pips": 50, "percent": 50}, {"pips": 100, "percent": 50}],
         "break_even": {"trigger_pips": 50, "offset_pips": 1}}


def make_tpl(eng, body=None, account_id=None):
    t = bk.BracketTemplate.model_validate({**(body or SCALP), "account_id": account_id})
    return bk.service(eng).create(t)["id"]


async def step(eng, n=1):
    for _ in range(n):
        await eng.refresh("a")
        assert await eng.manager.run_once()
    await eng.refresh("a")
    return eng.rt("a")


def pos_of(eng, ticket):
    return next((p for p in eng.rt("a").positions if p.ticket == ticket), None)


def link(eng, cid):
    return eng.store.one("SELECT * FROM bracket_links WHERE client_order_id=?", (cid,))


def order(cid, tid, **kw):
    base = dict(client_order_id=cid, account_id="a", symbol="XAUUSD", side=Side.BUY, risk_pct=1.0, sl=2645.20,
                tp=2660.20, bracket=tid)
    base.update(kw)
    return OrderRequest(**base)


# ----- the template itself ------------------------------------------------------------------------------------
@pytest.mark.parametrize("bad, why", [
    ({"name": "x", "targets": [{"pips": 10, "percent": 100}]}, "sl_mode"),  # no stop loss at all
    ({"name": "x", "sl_mode": "pips", "targets": [{"pips": 10, "percent": 100}]}, "sl_pips"),
    ({"name": "x", "sl_mode": "atr", "targets": [{"pips": 10, "percent": 100}]}, "sl_atr_mult"),
    ({"name": "x", "sl_mode": "pips", "sl_pips": 10, "targets": [{"pips": 10, "percent": 60}]}, "add up to 100"),
    ({"name": "x", "sl_mode": "pips", "sl_pips": 10, "targets": [{"pips": i + 1, "percent": 100 / 6} for i in range(6)]}, "5"),
    ({"name": "x", "sl_mode": "pips", "sl_pips": 10}, "at least one rule"),
    ({"name": "x", "sl_mode": "pips", "sl_pips": 10, "targets": [{"pips": 1, "r": 1, "percent": 100}]}, "exactly one"),
    ({"name": "x", "sl_mode": "pips", "sl_pips": 10, "targets": [{"pips": 10, "percent": 100}], "extra": 1}, "extra"),
    ({"name": "x", "sl_mode": "pips", "sl_pips": float("nan"), "targets": [{"pips": 10, "percent": 100}]}, "finite"),
])
def test_template_validation(bad, why):
    with pytest.raises(ValidationError) as e:
        bk.BracketTemplate.model_validate(bad)
    assert why.lower() in str(e.value).lower()


def test_template_to_rules_prices_from_fill_and_r_stays_r():
    t = bk.BracketTemplate.model_validate({"name": "Swing", "sl_mode": "atr", "sl_atr_mult": 1.5,
                                           "targets": [{"r": 1, "percent": 30}, {"pips": 200, "percent": 70}],
                                           "trailing": {"mode": "pips", "distance_pips": 80, "start_r": 1}})
    r = t.to_rules(Side.SELL, 2650.0, 0.1, 2)
    assert r.take_profits[0].r == 1 and r.take_profits[0].price is None
    assert r.take_profits[1].price == pytest.approx(2630.0) and r.take_profits[1].percent == 70
    assert r.trailing.distance_pips == 80
    assert "1.5x ATR" in t.summary() and "70% @ 200 pips" in t.summary()


# ----- order gate: a template must exist, fit the account and come with a stop loss ----------------------------
def test_stored_template_without_sl_is_refused_and_nothing_is_sent():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        bk.service(eng)
        body = {"name": "Broken", "targets": [{"pips": 50, "percent": 100}]}  # an old or hand-edited row: no SL
        eng.store.execute("INSERT INTO bracket_templates(id,account_id,name,body,created_ms,updated_ms) "
                          "VALUES('brk-broken',NULL,'Broken',?,1,1)", (json.dumps(body),))
        d = await eng.preview(order("brk-ord-0001", "brk-broken"))
        assert not d.allowed and any("can't be applied" in r for r in d.reasons)
        r = await eng.place(order("brk-ord-0001", "brk-broken"))
        assert r["ok"] is False
        assert eng.rt("a").positions == [] and link(eng, "brk-ord-0001") is None
        assert bk.service(eng).list()[0]["invalid"]
    run(go())


def test_order_naming_a_template_needs_its_own_stop_loss():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        d = await eng.preview(order("brk-ord-0002", tid, sl=None, tp=None))
        assert not d.allowed and any("stop loss" in r for r in d.reasons)
        d2 = await eng.preview(order("brk-ord-0003", "brk-missing"))
        assert not d2.allowed and any("no longer exists" in r for r in d2.reasons)
    run(go())


def test_template_of_another_account_is_refused():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng, account_id="b")
        d = await eng.preview(order("brk-ord-0004", tid))
        assert not d.allowed and any("another account" in r for r in d.reasons)
        assert [t["id"] for t in bk.service(eng).list("a")] == [] and len(bk.service(eng).list("b")) == 1
    run(go())


def test_order_still_sized_and_capped_by_risk():
    async def go():
        sim = new_sim()
        tight = RiskProfile(risk_per_trade_pct=1, max_open_risk_pct=3, daily_loss_pct=5, max_dd_pct=20)
        eng = engine_on(sim, risk=tight)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        d = await eng.preview(order("brk-ord-0005", tid))
        base = await eng.preview(order("brk-ord-0005", None))
        assert d.allowed and d.volume == base.volume and d.risk_pct <= 1.0 + 1e-6
        too_big = await eng.preview(order("brk-ord-0006", tid, risk_pct=None, volume=50.0))
        assert not too_big.allowed and any("per-trade limit" in r for r in too_big.reasons)
    run(go())


# ----- attach on fill -------------------------------------------------------------------------------------------
def test_market_fill_attaches_the_template_rules():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        r = await eng.place(order("brk-mkt-0001", tid))
        assert r["ok"]
        ln = link(eng, "brk-mkt-0001")
        assert ln["status"] == "waiting" and ln["position_ticket"]
        await step(eng)
        ln = link(eng, "brk-mkt-0001")
        assert ln["status"] == "attached"
        m = eng.manager.get("a", ln["position_ticket"])
        assert m["active"]
        fill = pos_of(eng, ln["position_ticket"]).open_price
        tps = m["rules"]["take_profits"]
        assert [t["percent"] for t in tps] == [50, 50]
        assert tps[0]["price"] == pytest.approx(fill + 5.0) and tps[1]["price"] == pytest.approx(fill + 10.0)
        assert m["rules"]["break_even"]["trigger_pips"] == 50
        logs = eng.store.query("SELECT action, ok, detail FROM manage_log WHERE action='bracket'")
        assert len(logs) == 1 and logs[0]["ok"] == 1 and "Scalp" in logs[0]["detail"]
        # deleting or editing the template later never changes what was attached (the link keeps a copy)
        bk.service(eng).delete(tid)
        await step(eng, 2)
        assert eng.manager.get("a", ln["position_ticket"])["rules"]["take_profits"] == tps
    run(go())


def test_pending_fill_attaches_once_it_fills():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        r = await eng.place(order("brk-lim-0001", tid, type=OrderType.LIMIT, price=2648.0, sl=2643.0, tp=2658.0))
        assert r["ok"] and r["status"] == "placed"
        await step(eng, 2)
        assert link(eng, "brk-lim-0001")["status"] == "waiting" and eng.manager.list_active() == []
        sim.set_price("XAUUSD", 2647.70, 2647.90)  # the limit fills
        await step(eng)
        ln = link(eng, "brk-lim-0001")
        assert ln["status"] == "attached"
        p = pos_of(eng, ln["position_ticket"])
        assert p is not None and p.open_price == pytest.approx(2648.0)
        assert eng.manager.get("a", p.ticket)["rules"]["take_profits"][0]["price"] == pytest.approx(2653.0)
    run(go())


def test_cancelled_pending_ends_the_link(monkeypatch):
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        r = await eng.place(order("brk-lim-0002", tid, type=OrderType.LIMIT, price=2648.0, sl=2643.0, tp=2658.0))
        await eng.cancel("a", r["result"]["order_ticket"])
        await step(eng)
        assert link(eng, "brk-lim-0002")["status"] == "waiting"
        monkeypatch.setattr(bk, "GONE_GRACE_MS", -1)
        await step(eng)
        assert link(eng, "brk-lim-0002")["status"] == "ended"
    run(go())


def test_partials_execute_once_across_restart(tmp_path):
    async def go():
        sim = new_sim()
        store = Store(tmp_path / "t.db")
        eng = engine_on(sim, store)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        r = await eng.place(order("brk-mkt-0002", tid, risk_pct=None, volume=1.0))
        t = r["result"]["position_ticket"]
        await step(eng)
        fill = pos_of(eng, t).open_price
        sim.set_price("XAUUSD", fill + 5.1, fill + 5.3)  # target 1 (+50 pips)
        await step(eng)
        assert pos_of(eng, t).volume == pytest.approx(0.5)
        await eng.stop()
        eng2 = engine_on(sim, store)  # restart on the same database
        await eng2.start(poll=False)
        await step(eng2, 4)
        assert next(p for p in eng2.rt("a").positions if p.ticket == t).volume == pytest.approx(0.5)
        parts = store.query("SELECT ok FROM manage_log WHERE action='partial' AND ok=1")
        assert len(parts) == 1
        # the link is attached once: the restart did not re-attach (and reset) the rules
        assert len(store.query("SELECT 1 FROM manage_log WHERE action='bracket'")) == 1
        assert eng2.manager.get("a", t)["state"]["tps_done"] == [0]
    run(go())


def test_stops_only_tighten_under_a_template():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        body = {"name": "Trail", "sl_mode": "pips", "sl_pips": 50, "trailing": {"mode": "pips", "distance_pips": 30}}
        tid = make_tpl(eng, body)
        r = await eng.place(order("brk-mkt-0003", tid, tp=None))
        t = r["result"]["position_ticket"]
        await step(eng)
        assert link(eng, "brk-mkt-0003")["status"] == "attached"
        sim.set_price("XAUUSD", 2656.00, 2656.20)
        await step(eng)
        high_sl = pos_of(eng, t).sl
        assert high_sl == pytest.approx(2653.0)
        sim.set_price("XAUUSD", 2654.00, 2654.20)  # back down: the trail must not loosen
        await step(eng, 3)
        assert pos_of(eng, t).sl == pytest.approx(high_sl)
        # a stop the trader tightened by hand is never loosened by the template
        assert (await eng.modify("a", t, sl=2653.80))["ok"]
        await step(eng, 2)
        assert pos_of(eng, t).sl == pytest.approx(2653.80)
    run(go())


def test_defaults_do_not_take_a_bracket_position():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        eng.manager.set_defaults("a", ManageRules.model_validate({"break_even": {"trigger_pips": 10}}))
        tid = make_tpl(eng)
        r = await eng.place(order("brk-mkt-0004", tid))
        await step(eng)
        m = eng.manager.get("a", r["result"]["position_ticket"])
        assert m["rules"]["break_even"]["trigger_pips"] == 50 and len(m["rules"]["take_profits"]) == 2
    run(go())


def test_unknown_outcome_link_settles_from_the_orders_table():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        rt = eng.rt("a")
        real = rt.worker.acall

        async def boom(method, *a, **kw):
            if method == "send":
                await real(method, *a, **kw)  # the order reaches the broker, the reply is lost
                raise TimeoutError("reply lost")
            return await real(method, *a, **kw)
        rt.worker.acall = boom
        r = await eng.place(order("brk-unk-0001", tid))
        rt.worker.acall = real
        assert r["status"] == "unknown" and link(eng, "brk-unk-0001")["status"] == "sending"
        # while the orders table still says unknown the link is never guessed
        eng.store.execute("UPDATE orders SET message='x' WHERE client_order_id='brk-unk-0001'")
        await bk.attach_pass(eng.manager, eng.rt("a"))
        assert link(eng, "brk-unk-0001")["status"] == "sending" and eng.manager.list_active() == []
        # the engine's own reconciliation finds the order on the account (by its tag), then the rules attach
        await step(eng)
        assert eng.store.one("SELECT status FROM orders WHERE client_order_id='brk-unk-0001'")["status"] == "filled"
        assert link(eng, "brk-unk-0001")["status"] == "attached"
    run(go())


# ----- levels and routes ----------------------------------------------------------------------------------------
def test_levels_pips_and_atr():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        tid = make_tpl(eng)
        lv = await bk.levels(eng, bk.LevelsBody(account_id="a", symbol="XAUUSD", side=Side.BUY, template_id=tid))
        assert lv["entry"] == pytest.approx(2650.20) and lv["sl"] == pytest.approx(2645.20) and lv["sl_pips"] == 50
        assert lv["tp"] == pytest.approx(2660.20) and [x["percent"] for x in lv["targets"]] == [50, 50]
        atr_t = make_tpl(eng, {"name": "ATR", "sl_mode": "atr", "sl_atr_mult": 2, "atr_timeframe": "1",
                               "targets": [{"r": 2, "percent": 100}], "broker_tp": False})
        lv2 = await bk.levels(eng, bk.LevelsBody(account_id="a", symbol="XAUUSD", side=Side.SELL, template_id=atr_t))
        assert lv2["atr"] > 0 and lv2["sl"] == pytest.approx(round(2650.00 + 2 * lv2["atr"], 2), abs=0.011)
        assert lv2["tp"] is None and lv2["targets"][0]["r"] == pytest.approx(2.0, abs=0.01)
    run(go())


def test_routes_crud_pc_only_and_gateway_blocked():
    sim = new_sim()
    eng = engine_on(sim)
    app = create_app(eng, TOKEN)
    with TestClient(app) as c:
        r = c.post("/brackets", headers=H, json={**SCALP, "account_id": "a"})
        assert r.status_code == 200, r.text
        tid = r.json()["id"]
        assert "TP 50% @ 50 pips" in r.json()["summary"]
        assert c.post("/brackets", headers=H, json={**SCALP, "account_id": "a"}).status_code == 400  # same name
        assert c.post("/brackets", headers=H, json={**SCALP, "account_id": "zz"}).status_code == 404
        assert c.post("/brackets", headers=H, json={"name": "no sl", "targets": [{"pips": 5, "percent": 100}]}).status_code == 422
        assert c.post("/brackets", headers={**H, "X-TT-Remote": "1"}, json={**SCALP, "name": "Phone"}).status_code == 403
        assert c.put(f"/brackets/{tid}", headers={**H, "X-TT-Remote": "1"}, json=SCALP).status_code == 403
        assert c.delete(f"/brackets/{tid}", headers={**H, "X-TT-Remote": "1"}).status_code == 403
        assert [t["id"] for t in c.get("/brackets?account=a", headers=H).json()["templates"]] == [tid]
        assert c.get("/brackets?account=b", headers=H).json()["templates"] == []
        up = c.put(f"/brackets/{tid}", headers=H, json={**SCALP, "name": "Scalp 2", "account_id": "a"})
        assert up.status_code == 200 and up.json()["name"] == "Scalp 2"
        lv = c.post("/brackets/levels", headers=H, json={"account_id": "a", "symbol": "XAUUSD", "side": "buy", "template_id": tid})
        assert lv.status_code == 200 and lv.json()["sl_pips"] == 50
        assert c.post("/brackets/levels", headers=H, json={"account_id": "b", "symbol": "XAUUSD", "side": "buy",
                                                           "template_id": tid}).status_code == 400
        o = c.post("/orders", headers=H, json={"client_order_id": "brk-api-0001", "account_id": "a", "symbol": "XAUUSD",
                                               "side": "buy", "risk_pct": 1, "sl": lv.json()["sl"], "tp": lv.json()["tp"],
                                               "bracket": tid})
        assert o.json()["ok"], o.text
        assert c.get("/brackets/links?account=a", headers=H).json()["links"][0]["status"] == "waiting"
        assert c.delete(f"/brackets/{tid}", headers=H).json() == {"ok": True}
    for m, p in (("POST", "/brackets"), ("PUT", "/brackets/brk-1"), ("DELETE", "/brackets/brk-1")):
        assert remote.blocked_reason(m, p, allow_trading=True), (m, p)
    assert remote.blocked_reason("POST", "/brackets/levels", allow_trading=False) is None
    assert remote.blocked_reason("GET", "/brackets", allow_trading=False) is None
