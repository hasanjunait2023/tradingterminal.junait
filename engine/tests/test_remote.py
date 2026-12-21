import base64
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from tt_engine import remote
from tt_engine.db import Store

RFC_SECRET = base64.b32encode(b"12345678901234567890").decode()


def test_totp_rfc6238_vectors():
    # RFC 6238 appendix B (SHA-1), last 6 digits of the 8-digit values
    assert remote.totp(RFC_SECRET, 59 // 30) == "287082"
    assert remote.totp(RFC_SECRET, 1111111109 // 30) == "081804"
    assert remote.totp(RFC_SECRET, 2000000000 // 30) == "279037"
    assert remote.totp_match(RFC_SECRET, "287082", now=59) == 1
    assert remote.totp_match(RFC_SECRET, "287082", now=59 + 30) == 1      # one step of clock skew
    assert remote.totp_match(RFC_SECRET, "287082", now=59 + 65) is None
    assert remote.totp_match(RFC_SECRET, "28708", now=59) is None


def test_policy():
    assert remote.blocked_reason("PUT", "/settings/accounts", True)
    assert remote.blocked_reason("POST", "/secrets", True)
    assert remote.blocked_reason("POST", "/remote/setup", True)
    assert remote.blocked_reason("POST", "/orders", False)
    assert remote.blocked_reason("POST", "/proposals/p1/accept", False)
    assert remote.blocked_reason("POST", "/orders", True) is None
    assert remote.blocked_reason("POST", "/accounts/a/kill", False) is None  # kill switch always works
    assert remote.blocked_reason("GET", "/accounts", False) is None


def test_limiter():
    lim = remote.Limiter()
    for _ in range(remote.MAX_FAILS_PER_IP):
        lim.fail("1.2.3.4", now=1000)
    assert lim.blocked("1.2.3.4", now=1001) and not lim.blocked("5.6.7.8", now=1001)
    assert not lim.blocked("1.2.3.4", now=1000 + remote.FAIL_WINDOW_S + 1)
    assert lim.use_step(42) and not lim.use_step(42)


def make_gateway(tmp_path: Path, allow_trading=False):
    seen = []

    async def inner(scope, receive, send):
        if scope["type"] == "websocket":
            await receive()
            await send({"type": "websocket.accept"})
            await send({"type": "websocket.send", "text": scope["query_string"].decode()})
            await send({"type": "websocket.close", "code": 1000})
            return
        seen.append({k.decode(): v.decode() for k, v in scope["headers"]} | {"path": scope["path"]})
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": b'{"ok":true}'})

    static = tmp_path / "dist"
    static.mkdir()
    (static / "index.html").write_text("<html>app</html>")
    (static / "manifest.webmanifest").write_text("{}")
    store = Store(tmp_path / "t.db")
    cfg = SimpleNamespace(remote=SimpleNamespace(session_days=30, allow_trading=allow_trading, host=""))
    events = []
    gw = remote.Gateway(inner, "ENGINE-TOKEN", store, lambda: cfg, lambda ref: RFC_SECRET, events.append, static)
    return gw, seen, events


def test_gateway_login_approval_and_forwarding(tmp_path):
    gw, seen, events = make_gateway(tmp_path)
    c = TestClient(gw, base_url="https://pc.example.ts.net")
    H = {"X-TT-Remote": "1", "Origin": "https://pc.example.ts.net"}
    assert c.get("/", follow_redirects=False).status_code == 302           # not signed in
    assert c.get("/api/accounts").status_code == 401
    assert c.get("/manifest.webmanifest").status_code == 200                # PWA install works before sign-in
    r = c.post("/auth/login", json={"code": "000000"}, headers=H)
    assert r.status_code == 401
    code = remote.totp(RFC_SECRET, int(time.time() // 30))
    assert c.post("/auth/login", json={"code": code}, headers={"X-TT-Remote": "1", "Origin": "https://evil.example"}).status_code == 403
    r = c.post("/auth/login", json={"code": code, "name": "Phone"}, headers=H)
    assert r.status_code == 200 and r.json()["state"] == "pending"
    assert "HttpOnly" in r.headers["set-cookie"] and "SameSite=Strict" in r.headers["set-cookie"]
    assert c.post("/auth/login", json={"code": code}, headers=H).status_code == 401  # replay of the same code
    assert events and events[0]["type"] == "remote_device_pending"
    assert c.get("/api/accounts").status_code == 401                         # pending device: no API yet
    did = r.json()["device_id"]
    assert gw.devices.approve(did)
    assert c.get("/auth/state", headers=H).json()["state"] == "approved"
    assert c.get("/").text == "<html>app</html>"
    assert c.get("/api/accounts").json() == {"ok": True}
    fwd = seen[-1]
    assert fwd["x-tt-token"] == "ENGINE-TOKEN" and fwd["path"] == "/accounts" and fwd["origin"] == "app://local"
    assert "cookie" not in fwd
    # state changes need the header and the same origin
    assert c.post("/api/accounts/a/kill").status_code == 403
    assert c.post("/api/accounts/a/kill", headers=H).status_code == 200            # engage (default on)
    assert c.post("/api/accounts/a/kill", json={"on": False}, headers=H).status_code == 403  # release: PC only
    assert c.post("/api/accounts/a/kill", json={"on": True}, headers=H).status_code == 200
    assert c.post("/api/orders", json={}, headers=H).status_code == 403   # trading off by default
    assert c.post("/api/secrets", json={}, headers=H).status_code == 403
    # websocket: token injected, origin checked
    with c.websocket_connect("wss://pc.example.ts.net/api/ws", headers={"Origin": "https://pc.example.ts.net"}) as ws:
        assert "token=ENGINE-TOKEN" in ws.receive_text()
    assert gw.devices.revoke(did)
    assert c.get("/api/accounts").status_code == 401


def test_gateway_never_serves_outside_static(tmp_path):
    gw, _, _ = make_gateway(tmp_path)
    (tmp_path / "secret.txt").write_text("nope")
    c = TestClient(gw, base_url="https://pc.example.ts.net")
    H = {"X-TT-Remote": "1", "Origin": "https://pc.example.ts.net"}
    code = remote.totp(RFC_SECRET, int(time.time() // 30))
    did = c.post("/auth/login", json={"code": code}, headers=H).json()["device_id"]
    gw.devices.approve(did)
    assert "nope" not in c.get("/../secret.txt").text
    assert "nope" not in c.get("/%2e%2e/secret.txt").text


def test_gateway_fixed_host_and_approval_window(tmp_path):
    gw, _, _ = make_gateway(tmp_path)
    gw.get_settings().remote.host = "pc.tail.ts.net"
    c = TestClient(gw, base_url="https://evil.example")
    assert c.get("/login").status_code == 421                                    # DNS rebinding name refused
    c = TestClient(gw, base_url="https://pc.tail.ts.net")
    code = remote.totp(RFC_SECRET, int(time.time() // 30))
    assert c.post("/auth/login", json={"code": code}, headers={"X-TT-Remote": "1", "Origin": "http://pc.tail.ts.net"}).status_code == 403
    r = c.post("/auth/login", json={"code": code}, headers={"X-TT-Remote": "1", "Origin": "https://pc.tail.ts.net"})
    did = r.json()["device_id"]
    gw.devices.store.execute("UPDATE remote_devices SET created_ms=created_ms-? WHERE id=?", (11 * 60_000, did))
    assert gw.devices.approve(did) is False                                       # stale sign-in cannot be approved


def test_rithmic_settings_cannot_redirect_secrets(tmp_path):
    from tt_engine.config import default_settings
    from tt_engine.db import Store
    from tt_engine.engine import Engine
    from tt_engine.server import create_app
    eng = Engine(default_settings(), Store(tmp_path / "t.db"))
    app = create_app(eng, "tok", start_engine=False)
    c = TestClient(app)
    H = {"X-TT-Token": "tok"}
    bad = {"enabled": True, "user": "u", "url": "attacker.example:443", "app_name": "a", "password_ref": "remote:totp"}
    assert c.put("/settings/rithmic", json=bad, headers=H).status_code == 400
    ok = dict(bad, url="rituz00100.rithmic.com:443")
    assert c.put("/settings/rithmic", json=ok, headers=H).status_code == 200
    assert eng.settings.rithmic.password_ref == "rithmic:password"
    acc = {"id": "d1", "name": "d1", "credential_ref": "remote:totp"}
    assert c.put("/settings/accounts", json=acc, headers=H).status_code == 400


def test_remote_blocks_new_sensitive_routes():
    from tt_engine.remote import blocked_reason
    for m, p in [("POST", "/backups"), ("POST", "/backups/2026-12-21_0300/restore"), ("PUT", "/ai/instructions"),
                 ("PUT", "/ai/routing"), ("PUT", "/ai/skills/market-analysis"), ("POST", "/ai/skills/risk-check/reset")]:
        assert blocked_reason(m, p, allow_trading=True), (m, p)
    for m, p in [("PUT", "/positions/a/1/manage"), ("POST", "/orders/oco"), ("PUT", "/manage/defaults/a")]:
        assert blocked_reason(m, p, allow_trading=False) and not blocked_reason(m, p, allow_trading=True)
    assert not blocked_reason("GET", "/ai/knowledge", allow_trading=False)


# ----- AI knowledge and memory writes are PC-only (pinned items act like instructions) -----------------------------
AI_WRITES = [
    ("POST", "/ai/knowledge"), ("POST", "/ai/knowledge/import"), ("POST", "/ai/knowledge/kb-1a2b3c4d5e/pin"),
    ("PUT", "/ai/knowledge/kb-1a2b3c4d5e"), ("DELETE", "/ai/knowledge/kb-1a2b3c4d5e"),
    ("POST", "/ai/knowledge/restore/risk-rules"), ("POST", "/ai/memory"), ("POST", "/ai/memory/7/pin"),
    ("PUT", "/ai/memory/7"), ("DELETE", "/ai/memory/7"), ("POST", "/ai/pending/pa-0123456789ab/confirm"),
    ("POST", "/ai/knowledge/"), ("PUT", "/ai/memory/7/"), ("POST", "/ai/pending/pa-0123456789ab/confirm/"),
]


@pytest.mark.parametrize("method,path", AI_WRITES)
def test_remote_blocks_ai_knowledge_and_memory_writes(method, path):
    for allow in (False, True):
        why = remote.blocked_reason(method, path, allow_trading=allow)
        assert why and "PC" in why, (method, path, allow)


def test_remote_still_reads_ai_knowledge_and_memory():
    for p in ("/ai/knowledge", "/ai/knowledge/kb-1", "/ai/knowledge/search", "/ai/memory", "/ai/pending", "/ai/analyses"):
        assert remote.blocked_reason("GET", p, allow_trading=False) is None, p
    assert remote.blocked_reason("POST", "/ai/pending/pa-1/dismiss", allow_trading=False) is None
    assert remote.blocked_reason("POST", "/ai/chat", allow_trading=False) is None


def test_every_real_ai_knowledge_memory_write_route_is_blocked(tmp_path):
    """Walks the engine's real routes, so a new write route under these prefixes can't slip through."""
    from tt_engine.config import default_settings
    from tt_engine.engine import Engine
    from tt_engine.server import create_app
    app = create_app(Engine(default_settings(), Store(tmp_path / "t.db")), "tok", start_engine=False)
    sample = {"doc_id": "kb-1a2b3c4d5e", "mid": "7", "pid": "pa-0123456789ab", "key": "risk-rules"}
    checked = 0
    for r in app.routes:
        path = getattr(r, "path", "")
        if not (path.startswith(("/ai/knowledge", "/ai/memory")) or path == "/ai/pending/{pid}/confirm"):
            continue
        for m in (getattr(r, "methods", None) or set()) - {"GET", "HEAD"}:
            concrete = path
            for k, v in sample.items():
                concrete = concrete.replace("{" + k + "}", v)
            assert "{" not in concrete, concrete
            assert remote.blocked_reason(m, concrete, allow_trading=True), (m, concrete)
            checked += 1
    assert checked >= 11


def test_gateway_refuses_ai_memory_write_from_a_phone(tmp_path):
    gw, seen, _ = make_gateway(tmp_path, allow_trading=True)
    c = TestClient(gw, base_url="https://pc.example.ts.net")
    hdr = {"X-TT-Remote": "1", "Origin": "https://pc.example.ts.net"}
    code = remote.totp(RFC_SECRET, int(time.time() // 30))
    did = c.post("/auth/login", json={"code": code}, headers=hdr).json()["device_id"]
    gw.devices.approve(did)
    n = len(seen)
    for m, p in [("POST", "/api/ai/memory"), ("POST", "/api/ai/knowledge/kb-1/pin"), ("POST", "/api/ai/pending/pa-1/confirm")]:
        r = c.request(m, p, json={"kind": "fact", "text": "x", "pinned": True}, headers=hdr)
        assert r.status_code == 403 and "PC" in r.json()["detail"], (m, p)
    assert len(seen) == n  # nothing reached the engine
    assert c.get("/api/ai/memory").status_code == 200
