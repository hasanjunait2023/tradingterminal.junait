"""F3: full click-to-ack latency instrumentation (tt_engine/latency.py).

Stamps: t_click (UI) -> t_engine (place() entry) -> t_preview (preview context
ready) -> t_risk (risk decision done) -> t_send (broker call starts) ->
t_ack (broker result back in the engine) -> t_refresh (post-send refresh done).
"""
import asyncio
import sqlite3
import time

from tt_engine import latency
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, Side


def stamps(**over):
    base = {"t_click_ms": 1_000, "t_engine_ms": 1_010, "t_preview_ms": 1_040, "t_risk_ms": 1_045,
            "t_send_ms": 1_050, "t_ack_ms": 1_170, "t_refresh_ms": 1_200}
    base.update(over)
    return base


def test_segments_sum_to_click_to_refresh():
    seg = latency.segments(stamps())
    assert seg["ui_to_engine_ms"] == 10
    assert seg["engine_to_preview_ms"] == 30
    assert seg["preview_to_risk_ms"] == 5
    assert seg["risk_to_send_ms"] == 5
    assert seg["send_to_ack_ms"] == 120
    assert seg["ack_to_refresh_ms"] == 30
    assert seg["click_to_ack_ms"] == 170
    assert seg["click_to_refresh_ms"] == 200
    parts = [seg[k] for k in ("ui_to_engine_ms", "engine_to_preview_ms", "preview_to_risk_ms",
                              "risk_to_send_ms", "send_to_ack_ms", "ack_to_refresh_ms")]
    assert sum(parts) == seg["click_to_refresh_ms"]


def test_segments_missing_or_skewed_stamps_are_none_not_negative():
    seg = latency.segments(stamps(t_click_ms=None))
    assert seg["ui_to_engine_ms"] is None and seg["click_to_ack_ms"] is None
    assert seg["send_to_ack_ms"] == 120  # engine-side segments still known
    # UI clock ahead of the engine (remote/phone) or a stale click stamp: never a negative/absurd figure
    assert latency.segments(stamps(t_click_ms=2_000))["click_to_ack_ms"] is None
    assert latency.segments(stamps(t_click_ms=1_000 - 120_000))["click_to_ack_ms"] is None
    assert latency.segments({})["click_to_ack_ms"] is None


def test_percentile_p50_p95_p99_nearest_rank():
    xs = list(range(1, 101))  # 1..100
    assert latency.percentile(xs, 0.50) == 50
    assert latency.percentile(xs, 0.95) == 95
    assert latency.percentile(xs, 0.99) == 99
    assert latency.percentile([7], 0.99) == 7
    assert latency.percentile([], 0.50) is None


def test_tracker_summary_and_cap():
    tr = latency.LatencyTracker(cap=3)
    for i in range(5):
        tr.record(stamps(t_ack_ms=1_170 + i * 10, t_refresh_ms=1_200 + i * 10), status="filled")
    s = tr.summary()
    assert s["n"] == 3  # bounded ring, oldest dropped
    assert s["click_to_ack_ms"]["p50"] == 200  # samples 190,200,210 after cap
    assert s["click_to_ack_ms"]["p99"] == 210
    assert s["segments_ms"]["send_to_ack_ms"]["p95"] == 160
    assert s["last"]["status"] == "filled"
    assert s["last"]["segments"]["click_to_ack_ms"] == 210
    assert latency.LatencyTracker().summary() == {"n": 0, "click_to_ack_ms": {"p50": None, "p95": None, "p99": None},
                                                  "segments_ms": {}, "last": None}


def make_engine(store=None):
    t0 = int(time.time() * 1000)

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=600, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        return InProcessWorker(sim)

    s = Settings(accounts=[AccountConfig(id="a0", name="A0", platform="sim")], groups={})
    return Engine(s, store or Store(":memory:"), factory)


def order(cid="lat-00000001", **kw):
    base = dict(client_order_id=cid, account_id="a0", symbol="XAUUSD", side=Side.BUY,
                risk_pct=1.0, sl=2645.20, tp=2660.20, t_ui_ms=now_ms())
    base.update(kw)
    return OrderRequest(**base)


def test_place_persists_stamps_and_exposes_summary():
    async def go():
        eng = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order())
        assert r["ok"], r
        lat = r["latency"]
        st, seg = lat["stamps"], lat["segments"]
        keys = ["t_click_ms", "t_engine_ms", "t_preview_ms", "t_risk_ms", "t_send_ms", "t_ack_ms", "t_refresh_ms"]
        assert all(st[k] is not None for k in keys)
        assert [st[k] for k in keys] == sorted(st[k] for k in keys)
        assert seg["click_to_ack_ms"] == st["t_ack_ms"] - st["t_click_ms"]
        row = eng.store.one("SELECT * FROM orders WHERE client_order_id='lat-00000001'")
        assert row["t_ui"] == st["t_click_ms"] and row["t_engine"] == st["t_engine_ms"]
        assert row["t_preview"] == st["t_preview_ms"] and row["t_risk"] == st["t_risk_ms"]
        assert row["t_send"] == st["t_send_ms"] and row["t_broker_ack"] == st["t_ack_ms"]
        assert row["t_refresh"] == st["t_refresh_ms"]
        view = eng.account_view(eng.rt("a0"))
        assert view["latency"]["n"] == 1
        assert view["latency"]["click_to_ack_ms"]["p50"] == seg["click_to_ack_ms"]
        assert view["click_to_ack_ms_p95"] == seg["click_to_ack_ms"]
        assert view["click_to_ack_ms_p99"] == seg["click_to_ack_ms"]
        assert view["latency_ms_p50"] is not None  # legacy broker-send figure kept
    asyncio.run(go())


def test_blocked_order_reports_partial_latency_and_is_not_counted():
    async def go():
        eng = make_engine()
        await eng.start(poll=False)
        r = await eng.place(order(cid="lat-blocked1", sl=None, risk_pct=None, volume=0.1))
        assert not r["ok"]
        assert r["latency"]["stamps"]["t_risk_ms"] is not None
        assert r["latency"]["stamps"]["t_ack_ms"] is None
        assert eng.account_view(eng.rt("a0"))["latency"]["n"] == 0
        assert eng.store.query("SELECT * FROM orders") == []  # blocked orders are not persisted as orders
    asyncio.run(go())


def test_tracker_seeded_from_persisted_orders_on_start(tmp_path):
    path = str(tmp_path / "terminal.db")
    store = Store(path)
    st = stamps()
    # an order from a previous engine run, stamps already persisted
    store.execute(
        "INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,status,source,"
        "t_ui,t_engine,t_preview,t_risk,t_send,t_broker_ack,t_refresh,created_ms) "
        "VALUES('lat-old-0001','a0','XAUUSD','XAUUSD','buy','market',0.1,'filled','manual',?,?,?,?,?,?,?,?)",
        (st["t_click_ms"], st["t_engine_ms"], st["t_preview_ms"], st["t_risk_ms"], st["t_send_ms"],
         st["t_ack_ms"], st["t_refresh_ms"], st["t_click_ms"]))
    store.close()

    async def go():
        eng = make_engine(Store(path))
        await eng.start(poll=False)
        view = eng.account_view(eng.rt("a0"))
        assert view["latency"]["n"] == 1
        assert view["latency"]["click_to_ack_ms"]["p50"] == 170
    asyncio.run(go())


def test_old_database_gains_latency_columns(tmp_path):
    path = str(tmp_path / "old.db")
    conn = sqlite3.connect(path)
    # the pre-F3 orders table, exactly as an older engine created it
    conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, client_order_id TEXT NOT NULL UNIQUE, "
                 "account_id TEXT NOT NULL, symbol TEXT NOT NULL, broker_symbol TEXT NOT NULL, "
                 "side TEXT NOT NULL CHECK (side IN ('buy','sell')), type TEXT NOT NULL, "
                 "volume REAL NOT NULL CHECK (volume > 0), price REAL, sl REAL, tp REAL, "
                 "status TEXT NOT NULL, source TEXT NOT NULL, proposal_id TEXT, group_id TEXT, "
                 "risk_money REAL, risk_pct REAL, broker_ticket INTEGER, position_ticket INTEGER, "
                 "retcode INTEGER, message TEXT, fill_price REAL, "
                 "t_ui INTEGER, t_engine INTEGER, t_broker_ack INTEGER, created_ms INTEGER NOT NULL)")
    conn.commit()
    conn.close()
    store = Store(path)
    cols = {r["name"] for r in store.query("PRAGMA table_info(orders)")}
    assert {"t_preview", "t_risk", "t_send", "t_refresh"} <= cols


def test_latency_api_route():
    from fastapi.testclient import TestClient

    from tt_engine.server import create_app

    async def go():
        eng = make_engine()
        await eng.start(poll=False)
        await eng.place(order(cid="lat-api-0001"))
        return eng

    eng = asyncio.run(go())
    app = create_app(eng, "tok", start_engine=False)
    with TestClient(app) as c:
        r = c.get("/accounts/a0/latency", headers={"x-tt-token": "tok"})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["account_id"] == "a0" and body["n"] == 1
        assert body["click_to_ack_ms"]["p50"] is not None
        assert body["last"]["segments"]["send_to_ack_ms"] is not None
        assert c.get("/accounts/nope/latency", headers={"x-tt-token": "tok"}).status_code == 404
        assert c.get("/accounts/a0/latency").status_code == 401
