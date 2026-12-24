"""Trade signals (HVN + absorption): validation, dedupe, expiry gate, relay, routes.

The load-bearing behaviours: an expired signal can never be prepared (410, server-side),
prepare invents no volume/SL/TP and places nothing, unknown sources and secret-carrying
meta are rejected, and relay polling stays off until Boss enables it with a URL.
"""
import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from tt_engine.config import Settings, TradeSignalsConfig
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.remote import blocked_reason
from tt_engine.server import create_app
from tt_engine.trade_signals import SignalExpired, TradeSignalService, normalize

T0 = 1_700_000_000_000


def hvn(**over):
    p = {"external_id": "hvn-1", "source": "hvn_absorption", "symbol": "XAUUSD", "side": "buy",
         "price": 2650.5, "hvn": {"lo": 2648.0, "hi": 2652.0, "poc": 2650.0},
         "absorption": {"time_ms": T0 - 60_000, "strength": 3.4},
         "created_ms": T0, "ttl_seconds": 900, "score": 78}
    p.update(over)
    return p


def svc(settings=None, events=None, clock=None):
    box = clock if clock is not None else [T0]
    return TradeSignalService(Store(":memory:"), settings or Settings(),
                              (events.append if events is not None else lambda e: None),
                              now_fn=lambda: box[0]), box


def test_normalize_hvn_aliases_and_defaults():
    rec = normalize({"source": "hvn_absorption", "symbol": "Gold", "side": "long", "price": "2650.5",
                     "hvn_lo": 2648, "hvn_hi": 2652, "hvn_poc": 2650,
                     "absorption_ts": (T0 - 60_000) // 1000, "absorption_strength": 3.4,
                     "created_at": "2023-11-14T22:13:20Z"}, received_ms=T0)
    assert rec["chart_symbol"] == "XAUUSD" and rec["side"] == "buy" and rec["price"] == 2650.5
    assert rec["hvn"] == {"lo": 2648.0, "hi": 2652.0, "poc": 2650.0}
    assert rec["absorption"]["strength"] == 3.4
    assert rec["expires_ms"] - rec["created_ms"] == 900_000  # source default TTL


@pytest.mark.parametrize("bad,why", [
    ({"source": "nope"}, "unknown signal source"),
    ({"side": "flat"}, "side must be buy or sell"),
    ({"price": 0}, "price must be > 0"),
    ({"hvn": {"lo": 2652.0, "hi": 2648.0, "poc": 2650.0}}, "hvn.lo must be below"),
    ({"hvn": {"lo": 2648.0, "hi": 2652.0, "poc": 2660.0}}, "poc must lie inside"),
    ({"hvn": None}, "requires an hvn zone"),
    ({"absorption": {"strength": 3.0}}, "both time and strength"),
    ({"absorption": None}, "requires an absorption"),
    ({"absorption": {"time_ms": T0 + 3_600_000, "strength": 3.0}}, "after the signal was created"),
    ({"created_ms": T0 + 3_600_000}, "in the future"),
    ({"ttl_seconds": 7200}, "maximum life"),
    ({"expires_ms": T0 - 1}, "expiry must be after"),
    ({"score": 101}, "between 0 and 100"),
    ({"meta": {"relay_token": "x"}}, "must not carry secrets"),
])
def test_normalize_rejects(bad, why):
    with pytest.raises(ValueError, match=why):
        normalize(hvn(**bad), received_ms=T0)


def test_ingest_dedupe_list_filters_and_event():
    events = []
    s, _ = svc(events=events)
    rec, created = s.ingest(hvn())
    assert created and rec["status"] == "active" and rec["chart_symbol"] == "XAUUSD"
    again, created2 = s.ingest(hvn())
    assert not created2 and again["id"] == rec["id"] and len(events) == 1
    assert events[0]["type"] == "trade_signal"  # list refresh only, never an alert
    s.ingest({"source": "manual", "symbol": "EUR/USD", "side": "sell", "price": 1.085,
              "created_ms": T0, "ttl_seconds": 3600})
    assert [r["chart_symbol"] for r in s.list()] == ["EURUSD", "XAUUSD"]
    assert [r["source"] for r in s.list(source="hvn_absorption")] == ["hvn_absorption"]
    assert len(s.list(symbol="gold")) == 1
    assert s.counts() == {"active": 2, "expired": 0}
    with pytest.raises(ValueError, match="status must be"):
        s.list(status="pending")


def test_batch_is_all_or_nothing():
    s, _ = svc()
    with pytest.raises(ValueError):
        s.ingest_many([hvn(), hvn(external_id="hvn-2", side="flat")])
    assert s.counts() == {"active": 0, "expired": 0}
    out = s.ingest_many([hvn(), hvn(external_id="hvn-2", symbol="BTCUSD", price=97000.0,
                                    hvn={"lo": 96500.0, "hi": 97500.0, "poc": 97000.0})])
    assert [c for _, c in out] == [True, True]


def test_expiry_is_derived_and_prepare_refuses_expired():
    s, clock = svc()
    rec, _ = s.ingest(hvn())
    prep = s.prepare(rec["id"])
    assert prep["prefill"] == {"signal_id": rec["id"], "source": "hvn_absorption",
                               "symbol": "XAUUSD", "side": "buy", "price": 2650.5,
                               "expires_ms": T0 + 900_000, "note": "HVN + absorption signal"}
    assert not {"volume", "sl", "tp", "lot"} & set(prep["prefill"])  # nothing invented
    clock[0] = T0 + 900_000  # exactly at expiry: dead
    assert s.get(rec["id"])["status"] == "expired"
    assert s.list() == [] and len(s.list(status="expired")) == 1
    with pytest.raises(SignalExpired):
        s.prepare(rec["id"])
    with pytest.raises(KeyError):
        s.prepare(9999)


def test_already_expired_ingest_is_stored_dead_never_active():
    s, _ = svc()
    rec, created = s.ingest(hvn(created_ms=T0 - 3_600_000, ttl_seconds=900,
                                absorption={"time_ms": T0 - 3_660_000, "strength": 4.0}))
    assert created and rec["status"] == "expired"
    with pytest.raises(SignalExpired):
        s.prepare(rec["id"])


def test_relay_poll_off_by_default_then_read_only_get():
    async def go():
        calls = []

        def handler(request):
            calls.append((request.method, str(request.url),
                          request.headers.get("x-trade-signals-token")))
            if "since=hvn-1" in str(request.url):
                return httpx.Response(200, json={"changed": False, "signals": []})
            p = hvn()
            p.pop("source")  # relay feed defaults to hvn_absorption
            return httpx.Response(200, json={"changed": True, "signals": [p]})

        s, _ = svc()  # default config: disabled, no URL
        s.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        assert await s.poll_once() == 0 and calls == []
        s.settings.trade_signals = TradeSignalsConfig(
            enabled=True, relay_url="https://relay.example/trade-signals-relay")
        assert await s.poll_once() == 1
        assert await s.poll_once() == 0  # since cursor -> changed false
        assert [c[0] for c in calls] == ["GET", "GET"]  # read-only: never posts to the relay
        assert calls[0][1].endswith("/trade-signals-relay/latest")
        assert "since=hvn-1" in calls[1][1]
        assert s.list()[0]["source"] == "hvn_absorption"
        await s.http.aclose()

    asyncio.run(go())


def test_relay_bad_payload_is_plain_status_not_a_crash():
    async def go():
        def handler(request):
            return httpx.Response(200, json={"changed": True, "signals": [{"symbol": "XAUUSD"}]})

        s, _ = svc(Settings(trade_signals=TradeSignalsConfig(
            enabled=True, relay_url="https://relay.example/relay")))
        s.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        assert await s.poll_once() == 0
        assert "rejected" in s.last_error and "http" not in s.last_error
        await s.http.aclose()

    asyncio.run(go())


def test_routes_ingest_prepare_expiry_settings_and_auth():
    eng = Engine(Settings(accounts=[]), Store(":memory:"))
    # pin the service clock so the fixture times are "now"
    eng.trade_signals.now_fn = lambda: T0
    client = TestClient(create_app(eng, "tok", start_engine=False))
    h = {"X-TT-Token": "tok"}
    assert client.get("/trade-signals", headers=h).json()["signals"] == []
    r = client.post("/trade-signals/ingest", headers=h, json=hvn())
    assert r.status_code == 200 and r.json()["created"] == 1
    sid = r.json()["signals"][0]["id"]
    assert client.post("/trade-signals/ingest", headers=h, json=hvn()).json()["created"] == 0
    assert client.get("/trade-signals", headers=h).json()["counts"]["active"] == 1
    prep = client.post(f"/trade-signals/{sid}/prepare", headers=h)
    assert prep.status_code == 200 and prep.json()["prefill"]["symbol"] == "XAUUSD"
    eng.trade_signals.now_fn = lambda: T0 + 901_000
    dead = client.post(f"/trade-signals/{sid}/prepare", headers=h)
    assert dead.status_code == 410 and dead.json()["detail"]["error"] == "signal expired"
    assert client.get("/trade-signals", headers=h).json()["signals"] == []
    assert client.post("/trade-signals/9999/prepare", headers=h).status_code == 404
    assert client.post("/trade-signals/ingest", headers=h,
                       json=hvn(external_id="x", source="nope")).status_code == 400
    assert client.get("/trade-signals").status_code == 401
    alias = client.get("/signals", headers=h).json()  # desktop Signals workspace route
    assert alias["signals"][0]["ts_ms"] == T0 and alias["signals"][0]["expires_at_ms"] == T0 + 900_000
    assert alias["signals"][0]["hvn"]["low"] == 2648.0 and alias["signals"][0]["status"] == "expired"
    st = client.get("/trade-signals/status", headers=h).json()
    assert st["enabled"] is False and st["relay_configured"] is False
    assert {s["id"] for s in st["sources"]} == {"hvn_absorption", "manual", "external"}
    bad = client.put("/settings/trade-signals", headers=h,
                     json={"enabled": True, "relay_url": "not a url", "poll_seconds": 5,
                           "token_ref": "trade-signals:relay"})
    assert bad.status_code == 400
    bad_ref = client.put("/settings/trade-signals", headers=h,
                         json={"enabled": False, "relay_url": "", "poll_seconds": 5,
                               "token_ref": "signals:relay"})
    assert bad_ref.status_code == 400


def test_remote_policy_ingest_pc_only_prepare_follows_trading_switch():
    assert blocked_reason("POST", "/trade-signals/ingest", True)
    assert blocked_reason("POST", "/trade-signals/7/prepare", False)
    assert blocked_reason("POST", "/trade-signals/7/prepare", True) is None
    assert blocked_reason("GET", "/trade-signals", False) is None
    assert blocked_reason("PUT", "/settings/trade-signals", True)
