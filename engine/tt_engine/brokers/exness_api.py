"""Exness Trader API adapter (https://www.exness-api.com/, OpenAPI "Exness Trader API" 1.0.2).

Built from the official developer portal; see docs/BROKER_APIS.md for every rule used here and its URL.

How the API works, in short:
- Every request (REST and the WebSocket handshake) is signed with Ed25519: six EXN-* headers, the signed
  payload is compact JSON {api_key, idempotency_key, timestamp, sign_version, method, path(+query exactly
  as sent), body_hash(SHA-256, base64url)}; EXN-DATA and EXN-SIGN are base64url without padding.
- The Gateway host (DNS Hostnames in Personal Area > API Management) is used once to discover the
  account's Access Point; all account calls and WebSockets then go to that Access Point.
- Trading calls are asynchronous: POST/PATCH/DELETE return 202 ACK {operation_id}; the result arrives
  as a `transaction_event` on the Server Events WebSocket, or from GET .../operations/{operation_id}.
- EXN-IDEMPOTENCY-KEY: the same key with the same payload is never executed twice (the server returns
  the original operation_id); it is echoed as client_request_id in the ACK, the event and the status.
- Limits come from GET .../limits (per operation: limit per window_seconds). The client counts locally.

Safety rules in this adapter:
- Credentials come only from the OS credential store (worker.py), never from settings or logs.
- Signed requests go only to https hosts under exness.com / exness-api.com, redirects are never followed
  (a signed request sent elsewhere could be replayed).
- Demo first: a live account needs environment "live", account kind "live" and allow_live_trading.
  The account's own is_demo flag must match the configured environment, or connect() refuses.
- An order whose request timed out is never resent before checking whether it took effect; the resend,
  if any, reuses the same idempotency key and payload, which Exness documents as executed at most once.
- Mutations are never retried on their own; reads retry with backoff on 5xx, network errors and 429.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import logging
import math
import random
import re
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import quote, urlsplit

import httpx

from ..models import AccountInfo, Deal, Instrument, OrderResult, OrderType, PendingOrder, Position, Side, Tick
from .base import Bar, BrokerAdapter, BrokerError, BrokerOrder, normalize_timeframe

log = logging.getLogger(__name__)

ALLOWED_HOST_SUFFIXES = ("exness.com", "exness-api.com")
SIGN_VERSION = 1
EMPTY_BODY_HASH = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"  # SHA-256 of b"" (docs: request signing)
IDEM_RE = re.compile(r"^[A-Za-z0-9._~-]{5,128}$")
WS_SUBPROTOCOL = "exness-ws-protocol"  # from the official TypeScript WebSocket helper
USER_AGENT = "TradingTerminal/1.0 (personal desktop terminal)"
TICKS_PATH = "/v1/server-events/accounts/{a}/ws/ticks"
EVENTS_PATH = "/v1/server-events/accounts/{a}/ws/events"

# Vela timeframe (normalized) -> Exness candle timeframe
NATIVE_TF = {"1": "M1", "3": "M3", "5": "M5", "10": "M10", "15": "M15", "30": "M30", "60": "H1", "120": "H2",
             "240": "H4", "D": "D1", "W": "W1", "M": "MN"}
TF_MINUTES = {"M1": 1, "M3": 3, "M5": 5, "M10": 10, "M15": 15, "M30": 30, "H1": 60, "H2": 120, "H4": 240}
# timeframes Exness does not serve are built from the largest native one that divides them
AGG_BASE = {"2": "M1", "4": "M1", "6": "M3", "12": "M3", "20": "M10", "180": "H1", "360": "H2", "480": "H4",
            "720": "H4"}

READ_RETRY_STATUS = {500, 502, 503, 504}
# Every trading call (send/modify/close/cancel) ends by this many seconds, with a result or with
# BrokerError("outcome unknown ..."): each network step inside it is bounded by the time left. The engine's
# worker pipe timeout (engine.EXNESS_WORKER_CALL_TIMEOUT_S, 50 s) is above it, so the worker is never killed
# while an order is in flight (that would lose the result the adapter is about to read).
RUN_DEADLINE_S = 35.0
READ_RETRY_CODES = {1, 2, 3}  # SYSTEM_RATE_LIMIT, SYSTEM_TEMPORARY_UNAVAILABLE, SYSTEM_INTERNAL_ERROR


# ----- signing -------------------------------------------------------------------------------------
def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def load_signing_key(text: str) -> Any:
    """Exness-generated key: 128 hex chars (32-byte seed + 32-byte public key). Own key pair: PKCS#8 PEM.
    Same rules as the official Python example (trading/guides/code-examples)."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    text = (text or "").strip()
    if text.startswith("-----BEGIN PRIVATE KEY-----"):
        key = serialization.load_pem_private_key(text.encode(), password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise BrokerError("the Exness private key must be an Ed25519 key")
        return key
    if not re.fullmatch(r"[0-9a-fA-F]{128}", text):
        raise BrokerError("the Exness private key must be 128 hex characters or an unencrypted PKCS#8 PEM")
    raw = bytes.fromhex(text)
    key = Ed25519PrivateKey.from_private_bytes(raw[:32])
    pub = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    if pub != raw[32:]:
        raise BrokerError("the Exness private key's public half does not match its seed")
    return key


class Signer:
    def __init__(self, api_key: str, private_key_text: str) -> None:
        if not api_key or not api_key.strip():
            raise BrokerError("Exness API key id is missing")
        self.api_key = api_key.strip()
        self._key = load_signing_key(private_key_text)

    def headers(self, method: str, path_with_query: str, body: bytes = b"", idempotency_key: str = "",
                timestamp_ms: Optional[int] = None) -> dict[str, str]:
        method = method.upper()
        if method == "GET":
            if idempotency_key:
                raise ValueError("signed GET requests carry an empty idempotency key")
        elif not IDEM_RE.match(idempotency_key):
            raise ValueError("mutating requests need a 5..128 character idempotency key [A-Za-z0-9._~-]")
        ts = int(timestamp_ms if timestamp_ms is not None else time.time() * 1000)
        payload = json.dumps({
            "api_key": self.api_key, "idempotency_key": idempotency_key, "timestamp": ts,
            "sign_version": SIGN_VERSION, "method": method, "path": path_with_query,
            "body_hash": b64url(hashlib.sha256(body).digest()),
        }, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        return {
            "EXN-API-KEY": self.api_key, "EXN-IDEMPOTENCY-KEY": idempotency_key, "EXN-TIMESTAMP": str(ts),
            "EXN-SIGN-VERSION": str(SIGN_VERSION), "EXN-DATA": b64url(payload), "EXN-SIGN": b64url(self._key.sign(payload)),
        }


def https_base(url: str, what: str) -> str:
    """An https base URL on an Exness domain, without credentials, path, query or fragment."""
    u = urlsplit((url or "").strip())
    host = (u.hostname or "").lower()
    ok_host = any(host == s or host.endswith("." + s) for s in ALLOWED_HOST_SUFFIXES)
    if (u.scheme != "https" or not host or u.username or u.password or u.path not in ("", "/") or u.query
            or u.fragment or not ok_host):
        raise BrokerError(f"{what} must be an https URL on exness.com or exness-api.com with no path "
                          f"(got {u.scheme or '?'}://{host or '?'}{u.path or ''})")
    return f"https://{u.netloc}"


def idempotency_key_for(client_order_id: str) -> str:
    """The engine's client_order_id when it fits Exness's key rules, else a stable hash of it."""
    cid = client_order_id.strip()
    if IDEM_RE.match(cid):
        return cid
    return "tt-" + hashlib.sha256(cid.encode()).hexdigest()[:40]


def clean_comment(s: str) -> str:
    return re.sub(r" +", " ", re.sub(r"[^A-Za-z0-9 _\-.:#]", "", s or "")).strip()[:31]


# ----- errors --------------------------------------------------------------------------------------
class ExnessApiError(BrokerError):
    """A definite answer from the API (or from the local rate limiter): the request was not executed."""

    def __init__(self, message: str, status: int = 0, code: int = 0, name: str = "",
                 retry_after: Optional[float] = None) -> None:
        super().__init__(message)
        self.status, self.code, self.name, self.retry_after = status, code, name, retry_after


class OutcomeUnknown(BrokerError):
    """A mutating request may or may not have reached the trading platform (timeout, lost reply, 5xx)."""


def _has_api_error_body(r: httpx.Response) -> bool:
    """True when the reply carries the API's own JSON error (a documented refusal), not an edge/proxy page."""
    if "json" not in r.headers.get("content-type", ""):
        return False
    try:
        data = r.json()
    except ValueError:
        return False
    return isinstance(data, dict) and ("error_message" in data or "code" in data)


def _error_from_response(r: httpx.Response) -> ExnessApiError:
    ctype = r.headers.get("content-type", "")
    retry_after: Optional[float] = None
    if r.headers.get("retry-after"):
        try:
            retry_after = float(r.headers["retry-after"])
        except ValueError:
            retry_after = None
    data: Any = None
    if "json" in ctype:
        try:
            data = r.json()
        except ValueError:
            data = None
    if isinstance(data, dict):
        if data.get("cloudflare_error") and str(data.get("error_code")) == "1010":
            return ExnessApiError("Exness edge refused this client (Cloudflare 1010). Stop and contact Exness "
                                  "support with the Ray ID and UTC time", r.status_code, 1010, "CLOUDFLARE_1010")
        code = int(data.get("code") or 0) if str(data.get("code") or "0").lstrip("-").isdigit() else 0
        name = str(data.get("error_message") or "")
        desc = str(data.get("description") or "")
        if data.get("retry_after") is not None and retry_after is None:
            try:
                retry_after = float(data["retry_after"])
            except (TypeError, ValueError):
                pass
        msg = f"Exness API {r.status_code} {name or 'error'} ({code})" + (f": {desc}" if desc else "")
        if code == 1001:
            msg += " (the signed timestamp must be close to server time: check that the PC clock is synced)"
        elif code == 1002:
            msg += " (check the key's account, allowed IPs and scope in API Management)"
        return ExnessApiError(msg, r.status_code, code, name, retry_after)
    if r.status_code == 403:
        return ExnessApiError("Exness returned 403 without an API error body (edge or gateway layer): check the "
                              "Gateway host from API Management, the allowed IPs of the key and the User-Agent",
                              403, 0, "HTTP_403")
    return ExnessApiError(f"Exness API HTTP {r.status_code}", r.status_code, 0, "", retry_after)


# ----- rate limiting -------------------------------------------------------------------------------
class _Window:
    """At most `limit` requests in any `window_s` seconds (the docs: count requests in the window)."""

    def __init__(self, limit: int, window_s: float) -> None:
        self.limit = max(1, int(limit))
        self.window = max(0.001, float(window_s))
        self.sent: deque[float] = deque()

    def wait(self, now: float) -> float:
        while self.sent and now - self.sent[0] >= self.window:
            self.sent.popleft()
        if len(self.sent) < self.limit:
            return 0.0
        return self.sent[0] + self.window - now

    def add(self, now: float) -> None:
        self.sent.append(now)


class RateLimiter:
    """Local accounting of the limits returned by GET .../limits (account-wide and per operation)."""

    DEFAULT = (10, 1.0)  # before the limits are known: discovery and the limits call itself

    def __init__(self, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep) -> None:
        self.clock, self.sleep = clock, sleep
        self._lock = threading.Lock()
        self.global_: _Window = _Window(*self.DEFAULT)
        self.ops: dict[str, _Window] = {}
        self.request_limits: dict[str, dict[str, Any]] = {}
        self.blocked_until: dict[str, float] = {}

    def configure(self, limits: dict[str, Any]) -> None:
        rest = (limits or {}).get("limits", {}).get("rest", {})
        with self._lock:
            g = rest.get("global_account_rate") or {}
            if g.get("limit") and g.get("window_seconds"):
                self.global_ = _Window(int(g["limit"]), float(g["window_seconds"]))
            for m in rest.get("methods") or []:
                op = m.get("api_operation_id")
                rl = m.get("rate_limit") or {}
                if op and rl.get("limit") and rl.get("window_seconds"):
                    self.ops[op] = _Window(int(rl["limit"]), float(rl["window_seconds"]))
                if op and isinstance(m.get("limits"), dict):
                    self.request_limits[op] = dict(m["limits"])

    def acquire(self, op: str, max_wait_s: float) -> None:
        deadline = self.clock() + max_wait_s
        while True:
            with self._lock:
                now = self.clock()
                w = max(self.global_.wait(now), self.ops[op].wait(now) if op in self.ops else 0.0,
                        self.blocked_until.get(op, 0.0) - now, self.blocked_until.get("*", 0.0) - now)
                if w <= 0:
                    self.global_.add(now)
                    if op in self.ops:
                        self.ops[op].add(now)
                    return
            if now + w > deadline:
                raise ExnessApiError(f"local rate limit for {op}: no capacity for {w:.1f}s, request not sent",
                                     429, 3015, "REQUEST_RATE_LIMIT", w)
            self.sleep(min(w, 0.5))

    def block(self, op: str, seconds: float) -> None:
        with self._lock:
            self.blocked_until[op] = max(self.blocked_until.get(op, 0.0), self.clock() + max(0.0, seconds))


# ----- small helpers ---------------------------------------------------------------------------------
def parse_ms(s: Any) -> int:
    if not s:
        return 0
    t = dt.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    if t.tzinfo is None:
        t = t.replace(tzinfo=dt.timezone.utc)
    return int(t.timestamp() * 1000)


def iso(ms: int, ceil: bool = False) -> str:
    """RFC 3339 UTC to the second. ceil=True for exclusive range ends, so nothing in the last second is lost."""
    s = -(-int(ms) // 1000) if ceil else int(ms) // 1000
    return dt.datetime.fromtimestamp(s, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def fnum(x: Any, default: float = 0.0) -> float:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return default
    return v if math.isfinite(v) else default


def fmt_price(x: float, digits: int) -> str:
    q = Decimal(repr(float(x))).quantize(Decimal(1).scaleb(-int(digits)), rounding=ROUND_HALF_UP)
    return format(q, "f")


def fmt_volume(v: float, step: float) -> str:
    step_d = Decimal(repr(float(step))).normalize()
    n = float(v) / float(step)
    k = round(n) if abs(n - round(n)) < 1e-6 else math.floor(n)
    q = (Decimal(int(k)) * step_d).quantize(step_d if step_d.as_tuple().exponent < 0 else Decimal(1))
    return format(q, "f")


def qs(pairs: list[tuple[str, Any]]) -> str:
    return "&".join(f"{quote(str(k), safe='')}={quote(str(v), safe='')}" for k, v in pairs if v is not None)


class _WsConn:
    """websockets' sync client behind the small interface the streams use (recv/send/close)."""

    def __init__(self, url: str, headers: dict[str, str], timeout: float) -> None:
        from websockets.sync.client import connect

        ua = headers.pop("User-Agent", USER_AGENT)
        kw: dict[str, Any] = dict(additional_headers=headers, subprotocols=[WS_SUBPROTOCOL], open_timeout=timeout,
                                  user_agent_header=ua, compression=None, max_size=8 * 1024 * 1024)
        try:
            self._c = connect(url, legacy=True, **kw)  # websockets >= 17: a plain connection, no deprecation path
        except TypeError:
            self._c = connect(url, **kw)

    def recv(self, timeout: float) -> str:
        from websockets.exceptions import ConnectionClosed

        try:
            m = self._c.recv(timeout=timeout)
        except ConnectionClosed as e:
            raise ConnectionError(f"websocket closed: {e}") from e
        return m.decode() if isinstance(m, bytes) else m

    def send(self, text: str) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            self._c.send(text)
        except ConnectionClosed as e:
            raise ConnectionError(f"websocket closed: {e}") from e

    def close(self) -> None:
        try:
            self._c.close()
        except Exception:  # noqa: BLE001
            pass


def default_ws_connect(url: str, headers: dict[str, str], timeout: float) -> _WsConn:
    return _WsConn(url, dict(headers), timeout)


class _Stream(threading.Thread):
    """One reconnecting WebSocket: sign the handshake, resubscribe on every open, back off on failure.
    The streams have no replay or resume, so each reconnect starts from a fresh snapshot (docs)."""

    def __init__(self, broker: "ExnessApiBroker", path: str, on_open: Callable[["_Stream"], None],
                 on_message: Callable[[Any], None], on_down: Callable[[], None], name: str) -> None:
        super().__init__(name=name, daemon=True)
        self.b, self.path, self.on_open, self.on_message, self.on_down = broker, path, on_open, on_message, on_down
        self.stop_evt = threading.Event()
        self.connected = False
        self.conn: Any = None
        self.opens = 0
        self.last_error = ""
        self._send_lock = threading.Lock()

    def run(self) -> None:
        backoff = self.b.ws_backoff_s
        while not self.stop_evt.is_set():
            started = time.monotonic()
            try:
                self.conn = self.b._ws_open(self.path)
                self.connected = True
                self.opens += 1
                self.on_open(self)
                while not self.stop_evt.is_set():
                    try:
                        raw = self.conn.recv(timeout=0.5)
                    except TimeoutError:
                        continue
                    try:
                        msg = json.loads(raw)
                    except (TypeError, ValueError):
                        continue
                    try:
                        self.on_message(msg)
                    except Exception as e:  # noqa: BLE001 - one bad message must not kill the stream
                        log.warning("exness %s message handling failed: %s", self.name, e)
            except Exception as e:  # noqa: BLE001
                self.last_error = f"{type(e).__name__}: {e}"
                if not self.stop_evt.is_set():
                    log.info("exness %s stream down: %s", self.name, self.last_error)
            finally:
                self.connected = False
                if self.conn is not None:
                    self.conn.close()
                self.conn = None
                try:
                    self.on_down()
                except Exception:  # noqa: BLE001
                    pass
            if self.stop_evt.is_set():
                break
            if time.monotonic() - started > 30:
                backoff = self.b.ws_backoff_s
            self.stop_evt.wait(backoff * (0.8 + 0.4 * random.random()))
            backoff = min(backoff * 2, 30.0)

    def send(self, obj: dict[str, Any]) -> bool:
        with self._send_lock:
            c = self.conn
            if c is None or not self.connected:
                return False
            try:
                c.send(json.dumps(obj, separators=(",", ":")))
                return True
            except Exception as e:  # noqa: BLE001
                log.info("exness %s send failed: %s", self.name, e)
                return False

    def stop(self) -> None:
        self.stop_evt.set()
        c = self.conn
        if c is not None:
            c.close()


@dataclass
class _Waiter:
    event: threading.Event = field(default_factory=threading.Event)
    message: Optional[dict[str, Any]] = None


# ----- the adapter -----------------------------------------------------------------------------------
class ExnessApiBroker(BrokerAdapter):
    def __init__(
        self,
        account_id: str | int,
        api_key: str,
        private_key: str,
        gateway_url: str,
        environment: str = "demo",
        account_kind: str = "demo",
        allow_live_trading: bool = False,
        allowed_symbols: Optional[list[str]] = None,
        transport: Optional[httpx.BaseTransport] = None,
        ws_connect: Callable[[str, dict[str, str], float], Any] = default_ws_connect,
        tag_store_path: Optional[str | Path] = None,
        request_timeout_s: float = 8.0,
        order_wait_s: float = 8.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        start_streams: bool = True,
    ) -> None:
        aid = str(account_id).strip()
        if not re.fullmatch(r"[1-9][0-9]{0,19}", aid) or int(aid) > 2 ** 64 - 1:
            raise BrokerError("Exness account id must be the trading account number (digits only)")
        if environment not in ("demo", "live"):
            raise BrokerError("environment must be demo or live")
        if environment == "live" and not (account_kind == "live" and allow_live_trading):
            raise BrokerError("live trading through the Exness API is off: it needs environment live, account kind "
                              "live and allow_live_trading in this account's settings. Use a demo/trial account first")
        self.account_id = aid
        self.environment = environment
        self.gateway = https_base(gateway_url, "Exness Gateway host")
        self.signer = Signer(api_key, private_key)
        self.allowed = {s.upper() for s in (allowed_symbols or []) if s}
        self.timeout = request_timeout_s
        self.order_wait_s = order_wait_s
        self.run_deadline_s = RUN_DEADLINE_S
        self.clock, self.sleep = clock, sleep
        self.limiter = RateLimiter(clock, sleep)
        self._http = httpx.Client(transport=transport, follow_redirects=False, timeout=request_timeout_s,
                                  headers={"User-Agent": USER_AGENT})
        self._ws_connect = ws_connect
        self._start_streams = start_streams
        self.ws_backoff_s = 1.0
        self.access_point = ""
        self.details: dict[str, Any] = {}
        self._details_at = 0.0
        self._names: set[str] = set()
        self._tradable: list[str] = []
        self._names_at = 0.0
        self._alias: dict[str, str] = {}
        self._cond: dict[str, tuple[float, dict[str, Any]]] = {}
        self._lock = threading.RLock()
        # trading state (from the Server Events snapshot + transaction events, or a REST snapshot)
        self._orders: dict[str, dict[str, Any]] = {}
        self._positions: dict[str, dict[str, Any]] = {}
        self._acct: dict[str, Any] = {}
        self._ws_snapshot = False
        self._rest_at = -1e9
        self._waiters: dict[str, _Waiter] = {}
        # ticks
        self._ticks: dict[str, Tick] = {}
        self._tick_hist: dict[str, deque[tuple[int, float]]] = {}
        self._tick_evt: dict[str, threading.Event] = {}
        self._tick_syms: set[str] = set()
        self._fallback: dict[str, tuple[float, Optional[Tick]]] = {}
        self._sub_seq = 0
        self._events: Optional[_Stream] = None
        self._tick_stream: Optional[_Stream] = None
        # client tags (the engine's client_order_id[:31]) for entities this terminal created: the API has
        # no comment on positions or deals, and the engine reconciles unknown outcomes by that tag
        self._tag_path = Path(tag_store_path) if tag_store_path else None
        self._tags: dict[str, str] = {}          # "pos:<id>" / "ord:<id>" -> tag
        self._idem_tag: dict[str, str] = {}       # idempotency key -> tag
        self._unresolved: dict[str, dict[str, Any]] = {}  # idem -> {tag, op, kind, body, t_ms}
        self._unresolved_checked = 0.0
        # swap fees and closing deals seen in deal history, keyed by deal id, so overlapping syncs never count
        # a fee twice: position id -> {deal id: (time ms, amount)} / {deal id: time ms}
        self._swap: dict[str, dict[str, tuple[int, float]]] = {}
        self._close_seen: dict[str, dict[str, int]] = {}
        self._load_tags()

    # ----- transport -------------------------------------------------------------------------------
    def _path(self, tpl: str, **kw: str) -> str:
        return tpl.format(a=self.account_id, **kw)

    def _raw(self, base: str, method: str, path_q: str, body: Optional[dict[str, Any]] = None,
             idem: str = "", timeout: Optional[float] = None) -> httpx.Response:
        data = b"" if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
        headers = self.signer.headers(method, path_q, data, idem)
        if data:
            headers["Content-Type"] = "application/json"
        kw: dict[str, Any] = {} if timeout is None else {"timeout": max(0.1, float(timeout))}
        return self._http.request(method, base + path_q, content=data or None, headers=headers, **kw)

    def _get(self, op: str, path_q: str, base: Optional[str] = None, attempts: int = 3,
             timeout: Optional[float] = None) -> Any:
        """A signed read. Retried with backoff on network errors, 5xx and short 429s (safe: GET).
        timeout bounds the limiter wait and the request (a trading call's deadline)."""
        base = base or self.access_point
        last: Optional[Exception] = None
        for i in range(attempts):
            self.limiter.acquire(op, 5.0 if timeout is None else max(0.0, min(5.0, timeout)))
            try:
                r = self._raw(base, "GET", path_q, timeout=timeout)
            except httpx.TransportError as e:
                last = BrokerError(f"Exness API {op}: network error {type(e).__name__}")
                self.sleep(0.3 * 2 ** i + random.random() * 0.1)
                continue
            if 200 <= r.status_code < 300:
                try:
                    return r.json()
                except ValueError as e:
                    raise BrokerError(f"Exness API {op}: response is not JSON") from e
            if 300 <= r.status_code < 400:
                raise BrokerError(f"Exness API {op}: unexpected redirect {r.status_code}, not followed")
            err = _error_from_response(r)
            last = err
            if r.status_code == 429 or err.code in (1, 1003, 3015):
                wait = err.retry_after if err.retry_after is not None else 1.0
                self.limiter.block(op, wait)
                if wait > 3.0 or i == attempts - 1:
                    raise err
                self.sleep(wait)
                continue
            if r.status_code in READ_RETRY_STATUS or err.code in READ_RETRY_CODES:
                self.sleep(0.3 * 2 ** i + random.random() * 0.1)
                continue
            raise err
        assert last is not None
        raise last

    def _mutate_once(self, op: str, method: str, path_q: str, body: Optional[dict[str, Any]], idem: str,
                     timeout: Optional[float] = None) -> dict[str, Any]:
        """One mutating request. ExnessApiError: definitely not executed. OutcomeUnknown: maybe executed."""
        self.limiter.acquire(op, 3.0 if timeout is None else max(0.0, min(3.0, timeout)))
        try:
            r = self._raw(self.access_point, method, path_q, body, idem, timeout=timeout)
        except (httpx.ConnectError, httpx.ConnectTimeout) as e:
            raise ExnessApiError(f"could not connect to Exness ({type(e).__name__}); nothing was sent") from e
        except httpx.TransportError as e:
            raise OutcomeUnknown(f"{op}: no reply from Exness ({type(e).__name__})") from e
        if r.status_code in (200, 202):
            try:
                return r.json()
            except ValueError:
                raise OutcomeUnknown(f"{op}: Exness replied {r.status_code} without a readable ACK")
        if r.status_code in (500, 502, 504):
            raise OutcomeUnknown(f"{op}: Exness HTTP {r.status_code}")
        if r.status_code >= 500 and not _has_api_error_body(r):
            # 503 or an edge/proxy 5xx page without the API's own error: it may have reached the platform
            raise OutcomeUnknown(f"{op}: Exness HTTP {r.status_code} without an API error body")
        err = _error_from_response(r)
        if r.status_code == 429:
            self.limiter.block(op, err.retry_after if err.retry_after is not None else 1.0)
        raise err

    def _ws_open(self, path: str) -> Any:
        url = "wss://" + self.access_point[len("https://"):] + path
        headers = self.signer.headers("GET", path)
        headers["User-Agent"] = USER_AGENT
        return self._ws_connect(url, headers, 10.0)

    # ----- connection --------------------------------------------------------------------------------
    def connect(self) -> AccountInfo:
        found = self._get("getTradingAccessPoint", f"/v1/trading/access-point?{qs([('account_id', self.account_id)])}",
                          base=self.gateway)
        ap = found.get("access_point") if isinstance(found, dict) else None
        if not isinstance(ap, str) or not ap:
            raise BrokerError("Exness discovery returned no access_point")
        self.access_point = https_base(ap, "Exness Access Point")
        self.limiter.configure(self._get("getLimits", self._path("/v1/configuration/accounts/{a}/limits")))
        self._load_details(force=True)
        is_demo = bool(self.details.get("is_demo"))
        if self.environment == "demo" and not is_demo:
            raise BrokerError(f"Exness account {self.account_id} is a REAL account but this terminal account is set to "
                              "demo. Use a demo/trial account, or set environment live deliberately")
        if self.environment == "live" and is_demo:
            raise BrokerError(f"Exness account {self.account_id} is a demo account but the settings say live")
        self._load_names(force=True)
        if self._start_streams:
            self._events = _Stream(self, self._path(EVENTS_PATH), self._events_open, self._on_event,
                                   self._events_down, f"exness-events-{self.account_id}")
            self._tick_stream = _Stream(self, self._path(TICKS_PATH), self._ticks_open, self._on_tick_msg,
                                        lambda: None, f"exness-ticks-{self.account_id}")
            self._events.start()
            self._tick_stream.start()
            end = self.clock() + 3.0
            while self.clock() < end and not self._ws_snapshot:
                self.sleep(0.05)
        if not self._ws_snapshot:
            self._rest_snapshot()
        return self.account_info()

    def shutdown(self) -> None:
        for s in (self._events, self._tick_stream):
            if s is not None:
                s.stop()
        self._http.close()

    def _load_details(self, force: bool = False) -> None:
        if not force and self.clock() - self._details_at < 300:
            return
        self.details = self._get("getAccountDetails", self._path("/v1/configuration/accounts/{a}/account"))
        self._details_at = self.clock()

    def _load_names(self, force: bool = False) -> None:
        if not force and self.clock() - self._names_at < 600:
            return
        allr = self._get("getAvailableInstrumentList", self._path("/v1/configuration/accounts/{a}/instruments"))
        tr = self._get("getAvailableInstrumentList",
                       self._path("/v1/configuration/accounts/{a}/instruments") + "?tradable_only=true")
        self._names = set(allr.get("instruments") or [])
        self._tradable = list(tr.get("instruments") or [])
        self._names_at = self.clock()

    # ----- trading state ------------------------------------------------------------------------------
    def _ws_ok(self) -> bool:
        return bool(self._events is not None and self._events.connected and self._ws_snapshot)

    def _apply_snapshot(self, snap: dict[str, Any]) -> None:
        with self._lock:
            self._orders = {str(o["order_id"]): o for o in snap.get("orders") or [] if o.get("order_id") is not None}
            self._positions = {str(p["position_id"]): p for p in snap.get("positions") or []
                               if p.get("position_id") is not None and p.get("state", "open") == "open"}
            if isinstance(snap.get("account_state"), dict):
                self._acct.update(snap["account_state"])

    def _rest_snapshot(self, attempts: int = 3, timeout: Optional[float] = None) -> None:
        snap = self._get("getTradingStateSnapshot", self._path("/v1/trading/accounts/{a}/snapshot"),
                         attempts=attempts, timeout=timeout)
        self._apply_snapshot(snap)
        self._rest_at = self.clock()
        self._tag_unclaimed()

    def _ensure_state(self, max_age_s: float = 1.0) -> None:
        if self._ws_ok():
            return
        if self.clock() - self._rest_at >= max_age_s:
            self._rest_snapshot()

    def _events_open(self, s: _Stream) -> None:
        self._ws_snapshot = False
        s.send({"id": f"tx-{uuid.uuid4().hex[:8]}", "subscribe": {"event": "transactions"}})
        s.send({"id": f"as-{uuid.uuid4().hex[:8]}", "subscribe": {"event": "account_state"}})

    def _events_down(self) -> None:
        self._ws_snapshot = False

    def _on_event(self, msg: Any) -> None:
        if not isinstance(msg, dict):
            return
        et = msg.get("event_type")
        if et == "trading_state_snapshot":
            self._apply_snapshot(msg.get("payload") or {})
            self._ws_snapshot = True
            self._tag_unclaimed()
        elif et == "transaction_event":
            self._apply_transaction(msg)
        elif et == "account_state_event":
            st = (msg.get("payload") or {}).get("account_state")
            if isinstance(st, dict):
                with self._lock:
                    self._acct.update(st)
        elif "code" in msg and "error_message" in msg:
            log.warning("exness events stream error %s %s", msg.get("code"), msg.get("error_message"))

    def _apply_transaction(self, msg: dict[str, Any]) -> None:
        p = msg.get("payload") or {}
        crid = msg.get("client_request_id")
        tag = self._idem_tag.get(crid or "")
        with self._lock:
            if msg.get("status", "success") == "success":
                for o in p.get("orders") or []:
                    oid = str(o.get("order_id"))
                    if o.get("state") in ("placed", "pending_new"):
                        self._orders[oid] = {**self._orders.get(oid, {}), **o}
                    else:
                        self._orders.pop(oid, None)
                    if tag and o.get("order_type") in ("limit", "stop"):
                        self._tags[f"ord:{oid}"] = tag
                    if tag and o.get("position_id") and o.get("order_type") == "market":
                        self._tags[f"pos:{o['position_id']}"] = tag
                for q in p.get("positions") or []:
                    pid = str(q.get("position_id"))
                    if q.get("state") == "closed":
                        self._positions.pop(pid, None)
                        for k in [k for k, o in self._orders.items() if str(o.get("position_id")) == pid]:
                            self._orders.pop(k, None)
                    else:
                        self._positions[pid] = {**self._positions.get(pid, {}), **q}
                for d in p.get("deals") or []:
                    if tag and d.get("type") == "open" and d.get("position_id"):
                        self._tags[f"pos:{d['position_id']}"] = tag
                if isinstance(p.get("account_state"), dict):
                    self._acct.update(p["account_state"])
            if crid and crid in self._unresolved and msg.get("status"):
                self._unresolved.pop(crid, None)
            w = self._waiters.get(crid or "")
        if tag:
            self._save_tags()
        if w is not None:
            w.message = msg
            w.event.set()

    # ----- tags (persisted so a restart still reconciles) ----------------------------------------------
    def _load_tags(self) -> None:
        if not self._tag_path or not self._tag_path.exists():
            return
        try:
            data = json.loads(self._tag_path.read_text(encoding="utf-8"))
            self._tags = dict(data.get("tags") or {})
            self._idem_tag = dict(data.get("idem") or {})
            self._unresolved = dict(data.get("unresolved") or {})
        except Exception as e:  # noqa: BLE001
            log.warning("exness tag file unreadable: %s", e)

    def _save_tags(self) -> None:
        if not self._tag_path:
            return
        with self._lock:
            tags = dict(list(self._tags.items())[-3000:])
            idem = dict(list(self._idem_tag.items())[-3000:])
            data = {"tags": tags, "idem": idem, "unresolved": dict(self._unresolved)}
        try:
            self._tag_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._tag_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data), encoding="utf-8")
            tmp.replace(self._tag_path)
        except OSError as e:
            log.warning("exness tag file not written: %s", e)

    def _tag_unclaimed(self) -> None:
        """Requests whose outcome was lost: tag the matching new position/order once it shows up."""
        if not self._unresolved:
            return
        changed = False
        with self._lock:
            for idem, u in list(self._unresolved.items()):
                if int(u.get("t_ms", 0)) < int(time.time() * 1000) - 86_400_000:  # any kind: expires after a day
                    self._unresolved.pop(idem, None)
                    changed = True
                    continue
                if idem in self._waiters:
                    continue  # still in flight: its own result tags it (no guessing from look-alikes)
                body = u.get("body") or {}
                if u.get("kind") not in ("market", "pending") or not body.get("instrument"):
                    continue
                pool = self._positions if u["kind"] == "market" else self._orders
                key = "pos" if u["kind"] == "market" else "ord"
                for eid, e in pool.items():
                    if f"{key}:{eid}" in self._tags or e.get("instrument") != body.get("instrument"):
                        continue
                    if (e.get("direction") != body.get("side") or abs(fnum(e.get("volume")) - fnum(body.get("volume"))) > 1e-9
                            or parse_ms(e.get("create_time")) < int(u.get("t_ms", 0)) - 5_000):
                        continue
                    self._tags[f"{key}:{eid}"] = u["tag"]
                    self._unresolved.pop(idem, None)
                    changed = True
                    break
        if changed:
            self._save_tags()

    def _check_unresolved(self) -> None:
        """Ask the operation status of requests that are still unresolved (at most every 5 s)."""
        if not self._unresolved or self.clock() - self._unresolved_checked < 5.0:
            return
        self._unresolved_checked = self.clock()
        for idem, u in list(self._unresolved.items()):
            if not u.get("op"):
                continue
            try:
                st = self._get("getOperationStatus",
                               self._path("/v1/trading/accounts/{a}/operations/{o}", o=str(u["op"])), attempts=1)
            except BrokerError:
                continue
            if st.get("status") in ("rejected", "failed"):
                with self._lock:
                    self._unresolved.pop(idem, None)
                self._save_tags()

    # ----- ticks ------------------------------------------------------------------------------------
    def _ticks_open(self, s: _Stream) -> None:
        with self._lock:
            syms = sorted(self._tick_syms)
        if syms:
            self._sub_seq += 1
            s.send({"id": f"ticks-{self._sub_seq}", "subscribe": {"event": "ticks", "instruments": syms,
                                                                   "send-last-ticks-on-subscribe": True}})

    def _on_tick_msg(self, msg: Any) -> None:
        items = msg if isinstance(msg, list) else (msg.get("ticks") if isinstance(msg, dict) and isinstance(msg.get("ticks"), list) else [msg])
        for t in items:
            if not isinstance(t, dict):
                continue
            if "code" in t and "error_message" in t:
                log.warning("exness ticks stream error %s %s", t.get("code"), t.get("error_message"))
                continue
            payload = t.get("payload") if isinstance(t.get("payload"), dict) else t
            sym = payload.get("instrument")
            if not sym or payload.get("bid") is None or payload.get("ask") is None:
                continue
            ms = parse_ms(payload.get("timestamp")) or int(time.time() * 1000)
            tick = Tick(symbol=sym, bid=fnum(payload["bid"]), ask=fnum(payload["ask"]), time_ms=ms)
            with self._lock:
                self._ticks[sym] = tick
                self._tick_hist.setdefault(sym, deque(maxlen=100_000)).append((ms, tick.bid))
                ev = self._tick_evt.get(sym)
            if ev is not None:
                ev.set()

    def _watch(self, sym: str) -> None:
        with self._lock:
            if sym in self._tick_syms:
                return
            self._tick_syms.add(sym)
            self._tick_evt.setdefault(sym, threading.Event())
        s = self._tick_stream
        if s is not None:
            self._sub_seq += 1
            s.send({"id": f"ticks-{self._sub_seq}", "subscribe": {"event": "ticks", "instruments": [sym],
                                                                   "send-last-ticks-on-subscribe": True}})

    # ----- symbols and instruments ------------------------------------------------------------------
    def _resolve(self, sym: str) -> str:
        if sym in self._names:
            return sym
        if sym in self._alias:
            return self._alias[sym]
        self._load_names()
        if sym in self._names:
            return sym
        up = sym.upper()
        cands = sorted(n for n in self._names if n.upper().startswith(up) and 0 < len(n) - len(sym) <= 2)
        if len(cands) == 1:
            self._alias[sym] = cands[0]
            return cands[0]
        hint = f" (did you mean {', '.join(cands[:4])}?)" if cands else ""
        raise BrokerError(f"{sym} is not offered on this Exness account through the API{hint}")

    def symbols(self) -> list[str]:
        self._load_names()
        out = self._tradable or sorted(self._names)
        return [s for s in out if not self.allowed or s.upper() in self.allowed]

    def _conditions(self, sym: str) -> dict[str, Any]:
        hit = self._cond.get(sym)
        if hit and self.clock() - hit[0] < 300:
            return hit[1]
        c = self._get("getInstrumentCondition",
                      self._path("/v1/configuration/accounts/{a}/instruments/{i}/conditions", i=quote(sym, safe="")))
        self._cond[sym] = (self.clock(), c)
        return c

    def _pair(self, a: str, b: str, suffix: str) -> Optional[str]:
        for s in dict.fromkeys((suffix, "")):
            if f"{a}{b}{s}" in self._names:
                return f"{a}{b}{s}"
        return None

    def _rate(self, frm: str, to: str, buy: bool, suffix: str, blocking: bool, depth: int = 0) -> Optional[float]:
        """Conversion rate per the docs' rules: direct pair, reverse pair, then two steps through USD.
        buy=True is ConversionDirection Buy (ask, or 1/bid in reverse); False is Sell (bid, or 1/ask)."""
        frm, to = frm.upper(), to.upper()
        if frm == to:
            return 1.0
        d = self._pair(frm, to, suffix)
        if d:
            t = self._tick_for(d, blocking)
            return None if t is None else (t.ask if buy else t.bid)
        r = self._pair(to, frm, suffix)
        if r:
            t = self._tick_for(r, blocking)
            if t is None:
                return None
            px = t.bid if buy else t.ask
            return 1.0 / px if px > 0 else None
        if depth == 0 and "USD" not in (frm, to):
            a = self._rate(frm, "USD", buy, suffix, blocking, 1)
            b = self._rate("USD", to, buy, suffix, blocking, 1)
            return a * b if a and b else None
        return None

    def _suffix(self, sym: str, c: dict[str, Any]) -> str:
        bq = f"{c.get('base_currency', '')}{c.get('quote_currency', '')}".upper()
        return sym[len(bq):] if bq and sym.upper().startswith(bq) else ""

    def instrument(self, symbol: str) -> Instrument:
        sym = self._resolve(symbol)
        c = self._conditions(sym)
        digits = int(c.get("point_digits") if c.get("point_digits") is not None else 5)
        tick_size = 10.0 ** -digits
        contract = fnum(c.get("contract_size"), 1.0) or 1.0
        currency = str((self.details.get("settings") or {}).get("currency") or "USD")
        quote_ccy = str(c.get("quote_currency") or currency)
        suffix = self._suffix(sym, c)
        rates = [self._rate(quote_ccy, currency, b, suffix, blocking=True) for b in (True, False)]
        if any(r is None or r <= 0 for r in rates):
            raise BrokerError(f"cannot convert {quote_ccy} to {currency} for {sym}: no conversion pair with prices")
        rate = max(r for r in rates if r)  # the loss side: never under-state the money per tick
        return Instrument(
            broker_symbol=sym, canonical=symbol, digits=digits, tick_size=tick_size,
            tick_value=tick_size * contract * rate, contract_size=contract,
            min_lot=fnum(c.get("volume_min"), 0.01) or 0.01, lot_step=fnum(c.get("volume_step"), 0.01) or 0.01,
            max_lot=fnum(c.get("volume_max"), 100.0) or 100.0,
            stops_level_points=0,  # the API publishes no stops level; the server rejects too-close stops (5005)
        )

    # ----- reads --------------------------------------------------------------------------------------
    def _tick_for(self, sym: str, blocking: bool) -> Optional[Tick]:
        self._watch(sym)
        with self._lock:
            t = self._ticks.get(sym)
        if t is not None or not blocking:
            return t
        # no live quote (closed market, or the stream is still connecting): wait and fall back to candles,
        # but at most once per 10 s per symbol, so a closed market never turns tick polling into REST calls
        last = self._fallback.get(sym)
        if last is not None and self.clock() - last[0] < 10.0:
            return last[1]
        ev = self._tick_evt.get(sym)
        if ev is not None and self._tick_stream is not None and self._tick_stream.connected:
            ev.wait(2.0)
            with self._lock:
                t = self._ticks.get(sym)
            if t is not None:
                return t
        t = self._tick_from_candles(sym)
        self._fallback[sym] = (self.clock(), t)
        return t

    def _tick_from_candles(self, sym: str) -> Optional[Tick]:
        """No live tick yet: the last S1 bid/ask candle of the last two minutes (its time shows its age)."""
        now = int(time.time() * 1000)
        q = qs([("instrument", sym), ("price_type", "both"), ("timeframe", "S1"), ("from", iso(now - 120_000)),
                ("to", iso(now + 1000))])
        try:
            data = self._get("getCandleHistory", self._path("/v1/market-data/accounts/{a}/candles") + "?" + q, attempts=2)
        except BrokerError:
            return None
        cs = [c for c in data.get("candles") or [] if isinstance(c.get("bid"), dict) and isinstance(c.get("ask"), dict)]
        if not cs:
            return None
        last = cs[-1]
        return Tick(symbol=sym, bid=fnum(last["bid"].get("close")), ask=fnum(last["ask"].get("close")),
                    time_ms=parse_ms(last.get("time")) + 999)

    def tick(self, symbol: str) -> Tick:
        sym = self._resolve(symbol)
        t = self._tick_for(sym, blocking=True)
        if t is None or t.bid <= 0 or t.ask <= 0:
            raise BrokerError(f"no quotes for {sym} from Exness (market closed?)")
        return t.model_copy(update={"symbol": sym})

    def _sl_tp(self, pid: str) -> tuple[Optional[float], Optional[float]]:
        for o in self._orders.values():
            if o.get("order_type") == "sltp" and str(o.get("position_id")) == pid:
                return (fnum(o.get("stop_loss_price")) or None, fnum(o.get("take_profit_price")) or None)
        return None, None

    def _floating(self, p: dict[str, Any]) -> Optional[float]:
        """Floating P/L per the docs: volume*(bid-open)*contract*ProfitRate (buy), (open-ask) for sell."""
        sym = p.get("instrument") or ""
        hit = self._cond.get(sym)
        if hit is None:
            return None
        c = hit[1]
        t = self._tick_for(sym, blocking=False)
        if t is None:
            return None
        vol, open_px, contract = fnum(p.get("volume")), fnum(p.get("open_price")), fnum(c.get("contract_size"), 1.0)
        buy = p.get("direction") == "buy"
        raw = vol * ((t.bid - open_px) if buy else (open_px - t.ask)) * contract
        currency = str((self.details.get("settings") or {}).get("currency") or "USD")
        if str(c.get("calc_mode", "forex")).startswith("forex"):
            direction_buy = buy
        else:
            direction_buy = raw < 0  # CFD: profitable -> Sell, losing -> Buy
        rate = self._rate(str(c.get("quote_currency") or currency), currency, direction_buy, self._suffix(sym, c), False)
        return None if rate is None else raw * rate

    def positions(self) -> list[Position]:
        self._ensure_state()
        self._check_unresolved()
        with self._lock:
            items = list(self._positions.items())
        out = []
        for pid, p in items:
            sym = p.get("instrument") or ""
            if sym and sym not in self._cond:
                try:
                    self._conditions(sym)
                except BrokerError:
                    pass
            sl, tp = self._sl_tp(pid)
            pnl = self._floating(p)
            out.append(Position(
                ticket=int(pid), symbol=sym, side=Side.BUY if p.get("direction") == "buy" else Side.SELL,
                volume=fnum(p.get("volume")), open_price=fnum(p.get("open_price")), sl=sl, tp=tp,
                profit=round(pnl, 2) if pnl is not None else 0.0, open_time_ms=parse_ms(p.get("create_time")),
                comment=self._tags.get(f"pos:{pid}", ""),
            ))
        return out

    def pending_orders(self) -> list[PendingOrder]:
        self._ensure_state()
        with self._lock:
            items = list(self._orders.items())
        out = []
        for oid, o in items:
            if o.get("order_type") not in ("limit", "stop") or o.get("state") not in ("placed", "pending_new", None):
                continue
            out.append(PendingOrder(
                ticket=int(oid), symbol=o.get("instrument") or "", side=Side.BUY if o.get("direction") == "buy" else Side.SELL,
                type=OrderType.LIMIT if o["order_type"] == "limit" else OrderType.STOP, volume=fnum(o.get("volume")),
                price=fnum(o.get("price")), sl=fnum(o.get("stop_loss_price")) or None,
                tp=fnum(o.get("take_profit_price")) or None, time_ms=parse_ms(o.get("create_time")),
                comment=self._tags.get(f"ord:{oid}", ""),
            ))
        return out

    def account_info(self) -> AccountInfo:
        self._ensure_state()
        try:
            self._load_details()
        except BrokerError as e:
            log.info("exness account details refresh failed: %s", e)
        s = self.details.get("settings") or {}
        with self._lock:
            a = dict(self._acct)
            pos = list(self._positions.values())
        balance, reported, used = fnum(a.get("balance")), fnum(a.get("equity")), fnum(a.get("used_margin"))
        equity = reported
        if pos:
            pnls = [self._floating(p) for p in pos]
            if all(x is not None for x in pnls):  # docs: compute equity locally per tick, reconcile with events
                equity = round(balance + sum(pnls), 2)  # type: ignore[arg-type]
        lev = str(a.get("leverage") or s.get("leverage") or "0")
        return AccountInfo(
            login=int(self.account_id), server=f"Exness API {'demo' if self.details.get('is_demo') else 'REAL'}",
            currency=str(s.get("currency") or "USD"), balance=balance, equity=equity, margin=used,
            margin_free=round(equity - used, 2), leverage=int(lev) if lev.isdigit() else 0,
            trade_mode=0 if self.details.get("is_demo") else 2,
        )

    def deals(self, from_ms: int, to_ms: int) -> list[Deal]:
        lim = self.limiter.request_limits.get("getDealsHistory", {})
        now = int(time.time() * 1000)
        if lim.get("history_age_days"):
            from_ms = max(from_ms, now - int(lim["history_age_days"]) * 86_400_000 + 60_000)
        to_ms = min(to_ms, now)
        if to_ms <= from_ms:
            return []
        span = int(lim["history_range_days"]) * 86_400_000 if lim.get("history_range_days") else to_ms - from_ms
        raw: list[dict[str, Any]] = []
        start = from_ms
        base = self._path("/v1/history/accounts/{a}/deals")
        while start < to_ms:
            end = min(to_ms, start + span)
            path = base + "?" + qs([("from", iso(start)), ("to", iso(end, ceil=True)), ("limit", 200)])
            for _ in range(500):
                page = self._get("getDealsHistory", path)
                raw.extend(i.get("deal") or {} for i in page.get("items") or [])
                cur = page.get("next_cursor")
                if not cur or page.get("has_more") is False:
                    break
                path = base + "?" + qs([("cursor", cur), ("limit", 200)])
            start = end
        seen: set[str] = set()
        out: list[Deal] = []
        for d in raw:
            did = str(d.get("deal_id") or "")
            if not did or did in seen:
                continue
            seen.add(did)
            typ = d.get("type")
            pid = str(d.get("position_id") or "0")
            if typ == "swap_fee" and pid != "0":
                self._swap.setdefault(pid, {})[did] = (parse_ms(d.get("create_time")),
                                                       fnum((d.get("profit") or {}).get("amount")))
                continue
            if typ not in ("open", "close"):
                continue  # balance, fees, dividends: not trades
            out.append(Deal(
                deal_id=int(did), position_id=int(pid), order_ticket=int(d.get("order_id") or 0),
                symbol=d.get("instrument") or "", side=Side.BUY if d.get("direction") == "buy" else Side.SELL,
                entry="in" if typ == "open" else "out", volume=fnum(d.get("volume")), price=fnum(d.get("price")),
                time_ms=parse_ms(d.get("create_time")), commission=-abs(fnum(d.get("commission"))),
                profit=fnum((d.get("profit") or {}).get("amount")),
                comment=self._tags.get(f"pos:{pid}", "") if typ == "open" else "",
            ))
        for x in out:
            if x.entry == "out":
                self._close_seen.setdefault(str(x.position_id), {})[str(x.deal_id)] = x.time_ms
        for x in out:  # each swap fee goes with the position's first closing deal at or after it
            pid = str(x.position_id)
            if x.entry != "out" or pid not in self._swap:
                continue
            key = (x.time_ms, x.deal_id)
            prev = max(((t, int(i)) for i, t in self._close_seen.get(pid, {}).items() if (t, int(i)) < key),
                       default=None)
            x.swap = round(sum(a for t, a in self._swap[pid].values()
                               if t <= x.time_ms and (prev is None or t > prev[0])), 2)
        for mem in (self._swap, self._close_seen):  # bounded memory: the newest positions only
            while len(mem) > 5000:
                mem.pop(next(iter(mem)))
        out.sort(key=lambda x: (x.time_ms, x.deal_id))
        return out

    # ----- candles ------------------------------------------------------------------------------------
    def _candles(self, sym: str, tf: str, from_ms: Optional[int], to_ms: Optional[int], limit: int,
                 price_type: str = "bid", max_pages: int = 20) -> list[dict[str, Any]]:
        maxc = int(self.limiter.request_limits.get("getCandleHistory", {}).get("max_candles_per_request") or 1000)
        base = self._path("/v1/market-data/accounts/{a}/candles")
        got: dict[int, dict[str, Any]] = {}
        if from_ms is not None:
            start, end = from_ms, (to_ms if to_ms is not None else int(time.time() * 1000) + 60_000)
            for _ in range(max_pages):
                q = qs([("instrument", sym), ("price_type", price_type), ("timeframe", tf), ("from", iso(start)),
                        ("count", maxc)])
                cs = self._get("getCandleHistory", base + "?" + q).get("candles") or []
                new = [c for c in cs if parse_ms(c.get("time")) < end]
                for c in new:
                    got[parse_ms(c.get("time"))] = c
                if len(cs) < maxc or not new or parse_ms(cs[-1].get("time")) >= end:
                    break
                start = parse_ms(cs[-1].get("time")) + 1000
        else:
            end = to_ms if to_ms is not None else int(time.time() * 1000) + 60_000
            want = max(1, limit or 1000)
            for _ in range(max_pages):
                n = min(maxc, want - len(got))
                if n <= 0:
                    break
                q = qs([("instrument", sym), ("price_type", price_type), ("timeframe", tf), ("from", iso(end)),
                        ("count", -n)])
                cs = self._get("getCandleHistory", base + "?" + q).get("candles") or []
                before = len(got)
                for c in cs:
                    got[parse_ms(c.get("time"))] = c
                if not cs or len(got) == before:
                    break
                end = min(parse_ms(c.get("time")) for c in cs)
        return [got[k] for k in sorted(got)]

    def bars(self, symbol: str, timeframe: str, from_ms: Optional[int], to_ms: Optional[int], limit: int) -> list[Bar]:
        sym = self._resolve(symbol)
        tf = normalize_timeframe(timeframe)
        native = NATIVE_TF.get(tf)
        base_tf = native or AGG_BASE.get(tf)
        if base_tf is None:
            raise BrokerError(f"the Exness API has no {timeframe} candles")
        mult = 1 if native else int(tf) // TF_MINUTES[base_tf]
        cs = self._candles(sym, base_tf, from_ms, to_ms, (limit or 1000) * mult)
        bars = [Bar(time=parse_ms(c.get("time")), open=fnum(c.get("open")), high=fnum(c.get("high")),
                    low=fnum(c.get("low")), close=fnum(c.get("close")), volume=fnum(c.get("volume"))) for c in cs]
        if not native:
            from .sim import aggregate
            bars = aggregate([[b.time, b.open, b.high, b.low, b.close, b.volume] for b in bars], int(tf), from_ms,
                             to_ms, 0)
        if to_ms is not None:
            bars = [b for b in bars if b.time <= to_ms]
        return bars[-limit:] if limit else bars

    def ticks(self, symbol: str, from_ms: int, to_ms: int, max_count: int) -> list[tuple[int, float]]:
        """The API has no tick history. Past seconds come from S1 bid candles (kept 1 day by Exness),
        each as four pseudo-ticks (open, high/low, low/high, close) inside its second; then the live ticks
        this session recorded. Seconds charts are exact in OHLC; tick-count charts are approximate."""
        sym = self._resolve(symbol)
        self._watch(sym)
        now = int(time.time() * 1000)
        start = max(from_ms, now - 86_400_000 + 60_000)
        out: list[tuple[int, float]] = []
        last_end = start
        if start < to_ms:
            for c in self._candles(sym, "S1", start, to_ms, 0, max_pages=10):
                t = parse_ms(c.get("time"))
                o, h, lo, cl = (fnum(c.get(k)) for k in ("open", "high", "low", "close"))
                mid = (h, lo) if cl < o else (lo, h)
                out += [(t, o), (t + 250, mid[0]), (t + 500, mid[1]), (t + 750, cl)]
                last_end = t + 1000
        with self._lock:
            live = [x for x in self._tick_hist.get(sym, ()) if max(last_end, from_ms) <= x[0] <= to_ms]
        out += live
        return out[-max_count:] if max_count else out

    # ----- trading -----------------------------------------------------------------------------------
    def _trade_allowed(self, opening: bool) -> Optional[str]:
        s = self.details.get("settings") or {}
        if s.get("trade_mode") == "trading_disabled":
            return "trading is disabled on this Exness account (trade_mode trading_disabled)"
        if opening and s.get("account_status") == "close_only":
            return "this Exness account is close-only: no new positions or pending orders"
        return None

    def _register(self, idem: str, tag: str = "") -> _Waiter:
        w = _Waiter()
        with self._lock:
            self._waiters[idem] = w
            if tag:
                self._idem_tag[idem] = tag
        return w

    def _ids(self) -> tuple[set[str], set[str]]:
        with self._lock:
            return set(self._positions), set(self._orders)

    def _run(self, kind: str, op: str, method: str, path_q: str, body: Optional[dict[str, Any]], idem: str,
             tag: str, effect: Callable[[tuple[set[str], set[str]]], Optional[OrderResult]]) -> OrderResult:
        """One trading call, ended by run_deadline_s with a result or BrokerError("outcome unknown").
        The request is recorded as unresolved on disk BEFORE it is sent (a crash or a killed worker mid-flight
        still leaves the record for reconciliation) and the record is dropped only on a definite result."""
        t0 = int(time.time() * 1000)
        deadline = self.clock() + self.run_deadline_s

        def left() -> float:
            return deadline - self.clock()

        waiter = self._register(idem, tag)
        self._remember_unresolved(idem, tag, None, kind, body, t0)
        try:
            before = self._ids()
            try:
                ack = self._mutate_once(op, method, path_q, body, idem, timeout=min(self.timeout, left()))
            except ExnessApiError as e:
                self._resolved(idem)
                return OrderResult(ok=False, retcode=e.code or e.status, message=str(e), t_engine_ms=t0)
            except OutcomeUnknown as first:
                # never resend before checking whether the first request took effect
                if waiter.event.is_set():
                    self._resolved(idem)
                    return self._from_event(kind, waiter.message or {}, t0)
                if left() < 0.5:
                    raise self._still_unknown(idem, tag, None, kind, body, t0,
                                              f"outcome unknown: {first}; no time left to check it") from first
                try:
                    self._rest_snapshot(attempts=1, timeout=min(self.timeout, left()))
                    hit = effect(before)
                except BrokerError:
                    hit = None
                if hit is not None:
                    self._resolved(idem)
                    hit.t_engine_ms = t0
                    hit.message = (hit.message + "; " if hit.message else "") + "confirmed from account state after a lost reply"
                    return hit
                if waiter.event.is_set():
                    self._resolved(idem)
                    return self._from_event(kind, waiter.message or {}, t0)
                if left() < 0.5:
                    raise self._still_unknown(idem, tag, None, kind, body, t0,
                                              f"outcome unknown: {first}; not visible yet and no time left to "
                                              "re-send it. Check positions before sending again") from first
                # not visible: resend with the SAME key and payload; Exness executes a key at most once
                try:
                    ack = self._mutate_once(op, method, path_q, body, idem, timeout=min(self.timeout, left()))
                except ExnessApiError as e:
                    if e.status == 409 or e.name.startswith("REQUEST_IDEMPOTENCY") or e.status not in (400, 404, 422):
                        # the re-send proves nothing about the first request (refused key, rate limit, edge,
                        # auth, no connection): its outcome stays unknown
                        raise self._still_unknown(idem, tag, None, kind, body, t0,
                                                  f"outcome unknown: {first}; the retry was refused ({e})") from e
                    self._resolved(idem)  # the same payload is invalid: the first was refused the same way
                    return OrderResult(ok=False, retcode=e.code or e.status, message=str(e), t_engine_ms=t0)
                except OutcomeUnknown as e:
                    raise self._still_unknown(idem, tag, None, kind, body, t0,
                                              f"outcome unknown: {first}; retry with the same key also got no reply "
                                              f"({e}). Check positions before sending again") from e
            res = self._await(kind, idem, ack, waiter, before, effect, t0, tag, body, deadline)
            self._resolved(idem)  # _await returns only definite results (it raises when unknown)
            return res
        finally:
            with self._lock:
                self._waiters.pop(idem, None)

    def _still_unknown(self, idem: str, tag: str, op: Optional[str], kind: str, body: Optional[dict[str, Any]],
                       t0: int, message: str) -> BrokerError:
        self._remember_unresolved(idem, tag, op, kind, body, t0)
        return BrokerError(message)

    def _resolved(self, idem: str) -> None:
        with self._lock:
            had = self._unresolved.pop(idem, None) is not None
        if had:
            self._save_tags()

    def _remember_unresolved(self, idem: str, tag: str, op: Optional[str], kind: str, body: Optional[dict[str, Any]],
                             t0: int) -> None:
        with self._lock:
            self._unresolved[idem] = {"tag": tag, "op": op, "kind": kind, "body": body or {}, "t_ms": t0}
            if tag:
                self._idem_tag[idem] = tag
        self._save_tags()

    def _await(self, kind: str, idem: str, ack: dict[str, Any], waiter: _Waiter, before: tuple[set[str], set[str]],
               effect: Callable[[tuple[set[str], set[str]]], Optional[OrderResult]], t0: int, tag: str,
               body: Optional[dict[str, Any]], run_deadline: Optional[float] = None) -> OrderResult:
        op = str(ack.get("operation_id") or "")
        t_ack = int(time.time() * 1000)
        deadline = self.clock() + self.order_wait_s
        if run_deadline is not None:
            deadline = min(deadline, run_deadline)
        next_poll = self.clock() + (1.0 if self._ws_ok() else 0.3)
        while self.clock() < deadline:
            if waiter.event.wait(0.05):
                res = self._from_event(kind, waiter.message or {}, t0)
                res.t_broker_ack_ms = t_ack
                return res
            if op and self.clock() >= next_poll:
                next_poll = self.clock() + 0.7
                try:
                    st = self._get("getOperationStatus",
                                   self._path("/v1/trading/accounts/{a}/operations/{o}", o=op), attempts=1,
                                   timeout=max(0.1, min(self.timeout, deadline - self.clock())))
                except BrokerError:
                    continue
                status = st.get("status")
                if status in ("rejected", "failed"):
                    return OrderResult(ok=False, retcode=int(st.get("error_code") or 0),
                                       message=f"{st.get('error_message') or status}"
                                               + (f": {st['description']}" if st.get("description") else ""),
                                       t_engine_ms=t0, t_broker_ack_ms=t_ack)
                if status == "confirmed":
                    if waiter.event.wait(0.3):
                        return self._from_event(kind, waiter.message or {}, t0)
                    try:
                        self._rest_snapshot(attempts=1, timeout=max(0.1, min(self.timeout, deadline - self.clock())))
                    except BrokerError as e:  # confirmed is final: report it even without the new ticket
                        log.info("exness snapshot after a confirmed operation failed: %s", e)
                    res = effect(before) or OrderResult(ok=True, message="confirmed")
                    res.t_engine_ms, res.t_broker_ack_ms = t0, t_ack
                    self._tag_result(kind, res, tag)
                    return res
            else:
                self.sleep(0.05)
        self._remember_unresolved(idem, tag, op or None, kind, body, t0)
        raise BrokerError(f"Exness accepted the request (operation {op or '?'}) but no final result arrived in "
                          f"{self.order_wait_s:.0f}s; outcome unknown, check positions before sending again")

    def _tag_result(self, kind: str, res: OrderResult, tag: str) -> None:
        if not tag or not res.ok:
            return
        if kind == "market" and res.position_ticket:
            self._tags[f"pos:{res.position_ticket}"] = tag
        elif kind == "pending" and res.order_ticket:
            self._tags[f"ord:{res.order_ticket}"] = tag
        self._save_tags()

    def _from_event(self, kind: str, ev: dict[str, Any], t0: int) -> OrderResult:
        if ev.get("status") in ("rejected", "failed"):
            return OrderResult(ok=False, retcode=int(ev.get("error_code") or 0),
                               message=f"{ev.get('error_message') or ev.get('status')}"
                                       + (f": {ev['description']}" if ev.get("description") else ""), t_engine_ms=t0)
        p = ev.get("payload") or {}
        orders, deals, poss = p.get("orders") or [], p.get("deals") or [], p.get("positions") or []
        res = OrderResult(ok=True, retcode=0, message="done", t_engine_ms=t0)
        if kind == "market":
            d = next((x for x in deals if x.get("type") == "open"), None)
            o = next((x for x in orders if x.get("order_type") == "market"), None)
            q = poss[0] if poss else None
            pid = (d or {}).get("position_id") or (q or {}).get("position_id") or (o or {}).get("position_id")
            res.position_ticket = int(pid) if pid else None
            res.order_ticket = int(o["order_id"]) if o and o.get("order_id") else None
            res.deal_id = int(d["deal_id"]) if d and d.get("deal_id") else None
            px = (d or {}).get("price") or (q or {}).get("open_price")
            res.fill_price = fnum(px) if px else None
            vol = (d or {}).get("volume") or (q or {}).get("volume")
            res.volume = fnum(vol) if vol else None
        elif kind == "pending":
            o = next((x for x in orders if x.get("order_type") in ("limit", "stop")), None)
            res.order_ticket = int(o["order_id"]) if o and o.get("order_id") else None
            res.volume = fnum(o.get("volume")) if o and o.get("volume") else None
        elif kind == "close":
            d = next((x for x in deals if x.get("type") == "close"), None)
            res.deal_id = int(d["deal_id"]) if d and d.get("deal_id") else None
            res.fill_price = fnum(d.get("price")) if d and d.get("price") else None
            res.volume = fnum(d.get("volume")) if d and d.get("volume") else None
        return res

    def send(self, order: BrokerOrder) -> OrderResult:
        t0 = int(time.time() * 1000)
        if order.type is OrderType.STOP_LIMIT:
            return OrderResult(ok=False, retcode=-1, message="the Exness Trader API has no stop-limit orders", t_engine_ms=t0)
        try:
            sym = self._resolve(order.symbol)
        except BrokerError as e:
            return OrderResult(ok=False, retcode=-1, message=str(e), t_engine_ms=t0)
        if self.allowed and sym.upper() not in self.allowed and order.symbol.upper() not in self.allowed:
            return OrderResult(ok=False, retcode=-1, message=f"{sym} is not in this account's allowed symbols", t_engine_ms=t0)
        why = self._trade_allowed(opening=True)
        if why:
            return OrderResult(ok=False, retcode=-1, message=why, t_engine_ms=t0)
        c = self._conditions(sym)
        digits = int(c.get("point_digits") if c.get("point_digits") is not None else 5)
        step = fnum(c.get("volume_step"), 0.01) or 0.01
        tag = clean_comment(order.comment or order.client_order_id[:31])
        idem = idempotency_key_for(order.client_order_id)
        body: dict[str, Any] = {"instrument": sym, "side": order.side.value, "volume": fmt_volume(order.volume, step)}
        if order.type is OrderType.MARKET:
            if c.get("exec_mode") == "instant":  # instant execution needs the requested price
                t = self.tick(sym)
                body["price"] = fmt_price(t.ask if order.side is Side.BUY else t.bid, digits)
                body["deviation"] = str(max(0, int(order.deviation_points)))
            kind, op, path = "market", "openPosition", self._path("/v1/trading/accounts/{a}/positions")
        else:
            if order.price is None:
                return OrderResult(ok=False, retcode=-1, message="pending orders need a price", t_engine_ms=t0)
            body["type"] = "limit" if order.type is OrderType.LIMIT else "stop"
            body["price"] = fmt_price(order.price, digits)
            kind, op, path = "pending", "placePendingOrder", self._path("/v1/trading/accounts/{a}/orders")
        if order.sl:
            body["stop_loss_price"] = fmt_price(order.sl, digits)
        if order.tp:
            body["take_profit_price"] = fmt_price(order.tp, digits)
        if tag:
            body["comment"] = tag
        vol = fnum(body["volume"])

        def effect(before: tuple[set[str], set[str]]) -> Optional[OrderResult]:
            # only an entity that can be this request: new since it was sent, same symbol, side and size,
            # and (market) opened after it was sent; anything else is left unknown, never claimed
            with self._lock:
                if kind == "market":
                    for pid, p in self._positions.items():
                        if (pid not in before[0] and p.get("instrument") == sym and p.get("direction") == order.side.value
                                and abs(fnum(p.get("volume")) - vol) < 1e-9
                                and parse_ms(p.get("create_time")) >= t0 - 5_000):
                            return OrderResult(ok=True, position_ticket=int(pid), fill_price=fnum(p.get("open_price")) or None,
                                               volume=vol, message="done")
                else:
                    for oid, o in self._orders.items():
                        if (oid not in before[1] and o.get("instrument") == sym and o.get("order_type") == body["type"]
                                and o.get("direction") == order.side.value
                                and abs(fnum(o.get("volume")) - vol) < 1e-9
                                and abs(fnum(o.get("price")) - fnum(body["price"])) < 10 ** -digits / 2):
                            return OrderResult(ok=True, order_ticket=int(oid), volume=vol, message="placed")
            return None

        res = self._run(kind, op, "POST", path, body, idem, tag, effect)
        self._tag_result(kind, res, tag)
        return res

    def _digits_for(self, sym: str) -> int:
        try:
            c = self._conditions(sym)
            return int(c.get("point_digits") if c.get("point_digits") is not None else 5)
        except BrokerError:
            return 5

    def modify_position(self, ticket: int, sl: Optional[float], tp: Optional[float]) -> OrderResult:
        """SL/TP of a position live in its SLTP order (PATCH it, create it, or cancel it when both go);
        a pending order carries its own SL/TP (PATCH the order). null removes a level (docs)."""
        t0 = int(time.time() * 1000)
        why = self._trade_allowed(opening=False)
        if why:
            return OrderResult(ok=False, retcode=-1, message=why, t_engine_ms=t0)
        self._ensure_state()
        tid = str(ticket)
        with self._lock:
            pos = self._positions.get(tid)
            pend = self._orders.get(tid) if self._orders.get(tid, {}).get("order_type") in ("limit", "stop") else None
            sltp = next((o for o in self._orders.values()
                         if o.get("order_type") == "sltp" and str(o.get("position_id")) == tid), None) if pos else None
        if pos is None and pend is None:
            return OrderResult(ok=False, message="no such position or order", t_engine_ms=t0)
        sym = (pos or pend or {}).get("instrument") or ""
        digits = self._digits_for(sym)
        idem = f"tt-mod-{uuid.uuid4().hex[:24]}"
        want_sl = fmt_price(sl, digits) if sl else None
        want_tp = fmt_price(tp, digits) if tp else None

        def levels_match(_: tuple[set[str], set[str]]) -> Optional[OrderResult]:
            with self._lock:
                if pos is not None:
                    cur = self._sl_tp(tid)
                else:
                    o = self._orders.get(tid) or {}
                    cur = (fnum(o.get("stop_loss_price")) or None, fnum(o.get("take_profit_price")) or None)
            same = lambda a, b: (a is None and b is None) or (a is not None and b is not None and abs(fnum(a) - fnum(b)) < 10 ** -digits / 2)  # noqa: E731
            return OrderResult(ok=True, message="modified") if same(cur[0], want_sl) and same(cur[1], want_tp) else None

        if pend is not None:
            body = {"stop_loss_price": want_sl, "take_profit_price": want_tp}
            res = self._run("modify", "modifyOrder", "PATCH",
                            self._path("/v1/trading/accounts/{a}/orders/{o}", o=tid), body, idem, "", levels_match)
            res.order_ticket = ticket
            return res
        if sltp is not None:
            oid = str(sltp["order_id"])
            if want_sl is None and want_tp is None:
                res = self._run("cancel", "cancelPendingOrder", "DELETE",
                                self._path("/v1/trading/accounts/{a}/orders/{o}", o=oid), None, idem, "", levels_match)
            else:
                res = self._run("modify", "modifyOrder", "PATCH", self._path("/v1/trading/accounts/{a}/orders/{o}", o=oid),
                                {"stop_loss_price": want_sl, "take_profit_price": want_tp}, idem, "", levels_match)
        else:
            if want_sl is None and want_tp is None:
                return OrderResult(ok=True, message="no SL/TP to change", position_ticket=ticket, t_engine_ms=t0)
            body2: dict[str, Any] = {"type": "sltp", "position_id": tid}
            if want_sl:
                body2["stop_loss_price"] = want_sl
            if want_tp:
                body2["take_profit_price"] = want_tp
            res = self._run("modify", "placePendingOrder", "POST", self._path("/v1/trading/accounts/{a}/orders"),
                            body2, idem, "", levels_match)
        res.position_ticket = ticket
        return res

    def supports_pending_move(self) -> bool:
        return True  # modifyOrder takes `price` for limit and stop orders (docs/BROKER_APIS.md)

    def move_pending(self, ticket: int, price: float, sl: Optional[float], tp: Optional[float]) -> OrderResult:
        """PATCH the pending order with its new price and the SL / TP given (the engine passes the current ones to
        keep them); confirmed from the order's own fields after a lost reply, like modify_position."""
        t0 = int(time.time() * 1000)
        why = self._trade_allowed(opening=True)
        if why:
            return OrderResult(ok=False, retcode=-1, message=why, t_engine_ms=t0)
        self._ensure_state()
        tid = str(ticket)
        with self._lock:
            pend = self._orders.get(tid) if self._orders.get(tid, {}).get("order_type") in ("limit", "stop") else None
        if pend is None:
            return OrderResult(ok=False, message="no such pending order", t_engine_ms=t0)
        digits = self._digits_for(pend.get("instrument") or "")
        idem = f"tt-mv-{uuid.uuid4().hex[:24]}"
        want_px = fmt_price(price, digits)
        want_sl = fmt_price(sl, digits) if sl else None
        want_tp = fmt_price(tp, digits) if tp else None

        def moved(_: tuple[set[str], set[str]]) -> Optional[OrderResult]:
            with self._lock:
                o = self._orders.get(tid) or {}
            near = lambda a, b: (a is None and b is None) or (a is not None and b is not None and abs(fnum(a) - fnum(b)) < 10 ** -digits / 2)  # noqa: E731
            ok = near(o.get("price"), want_px) and near(fnum(o.get("stop_loss_price")) or None, want_sl) and \
                near(fnum(o.get("take_profit_price")) or None, want_tp)
            return OrderResult(ok=True, message="order moved", order_ticket=ticket) if ok else None

        res = self._run("modify", "modifyOrder", "PATCH", self._path("/v1/trading/accounts/{a}/orders/{o}", o=tid),
                        {"price": want_px, "stop_loss_price": want_sl, "take_profit_price": want_tp}, idem, "", moved)
        res.order_ticket = ticket
        return res

    def close_position(self, ticket: int, volume: Optional[float] = None, deviation_points: int = 20,
                       idempotency_key: Optional[str] = None) -> OrderResult:
        """idempotency_key: the caller's stable key for this close (the trade manager's per-level key), so a
        re-send after an unknown outcome is executed at most once by Exness; a fresh key when not given."""
        t0 = int(time.time() * 1000)
        why = self._trade_allowed(opening=False)
        if why:
            return OrderResult(ok=False, retcode=-1, message=why, t_engine_ms=t0)
        self._ensure_state()
        tid = str(ticket)
        with self._lock:
            pos = dict(self._positions.get(tid) or {})
        if not pos:
            return OrderResult(ok=False, message="no such position", t_engine_ms=t0)
        sym = pos.get("instrument") or ""
        c = self._conditions(sym)
        digits = int(c.get("point_digits") if c.get("point_digits") is not None else 5)
        step = fnum(c.get("volume_step"), 0.01) or 0.01
        cur_vol = fnum(pos.get("volume"))
        q: list[tuple[str, Any]] = []
        partial = volume is not None and 0 < volume < cur_vol - 1e-9
        if partial:
            q.append(("volume", fmt_volume(float(volume), step)))  # type: ignore[arg-type]
        if c.get("exec_mode") == "instant":
            t = self.tick(sym)
            q.append(("price", fmt_price(t.bid if pos.get("direction") == "buy" else t.ask, digits)))
            q.append(("deviation", str(max(0, int(deviation_points)))))
        path = self._path("/v1/trading/accounts/{a}/positions/{p}", p=tid) + (("?" + qs(q)) if q else "")
        left = cur_vol - (float(volume) if partial else cur_vol)  # type: ignore[arg-type]

        def closed(_: tuple[set[str], set[str]]) -> Optional[OrderResult]:
            with self._lock:
                p = self._positions.get(tid)
            if p is None and not partial:
                return OrderResult(ok=True, message="closed")
            if p is not None and partial and abs(fnum(p.get("volume")) - left) < 1e-9:
                return OrderResult(ok=True, message="partly closed")
            return None

        idem = idempotency_key_for(idempotency_key) if idempotency_key else f"tt-close-{uuid.uuid4().hex[:24]}"
        res = self._run("close", "closePosition", "DELETE", path, None, idem, "", closed)
        res.position_ticket = ticket
        return res

    def cancel_order(self, ticket: int) -> OrderResult:
        t0 = int(time.time() * 1000)
        if (self.details.get("settings") or {}).get("trade_mode") == "trading_disabled":
            return OrderResult(ok=False, retcode=-1, message="trading is disabled on this Exness account", t_engine_ms=t0)
        tid = str(ticket)

        def gone(_: tuple[set[str], set[str]]) -> Optional[OrderResult]:
            with self._lock:
                return OrderResult(ok=True, message="cancelled") if tid not in self._orders else None

        res = self._run("cancel", "cancelPendingOrder", "DELETE", self._path("/v1/trading/accounts/{a}/orders/{o}", o=tid),
                        None, f"tt-cancel-{uuid.uuid4().hex[:24]}", "", gone)
        res.order_ticket = ticket
        return res


def parse_credentials(value: Optional[str]) -> tuple[str, str]:
    """The credential store entry exness_api:<id> holds JSON {"api_key": "exnsk-...", "private_key": "..."}."""
    if not value:
        raise BrokerError("no Exness API key saved for this account (Settings > Accounts > Exness API key)")
    try:
        data = json.loads(value)
    except ValueError as e:
        raise BrokerError("the saved Exness API credentials are not readable; save them again in Settings") from e
    key, priv = str(data.get("api_key") or "").strip(), str(data.get("private_key") or "").strip()
    if not key or not priv:
        raise BrokerError("the saved Exness API credentials need both the API key id and the private key")
    return key, priv
