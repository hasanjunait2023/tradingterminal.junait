"""Resolving an "outcome unknown" order by hand: the route, its refusals, the audit trail, the remote block."""
import asyncio

from fastapi.testclient import TestClient

from tt_engine import remote
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, Side
from tt_engine.server import create_app

TOKEN = "t" * 32
H = {"X-TT-Token": TOKEN}

def make():
    sims = {}
    t0 = now_ms()  # the simulator's clock starts now: a price stamped at import time is stale in a long suite run

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=60, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        sims[cfg.id] = sim
        return InProcessWorker(sim)

    eng = Engine(Settings(accounts=[AccountConfig(id="a", name="A", platform="sim")]), Store(":memory:"), factory)
    return eng, sims


def unknown_row(eng, cid="ord-unknown-1", type_="market", created=None):
    eng.store.execute(
        "INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,price,sl,tp,status,source,"
        "created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (cid, "a", "XAUUSD", "XAUUSD", "buy", type_, 0.1, 2650.2, 2645.0, None, "unknown", "manual",
         created if created is not None else now_ms()))


def order_req(cid="ord-next-0001"):
    return {"client_order_id": cid, "account_id": "a", "symbol": "XAUUSD", "side": "buy", "type": "market",
            "volume": 0.1, "sl": 2645.0}


def started():
    eng, sims = make()
    app = create_app(eng, TOKEN, start_engine=False)
    asyncio.run(eng.start(poll=False))
    return eng, sims, app


def test_unknown_blocks_until_resolved_not_executed():
    eng, _, app = started()
    unknown_row(eng)
    with TestClient(app) as c:
        listed = c.get("/orders/unknown?account_id=a", headers=H).json()["orders"]
        assert [o["client_order_id"] for o in listed] == ["ord-unknown-1"]
        d = c.post("/orders/preview", headers=H, json=order_req()).json()
        assert not d["allowed"] and any("unknown" in r for r in d["reasons"]), d
        r = c.post("/orders/a/ord-unknown-1/resolve", headers=H, json={"status": "not_executed", "note": "checked MT5"})
        assert r.status_code == 200, r.text
        assert r.json()["status"] == "not_executed" and r.json()["by"] == "hand" and r.json()["unknown_left"] == 0
        assert c.get("/orders/unknown", headers=H).json()["orders"] == []
        assert c.post("/orders/preview", headers=H, json=order_req()).json()["allowed"]
        # audited
        ev = eng.store.query("SELECT * FROM risk_events WHERE action LIKE 'resolved_%'")
        assert len(ev) == 1 and ev[0]["action"] == "resolved_not_executed" and "checked MT5" in ev[0]["detail"]
        row = eng.store.one("SELECT status, message FROM orders WHERE client_order_id='ord-unknown-1'")
        assert row["status"] == "not_executed" and "by hand" in row["message"]
        # a second resolve is refused: it is not unknown any more
        assert c.post("/orders/a/ord-unknown-1/resolve", headers=H, json={"status": "executed"}).status_code == 409


def test_resolve_executed_keeps_ticket_and_pending_type():
    eng, _, app = started()
    unknown_row(eng, cid="ord-unknown-2", type_="limit")
    with TestClient(app) as c:
        r = c.post("/orders/a/ord-unknown-2/resolve", headers=H, json={"status": "executed", "ticket": 4242})
        assert r.status_code == 200 and r.json()["status"] == "placed"
    row = eng.store.one("SELECT status, broker_ticket FROM orders WHERE client_order_id='ord-unknown-2'")
    assert row["status"] == "placed" and row["broker_ticket"] == 4242
    assert eng.store.one("SELECT action FROM risk_events WHERE action LIKE 'resolved_%'")["action"] == "resolved_executed"


def test_not_executed_refused_when_the_broker_shows_the_order():
    eng, sims, app = started()
    unknown_row(eng, cid="ord-unknown-3", created=now_ms() - 10_000)
    # the order did reach the broker, but the engine has not looked yet: its tag is on a position
    sims["a"].send(BrokerOrder(client_order_id="ord-unknown-3", symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                               volume=0.1, sl=2645.0, comment="ord-unknown-3"))
    with TestClient(app) as c:
        r = c.post("/orders/a/ord-unknown-3/resolve", headers=H, json={"status": "not_executed"})
        # the refresh before resolving finds the tag and resolves it as filled by itself
        assert r.status_code == 200 and r.json()["by"] == "engine" and r.json()["status"] == "filled"
    assert not eng.store.query("SELECT * FROM risk_events WHERE action LIKE 'resolved_%'")


def test_not_executed_refused_when_a_deal_carries_the_tag(monkeypatch):
    eng, sims, app = started()
    unknown_row(eng, cid="ord-unknown-4")

    async def no_reconcile(rt):  # pretend the engine's own pass did not get to it
        return None
    monkeypatch.setattr(eng, "_reconcile_unknown", no_reconcile)
    sims["a"].send(BrokerOrder(client_order_id="ord-unknown-4", symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                               volume=0.1, sl=2645.0, comment="ord-unknown-4"))
    with TestClient(app) as c:
        r = c.post("/orders/a/ord-unknown-4/resolve", headers=H, json={"status": "not_executed"})
        assert r.status_code == 409 and "executed" in r.json()["detail"]
        assert eng.store.one("SELECT status FROM orders WHERE client_order_id='ord-unknown-4'")["status"] == "unknown"
        # executed is accepted
        assert c.post("/orders/a/ord-unknown-4/resolve", headers=H, json={"status": "executed"}).json()["status"] == "filled"


def test_resolve_validation_and_auth():
    eng, _, app = started()
    unknown_row(eng)
    with TestClient(app) as c:
        assert c.post("/orders/a/ord-unknown-1/resolve", json={"status": "executed"}).status_code == 401
        assert c.post("/orders/a/ord-unknown-1/resolve", headers=H, json={"status": "maybe"}).status_code == 422
        assert c.post("/orders/a/ord-unknown-1/resolve", headers=H, json={"status": "executed", "ticket": 0}).status_code == 422
        assert c.post("/orders/zz/ord-unknown-1/resolve", headers=H, json={"status": "executed"}).status_code == 404
        assert c.post("/orders/a/no-such-order/resolve", headers=H, json={"status": "executed"}).status_code == 404
    assert eng.store.one("SELECT status FROM orders WHERE client_order_id='ord-unknown-1'")["status"] == "unknown"


def test_engine_marks_unknown_and_route_resolves_it():
    """End to end: a send that fails mid-way marks the order unknown; the route clears it."""
    eng, sims, app = started()

    def boom(order):
        raise TimeoutError("terminal did not answer")
    sims["a"].send = boom
    r = asyncio.run(eng.place(OrderRequest(client_order_id="ord-timeout-01", account_id="a", symbol="XAUUSD",
                                           side=Side.BUY, volume=0.1, sl=2645.0)))
    assert r["status"] == "unknown"
    with TestClient(app) as c:
        assert [o["client_order_id"] for o in c.get("/orders/unknown", headers=H).json()["orders"]] == ["ord-timeout-01"]
        assert c.post("/orders/a/ord-timeout-01/resolve", headers=H, json={"status": "not_executed"}).status_code == 200


def test_remote_gateway_blocks_resolve():
    for allow in (True, False):
        why = remote.blocked_reason("POST", "/orders/a/ord-unknown-1/resolve", allow_trading=allow)
        assert why and "PC" in why
    assert remote.blocked_reason("GET", "/orders/unknown", allow_trading=False) is None
    # the cancel route next to it is still governed by the trading switch only
    assert remote.blocked_reason("POST", "/orders/a/123/cancel", allow_trading=True) is None
