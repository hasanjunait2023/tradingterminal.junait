"""Trade copier (gap P1 #11): master -> followers, through Engine.place and each follower's own risk rules;
idempotent, restart-safe, tighten-only stops unless the master widened, proportional partial closes."""
import asyncio

import pytest
from fastapi.testclient import TestClient

from tt_engine import remote
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.copier import Copier, CopierConfig, FollowerConfig, client_id
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderType, PropRules, RiskProfile, Side
from tt_engine.server import create_app

TOKEN = "c" * 32
H = {"X-TT-Token": TOKEN}
RISK = RiskProfile(max_open_risk_pct=10, daily_loss_pct=10)


def run(coro):
    return asyncio.run(coro)


def sims():
    t = now_ms()
    out = {}
    for acc in ("m", "f", "g"):
        s = SimBroker(auto_walk=False, now_ms=t, history_minutes=60, seed=5)
        s.set_price("XAUUSD", 2650.00, 2650.20)
        out[acc] = s
    return out


def make_engine(sim, store=None, **kinds):
    accs = []
    for acc in ("m", "f", "g"):
        k = kinds.get(acc, {})
        accs.append(AccountConfig(id=acc, name=acc.upper(), platform="sim", kind=k.get("kind", "demo"),
                                  risk=k.get("risk", RISK), prop=k.get("prop")))
    return Engine(Settings(accounts=accs), store or Store(":memory:"), lambda cfg: InProcessWorker(sim[cfg.id]))


def master_open(sim, volume=1.0, sl=2645.20, tp=None, cid="master-1"):
    r = sim["m"].send(BrokerOrder(client_order_id=cid, symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                                  volume=volume, sl=sl, tp=tp, comment=cid))
    assert r.ok
    return r.position_ticket


def set_price(sim, bid, ask):
    for s in sim.values():
        s.set_price("XAUUSD", bid, ask)


async def started(sim, **kw):
    eng = make_engine(sim, **kw)
    await eng.start(poll=False)
    return eng, Copier(eng)


async def enable(cp, *followers, max_delay_s=120):
    fs = list(followers) or [FollowerConfig(account_id="f", mode="risk_pct", risk_pct=0.5)]
    return await cp.set_config(CopierConfig(enabled=True, master="m", followers=fs, max_delay_s=max_delay_s))


def fpos(eng, acc="f"):
    return eng.rt(acc).positions


def orders(eng, acc="f"):
    return eng.store.query("SELECT * FROM orders WHERE account_id=?", (acc,))


# ----- off by default / baseline -------------------------------------------------------------------------------
def test_off_by_default_copies_nothing():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        master_open(sim)
        assert not cp.config().enabled
        assert await cp.run_once()
        assert fpos(eng) == [] and orders(eng) == []
    run(go())


def test_positions_open_before_enabling_are_not_copied():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        master_open(sim, cid="old-1")
        await enable(cp)
        await cp.run_once()
        assert fpos(eng) == []
        t2 = master_open(sim, cid="new-1")
        await cp.run_once()
        assert len(fpos(eng)) == 1
        assert cp.links()[0]["master_ticket"] == t2
    run(go())


# ----- open: sized by the follower's own risk, idempotent ------------------------------------------------------
def test_copy_open_risk_pct_once_only():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp)
        t = master_open(sim, volume=1.0)
        for _ in range(4):
            await cp.run_once()
        ps = fpos(eng)
        assert len(ps) == 1 and len(orders(eng)) == 1
        p = ps[0]
        assert p.side is Side.BUY and p.sl == pytest.approx(2645.20)
        assert p.volume == pytest.approx(0.10)  # 0.5% of 10k = $50 over a 5.00 stop -> 0.10 lots
        o = orders(eng)[0]
        assert o["client_order_id"] == client_id("m", t, "f") and o["source"] == "algo"
        link = cp.links()[0]
        assert link["status"] == "open" and link["follower_ticket"] == p.ticket
    run(go())


def test_copy_open_multiplier_and_symbol_list():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp, FollowerConfig(account_id="f", mode="multiplier", multiplier=0.25),
                     FollowerConfig(account_id="g", symbols=["EURUSD"]))
        master_open(sim, volume=0.4)  # 0.4 x 0.25 = 0.10
        await cp.run_once()
        assert fpos(eng)[0].volume == pytest.approx(0.10)
        assert fpos(eng, "g") == []
        g = [x for x in cp.links() if x["follower_account"] == "g"][0]
        assert g["status"] == "skipped" and "symbol list" in g["detail"]
    run(go())


# ----- refusals -------------------------------------------------------------------------------------------------
def test_follower_kill_switch_paused_and_prop_flag_refuse_without_orders():
    async def go():
        sim = sims()
        eng, cp = await started(sim, g={"kind": "prop", "prop": PropRules(firm="X")})
        with pytest.raises(ValueError, match="allow copy trading"):
            await enable(cp, FollowerConfig(account_id="g"))
        await enable(cp, FollowerConfig(account_id="f"))
        await eng.set_kill_switch("f", True)
        master_open(sim)
        await cp.run_once()
        await cp.run_once()
        assert orders(eng) == []
        link = cp.links()[0]
        assert link["status"] == "skipped" and "kill switch" in link["detail"]
        # paused
        await eng.set_kill_switch("f", False)
        await cp.set_config(CopierConfig(enabled=True, master="m",
                                         followers=[FollowerConfig(account_id="f", paused=True)]))
        master_open(sim, cid="master-2")
        await cp.run_once()
        assert orders(eng) == [] and any("paused" in x["detail"] for x in cp.links())
    run(go())


def test_follower_risk_refusal_is_recorded_and_never_retried():
    async def go():
        sim = sims()
        tight = RiskProfile(max_open_risk_pct=10, daily_loss_pct=10, max_trades_per_day=1)
        eng, cp = await started(sim, f={"risk": tight})
        await enable(cp)
        master_open(sim, cid="a-1")
        await cp.run_once()
        master_open(sim, cid="a-2")
        for _ in range(3):
            await cp.run_once()
        st = sorted(x["status"] for x in cp.links())
        assert st == ["open", "refused"]
        refused = [x for x in cp.links() if x["status"] == "refused"][0]
        assert "1 per day" in refused["detail"]
        assert len(fpos(eng)) == 1
        assert len([r for r in cp.log_rows() if r["action"] == "refused"]) == 1
    run(go())


def test_too_late_master_trade_is_not_copied():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp, max_delay_s=60)
        master_open(sim)
        sim["m"].set_time(now_ms() + 5 * 60_000)  # the master's clock: the trade is 5 minutes old when seen
        sim["m"].set_price("XAUUSD", 2650.00, 2650.20)
        await cp.run_once()
        assert orders(eng) == []
        assert "older than 60s" in cp.links()[0]["detail"]
    run(go())


# ----- partial close, stops, close ------------------------------------------------------------------------------
def test_partial_close_is_proportional_and_not_repeated():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp, FollowerConfig(account_id="f", mode="multiplier", multiplier=0.2))
        t = master_open(sim, volume=1.0)
        await cp.run_once()
        assert fpos(eng)[0].volume == pytest.approx(0.20)  # 0.20 x 5.00 x $100 = $100 = 1%
        sim["m"].close_position(t, 0.5)
        for _ in range(3):
            await cp.run_once()
        assert fpos(eng)[0].volume == pytest.approx(0.10)
        assert len([r for r in cp.log_rows() if r["action"] == "partial" and r["ok"]]) == 1
        sim["m"].close_position(t, 0.15)  # master 0.35 left of 1.0 -> follower 0.07
        await cp.run_once()
        await cp.run_once()
        assert fpos(eng)[0].volume == pytest.approx(0.07)
        assert len([r for r in cp.log_rows() if r["action"] == "partial" and r["ok"]]) == 2
    run(go())


def test_stop_tighten_widen_and_refused_widen():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp)  # follower sized 0.5%: 0.10 lots over a 5.00 stop
        t = master_open(sim, volume=1.0, sl=2645.20)
        await cp.run_once()
        ft = fpos(eng)[0].ticket
        sim["m"].modify_position(t, 2647.00, None)  # master tightens
        await cp.run_once()
        assert fpos(eng)[0].sl == pytest.approx(2647.00)
        sim["m"].modify_position(t, 2644.00, None)  # master widens: 0.10 lots x 6.20 = $62 < 1%: allowed
        await cp.run_once()
        assert fpos(eng)[0].sl == pytest.approx(2644.00)
        sim["m"].modify_position(t, 2630.00, None)  # widens to $202 = 2% > 1% per-trade: follower refuses
        for _ in range(3):
            await cp.run_once()
        assert fpos(eng)[0].sl == pytest.approx(2644.00)
        mods = [r for r in cp.log_rows() if r["action"] == "modify" and not r["ok"]]
        assert len(mods) == 1  # refused once, not retried every pass
        # a follower stop tightened by hand is kept when the master only tightens to a looser level
        eng_sim_f = sim["f"]
        eng_sim_f.modify_position(ft, 2648.00, None)
        sim["m"].modify_position(t, 2646.00, None)
        await cp.run_once()
        assert fpos(eng)[0].sl == pytest.approx(2648.00)
        assert fpos(eng)[0].sl is not None
    run(go())


def test_master_close_closes_follower_even_when_follower_locked():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp)
        t = master_open(sim)
        await cp.run_once()
        await eng.set_kill_switch("f", True)
        sim["m"].close_position(t)
        await cp.run_once()
        assert fpos(eng) == []
        assert cp.links()[0]["status"] == "closed"
    run(go())


def test_master_down_is_never_read_as_closed():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp)
        master_open(sim)
        await cp.run_once()
        eng.rt("m").status = "down"
        eng.rt("m").positions = []
        await cp.run_once()
        assert len(fpos(eng)) == 1 and cp.links()[0]["status"] == "open"
    run(go())


# ----- restart -----------------------------------------------------------------------------------------------
def test_restart_resumes_links_and_never_duplicates(tmp_path):
    async def go():
        sim = sims()
        db = tmp_path / "tt.db"
        eng = make_engine(sim, Store(db))
        await eng.start(poll=False)
        cp = Copier(eng)
        await enable(cp)
        t = master_open(sim)
        await cp.run_once()
        assert len(fpos(eng)) == 1
        await eng.stop()
        eng.store.close()
        # restart: a new engine and copier on the same database and the same broker accounts
        eng2 = make_engine(sim, Store(db))
        await eng2.start(poll=False)
        cp2 = Copier(eng2)
        assert cp2.config().enabled
        for _ in range(3):
            await cp2.run_once()
        assert len(fpos(eng2)) == 1 and len(orders(eng2)) == 1
        sim["m"].close_position(t, 0.5)
        await cp2.run_once()
        assert fpos(eng2)[0].volume == pytest.approx(0.05)
        sim["m"].close_position(t)
        await cp2.run_once()
        assert fpos(eng2) == []
    run(go())


def test_crash_after_link_before_result_resumes_from_the_order_row():
    async def go():
        sim = sims()
        eng, cp = await started(sim)
        await enable(cp)
        t = master_open(sim)
        await cp.run_once()
        link = cp.links()[0]
        # pretend the engine crashed after sending but before the link was updated
        cp._update(link, status="opening", follower_ticket=None)
        cp2 = Copier(eng)
        for _ in range(3):
            await cp2.run_once()
        assert len(fpos(eng)) == 1 and len(orders(eng)) == 1
        assert cp2.links()[0]["status"] == "open" and cp2.links()[0]["follower_ticket"] == fpos(eng)[0].ticket
        assert cp2.links()[0]["master_ticket"] == t
    run(go())


# ----- routes and remote policy ------------------------------------------------------------------------------
def test_routes_and_pc_only_config():
    sim = sims()
    eng = make_engine(sim)
    app = create_app(eng, TOKEN, start_engine=False)
    with TestClient(app) as c:
        run_ = c.portal.call  # noqa: F841 - the engine runs on the client's loop
        c.portal.call(eng.start, False)
        r = c.get("/copier", headers=H)
        assert r.status_code == 200 and r.json()["config"]["enabled"] is False
        body = {"enabled": True, "master": "m", "followers": [{"account_id": "f", "risk_pct": 0.5}]}
        assert c.put("/copier", json=body, headers={**H, "X-TT-Remote": "1"}).status_code == 403
        r = c.put("/copier", json=body, headers=H)
        assert r.status_code == 200, r.text
        assert c.put("/copier", json={**body, "followers": [{"account_id": "m"}]}, headers=H).status_code == 400
        assert c.get("/copier/links", headers=H).json()["links"] == []
        assert c.get("/copier/log", headers=H).json()["log"][0]["action"] == "config"
        c.portal.call(eng.stop)


def test_remote_policy_blocks_copier_and_ledger_writes():
    for method, path in (("PUT", "/copier"), ("POST", "/prop/ledger"), ("PUT", "/prop/ledger/3"),
                         ("DELETE", "/prop/ledger/3")):
        assert remote.blocked_reason(method, path, allow_trading=True), (method, path)
    for method, path in (("GET", "/copier"), ("GET", "/copier/links"), ("GET", "/prop/ledger"),
                         ("GET", "/prop/a/tracker"), ("GET", "/exposure/a"), ("GET", "/prop/presets")):
        assert remote.blocked_reason(method, path, allow_trading=False) is None, (method, path)
