"""Moving a pending order's entry price (dragging its line on the chart): re-checked like a new order at the new
price, never moved into an instant fill, SL / TP kept, confirm required, PC-check items noted in STATUS.md."""
import asyncio
from types import SimpleNamespace as NS

import pytest
from fastapi.testclient import TestClient

from tt_engine import pending_move as pm
from tt_engine import remote, risk
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.mt5 import MT5Broker
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, RiskProfile, Side
from tt_engine.server import create_app

from test_exness_api import fake, made, make, mk_order  # noqa: F401 - fixtures
from test_mt5_adapter import FakeMT5

LOOSE = RiskProfile(daily_loss_pct=50, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=50)
TIGHT = RiskProfile(risk_per_trade_pct=1, max_open_risk_pct=3, daily_loss_pct=5, max_dd_pct=20)
TOKEN = "m" * 32
H = {"X-TT-Token": TOKEN}


def run(coro):
    return asyncio.run(coro)


def new_sim(cls=SimBroker):
    sim = cls(auto_walk=False, now_ms=now_ms(), history_minutes=300, seed=3)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    return sim


def engine_on(sim, risk_profile=LOOSE, store=None):
    acct = AccountConfig(id="a", name="A", platform="sim", kind="demo", risk=risk_profile)
    return Engine(Settings(accounts=[acct]), store or Store(":memory:"), lambda cfg: InProcessWorker(sim))


async def place_limit(eng, price=2648.0, sl=2643.0, tp=2658.0, volume=None, risk_pct=1.0, typ=OrderType.LIMIT,
                      side=Side.BUY, cid="mv-ord-00001"):
    kw = {"volume": volume} if volume else {"risk_pct": risk_pct}
    r = await eng.place(OrderRequest(client_order_id=cid, account_id="a", symbol="XAUUSD", side=side, type=typ,
                                     price=price, sl=sl, tp=tp, **kw))
    assert r["ok"], r
    return r["result"]["order_ticket"]


def pend(eng, t):
    return next((o for o in eng.rt("a").pendings if o.ticket == t), None)


def test_move_keeps_distances_and_ticket():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = await place_limit(eng)
        c = await pm.check(eng, "a", t, pm.MoveBody(price=2646.5))
        assert c["allowed"] and c["sl"] == pytest.approx(2641.5) and c["tp"] == pytest.approx(2656.5)
        assert c["risk_money"] == pytest.approx(c["old_risk_money"], rel=1e-6)  # same distance: same money
        r = await pm.move(eng, "a", t, pm.MoveBody(price=2646.5, confirm=True))
        assert r["ok"], r
        o = pend(eng, t)
        assert (o.price, o.sl, o.tp) == (pytest.approx(2646.5), pytest.approx(2641.5), pytest.approx(2656.5))
        rows = eng.store.query("SELECT ok, old_price, new_price FROM pending_moves")
        assert rows == [{"ok": 1, "old_price": 2648.0, "new_price": 2646.5}]
    run(go())


def test_keep_prices_leaves_sl_and_tp():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = await place_limit(eng)
        r = await pm.move(eng, "a", t, pm.MoveBody(price=2647.0, keep="prices", confirm=True))
        assert r["ok"]
        o = pend(eng, t)
        assert (o.price, o.sl, o.tp) == (pytest.approx(2647.0), pytest.approx(2643.0), pytest.approx(2658.0))
    run(go())


def test_risk_raising_move_is_refused_and_order_untouched():
    async def go():
        sim = new_sim()
        eng = engine_on(sim, TIGHT)
        await eng.start(poll=False)
        t = await place_limit(eng, risk_pct=1.0)  # sized to 1% with a 5.00 stop
        before = pend(eng, t)
        # entry further from the SL kept in place: the same lots now risk well above 1%
        c = await pm.check(eng, "a", t, pm.MoveBody(price=2649.5, keep="prices"))
        assert not c["allowed"] and any("per-trade limit" in x for x in c["reasons"])
        r = await pm.move(eng, "a", t, pm.MoveBody(price=2649.5, keep="prices", confirm=True))
        assert r["ok"] is False and "per-trade limit" in r["message"]
        assert pend(eng, t) == before
        assert eng.store.one("SELECT ok FROM pending_moves")["ok"] == 0
    run(go())


def test_marketable_moves_are_refused():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = await place_limit(eng)
        c = await pm.check(eng, "a", t, pm.MoveBody(price=2651.0))  # a buy limit above the ask fills at once
        assert not c["allowed"] and any("would fill at once" in x for x in c["reasons"])
        assert (await pm.move(eng, "a", t, pm.MoveBody(price=2650.20, confirm=True)))["ok"] is False  # at the ask
        assert pend(eng, t).price == pytest.approx(2648.0)
        s = await place_limit(eng, price=2655.0, sl=2650.5, tp=2665.0, typ=OrderType.STOP, cid="mv-ord-00002")
        c2 = await pm.check(eng, "a", s, pm.MoveBody(price=2649.0))  # a buy stop below the ask triggers at once
        assert not c2["allowed"] and any("would trigger at once" in x for x in c2["reasons"])
        assert pend(eng, s).price == pytest.approx(2655.0)
        assert eng.rt("a").positions == []
    run(go())


def test_confirm_is_required_and_same_price_refused():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = await place_limit(eng)
        r = await pm.move(eng, "a", t, pm.MoveBody(price=2646.0))
        assert r["ok"] is False and "confirm" in r["message"] and pend(eng, t).price == pytest.approx(2648.0)
        c = await pm.check(eng, "a", t, pm.MoveBody(price=2648.0))
        assert not c["allowed"] and any("same" in x for x in c["reasons"])
        assert not (await pm.check(eng, "a", 999999, pm.MoveBody(price=2646.0)))["allowed"]
    run(go())


def test_news_lock_refuses_the_move():
    async def go():
        sim = new_sim()
        prof = LOOSE.model_copy(update={"news_lock_minutes_before": 30, "news_lock_minutes_after": 30,
                                        "news_lock_currencies": "all"})
        eng = engine_on(sim, prof)
        await eng.start(poll=False)
        t = await place_limit(eng)
        eng.news = [risk.NewsEvent(time_ms=now_ms() + 60_000, title="USD CPI", currency="USD")]
        c = await pm.check(eng, "a", t, pm.MoveBody(price=2646.0))
        assert not c["allowed"] and any("news" in x.lower() for x in c["reasons"])
    run(go())


def test_open_risk_counts_the_other_orders():
    async def go():
        sim = new_sim()
        eng = engine_on(sim, LOOSE.model_copy(update={"max_open_risk_pct": 2.5, "risk_per_trade_pct": 2}))
        await eng.start(poll=False)
        a = await place_limit(eng, risk_pct=1.2, cid="mv-ord-00003")
        await place_limit(eng, price=2647.0, sl=2642.0, tp=2657.0, risk_pct=1.2, cid="mv-ord-00004")
        c = await pm.check(eng, "a", a, pm.MoveBody(price=2649.0, keep="prices"))  # stop 6.00 instead of 5.00: 1.44%
        assert not c["allowed"] and any("open risk" in x for x in c["reasons"])
    run(go())


class NoMoveSim(SimBroker):
    def supports_pending_move(self):
        return False


def test_unsupported_broker_is_reported_not_moved():
    async def go():
        sim = new_sim(NoMoveSim)
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = await place_limit(eng)
        assert await pm.supported(eng, "a") is False
        c = await pm.check(eng, "a", t, pm.MoveBody(price=2646.0))
        assert c["supported"] is False and not c["allowed"]
    run(go())


# ----- adapters ---------------------------------------------------------------------------------------------
class FakeMT5Pending(FakeMT5):
    def orders_get(self, ticket=None):
        return [NS(ticket=88, symbol="XAUUSD", type=2, volume_current=0.2, price_open=2648.0, sl=2643.0, tp=2658.0,
                   price_stoplimit=0.0, type_time=1, time_expiration=1_900_000_000, time_setup=0, comment="")]


def test_mt5_move_request_fields():
    fake = FakeMT5Pending()
    b = MT5Broker(terminal_path=r"C:\MT5\exness-1\terminal64.exe", login=123, server="Exness-MT5Real",
                  password="secret", mt5_module=fake)
    b.connect()
    assert b.supports_pending_move()
    res = b.move_pending(88, 2646.5, 2641.5, 2656.5)
    assert res.ok and res.order_ticket == 88
    req = fake.sent[-1]
    assert req["action"] == fake.TRADE_ACTION_MODIFY and req["order"] == 88 and req["symbol"] == "XAUUSD"
    assert (req["price"], req["sl"], req["tp"]) == (2646.5, 2641.5, 2656.5)
    assert req["type_time"] == 1 and req["expiration"] == 1_900_000_000  # its own time type and expiry kept
    assert "stoplimit" not in req and "volume" not in req and "type" not in req


def test_mt5_stop_limit_not_moved():
    class SL(FakeMT5):
        def orders_get(self, ticket=None):
            return [NS(ticket=89, symbol="XAUUSD", type=6, price_open=2655.0, price_stoplimit=2654.0, sl=2650.0, tp=0.0,
                       type_time=0, time_expiration=0)]
    fake = SL()
    b = MT5Broker(terminal_path=r"C:\MT5\x\terminal64.exe", login=123, server="s", password="p", mt5_module=fake)
    b.connect()
    n = len(fake.sent)
    assert not b.move_pending(89, 2656.0, 2651.0, None).ok and len(fake.sent) == n


def test_exness_api_move_patches_the_price(fake, made):  # noqa: F811
    b = make(fake, made)
    b.connect()
    r = b.send(mk_order(cid="ord-mvlim01", typ=OrderType.LIMIT, price=2640.0, sl=2635.0, tp=2650.0))
    assert r.ok and b.supports_pending_move()
    m = b.move_pending(r.order_ticket, 2638.5, 2633.5, 2648.5)
    assert m.ok, m.message
    p = {x.ticket: x for x in b.pending_orders()}[r.order_ticket]
    assert (p.price, p.sl, p.tp) == (pytest.approx(2638.5), pytest.approx(2633.5), pytest.approx(2648.5))
    assert not b.move_pending(123456, 1.0, None, None).ok


# ----- routes ---------------------------------------------------------------------------------------------
def test_routes_and_gateway():
    sim = new_sim()
    eng = engine_on(sim)
    with TestClient(create_app(eng, TOKEN)) as c:
        assert c.get("/accounts/a/caps", headers=H).json()["move_pending"] is True
        r = c.post("/orders", headers=H, json={"client_order_id": "mv-api-00001", "account_id": "a", "symbol": "XAUUSD",
                                               "side": "buy", "type": "limit", "price": 2648.0, "sl": 2643.0,
                                               "tp": 2658.0, "risk_pct": 1})
        t = r.json()["result"]["order_ticket"]
        pv = c.post(f"/orders/a/{t}/move/preview", headers=H, json={"price": 2647.0}).json()
        assert pv["allowed"] and pv["price"] == 2647.0
        assert c.post(f"/orders/a/{t}/move", headers=H, json={"price": 2647.0}).status_code == 400  # no confirm
        mv = c.post(f"/orders/a/{t}/move", headers=H, json={"price": 2647.0, "confirm": True}).json()
        assert mv["ok"], mv
        pend_now = c.get("/accounts/a/positions", headers=H).json()["pendings"][0]
        assert pend_now["price"] == 2647.0 and pend_now["ticket"] == t
    assert remote.blocked_reason("POST", "/orders/a/5/move", allow_trading=False)
    assert remote.blocked_reason("POST", "/orders/a/5/move", allow_trading=True) is None
    assert remote.blocked_reason("POST", "/orders/a/5/move/preview", allow_trading=False) is None
