import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from tt_engine.config import Settings, SignalsConfig
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.server import create_app
from tt_engine.signals import SignalService, normalize, parse_text

TEXT = """🎯 NEW YORK SCALP · 19:33

🟢 GO
• এখন কিছু নেই — অপেক্ষা করো

🟡 WAIT
• Silver SELL 77 → OR break
• NZD/USD BUY 76 → 4H/1H/15m align

🔴 SKIP
• EUR/JPY 21 · GBP/JPY 38 · USD/JPY 43"""


def svc(settings=None, events=None):
    return SignalService(Store(":memory:"), settings or Settings(),
                         (events.append if events is not None else lambda e: None))


def test_parse_telegram_text():
    p = parse_text(TEXT)
    assert p["session"] == "NEW YORK SCALP" and p["clock"] == "19:33"
    assert p["go"][0]["note"].startswith("এখন")
    assert p["wait"][0] == {"symbol": "Silver", "chart_symbol": "XAGUSD", "side": "sell",
                            "score": 77, "note": "OR break", "raw": "Silver SELL 77 → OR break"}
    assert p["wait"][1]["chart_symbol"] == "NZDUSD" and p["wait"][1]["score"] == 76
    assert [i["chart_symbol"] for i in p["skip"]] == ["EURJPY", "GBPJPY", "USDJPY"]
    assert [i["score"] for i in p["skip"]] == [21, 38, 43]


def test_ingest_dedupe_history_and_event():
    events = []
    s = svc(events=events)
    rec, created = s.ingest({"text": TEXT, "ts": 1_700_000_000_000})
    assert created and rec["session"] == "NEW YORK SCALP" and len(rec["wait"]) == 2
    again, created2 = s.ingest({"text": TEXT, "ts": 1_700_000_000_000})
    assert not created2 and again["id"] == rec["id"]
    assert len(events) == 1 and events[0]["type"] == "signal"
    s.ingest({"id": "exec-2", "session": "LONDON SCALP", "ts": 1_700_000_600_000,
              "go": [{"symbol": "XAUUSD", "side": "buy", "score": 82, "note": "OR break"}]})
    assert s.latest()["session"] == "LONDON SCALP"
    assert [h["session"] for h in s.history()] == ["LONDON SCALP", "NEW YORK SCALP"]


def test_normalize_rejects_empty_and_unwraps_envelope():
    with pytest.raises(ValueError):
        normalize({})
    rec = normalize({"signal": {"session": "X", "skip": ["EURUSD"]}})
    assert rec["skip"][0]["chart_symbol"] == "EURUSD"


def test_relay_poll_and_run_now_with_mock_http():
    async def go():
        calls = []

        def handler(request):
            calls.append((request.method, str(request.url)))
            if request.method == "GET":
                return httpx.Response(200, json=[{"id": "r1", "session": "NY", "ts": 1_700_000_000_000,
                                                  "wait": [{"symbol": "Silver", "side": "sell", "score": 77}]}])
            return httpx.Response(200, json={"ok": True})

        settings = Settings(signals=SignalsConfig(relay_url="https://relay.example/latest",
                                                  run_url="https://n8n.example/webhook/hi"))
        s = svc(settings)
        s.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        assert await s.poll_once() == 1
        assert await s.poll_once() == 0  # dedupe
        out = await s.run_now()
        assert out["ok"] and out["signal"] is None  # result returns via relay
        assert [c[0] for c in calls] == ["GET", "GET", "POST"]
        await s.http.aclose()

    asyncio.run(go())


def test_run_now_honest_error_when_unset():
    with pytest.raises(ValueError, match="not set"):
        asyncio.run(svc().run_now())


def test_routes_ingest_latest_history_run_unset():
    eng = Engine(Settings(accounts=[]), Store(":memory:"))
    client = TestClient(create_app(eng, "tok", start_engine=False))
    h = {"X-TT-Token": "tok"}
    assert client.get("/signals/latest", headers=h).json() == {"signal": None}
    r = client.post("/signals/ingest", headers=h, json={"text": TEXT, "ts": 1_700_000_000_000})
    assert r.status_code == 200 and r.json()["created"] is True
    assert client.post("/signals/ingest", headers=h, json={"text": TEXT, "ts": 1_700_000_000_000}).json()["created"] is False
    assert client.get("/signals/latest", headers=h).json()["signal"]["session"] == "NEW YORK SCALP"
    assert len(client.get("/signals/history", headers=h).json()["signals"]) == 1
    assert client.post("/signals/run", headers=h).status_code == 400
    assert client.get("/signals/latest").status_code == 401


TEXT_EMOJI = """🎯 NEW YORK SCALP · 19:33

🟢 GO
• এখন কিছু নেই — অপেক্ষা করো

🟡 WAIT
• Silver 📉 SELL 77 → OR break
• NZD/USD 📈 BUY 76 → 4H/1H/15m align

🔴 SKIP
• EUR/JPY 21 · GBP/JPY 38 · USD/JPY 43"""


def test_parse_emoji_between_symbol_and_side():
    p = parse_text(TEXT_EMOJI)
    assert p["wait"][0]["chart_symbol"] == "XAGUSD" and p["wait"][0]["side"] == "sell"
    assert p["wait"][0]["score"] == 77 and p["wait"][0]["note"] == "OR break"
    assert p["wait"][1]["chart_symbol"] == "NZDUSD" and p["wait"][1]["side"] == "buy"
    assert p["wait"][1]["score"] == 76


def test_text_only_no_ts_dedupes_across_polls():
    events = []
    s = svc(events=events)
    _, c1 = s.ingest({"text": TEXT_EMOJI})
    _, c2 = s.ingest({"text": TEXT_EMOJI})  # same payload re-polled seconds later
    assert c1 and not c2 and len(events) == 1
    assert len(s.history()) == 1


def test_live_relay_shape_and_symbol_mapping():
    async def go():
        calls = []
        result = {"id": "2026-12-22T14:25:04.787Z", "ts": "2026-12-22T14:25:04.787Z",
                  "session": "New York",
                  "go": [{"symbol": "WTI Oil", "side": "BUY", "score": 85}],
                  "wait": [{"symbol": "USD/CAD", "side": "SELL", "score": 78, "note": "4H/1H/15m align"},
                           {"symbol": "Silver", "side": "SELL", "score": 74, "note": "OR break"}],
                  "skip": [{"symbol": "EUR/JPY", "side": None, "score": 26}],
                  "text": "🎯 NEW YORK SCALP · 20:25"}
        def handler(request):
            calls.append((request.method, str(request.url), request.headers.get("x-seating-token")))
            if request.method == "GET":
                if "since=2026" in str(request.url):
                    return httpx.Response(200, json={"changed": False, "result": None})
                return httpx.Response(200, json={"changed": True, "result": result})
            return httpx.Response(202, json={"ok": True})
        settings = Settings(signals=SignalsConfig(relay_url="https://n8n.ecomex.cloud/seating-relay"))
        s = svc(settings)
        s.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        assert await s.poll_once() == 1
        assert await s.poll_once() == 0  # since=<id> -> changed false
        latest = s.latest()
        assert latest["go"][0]["chart_symbol"] == "USOIL"
        assert latest["wait"][0]["chart_symbol"] == "USDCAD"
        assert latest["wait"][1]["chart_symbol"] == "XAGUSD"
        assert latest["skip"][0]["chart_symbol"] == "EURJPY" and latest["skip"][0]["side"] == ""
        out = await s.run_now()  # derives {base}/hi
        assert out["ok"]
        assert calls[0][1] == "https://n8n.ecomex.cloud/seating-relay/latest"
        assert "since=2026-12-22T14%3A25%3A04.787Z" in calls[1][1] or "since=2026" in calls[1][1]
        assert calls[-1][0] == "POST" and calls[-1][1].endswith("/seating-relay/hi")
        await s.http.aclose()
    asyncio.run(go())


def test_run_failure_is_plain_502_and_bad_url_rejected():
    """QA 2026-12-22: 'hi' 502 toast showed the raw relay URL; a bad relay URL saved fine
    then crashed run with an uncaught InvalidURL 500. Both must be plain now."""
    from tt_engine.brokers.sim import SimBroker
    from tt_engine.brokers.worker import InProcessWorker
    from tt_engine.models import AccountConfig
    eng = Engine(Settings(accounts=[AccountConfig(id="a0", name="Paper", platform="sim")]),
                 Store(":memory:"), lambda cfg: InProcessWorker(SimBroker(auto_walk=False)))
    app = create_app(eng, "t" * 40, start_engine=False)
    H = {"X-TT-Token": "t" * 40}
    with TestClient(app, raise_server_exceptions=False) as c:
        r = c.put("/settings/signals", headers=H,
                  json={"relay_url": "not a url", "run_url": "", "poll_seconds": 5, "token_ref": "signals:relay"})
        assert r.status_code == 400 and "http" in r.json()["detail"]
        r = c.put("/settings/signals", headers=H,
                  json={"relay_url": "http://127.0.0.1:9/seating-relay", "run_url": "",
                        "poll_seconds": 5, "token_ref": "signals:relay"})
        assert r.status_code == 200, r.text
        r = c.post("/signals/run", headers=H, json={})
        assert r.status_code == 502, r.text
        detail = r.json()["detail"]
        assert detail.startswith("Signal run failed") and "127.0.0.1" not in detail and "http" not in detail
