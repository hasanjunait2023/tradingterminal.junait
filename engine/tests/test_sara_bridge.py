import asyncio
import importlib.util
import json
import pathlib
import threading
import urllib.request

import httpx
import pytest
from fastapi.testclient import TestClient

from tt_engine.config import SaraConfig, Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.sara_bridge import SaraBridgeService, clean_proposal
from tt_engine.server import create_app


def svc(settings=None, events=None):
    return SaraBridgeService(Store(":memory:"), settings or Settings(),
                             (events.append if events is not None else lambda e: None))


def test_enqueue_offline_queue_dedupe_and_context():
    events = []
    s = svc(events=events)
    m = s.enqueue("XAUUSD ki korbo?", {"symbol": "XAUUSD", "timeframe": "15", "evil": "x"},
                  client_id="boss-1")
    assert m["status"] == "queued" and m["context"] == {"symbol": "XAUUSD", "timeframe": "15"}
    again = s.enqueue("XAUUSD ki korbo?", client_id="boss-1")  # double-tap / retry
    assert again["id"] == m["id"] and len(s.history()) == 1 and len(events) == 1
    assert s.status()["queued"] == 1 and s.status()["relay_configured"] is False
    with pytest.raises(ValueError):
        s.enqueue("   ")
    with pytest.raises(ValueError):
        s.enqueue("hi", attachments=[{"name": "x", "kind": "screenshot",
                                      "data_url": "data:image/png;base64," + "A" * 3_000_000}])


def test_reply_chunks_typing_audio_proposal_and_dedupe():
    s = svc()
    assert s.ingest_reply({"type": "typing"}) is None and s.status()["typing"] is True
    s.ingest_reply({"id": "sara-1", "chunk": "Boss, ", "final": False, "seq": 1})
    v = s.ingest_reply({"id": "sara-1", "chunk": "wait koren.", "final": True, "seq": 2,
                        "audio_url": "https://example.com/voice.ogg",
                        "proposal": {"symbol": "xauusd", "side": "long", "sl": 2600, "tp": 2650,
                                     "execute": True, "volume": 5}})
    assert v["text"] == "Boss, wait koren." and v["status"] == "received"
    assert v["audio_url"].endswith("voice.ogg")
    # propose-only sanitize: no executable fields survive
    assert v["proposal"] == {"symbol": "XAUUSD", "side": "buy", "sl": 2600.0, "tp": 2650.0, "volume": 5.0}
    assert s.status()["typing"] is False
    again = s.ingest_reply({"id": "sara-1", "text": "Boss, wait koren.", "seq": 2})  # re-poll
    assert again["id"] == v["id"] and len(s.history()) == 1
    assert clean_proposal({"symbol": "XAUUSD", "side": "hold"}) is None
    assert clean_proposal({"symbol": "'; DROP", "side": "buy"}) is None
    # non-https audio is dropped, never rendered
    v2 = s.ingest_reply({"id": "sara-2", "text": "ok", "audio_url": "http://evil.example/a.ogg"})
    assert v2["audio_url"] == ""


def test_relay_flush_and_poll_with_mock_http():
    async def go():
        calls = []

        def handler(request):
            calls.append((request.method, str(request.url), request.headers.get("x-sara-token")))
            if request.method == "POST":
                body = json.loads(request.content)
                return httpx.Response(200, json={"acked": [m["client_id"] for m in body["messages"]]})
            return httpx.Response(200, json={"typing": True, "replies": [
                {"id": "sara-9", "text": "Peyechi Boss", "seq": 7}]})

        settings = Settings(sara=SaraConfig(relay_url="https://relay.example/sara-relay"))
        s = svc(settings)
        s.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        s.enqueue("hello Sara", {"symbol": "EURUSD", "timeframe": "60"}, client_id="boss-9")
        out = await s.sync_once()
        assert out == {"sent": 1, "received": 1}
        hist = s.history()
        assert [m["status"] for m in hist] == ["sent", "received"]
        assert hist[1]["text"] == "Peyechi Boss" and s.status()["online"] is True
        assert calls[0][1].endswith("/sara-relay/messages")
        assert calls[1][1].endswith("/sara-relay/replies?since=0")
        await s.http.aclose()

    asyncio.run(go())


def test_relay_down_keeps_queue():
    async def go():
        def handler(request):
            raise httpx.ConnectError("down", request=request)

        settings = Settings(sara=SaraConfig(relay_url="https://relay.example/sara-relay"))
        s = svc(settings)
        s.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        s.enqueue("offline msg", client_id="boss-off")
        with pytest.raises(httpx.ConnectError):
            await s.sync_once()
        assert s.status()["queued"] == 1  # nothing lost; loop backs off and retries
        await s.http.aclose()

    asyncio.run(go())


def test_routes_and_settings_validation():
    eng = Engine(Settings(), Store(":memory:"))
    app = create_app(eng, token="t")
    c = TestClient(app)
    h = {"X-TT-Token": "t"}
    r = c.post("/sara/send", json={"text": "hi Sara", "client_id": "b1",
                                   "context": {"symbol": "XAUUSD", "timeframe": "15"}}, headers=h)
    assert r.status_code == 200 and r.json()["message"]["status"] == "queued"
    assert c.get("/sara/history", headers=h).json()["messages"][0]["text"] == "hi Sara"
    st = c.get("/sara/status", headers=h).json()
    assert st["queued"] == 1 and st["relay_configured"] is False
    assert c.post("/sara/send", json={"text": ""}, headers=h).status_code == 400
    # https enforced for a public relay; token_ref pinned; no secret ever returned
    bad = c.put("/settings/sara", json={"relay_url": "http://relay.example/sara", "poll_seconds": 1,
                                        "token_ref": "sara:relay"}, headers=h)
    assert bad.status_code == 400
    ok = c.put("/settings/sara", json={"relay_url": "https://relay.example/sara", "poll_seconds": 1,
                                       "token_ref": "sara:relay"}, headers=h)
    assert ok.status_code == 200 and ok.json()["relay_configured"] is True
    s = c.get("/settings", headers=h).json()
    assert s["sara"]["relay_url"].startswith("https://") and "has_token" in s["sara"]


def test_relay_server_script_end_to_end():
    """The deployable relay (scripts/sara_relay.py): token auth, queue, dedupe,
    inbox long-poll shape, chunked replies in seq order."""
    spec = importlib.util.spec_from_file_location(
        "sara_relay", pathlib.Path(__file__).parents[2] / "scripts" / "sara_relay.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    from http.server import ThreadingHTTPServer
    server = ThreadingHTTPServer(("127.0.0.1", 0), mod.make_handler(mod.Relay(":memory:"), "test-token-123456"))
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}"

    def call(path, body=None, token="test-token-123456"):
        req = urllib.request.Request(
            base + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json", "X-Sara-Token": token},
            method="POST" if body is not None else "GET")
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.loads(r.read())

    try:
        assert call("/health") == {"ok": True}
        with pytest.raises(urllib.error.HTTPError) as e:
            call("/inbox", token="wrong")
        assert e.value.code == 401
        assert call("/messages", {"messages": [{"client_id": "b1", "text": "hi"}]}) == {"acked": ["b1"]}
        assert call("/messages", {"messages": [{"client_id": "b1", "text": "hi"}]}) == {"acked": ["b1"]}
        inbox = call("/inbox?since=0")["messages"]
        assert len(inbox) == 1 and inbox[0]["text"] == "hi" and inbox[0]["seq"] == 1  # deduped
        call("/replies", {"type": "typing"})
        call("/replies", {"id": "s1", "chunk": "Hel", "final": False})
        call("/replies", {"id": "s1", "chunk": "lo", "final": True})
        out = call("/replies?since=0")
        assert [r["chunk"] for r in out["replies"]] == ["Hel", "lo"]
        assert out["typing"] is True
        assert call("/replies?since=2")["replies"] == []
    finally:
        server.shutdown()
