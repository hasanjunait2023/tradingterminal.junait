"""Remote access gateway: the same UI in a phone or laptop browser, with the engine on the PC.

Security model (docs/REMOTE.md):
- Listens on 127.0.0.1 only. It is reached through Tailscale (`tailscale serve`), which gives a private
  HTTPS address inside Junait's own tailnet. Nothing is opened to the internet or the LAN.
- Login needs a 6-digit TOTP code from an authenticator app (secret in Windows Credential Manager).
- A device that logs in for the first time stays "pending" until it is approved on the PC (or on an
  already approved device). Approved devices get a random 256-bit cookie (HttpOnly, Secure,
  SameSite=Strict); only its SHA-256 is stored. Devices expire and can be revoked.
- Failed codes are rate limited per address and in total; a used code cannot be replayed.
- Through the gateway, settings and secrets can never be changed, and trading is off unless
  `remote.allow_trading` is set on the PC. The kill switch always works.
- State-changing calls need the X-TT-Remote header and a same-origin Origin, so another site cannot
  drive the API from Junait's browser.

The gateway forwards to the engine's own FastAPI app in-process, adding the engine token itself;
remote clients never see that token.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import mimetypes
import re
import secrets as pysecrets
import struct
import time
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import parse_qs, quote, urlencode

from .db import Store

log = logging.getLogger(__name__)

TOTP_REF = "remote:totp"
COOKIE = "tt_dev"
STEP = 30
MAX_FAILS_PER_IP = 5      # per 15 minutes
MAX_FAILS_TOTAL = 20      # per 15 minutes, all addresses together
FAIL_WINDOW_S = 900

ASGI = Callable[[dict, Callable[[], Awaitable[dict]], Callable[[dict], Awaitable[None]]], Awaitable[None]]


# ----- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ------------------------------------------------------
def new_totp_secret() -> str:
    return base64.b32encode(pysecrets.token_bytes(20)).decode().rstrip("=")


def totp(secret_b32: str, counter: int) -> str:
    key = base64.b32decode(secret_b32 + "=" * (-len(secret_b32) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[o:o + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{code:06d}"


def totp_match(secret_b32: str, code: str, now: Optional[float] = None, window: int = 1) -> Optional[int]:
    """The time step the code belongs to (now ± window), or None."""
    if not re.fullmatch(r"\d{6}", code or ""):
        return None
    c = int((now if now is not None else time.time()) // STEP)
    for k in range(c - window, c + window + 1):
        if hmac.compare_digest(totp(secret_b32, k), code):
            return k
    return None


def otpauth_uri(secret_b32: str, label: str = "Trading Terminal") -> str:
    return f"otpauth://totp/{quote(label)}?{urlencode({'secret': secret_b32, 'issuer': 'TradingTerminal', 'digits': 6, 'period': STEP})}"


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ----- device store ----------------------------------------------------------------------------------
class Devices:
    def __init__(self, store: Store) -> None:
        self.store = store
        store.executescript("""
            CREATE TABLE IF NOT EXISTS remote_devices (
              id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, ip TEXT,
              created_ms INTEGER NOT NULL, approved_ms INTEGER, last_seen_ms INTEGER, expires_ms INTEGER NOT NULL,
              revoked INTEGER NOT NULL DEFAULT 0);
        """)

    def create(self, name: str, ip: str, days: int) -> tuple[str, str]:
        token = pysecrets.token_urlsafe(32)
        did = pysecrets.token_hex(6)
        now = int(time.time() * 1000)
        self.store.execute(
            "INSERT INTO remote_devices (id, token_hash, name, ip, created_ms, last_seen_ms, expires_ms) VALUES (?,?,?,?,?,?,?)",
            (did, _hash(token), name[:120], ip, now, now, now + days * 86_400_000))
        return did, token

    def by_token(self, token: Optional[str]) -> Optional[dict[str, Any]]:
        if not token:
            return None
        d = self.store.one("SELECT * FROM remote_devices WHERE token_hash=?", (_hash(token),))
        if not d or d["revoked"] or d["expires_ms"] < time.time() * 1000:
            return None
        return d

    def touch(self, did: str) -> None:
        self.store.execute("UPDATE remote_devices SET last_seen_ms=? WHERE id=?", (int(time.time() * 1000), did))

    APPROVE_WITHIN_MS = 10 * 60_000  # a sign-in must be approved soon after it happened

    def approve(self, did: str) -> bool:
        now = int(time.time() * 1000)
        cur = self.store.execute(
            "UPDATE remote_devices SET approved_ms=? WHERE id=? AND revoked=0 AND approved_ms IS NULL AND created_ms>=?",
            (now, did, now - self.APPROVE_WITHIN_MS))
        return cur.rowcount > 0

    def revoke(self, did: str) -> bool:
        return self.store.execute("UPDATE remote_devices SET revoked=1 WHERE id=?", (did,)).rowcount > 0

    def list(self) -> list[dict[str, Any]]:
        rows = self.store.query("SELECT id, name, ip, created_ms, approved_ms, last_seen_ms, expires_ms, revoked FROM remote_devices ORDER BY created_ms DESC")
        return [r for r in rows if not r["revoked"]]


# ----- rate limiting and replay protection ----------------------------------------------------------
class Limiter:
    def __init__(self) -> None:
        self.fails: list[tuple[float, str]] = []
        self.used_steps: dict[int, float] = {}

    def _prune(self, now: float) -> None:
        self.fails = [(t, ip) for t, ip in self.fails if now - t < FAIL_WINDOW_S]
        self.used_steps = {k: t for k, t in self.used_steps.items() if now - t < 4 * STEP}

    def blocked(self, ip: str, now: Optional[float] = None) -> bool:
        now = now or time.time()
        self._prune(now)
        return len(self.fails) >= MAX_FAILS_TOTAL or sum(1 for _, i in self.fails if i == ip) >= MAX_FAILS_PER_IP

    def fail(self, ip: str, now: Optional[float] = None) -> None:
        self.fails.append((now or time.time(), ip))

    def use_step(self, step: int, now: Optional[float] = None) -> bool:
        """False if this code's time step was already used (replay)."""
        if step in self.used_steps:
            return False
        self.used_steps[step] = now or time.time()
        return True


# ----- route policy ------------------------------------------------------------------------------------
ALWAYS_BLOCKED = [
    ("PUT", r"^/settings(/.*)?$"), ("POST", r"^/secrets$"), ("GET", r"^/secrets/.*$"),
    # accounts added, removed, enabled, disabled or reconnected, and stopping the engine: PC only
    ("POST", r"^/settings(/.*)?$"), ("DELETE", r"^/settings(/.*)?$"), ("POST", r"^/engine/shutdown$"),
    ("POST", r"^/remote/setup$"), ("PUT", r"^/settings/remote$"),
    ("POST", r"^/backups(/.*)?$"),
    # marking an unknown-outcome order executed / not executed unblocks trading on the account: PC only
    ("POST", r"^/orders/[^/]+/[^/]+/resolve$"),
    # what the AI is told, which models it may spend on, and its safety acknowledgements: PC only
    ("PUT", r"^/ai/(instructions|routing|embeddings|mt5-safety)$"), ("POST", r"^/ai/mt5-safety$"),
    # the scheduled morning brief (what runs unattended, and when) and a run that spends on the provider: PC only
    ("PUT", r"^/ai/brief/settings$"), ("POST", r"^/ai/brief/run$"),
    ("PUT", r"^/ai/skills/[^/]+$"), ("DELETE", r"^/ai/skills/[^/]+$"), ("POST", r"^/ai/skills/[^/]+/(revert|reset)$"),
    # trade copier config (on/off, master, followers, sizing, pause) and the prop cost ledger: PC only
    ("PUT", r"^/copier/?$"), ("POST", r"^/copier(/.*)?$"),
    ("POST", r"^/prop/ledger/?$"), ("PUT", r"^/prop/ledger/[^/]+$"), ("DELETE", r"^/prop/ledger/[^/]+$"),
    # storage limits that prune on save (market data, journal screenshots, order-flow recordings): PC only
    ("PUT", r"^/data/settings$"), ("PUT", r"^/journal/media-limits$"), ("POST", r"^/orderflow/recordings/settings$"),
    # an eval run spends on the AI provider for up to 50 cases: PC only, like a brief run
    ("POST", r"^/ai/evals/run$"),
    # AI providers: which models may spend, where an API key is sent, which program runs on the PC, the key itself,
    # a test (it runs a CLI or spends) and the fallback order: PC only
    ("POST", r"^/ai/providers(/.*)?$"), ("PUT", r"^/ai/providers(/.*)?$"), ("DELETE", r"^/ai/providers(/.*)?$"),
    ("PUT", r"^/ai/providers-fallback$"),
    # named bracket templates (SL distance, TP ladder, BE, trail attached on fill): PC only
    ("POST", r"^/brackets/?$"), ("PUT", r"^/brackets/[^/]+$"), ("DELETE", r"^/brackets/[^/]+$"),
    # the setup checklist's Telegram test sends a message with the stored bot token: PC only
    ("POST", r"^/setup/telegram-test$"),
]
# The AI's knowledge base and memory: pinned items go into every system prompt and act like instructions, so any
# write (create, import, edit, pin, delete, restore) is PC only. Confirming a pending AI action from the phone would
# store a memory or note the same way, so that is PC only too. Reads, search and dismissing a card stay allowed.
AI_DATA_WRITES = [
    (("POST", "PUT", "PATCH", "DELETE"), r"^/ai/(knowledge|memory)(/.*)?$"),
    (("POST", "PUT", "PATCH"), r"^/ai/pending/[^/]+/confirm/?$"),
]
TRADING = [
    ("POST", r"^/orders(/group)?$"), ("POST", r"^/positions/[^/]+/[^/]+/(modify|close)$"),
    ("POST", r"^/orders/[^/]+/[^/]+/cancel$"), ("POST", r"^/accounts/[^/]+/close_all$"),
    ("POST", r"^/proposals/[^/]+/accept$"),
    # trade management changes stops and closes volume, so it counts as trading
    ("PUT", r"^/positions/[^/]+/[^/]+/manage$"), ("DELETE", r"^/positions/[^/]+/[^/]+/manage$"),
    ("POST", r"^/orders/oco$"), ("DELETE", r"^/orders/oco/[^/]+$"),
    ("PUT", r"^/manage/defaults/[^/]+$"), ("DELETE", r"^/manage/defaults/[^/]+$"),
    # moving a pending order's entry price changes a live order
    ("POST", r"^/orders/[^/]+/[^/]+/move$"),
]


def blocked_reason(method: str, path: str, allow_trading: bool) -> Optional[str]:
    # one spelling for the policy: methods in capitals, no trailing slash (the engine only redirects those)
    method = (method or "").upper()
    path = path.rstrip("/") or "/"
    for m, rx in ALWAYS_BLOCKED:
        if method == m and re.match(rx, path):
            return "settings and secrets can only be changed on the PC"
    for methods, rx in AI_DATA_WRITES:
        if method in methods and re.match(rx, path):
            return "the AI's knowledge, memory and confirmations can only be changed on the PC"
    if not allow_trading:
        for m, rx in TRADING:
            if method == m and re.match(rx, path):
                return "remote trading is off (turn it on in the PC app: Settings > Remote access)"
    return None


# ----- the gateway ASGI app -----------------------------------------------------------------------------
def _cookies(scope: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in scope.get("headers", []):
        if k == b"cookie":
            for part in v.decode("latin-1").split(";"):
                if "=" in part:
                    a, b = part.strip().split("=", 1)
                    out[a] = b
    return out


def _header(scope: dict, name: bytes) -> Optional[str]:
    for k, v in scope.get("headers", []):
        if k == name:
            return v.decode("latin-1")
    return None


SEC_HEADERS = [
    (b"x-frame-options", b"DENY"), (b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer"),
    (b"strict-transport-security", b"max-age=31536000"), (b"permissions-policy", b"camera=(), microphone=(), geolocation=()"),
]

LOGIN_HTML = """<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trading Terminal: sign in</title><link rel="manifest" href="/manifest.webmanifest"><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0e14;color:#d7dde8;font:15px system-ui,sans-serif}
form{background:#11151d;border:1px solid #1f2733;border-radius:12px;padding:24px;width:300px;display:flex;flex-direction:column;gap:12px}
input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #1f2733;background:#18202b;color:#d7dde8}
button{background:#3d8bfd;border-color:#3d8bfd;color:#fff}#m{min-height:1.2em;color:#f0a020}</style></head>
<body><form id="f"><b>Trading Terminal</b><label>Authenticator code<br><input id="c" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus></label>
<button>Sign in</button><div id="m"></div></form><script src="/login.js"></script></body></html>"""

LOGIN_JS = """const f=document.getElementById('f'),m=document.getElementById('m');
async function poll(){for(;;){const r=await fetch('/auth/state',{headers:{'X-TT-Remote':'1'}});const d=await r.json();
if(d.state==='approved'){location.href='/';return}if(d.state!=='pending'){m.textContent='Not approved. Sign in again.';return}
m.textContent='Approve this device on the PC (Settings > Remote access).';await new Promise(r=>setTimeout(r,3000))}}
fetch('/auth/state',{headers:{'X-TT-Remote':'1'}}).then(r=>r.json()).then(d=>{if(d.state==='pending')poll();if(d.state==='approved')location.href='/'});
f.onsubmit=async(e)=>{e.preventDefault();m.textContent='';const r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json','X-TT-Remote':'1'},
body:JSON.stringify({code:document.getElementById('c').value,name:navigator.userAgent})});const d=await r.json().catch(()=>({}));
if(!r.ok){m.textContent=d.detail||'Sign-in failed';return}if(d.state==='approved')location.href='/';else poll()};"""


class Gateway:
    def __init__(self, inner: ASGI, token: str, store: Store, get_settings: Callable[[], Any],
                 get_secret: Callable[[str], Optional[str]], emit: Callable[[dict], None], static_dir: Path) -> None:
        self.inner = inner
        self.token = token
        self.devices = Devices(store)
        self.limiter = Limiter()
        self.get_settings = get_settings
        self.get_secret = get_secret
        self.emit = emit
        self.static = static_dir.resolve()

    # -- helpers
    @staticmethod
    async def _send(send, status: int, body: bytes, ctype: bytes = b"application/json", extra: list | None = None) -> None:
        headers = [(b"content-type", ctype), (b"cache-control", b"no-store")] + SEC_HEADERS + (extra or [])
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": body})

    async def _json(self, send, status: int, obj: Any, extra: list | None = None) -> None:
        await self._send(send, status, json.dumps(obj).encode(), extra=extra)

    @staticmethod
    async def _body(receive) -> bytes:
        chunks, more = [], True
        while more:
            msg = await receive()
            chunks.append(msg.get("body", b""))
            more = msg.get("more_body", False)
            if sum(len(c) for c in chunks) > 64_000:
                break
        return b"".join(chunks)

    def _same_origin(self, scope: dict) -> bool:
        """The browser's Origin must be this gateway's own address (Host, X-Forwarded-Host from Tailscale,
        or the configured remote.host). No wildcards: other *.ts.net sites are someone else's."""
        origin = _header(scope, b"origin")
        if not origin:
            return False
        fixed = self.get_settings().remote.host
        if fixed:  # the configured Tailscale name is the only accepted origin (no Host-header trust)
            return origin == f"https://{fixed}"
        hosts = {h for h in (_header(scope, b"host"), _header(scope, b"x-forwarded-host")) if h}
        return any(origin in (f"https://{h}", f"http://{h}") for h in hosts)

    def _host_ok(self, scope: dict) -> bool:
        """With remote.host set, refuse requests addressed to any other name (DNS rebinding)."""
        fixed = self.get_settings().remote.host
        if not fixed:
            return True
        return fixed in (_header(scope, b"host"), _header(scope, b"x-forwarded-host"))

    def _device(self, scope: dict) -> Optional[dict[str, Any]]:
        return self.devices.by_token(_cookies(scope).get(COOKIE))

    def _cookie(self, token: str, days: int) -> tuple[bytes, bytes]:
        return (b"set-cookie", f"{COOKIE}={token}; Path=/; Max-Age={days * 86400}; HttpOnly; Secure; SameSite=Strict".encode())

    # -- ASGI entry
    async def __call__(self, scope: dict, receive, send) -> None:
        if scope["type"] == "lifespan":  # the engine's own server runs the engine's lifespan
            while True:
                msg = await receive()
                if msg["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif msg["type"] == "lifespan.shutdown":
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        path = scope.get("path", "/")
        if not self._host_ok(scope):
            if scope["type"] == "websocket":
                await receive()
                return await send({"type": "websocket.close", "code": 4403})
            return await self._json(send, 421, {"detail": "wrong host"})
        if scope["type"] == "websocket":
            return await self._ws(scope, receive, send)
        method = scope.get("method", "GET")
        if path == "/login":
            return await self._send(send, 200, LOGIN_HTML.encode(), b"text/html; charset=utf-8",
                                    [(b"content-security-policy", b"default-src 'self'; style-src 'unsafe-inline'; script-src 'self'")])
        if path == "/login.js":
            return await self._send(send, 200, LOGIN_JS.encode(), b"text/javascript")
        if path.startswith("/auth/"):
            return await self._auth(scope, receive, send, path, method)
        if path.startswith("/api/"):
            return await self._api(scope, receive, send, path[4:], method)
        if path in ("/manifest.webmanifest", "/icon.svg", "/sw.js"):
            return await self._file(send, path)
        dev = self._device(scope)
        if not dev or not dev["approved_ms"]:
            return await self._send(send, 302, b"", b"text/plain", [(b"location", b"/login")])
        return await self._file(send, path)

    async def _auth(self, scope, receive, send, path: str, method: str) -> None:
        if _header(scope, b"x-tt-remote") != "1":
            return await self._json(send, 403, {"detail": "missing header"})
        cfg = self.get_settings().remote
        ip = (scope.get("client") or ("?", 0))[0]
        fwd = _header(scope, b"x-forwarded-for")
        if fwd:
            ip = fwd.split(",")[0].strip()
        if path == "/auth/state" and method == "GET":
            d = self._device(scope)
            if d:
                self.devices.touch(d["id"])
            return await self._json(send, 200, {"state": "approved" if d and d["approved_ms"] else "pending" if d else "none"})
        if path == "/auth/logout" and method == "POST":
            d = self._device(scope)
            if d:
                self.devices.revoke(d["id"])
            return await self._json(send, 200, {"ok": True}, [(b"set-cookie", f"{COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict".encode())])
        if path == "/auth/login" and method == "POST":
            if not self._same_origin(scope):
                return await self._json(send, 403, {"detail": "bad origin"})
            if self.limiter.blocked(ip):
                return await self._json(send, 429, {"detail": "too many wrong codes; wait 15 minutes"})
            try:
                body = json.loads(await self._body(receive) or b"{}")
            except ValueError:
                body = {}
            secret = self.get_secret(TOTP_REF)
            if not secret:
                return await self._json(send, 503, {"detail": "remote access is not set up on the PC"})
            step = totp_match(secret, str(body.get("code", "")))
            if step is None or not self.limiter.use_step(step):
                self.limiter.fail(ip)
                log.warning("remote login failed from %s", ip)
                return await self._json(send, 401, {"detail": "wrong or already used code"})
            name = re.sub(r"[^\w .,;:/()+-]", "", str(body.get("name", "browser")))[:120] or "browser"
            did, token = self.devices.create(name, ip, cfg.session_days)
            self.emit({"type": "remote_device_pending", "device": {"id": did, "name": name, "ip": ip}})
            log.info("remote device %s pending approval from %s", did, ip)
            return await self._json(send, 200, {"state": "pending", "device_id": did}, [self._cookie(token, cfg.session_days)])
        return await self._json(send, 404, {"detail": "not found"})

    def _inner_scope(self, scope: dict, path: str) -> dict:
        # X-TT-Remote is set here on every forwarded call (GETs and the WebSocket too) and any copy the client sent
        # is dropped, so a phone can never look like the PC to a route that checks it (AI chat, PC-only writes)
        drop = (b"x-tt-token", b"x-tt-control", b"origin", b"cookie", b"x-tt-remote")
        headers = [(k, v) for k, v in scope.get("headers", []) if k.lower() not in drop]
        headers += [(b"x-tt-token", self.token.encode()), (b"origin", b"app://local"), (b"x-tt-remote", b"1")]
        return {**scope, "path": path, "raw_path": path.encode(), "root_path": "", "headers": headers}

    async def _api(self, scope, receive, send, path: str, method: str) -> None:
        d = self._device(scope)
        if not d or not d["approved_ms"]:
            return await self._json(send, 401, {"detail": "sign in"})
        if method not in ("GET", "HEAD") and (_header(scope, b"x-tt-remote") != "1" or not self._same_origin(scope)):
            return await self._json(send, 403, {"detail": "cross-site request refused"})
        allow = self.get_settings().remote.allow_trading
        why = blocked_reason(method, path, allow)
        if why:
            return await self._json(send, 403, {"detail": why})
        if method == "POST" and re.match(r"^/accounts/[^/]+/kill$", path) and not allow:
            # without remote trading, a remote device may engage the kill switch but never release it
            body = await self._body(receive)
            try:
                on = json.loads(body or b"{}").get("on", True)
            except (ValueError, AttributeError):
                on = None
            if on is not True:
                return await self._json(send, 403, {"detail": "the kill switch can only be released on the PC"})
            sent = False

            async def replay():
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return await receive()
            receive = replay
        self.devices.touch(d["id"])
        await self.inner(self._inner_scope(scope, path), receive, send)

    async def _ws(self, scope, receive, send) -> None:
        d = self._device(scope)
        if scope.get("path") != "/api/ws" or not d or not d["approved_ms"] or not self._same_origin(scope):
            await receive()
            await send({"type": "websocket.close", "code": 4401})
            return
        q = parse_qs(scope.get("query_string", b"").decode())
        q["token"] = [self.token]
        inner = self._inner_scope(scope, "/ws")
        inner["query_string"] = urlencode({k: v[0] for k, v in q.items()}).encode()
        await self.inner(inner, receive, send)

    async def _file(self, send, path: str) -> None:
        rel = path.lstrip("/") or "index.html"
        full = (self.static / rel).resolve()
        if not full.is_relative_to(self.static) or not full.is_file():
            full = self.static / "index.html"  # single-page app fallback
            if not full.is_file():
                return await self._send(send, 404, b"UI not built: run npm run build in desktop/", b"text/plain")
        ctype = (mimetypes.guess_type(full.name)[0] or "application/octet-stream")
        if full.suffix == ".webmanifest":
            ctype = "application/manifest+json"
        cache = b"public, max-age=31536000, immutable" if "/assets/" in path else b"no-cache"
        headers = [(b"content-type", ctype.encode()), (b"cache-control", cache)] + SEC_HEADERS
        if full.name == "sw.js":
            headers.append((b"service-worker-allowed", b"/"))
        await send({"type": "http.response.start", "status": 200, "headers": headers})
        await send({"type": "http.response.body", "body": full.read_bytes()})
