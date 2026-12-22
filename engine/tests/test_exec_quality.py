"""Execution quality report (ROADMAP: "Execution quality report"): round trip p50/p95, slippage in pips
and money (negative = worse), rejects by retcode, groups by account/symbol/session/hour, sim kept apart."""
import asyncio

import pytest
from fastapi.testclient import TestClient

from tt_engine import exec_quality as xq
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, Instrument
from tt_engine.server import create_app

H = {"X-TT-Token": "tok"}
GOLD = Instrument(broker_symbol="XAUUSDm", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1.0, contract_size=100)
EUR = Instrument(broker_symbol="EURUSDm", canonical="EURUSD", digits=5, tick_size=0.00001, tick_value=1.0, contract_size=100_000)
DAY0 = 1_766_361_600_000  # 2025-12-22 00:00 UTC


def at(h, m=0):
    return DAY0 + h * 3_600_000 + m * 60_000


def order(cid, t, side="buy", symbol="XAUUSD", bsym="XAUUSDm", price=2650.20, fill=2650.20, vol=0.5, ui=40, broker=60,
          status="filled", retcode=10009, message="done", typ="market", account="exd", pos=None):
    return {"client_order_id": cid, "account_id": account, "symbol": symbol, "broker_symbol": bsym, "side": side,
            "type": typ, "volume": vol, "price": price, "status": status, "source": "manual", "retcode": retcode,
            "message": message, "fill_price": fill, "position_ticket": pos,
            "t_ui": None if ui is None else t - ui, "t_engine": t, "t_broker_ack": None if broker is None else t + broker,
            "created_ms": t}


def insts(a, s):
    return {"XAUUSDm": GOLD, "EURUSDm": EUR}.get(s)


def test_sessions_cover_every_hour_once():
    names = [xq.session_of(at(h)) for h in range(24)]
    assert names[:7] == ["Asia"] * 7 and names[7:12] == ["London"] * 5 and names[12:21] == ["New York"] * 9
    assert names[21:] == ["Asia"] * 3


def test_slippage_sign_pips_and_money():
    worse = xq.slippage("buy", 2650.20, 2650.50, 0.5, GOLD)
    assert worse["pips"] == pytest.approx(-3.0) and worse["money"] == pytest.approx(-15.0)
    better = xq.slippage("sell", 1.10000, 1.10003, 1.0, EUR)
    assert better["pips"] == pytest.approx(0.3) and better["money"] == pytest.approx(3.0)
    assert xq.slippage("sell", 2650.0, 2649.9, 1.0, GOLD)["pips"] == pytest.approx(-1.0)  # sold lower: worse
    no_inst = xq.slippage("buy", 100.0, 100.5, 1.0)
    assert no_inst["price"] == pytest.approx(-0.5) and no_inst["pips"] is None and no_inst["money"] is None
    assert xq.slippage("buy", None, 1.0, 1.0, GOLD) is None


def test_round_trip_legs_and_bad_clocks():
    assert xq.legs(order("a", at(9), ui=40, broker=60)) == {"ui_engine": 40, "engine_broker": 60, "total": 100}
    no_ui = xq.legs(order("b", at(9), ui=None, broker=80))
    assert no_ui == {"ui_engine": None, "engine_broker": 80, "total": 80}
    skew = xq.legs(order("c", at(9), ui=-5000, broker=60))  # a phone whose clock runs ahead
    assert skew["ui_engine"] is None and skew["total"] is None and skew["engine_broker"] == 60
    assert xq.legs(order("d", at(9), broker=None))["total"] is None


def test_percentiles_nearest_rank():
    xs = list(range(1, 101))
    assert xq.pct(xs, 0.5) == 50 and xq.pct(xs, 0.95) == 95 and xq.pct([7], 0.95) == 7 and xq.pct([], 0.5) is None


def test_report_groups_rejects_and_keeps_sim_apart():
    rows = [
        order("g1", at(8), fill=2650.50, broker=50),                      # London, 3 pips worse, $-15
        order("g2", at(8, 30), fill=2650.10, broker=150),                 # London, 1 pip better, $+5
        order("g3", at(14), side="sell", price=2651.0, fill=2650.8, broker=250),  # New York, 2 pips worse, $-10
        order("e1", at(3), symbol="EURUSD", bsym="EURUSDm", side="sell", price=1.1, fill=1.10003, vol=1.0, broker=90),  # Asia
        order("r1", at(14, 5), fill=None, status="rejected", retcode=10004, message="Requote"),
        order("r2", at(14, 6), fill=None, status="rejected", retcode=10004, message="Requote"),
        order("r3", at(15), fill=None, status="rejected", retcode=10019, message="No money"),
        order("s1", at(9), account="paper", fill=2651.20, broker=1),      # simulator: 10 pips worse, must not count
    ]
    out = xq.report(rows, lambda a: a == "paper", insts, tz_min=360)
    real, sim = out["real"], out["sim"]
    assert real["count"] == 7 and real["filled"] == 4 and real["rejected"] == 3 and sim["count"] == 1
    assert real["slip_n"] == 4 and real["slip_worst_pips"] == pytest.approx(-3.0)
    assert real["slip_money"] == pytest.approx(-15 + 5 - 10 + 3)
    assert real["slip_worse_n"] == 2 and real["slip_better_n"] == 2
    assert sim["slip_worst_pips"] == pytest.approx(-10.0) and sim["slip_money"] == pytest.approx(-50.0)
    sess = {g["key"]: g for g in real["by_session"]}
    assert [g["key"] for g in real["by_session"]] == ["Asia", "London", "New York"]
    assert sess["London"]["count"] == 2 and sess["London"]["slip_avg_pips"] == pytest.approx(-1.0)
    assert sess["New York"]["rejected"] == 3
    sym = {g["key"]: g for g in real["by_symbol"]}
    assert sym["XAUUSD"]["count"] == 6 and sym["EURUSD"]["slip_avg_pips"] == pytest.approx(0.3)
    assert real["rejects"][0] == {"retcode": 10004, "reason": "Requote", "count": 2, "last_ms": at(14, 6), "symbols": ["XAUUSD"]}
    assert real["rejects"][1]["retcode"] == 10019
    hours = {g["key"]: g["count"] for g in real["by_hour"]}  # Dhaka time (UTC+6)
    assert hours[14] == 2 and hours[20] == 3 and hours[9] == 1 and hours[21] == 1
    # round trip over the seven real orders (all with a UI time of 40 ms before the engine)
    assert real["rt_n"] == 7 and real["broker_p50"] == 60 and real["rt_p95"] == 290
    assert real["recent"][0]["client_order_id"] == "r3"
    assert out["sessions"].startswith("Asia 21:00-07:00")


def test_pending_fill_comes_from_its_deal():
    o = order("p1", at(10), typ="buy_limit", price=2640.0, fill=None, status="placed", retcode=10008, pos=77)
    e = xq.enrich(o, GOLD, (2639.95, 0.5))
    assert e["fill"] == 2639.95 and e["slip"]["pips"] == pytest.approx(0.5)


def _engine(tmp_path):
    def factory(cfg):
        sim = SimBroker(seed=3, auto_walk=False)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        return InProcessWorker(sim)

    s = Settings(accounts=[AccountConfig(id="paper", name="Paper", platform="sim")])
    return Engine(s, Store(tmp_path / "terminal.db"), factory)


def test_route_with_simulator_orders_and_set_timings(tmp_path):
    eng = _engine(tmp_path)
    app = create_app(eng, "tok", start_engine=False)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        for i in range(3):
            r = c.post("/orders", headers=H, json={"client_order_id": f"ord-xq-{i:04d}", "account_id": "paper", "symbol": "XAUUSD",
                                                   "side": "buy", "risk_pct": 0.5, "sl": 2640.0, "t_ui_ms": 1})
            assert r.status_code == 200 and r.json()["ok"], r.text
        # set slippage and timings the way a real broker would have reported them
        rows = eng.store.query("SELECT client_order_id, t_engine FROM orders ORDER BY id")
        for i, row in enumerate(rows):
            eng.store.execute("UPDATE orders SET fill_price=?, t_ui=?, t_broker_ack=? WHERE client_order_id=?",
                              (2650.20 + 0.1 * i, row["t_engine"] - 30, row["t_engine"] + 100 * (i + 1), row["client_order_id"]))
        res = c.get("/journal/exec-quality?account=paper&since=0", headers=H)
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["real"]["count"] == 0  # a simulator account never counts as real
        sim = body["sim"]
        assert sim["count"] == 3 and sim["slip_n"] == 3
        assert sim["slip_worst_pips"] == pytest.approx(-2.0)  # 0.2 worse on gold = 2 pips
        assert sim["broker_p50"] == 200 and sim["rt_p95"] == 330 and sim["ui_p50"] == 30
        assert c.get("/journal/exec-quality", headers=H).status_code == 200
        assert c.get("/journal/exec-quality").status_code == 401
        assert c.get("/journal/exec-quality?tz_min=5000", headers=H).status_code == 422
    asyncio.run(eng.stop())
