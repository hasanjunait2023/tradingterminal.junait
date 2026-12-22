"""Accounts without restart (ROADMAP 6): add, edit, disable and remove an account while the engine runs.

Every test uses simulator accounts. The engine runs its real poll loop where the test says so, so a new account
must be picked up by the same loop that runs the equity guard, and a removed one must leave no task behind.
"""
import asyncio
import time

import pytest

from tt_engine import account_runtime as ar
from tt_engine import remote
from tt_engine.brokers.base import BrokerError
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import GroupMember, Settings, load_settings, save_settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, RiskProfile, Side


def make(n=1, ceiling=None, fail_ids=()):
    t0 = int(time.time() * 1000)
    sims, made = {}, []

    def factory(cfg):
        if cfg.id in fail_ids:
            raise BrokerError(f"no connector for {cfg.id}")
        # one simulated broker per account id: a restarted worker reconnects to the same broker, as MT5 would
        sim = sims.get(cfg.id)
        if sim is None:
            sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=120, seed=1)
            sim.set_price("XAUUSD", 2650.00, 2650.20)
            sims[cfg.id] = sim
        w = InProcessWorker(sim)
        made.append((cfg.id, w))
        return w

    accounts = [AccountConfig(id=f"a{i}", name=f"A{i}", platform="sim") for i in range(n)]
    s = Settings(accounts=accounts, groups={"all": [GroupMember(account_id=a.id) for a in accounts]})
    if ceiling is not None:
        s.risk_ceiling = ceiling
    eng = Engine(s, Store(":memory:"), factory)
    return eng, sims, made


def acct(i, **kw):
    base = dict(id=f"a{i}", name=f"A{i}", platform="sim")
    base.update(kw)
    return AccountConfig(**base)


def order(account, cid, **kw):
    base = dict(client_order_id=cid, account_id=account, symbol="XAUUSD", side=Side.BUY, risk_pct=1.0, sl=2645.20,
                tp=2660.20)
    base.update(kw)
    return OrderRequest(**base)


async def wait_for(pred, timeout=5.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        await asyncio.sleep(0.02)
    return pred()


def run(coro):
    return asyncio.run(coro)


# ----- pure planning ----------------------------------------------------------------------------------------
def test_plan_actions():
    a = acct(1, server="S1", login=5)
    assert ar.plan(None, a, running=False) == "start"
    assert ar.plan(None, a.model_copy(update={"enabled": False}), running=False) == "save"
    assert ar.plan(a, a.model_copy(update={"name": "Other", "color": "#fff000"}), running=True) == "update"
    assert ar.plan(a, a.model_copy(update={"symbol_map": {"XAUUSD": "XAUUSDm"}}), running=True) == "update"
    for change in ({"server": "S2"}, {"login": 6}, {"terminal_path": "C:/x"}, {"platform": "mt5"}):
        assert ar.plan(a, a.model_copy(update=change), running=True) == "restart", change
    assert ar.plan(a, a.model_copy(update={"enabled": False}), running=True) == "stop"
    assert ar.plan(a.model_copy(update={"enabled": False}), a, running=False) == "start"
    assert ar.plan(a, a, running=False) == "start"  # enabled but not running (start failed earlier): try again
    assert ar.plan(a.model_copy(update={"enabled": False}), a.model_copy(update={"enabled": False, "name": "x"}),
                   running=False) == "save"


def test_new_account_risk_defaults_stay_within_a_tighter_ceiling():
    ceiling = RiskProfile(risk_per_trade_pct=0.5, daily_loss_pct=3, max_dd_pct=10)
    r = ar.risk_for_new(ceiling)
    assert r.is_not_looser_than(ceiling)
    assert r.risk_per_trade_pct <= 0.5 and r.daily_loss_pct <= 3 and r.max_dd_pct <= 10
    assert ar.risk_for_new(RiskProfile()) == RiskProfile()


# ----- add while running ------------------------------------------------------------------------------------
def test_add_while_running_connects_is_polled_and_trades_through_risk():
    async def go():
        eng, sims, _ = make(1)
        await eng.start(poll=True)
        try:
            out = await ar.apply_account(eng, acct(1), None)
            assert out["action"] == "start" and out["state"] in ("connecting", "connected")
            await ar.settle(eng)
            assert "a1" in eng.accounts and eng.accounts["a1"].status == "connected"
            assert any(s.id == "a1" for s in eng.settings.accounts)
            # the running poll loop picks the new account up (the loop that runs the equity guard)
            assert await wait_for(lambda: "a1" in eng._poll_tasks)
            assert await wait_for(lambda: eng.accounts["a1"].info is not None)
            st = {x["id"]: x for x in ar.statuses(eng)}
            assert st["a1"]["state"] == "connected"
            # risk engine applies: a fixed lot risking 5% is refused, a 1% order fills
            r_big = await eng.place(order("a1", "ord-acr-big1", risk_pct=None, volume=1.0))
            assert not r_big["ok"] and "per-trade limit" in " ".join(r_big["decision"]["reasons"])
            r = await eng.place(order("a1", "ord-acr-ok01"))
            assert r["ok"], r
            assert r["decision"]["volume"] == pytest.approx(0.20)
            assert len(eng.rt("a1").positions) == 1
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_new_account_without_risk_gets_ceiling_safe_defaults_and_looser_is_refused():
    async def go():
        ceiling = RiskProfile(risk_per_trade_pct=0.5, daily_loss_pct=3, max_dd_pct=10)
        eng, _, _ = make(0, ceiling=ceiling)
        await eng.start(poll=False)
        try:
            await ar.apply_account(eng, AccountConfig(id="n1", name="N1", platform="sim"), None)
            await ar.settle(eng)
            saved = next(a for a in eng.settings.accounts if a.id == "n1")
            assert saved.risk.is_not_looser_than(ceiling)
            assert eng.rt("n1").cfg.risk == saved.risk
            with pytest.raises(ValueError):
                await ar.apply_account(eng, AccountConfig(id="n2", name="N2", platform="sim",
                                                          risk=RiskProfile(risk_per_trade_pct=1.0)), None)
            assert not any(a.id == "n2" for a in eng.settings.accounts) and "n2" not in eng.accounts
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_edit_without_risk_keeps_the_saved_risk_and_prop():
    async def go():
        eng, _, _ = make(1)
        await eng.start(poll=False)
        try:
            tight = RiskProfile(risk_per_trade_pct=0.25)
            eng.settings.accounts = [a.model_copy(update={"risk": tight}) for a in eng.settings.accounts]
            eng.rt("a0").cfg = eng.rt("a0").cfg.model_copy(update={"risk": tight})
            await ar.apply_account(eng, AccountConfig(id="a0", name="Renamed", platform="sim"), None)
            assert eng.rt("a0").cfg.risk.risk_per_trade_pct == 0.25
            assert eng.rt("a0").cfg.name == "Renamed"
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


# ----- remove / disable -------------------------------------------------------------------------------------
def test_remove_with_open_position_is_refused_then_confirm_removes_and_stops(tmp_path):
    async def go():
        sfile = tmp_path / "settings.json"
        eng, _, made = make(2)
        save_settings(eng.settings, sfile)
        await eng.start(poll=True)
        events = eng.subscribe_events()
        try:
            r = await eng.place(order("a1", "ord-acr-rm01"))
            assert r["ok"], r
            with pytest.raises(ar.OpenItems) as ex:
                await ar.remove_account(eng, "a1", sfile)
            assert len(ex.value.items["positions"]) == 1
            assert ex.value.items["positions"][0]["symbol"] == "XAUUSD"
            assert "a1" in eng.accounts and any(a.id == "a1" for a in eng.settings.accounts)
            assert any(a.id == "a1" for a in load_settings(sfile).accounts)

            w1 = dict(made)["a1"]
            out = await ar.remove_account(eng, "a1", sfile, confirm=True)
            assert out["ok"] and out["action"] == "removed"
            assert "a1" not in eng.accounts and "a1" not in eng._order_locks
            assert not any(a.id == "a1" for a in eng.settings.accounts)
            assert not any(a.id == "a1" for a in load_settings(sfile).accounts)
            assert all(m.account_id != "a1" for ms in eng.settings.groups.values() for m in ms)
            assert not w1.alive()
            await asyncio.sleep(1.2)  # two poll passes: no task for the removed account comes back
            t = eng._poll_tasks.get("a1")
            assert t is None or t.done()
            assert "a0" in eng.accounts and eng.accounts["a0"].status == "connected"
            # its risk state is kept: adding the same id later can't reset today's loss count
            assert eng.store.one("SELECT 1 FROM risk_state WHERE account_id='a1'")
            seen = []
            while not events.empty():
                seen.append(events.get_nowait())
            assert any(e.get("type") == "account_removed" and e.get("account_id") == "a1" for e in seen)
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_disable_with_pending_order_refused_then_confirm_stops_and_enable_restarts():
    async def go():
        eng, _, made = make(2)
        await eng.start(poll=False)
        try:
            r = await eng.place(order("a1", "ord-acr-pd01", type=OrderType.LIMIT, price=2640.0, sl=2635.0,
                                      tp=2660.0))
            assert r["ok"], r
            assert len(eng.rt("a1").pendings) == 1
            with pytest.raises(ar.OpenItems) as ex:
                await ar.set_enabled(eng, "a1", False, None)
            assert len(ex.value.items["pendings"]) == 1
            assert "a1" in eng.accounts
            eng.rt("a1").state.kill_switch = True  # a protection that must survive the stop and start
            await ar.set_enabled(eng, "a1", False, None, confirm=True)
            assert "a1" not in eng.accounts
            assert next(a for a in eng.settings.accounts if a.id == "a1").enabled is False
            assert {x["id"]: x for x in ar.statuses(eng)}["a1"]["state"] == "disabled"
            await ar.set_enabled(eng, "a1", True, None)
            await ar.settle(eng)
            assert eng.rt("a1").status == "connected"
            assert eng.rt("a1").state.kill_switch is True
            assert len([1 for i, _ in made if i == "a1"]) == 2  # a new worker
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_remove_account_without_open_items_needs_no_confirm():
    async def go():
        eng, _, _ = make(2)
        await eng.start(poll=False)
        try:
            out = await ar.remove_account(eng, "a1", None)
            assert out["action"] == "removed" and "a1" not in eng.accounts
            with pytest.raises(KeyError):
                await ar.remove_account(eng, "nope", None)
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


# ----- edit ---------------------------------------------------------------------------------------------------
def test_edit_connection_restarts_only_that_runtime_and_name_edit_is_live():
    async def go():
        eng, _, made = make(2)
        await eng.start(poll=True)
        try:
            w0, w1 = eng.rt("a0").worker, eng.rt("a1").worker
            out = await ar.apply_account(eng, acct(1, name="Gold desk", color="#123456"), None)
            assert out["action"] == "update"
            assert eng.rt("a1").worker is w1 and eng.rt("a1").cfg.name == "Gold desk"

            out = await ar.apply_account(eng, acct(1, name="Gold desk", server="Other-Server"), None)
            assert out["action"] == "restart"
            await ar.settle(eng)
            assert eng.rt("a1").worker is not w1 and not w1.alive()
            assert eng.rt("a1").cfg.server == "Other-Server" and eng.rt("a1").status == "connected"
            assert eng.rt("a0").worker is w0 and w0.alive()  # the other account never stopped

            # with an open position a connection change waits for a confirm
            assert (await eng.place(order("a1", "ord-acr-ed01")))["ok"]
            with pytest.raises(ar.OpenItems):
                await ar.apply_account(eng, acct(1, name="Gold desk", server="Third"), None)
            assert eng.rt("a1").cfg.server == "Other-Server"
            await ar.apply_account(eng, acct(1, name="Gold desk", server="Third"), None, confirm=True)
            await ar.settle(eng)
            assert eng.rt("a1").cfg.server == "Third"
            assert len(eng.rt("a1").positions) == 1  # the position is still at the broker, seen again
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_reconnect_after_a_password_change_restarts_the_worker():
    async def go():
        eng, _, _ = make(1)
        await eng.start(poll=False)
        try:
            w = eng.rt("a0").worker
            out = await ar.apply_account(eng, acct(0), None, reconnect=True)
            assert out["action"] == "restart"
            await ar.settle(eng)
            assert eng.rt("a0").worker is not w
            out = await ar.reconnect(eng, "a0")
            assert out["action"] == "restart"
            await ar.settle(eng)
            assert eng.rt("a0").status == "connected"
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_connect_failure_is_reported_with_its_reason():
    async def go():
        eng, _, _ = make(1, fail_ids=("bad",))
        await eng.start(poll=False)
        try:
            await ar.apply_account(eng, AccountConfig(id="bad", name="Bad", platform="sim"), None)
            await ar.settle(eng)
            st = {x["id"]: x for x in ar.statuses(eng)}["bad"]
            assert st["state"] == "error" and "no connector" in st["error"]
            assert "bad" not in eng.accounts
            # fixing it and saving again starts it
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_worker_start_failure_keeps_account_down_for_the_watchdog():
    async def go():
        eng, sims, _ = make(0)
        orig = eng.factory

        def factory(cfg):
            w = orig(cfg)
            def boom():
                raise RuntimeError("terminal64.exe not found")
            w.start = boom
            return w
        eng.factory = factory
        await eng.start(poll=False)
        try:
            await ar.apply_account(eng, AccountConfig(id="d1", name="D1", platform="sim"), None)
            await ar.settle(eng)
            assert eng.rt("d1").status == "down"
            st = {x["id"]: x for x in ar.statuses(eng)}["d1"]
            assert st["state"] == "error" and "terminal64" in st["error"]
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


def test_no_leaked_tasks_after_many_operations():
    async def go():
        eng, _, _ = make(1)
        await eng.start(poll=True)
        base = len(eng._tasks)
        for i in range(3):
            await ar.apply_account(eng, acct(5), None)
            await ar.settle(eng)
            await ar.apply_account(eng, acct(5, server=f"S{i}"), None)
            await ar.settle(eng)
            await ar.remove_account(eng, "a5", None)
        assert len(eng._tasks) == base  # finished connect tasks are not kept
        await ar.stop_all(eng)
        await eng.stop()
        await asyncio.sleep(0.1)
        left = [t for t in asyncio.all_tasks() if t is not asyncio.current_task() and not t.done()]
        assert left == [], left
    run(go())


def test_remove_during_connect_cancels_cleanly():
    async def go():
        eng, _, _ = make(0)
        orig = eng.factory
        started = []

        def factory(cfg):
            w = orig(cfg)
            real = w.start
            def slow():
                time.sleep(0.3)
                started.append(1)
                return real()
            w.start = slow
            return w
        eng.factory = factory
        await eng.start(poll=False)
        try:
            await ar.apply_account(eng, AccountConfig(id="s1", name="S1", platform="sim"), None)
            assert {x["id"]: x for x in ar.statuses(eng)}["s1"]["state"] == "connecting"
            out = await ar.remove_account(eng, "s1", None)
            assert out["action"] == "removed"
            await asyncio.sleep(0.5)
            assert "s1" not in eng.accounts
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


# ----- quit summary ----------------------------------------------------------------------------------------
def test_open_summary_lists_positions_pendings_and_rules():
    async def go():
        eng, _, _ = make(2)
        await eng.start(poll=False)
        try:
            s = ar.open_summary(eng)
            assert s["totals"] == {"positions": 0, "pendings": 0, "managed": 0}
            assert (await eng.place(order("a0", "ord-acr-sm01")))["ok"]
            assert (await eng.place(order("a1", "ord-acr-sm02", type=OrderType.LIMIT, price=2640.0, sl=2635.0,
                                          tp=2660.0)))["ok"]
            s = ar.open_summary(eng)
            assert s["totals"]["positions"] == 1 and s["totals"]["pendings"] == 1
            ids = {a["account_id"]: a for a in s["accounts"]}
            assert ids["a0"]["positions"][0]["symbol"] == "XAUUSD" and ids["a1"]["pendings"][0]["price"] == 2640.0
        finally:
            await ar.stop_all(eng)
            await eng.stop()
    run(go())


# ----- HTTP routes ---------------------------------------------------------------------------------------------
def test_routes_put_delete_status_and_pc_only(tmp_path):
    from fastapi.testclient import TestClient
    from tt_engine.server import create_app

    sfile = tmp_path / "settings.json"
    eng, _, _ = make(1)
    save_settings(eng.settings, sfile)
    app = create_app(eng, "t" * 32, settings_file=sfile)
    H = {"X-TT-Token": "t" * 32}
    with TestClient(app) as c:
        body = {"id": "a1", "name": "A1", "platform": "sim"}
        r = c.put("/settings/accounts", json=body, headers=H)
        assert r.status_code == 200, r.text
        assert r.json()["action"] == "start"
        for _ in range(100):
            st = {x["id"]: x for x in c.get("/settings/accounts/status", headers=H).json()["accounts"]}
            if st.get("a1", {}).get("state") == "connected":
                break
            time.sleep(0.05)
        assert st["a1"]["state"] == "connected"
        assert any(a["id"] == "a1" for a in c.get("/accounts", headers=H).json())

        r = c.post("/orders", headers=H, json={"client_order_id": "ord-acr-ht01", "account_id": "a1",
                                                "symbol": "XAUUSD", "side": "buy", "risk_pct": 1.0,
                                                "sl": 2645.2, "tp": 2660.2})
        assert r.status_code == 200 and r.json()["ok"], r.text
        o = c.get("/settings/accounts/a1/open", headers=H).json()
        assert o["blocking"] and len(o["positions"]) == 1

        r = c.delete("/settings/accounts/a1", headers=H)
        assert r.status_code == 409
        d = r.json()["detail"]
        assert d["code"] == "open_items" and len(d["open"]["positions"]) == 1
        r = c.delete("/settings/accounts/a1", headers={**H, "X-TT-Remote": "1"}, params={"confirm": True})
        assert r.status_code == 403
        r = c.delete("/settings/accounts/a1", headers=H, params={"confirm": True})
        assert r.status_code == 200 and r.json()["action"] == "removed"
        assert not any(a["id"] == "a1" for a in c.get("/accounts", headers=H).json())

        r = c.post("/settings/accounts/a0/enabled", headers=H, json={"enabled": False})
        assert r.status_code == 200 and r.json()["action"] == "stop"
        r = c.post("/settings/accounts/a0/enabled", headers=H, json={"enabled": True})
        assert r.status_code == 200 and r.json()["action"] == "start"
        r = c.post("/settings/accounts/zz/reconnect", headers=H, json={})
        assert r.status_code == 404

        s = c.get("/engine/open-summary", headers=H).json()
        assert "totals" in s and "copier" in s
        assert c.post("/engine/shutdown", headers=H).status_code == 503  # no server hook under TestClient
        called = []
        app.state.tt_shutdown = lambda: called.append(1)
        app.state.tt_control = "CTL-only-for-electron-main"
        CTL = {**H, "X-TT-Control": "CTL-only-for-electron-main"}
        assert c.post("/engine/shutdown", headers={**CTL, "X-TT-Remote": "1"}).status_code == 403
        # the API token alone (what every window has) is not enough: only Electron's main process has the control
        assert c.post("/engine/shutdown", headers=H).status_code == 403
        assert c.post("/engine/shutdown", headers={**H, "X-TT-Control": "guess"}).status_code == 403
        assert called == []
        assert c.post("/engine/shutdown", headers=CTL).status_code == 200
        time.sleep(0.4)
        assert called == [1]


def test_remote_policy_blocks_new_account_and_shutdown_routes():
    for m, p in [("DELETE", "/settings/accounts/a1"), ("POST", "/settings/accounts/a1/enabled"),
                 ("POST", "/settings/accounts/a1/reconnect"), ("PUT", "/settings/accounts"),
                 ("POST", "/engine/shutdown")]:
        assert remote.blocked_reason(m, p, allow_trading=True), (m, p)
    assert remote.blocked_reason("GET", "/settings/accounts/status", allow_trading=True) is None
    assert remote.blocked_reason("GET", "/engine/open-summary", allow_trading=True) is None
