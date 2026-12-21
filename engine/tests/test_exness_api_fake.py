"""Fake Exness Trader API for test_exness_api.py (no tests here): REST via httpx.MockTransport, WebSockets in memory.

It checks every request's signature exactly as the docs define it (request-signing page and the
OpenAPI security schemes) and answers with payload shapes copied from the OpenAPI examples.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import queue
import threading
import time
from typing import Any, Optional
from urllib.parse import parse_qsl, urlsplit

import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

API_KEY = "exnsk-test-key"
ACCOUNT = "123456"
GATEWAY = "https://gateway.exness-api.com"
ACCESS_POINT = "https://ap-test0001.exness.com"


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _iso(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).isoformat()


def _ms(s: str) -> int:
    return int(dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


INSTRUMENTS = {
    "XAUUSDm": {"instrument": "XAUUSDm", "description": "Gold vs US Dollar", "category": "Metals", "base_currency": "XAU",
                "quote_currency": "USD", "margin_currency": "XAU", "point_digits": 3, "calc_mode": "cfd_leverage",
                "exec_mode": "market", "contract_size": "100", "volume_min": "0.01", "volume_max": "200",
                "volume_step": "0.01", "trade_mode": "enabled", "order_types": ["limit", "stop", "market"]},
    "EURUSDm": {"instrument": "EURUSDm", "base_currency": "EUR", "quote_currency": "USD", "margin_currency": "EUR",
                "point_digits": 5, "calc_mode": "forex", "exec_mode": "instant", "contract_size": "100000",
                "volume_min": "0.01", "volume_max": "200", "volume_step": "0.01", "trade_mode": "enabled"},
    "USDJPYm": {"instrument": "USDJPYm", "base_currency": "USD", "quote_currency": "JPY", "margin_currency": "USD",
                "point_digits": 3, "calc_mode": "forex", "exec_mode": "market", "contract_size": "100000",
                "volume_min": "0.01", "volume_max": "200", "volume_step": "0.01", "trade_mode": "enabled"},
    "GBPJPYm": {"instrument": "GBPJPYm", "base_currency": "GBP", "quote_currency": "JPY", "margin_currency": "GBP",
                "point_digits": 3, "calc_mode": "forex", "exec_mode": "market", "contract_size": "100000",
                "volume_min": "0.01", "volume_max": "200", "volume_step": "0.01", "trade_mode": "enabled"},
    "AAPLm": {"instrument": "AAPLm", "base_currency": "AAPL", "quote_currency": "USD", "point_digits": 2,
              "contract_size": "1", "volume_min": "1", "volume_max": "100", "volume_step": "1", "trade_mode": "trading_disabled"},
}


class FakeConn:
    def __init__(self, hub: "FakeExness", path: str) -> None:
        self.hub, self.path = hub, path
        self.q: "queue.Queue[Any]" = queue.Queue()
        self.closed = False
        self.sent: list[dict[str, Any]] = []

    def recv(self, timeout: float) -> str:
        try:
            m = self.q.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError()
        if m is None:
            self.closed = True
            raise ConnectionError("closed by fake server")
        return m

    def send(self, text: str) -> None:
        if self.closed:
            raise ConnectionError("closed")
        msg = json.loads(text)
        self.sent.append(msg)
        self.hub._ws_command(self, msg)

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.q.put(None)

    def push(self, obj: Any) -> None:
        self.q.put(json.dumps(obj))

    def drop(self) -> None:  # server-side disconnect
        self.q.put(None)


class FakeExness:
    def __init__(self, is_demo: bool = True, currency: str = "USD", deal_page: int = 200) -> None:
        self.key = Ed25519PrivateKey.generate()
        seed = self.key.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw,
                                      serialization.NoEncryption())
        pub = self.key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        self.private_hex = (seed + pub).hex()
        self.pub = self.key.public_key()
        self.is_demo, self.currency, self.deal_page = is_demo, currency, deal_page
        self.lock = threading.RLock()
        self.balance = 10_000.0
        self.prices: dict[str, tuple[float, float]] = {"XAUUSDm": (2650.00, 2650.20), "EURUSDm": (1.08000, 1.08010),
                                                         "USDJPYm": (150.000, 150.020), "GBPJPYm": (190.000, 190.030)}
        self.positions: dict[str, dict[str, Any]] = {}
        self.orders: dict[str, dict[str, Any]] = {}
        self.deals: list[dict[str, Any]] = []
        self.ops: dict[str, dict[str, Any]] = {}
        self.idem: dict[str, tuple[str, str, str]] = {}  # key -> (operation kind, body hash, op id)
        self.seq = 1000
        self.requests: list[tuple[str, str]] = []
        self.sig_failures: list[str] = []
        self.executions = 0
        self.conns: list[FakeConn] = []
        self.events_on = True
        self.lose_reply_after_exec = 0   # n next mutations: execute, then the reply is lost (timeout)
        self.lose_reply_before_exec = 0  # n next mutations: the request is lost before it executes
        self.rate_limit_next: dict[str, int] = {}  # path prefix -> n 429 replies
        self.reject_next: Optional[tuple[int, str]] = None  # async rejection of the next trading op
        self.limits = {"limits": {"rest": {"global_account_rate": {"limit": 100, "window_seconds": 1}, "methods": [
            {"api_operation_id": "openPosition", "http_method": "POST", "path": "/v1/trading/accounts/{account_id}/positions",
             "rate_limit": {"limit": 5, "window_seconds": 1}},
            {"api_operation_id": "getDealsHistory", "http_method": "GET", "path": "/v1/history/accounts/{account_id}/deals",
             "rate_limit": {"limit": 50, "window_seconds": 1}, "limits": {"history_range_days": 7, "history_age_days": 30}},
            {"api_operation_id": "getCandleHistory", "http_method": "GET",
             "path": "/v1/market-data/accounts/{account_id}/candles", "rate_limit": {"limit": 50, "window_seconds": 1},
             "limits": {"max_candles_per_request": 1000}},
        ]}, "websocket": {"global_account_limits": {"max_active_connections": 5, "max_inbound_message_bytes": 65536,
                          "connection_rate": {"limit": 5, "window_seconds": 1, "burst": 5},
                          "inbound_message_rate": {"limit": 20, "window_seconds": 1, "burst": 20},
                          "strikes": {"refill_amount": 1, "threshold": 5, "period_ms": 1000}}, "endpoints": []}}}

    # ----- helpers ----------------------------------------------------------------------------------
    def next_id(self) -> str:
        self.seq += 1
        return str(self.seq)

    def credentials(self) -> str:
        return json.dumps({"api_key": API_KEY, "private_key": self.private_hex})

    def account_state(self) -> dict[str, str]:
        eq = self.balance + sum(self._pnl(p) for p in self.positions.values())
        return {"balance": f"{self.balance:.2f}", "equity": f"{eq:.2f}", "used_margin": "0.00", "leverage": "200"}

    def _pnl(self, p: dict[str, Any]) -> float:
        bid, ask = self.prices[p["instrument"]]
        c = float(INSTRUMENTS[p["instrument"]]["contract_size"])
        v, o = float(p["volume"]), float(p["open_price"])
        return v * ((bid - o) if p["direction"] == "buy" else (o - ask)) * c

    def snapshot(self) -> dict[str, Any]:
        return {"orders": list(self.orders.values()), "positions": list(self.positions.values()),
                "account_state": self.account_state()}

    def _broadcast(self, path_part: str, obj: Any) -> None:
        for c in list(self.conns):
            if path_part in c.path and not c.closed and getattr(c, "subscribed", False):
                c.push(obj)

    def _tx(self, op: str, crid: str, payload: dict[str, Any], status: str = "success", err: Optional[tuple[int, str]] = None) -> None:
        ev = {"event_type": "transaction_event", "operation_id": op, "client_request_id": crid, "status": status,
              "event_time": _iso(int(time.time() * 1000)), "payload": payload}
        if err:
            ev["error_code"], ev["error_message"] = err
        if self.events_on:
            self._broadcast("/ws/events", ev)

    def set_price(self, sym: str, bid: float, ask: float) -> None:
        with self.lock:
            self.prices[sym] = (bid, ask)
        self._broadcast("/ws/ticks", {"instrument": sym, "bid": bid, "ask": ask, "timestamp": _iso(int(time.time() * 1000))})

    def close_at(self, pid: str, price: float, reason: str = "sl") -> None:
        """The platform closes a position (SL/TP hit)."""
        with self.lock:
            p = self.positions.pop(pid)
            self.orders = {k: o for k, o in self.orders.items() if str(o.get("position_id")) != pid}
            deal = self._close_deal(p, float(p["volume"]), price)
            p = {**p, "state": "closed", "volume": "0"}
        self._tx(self.next_id(), "", {"positions": [p], "deals": [deal], "account_state": self.account_state()})

    def _close_deal(self, p: dict[str, Any], vol: float, price: float) -> dict[str, Any]:
        c = float(INSTRUMENTS[p["instrument"]]["contract_size"])
        o = float(p["open_price"])
        profit = vol * ((price - o) if p["direction"] == "buy" else (o - price)) * c
        self.balance += profit - 0.5
        d = {"deal_id": self.next_id(), "order_id": self.next_id(), "position_id": p["position_id"], "type": "close",
             "direction": "sell" if p["direction"] == "buy" else "buy", "instrument": p["instrument"],
             "volume": f"{vol:.2f}", "price": f"{price}", "profit": {"amount": f"{profit:.2f}", "currency": self.currency},
             "commission": "0.50", "create_time": _iso(int(time.time() * 1000))}
        self.deals.append(d)
        return d

    # ----- signature check (exactly the documented rules) ---------------------------------------------
    def verify(self, method: str, path_q: str, headers: Any, body: bytes) -> Optional[str]:
        need = ["EXN-API-KEY", "EXN-IDEMPOTENCY-KEY", "EXN-TIMESTAMP", "EXN-SIGN-VERSION", "EXN-DATA", "EXN-SIGN"]
        for h in need:
            if h not in headers:
                return f"missing header {h}"
        data_s, sig_s = headers["EXN-DATA"], headers["EXN-SIGN"]
        if "=" in data_s or "=" in sig_s:
            return "padding in base64url"
        raw = _b64d(data_s)
        try:
            self.pub.verify(_b64d(sig_s), raw)
        except Exception:  # noqa: BLE001
            return "bad signature"
        d = json.loads(raw)
        if list(d) != ["api_key", "idempotency_key", "timestamp", "sign_version", "method", "path", "body_hash"]:
            return f"payload fields {list(d)}"
        if d["api_key"] != headers["EXN-API-KEY"] or d["api_key"] != API_KEY:
            return "api_key mismatch"
        if str(d["timestamp"]) != headers["EXN-TIMESTAMP"] or abs(d["timestamp"] - time.time() * 1000) > 30_000:
            return "timestamp"
        if d["sign_version"] != 1 or headers["EXN-SIGN-VERSION"] != "1":
            return "sign_version"
        if d["method"] != method:
            return f"method {d['method']} != {method}"
        if d["path"] != path_q:
            return f"path {d['path']} != {path_q}"
        if d["body_hash"] != _b64(hashlib.sha256(body).digest()):
            return "body hash"
        if d["idempotency_key"] != headers["EXN-IDEMPOTENCY-KEY"]:
            return "idempotency mismatch"
        if method == "GET" and d["idempotency_key"] != "":
            return "GET with idempotency key"
        if method != "GET" and not (5 <= len(d["idempotency_key"]) <= 128):
            return "mutation without idempotency key"
        keys = [k for k, _ in parse_qsl(urlsplit(path_q).query, keep_blank_values=True)]
        if len(keys) != len(set(keys)):
            return "duplicate query parameter"
        return None

    # ----- REST -------------------------------------------------------------------------------------
    def handler(self, request: httpx.Request) -> httpx.Response:
        path_q = request.url.raw_path.decode()
        method = request.method
        body = request.content or b""
        host = request.url.host
        self.requests.append((method, path_q))
        bad = self.verify(method, path_q, request.headers, body)
        if bad:
            self.sig_failures.append(bad)
            return httpx.Response(401, json={"code": 1001, "error_message": "AUTH_INVALID_SIGNATURE"})
        for prefix, n in list(self.rate_limit_next.items()):
            if n > 0 and path_q.split("?")[0].endswith(prefix):
                self.rate_limit_next[prefix] = n - 1
                return httpx.Response(429, headers={"Retry-After": "0.05"},
                                      json={"code": 3015, "error_message": "REQUEST_RATE_LIMIT"})
        u = urlsplit(path_q)
        path, q = u.path, dict(parse_qsl(u.query))
        acct = f"/accounts/{ACCOUNT}"
        if path == "/v1/trading/access-point":
            assert host == "gateway.exness-api.com"
            return httpx.Response(200, json={"access_point": ACCESS_POINT, "account_id": q["account_id"]})
        assert host == "ap-test0001.exness.com", host
        with self.lock:
            if method == "GET":
                return self._get(path, q, acct)
            if method != "GET":
                if self.lose_reply_before_exec:
                    self.lose_reply_before_exec -= 1
                    raise httpx.ReadTimeout("lost before execution", request=request)
                resp = self._mutate(method, path, q, body, request.headers["EXN-IDEMPOTENCY-KEY"], acct)
                if self.lose_reply_after_exec and resp.status_code == 202:
                    self.lose_reply_after_exec -= 1
                    raise httpx.ReadTimeout("reply lost after execution", request=request)
                return resp
        return httpx.Response(404)

    def _get(self, path: str, q: dict[str, str], acct: str) -> httpx.Response:
        if path == f"/v1/configuration{acct}/limits":
            return httpx.Response(200, json=self.limits)
        if path == f"/v1/configuration{acct}/account":
            return httpx.Response(200, json={"account_id": ACCOUNT, "stream_id": "s1", "account_type": "pro",
                                             "create_date": "2026-01-01T00:00:00+00:00", "is_demo": self.is_demo,
                                             "settings": {"currency": self.currency, "leverage": "200",
                                                          "trade_mode": "enabled", "account_status": "active",
                                                          "execution_mode": "market"}})
        if path == f"/v1/configuration{acct}/instruments":
            names = [k for k, v in INSTRUMENTS.items() if q.get("tradable_only") != "true" or v["trade_mode"] == "enabled"]
            return httpx.Response(200, json={"instruments": names})
        if path.startswith(f"/v1/configuration{acct}/instruments/") and path.endswith("/conditions"):
            name = path.split("/")[-2]
            if name not in INSTRUMENTS:
                return httpx.Response(404, json={"code": 4000, "error_message": "MARKET_INSTRUMENT_NOT_FOUND"})
            return httpx.Response(200, json=INSTRUMENTS[name])
        if path == f"/v1/trading{acct}/snapshot":
            return httpx.Response(200, json=self.snapshot())
        if path.startswith(f"/v1/trading{acct}/operations/"):
            op = self.ops.get(path.rsplit("/", 1)[1])
            if not op:
                return httpx.Response(404, json={"code": 3014, "error_message": "REQUEST_OPERATION_NOT_FOUND"})
            return httpx.Response(200, json=op)
        if path == f"/v1/history{acct}/deals":
            if "cursor" in q:
                start, f, t = int(q["cursor"]), 0, 0
                f, t = self._cursor_range
            else:
                start = 0
                f, t = _ms(q["from"]), _ms(q["to"])
                self._cursor_range = (f, t)
                if t - f > 7 * 86_400_000 + 1000:
                    return httpx.Response(400, json={"code": 3004, "error_message": "REQUEST_INVALID_TIME_RANGE"})
            items = [d for d in self.deals if f <= _ms(d["create_time"]) < t]
            lim = min(int(q.get("limit", 100)), self.deal_page)
            page = items[start:start + lim]
            out: dict[str, Any] = {"items": [{"event_time": d["create_time"], "deal": d} for d in page],
                                   "has_more": start + lim < len(items)}
            if start + lim < len(items):
                out["next_cursor"] = str(start + lim)
            return httpx.Response(200, json=out)
        if path == f"/v1/market-data{acct}/candles":
            sym, tf = q["instrument"], q["timeframe"]
            step = {"S1": 1, "M1": 60, "M5": 300, "H1": 3600}.get(tf, 60) * 1000
            frm = _ms(q["from"])
            bid, ask = self.prices.get(sym, (1.0, 1.0))
            if "count" in q:
                n = int(q["count"])
                times = [frm - frm % step + i * step for i in range(n)] if n > 0 else \
                    [frm - frm % step - i * step for i in range(-n, 0, -1)]
            else:
                to = _ms(q["to"])
                times = list(range(frm - frm % step, to, step))
            now = int(time.time() * 1000)
            times = [t for t in times if t <= now]
            if q.get("price_type") == "both":
                cs = [{"time": _iso(t), "bid": {"open": bid, "high": bid, "low": bid, "close": bid},
                       "ask": {"open": ask, "high": ask, "low": ask, "close": ask}, "volume": 3} for t in times]
            else:
                cs = [{"time": _iso(t), "open": bid, "high": bid + 1, "low": bid - 1, "close": bid, "volume": 5} for t in times]
            return httpx.Response(200, json={"candles": cs})
        return httpx.Response(404, json={"code": 3000, "error_message": "REQUEST_INVALID"})

    def _op(self, kind: str, idem: str, status: str = "confirmed", err: Optional[tuple[int, str]] = None) -> str:
        op = self.next_id()
        now = _iso(int(time.time() * 1000))
        self.ops[op] = {"operation_id": op, "status": status, "request_type": kind, "client_request_id": idem,
                        "created_at": now, "updated_at": now}
        if err:
            self.ops[op]["error_code"], self.ops[op]["error_message"] = err
        return op

    def _mutate(self, method: str, path: str, q: dict[str, str], body: bytes, idem: str, acct: str) -> httpx.Response:
        bh = hashlib.sha256(body).hexdigest()
        kind = {("POST", "positions"): "open_position", ("POST", "orders"): "create_order"}.get(
            (method, path.rsplit("/", 1)[-1]), {"PATCH": "modify_order"}.get(method, "close_position" if "/positions/" in path else "cancel_order"))
        if idem in self.idem:
            k, h, op = self.idem[idem]
            if k == kind and h == bh:  # documented: accepted with the original operation_id, not executed again
                return httpx.Response(202, json={"operation_id": op, "client_request_id": idem, "status": "accepted"})
            return httpx.Response(409, json={"code": 3000, "error_message": "REQUEST_INVALID"})
        data = json.loads(body) if body else {}
        if self.reject_next:
            err, self.reject_next = self.reject_next, None
            op = self._op(kind, idem, "rejected", err)
            self.idem[idem] = (kind, bh, op)
            self._tx(op, idem, {}, "rejected", err)
            return httpx.Response(202, json={"operation_id": op, "client_request_id": idem, "status": "accepted"})
        now = _iso(int(time.time() * 1000))
        payload: dict[str, Any] = {}
        if method == "POST" and path == f"/v1/trading{acct}/positions":
            self.executions += 1
            sym = data["instrument"]
            bid, ask = self.prices[sym]
            px = ask if data["side"] == "buy" else bid
            if INSTRUMENTS[sym].get("exec_mode") == "instant":
                assert "price" in data and "deviation" in data
            pid, oid = self.next_id(), self.next_id()
            pos = {"position_id": pid, "direction": data["side"], "instrument": sym, "initial_volume": data["volume"],
                   "volume": data["volume"], "open_price": f"{px}", "state": "open", "create_time": now,
                   "commission": "0", "swap": "0"}
            self.positions[pid] = pos
            deal = {"deal_id": self.next_id(), "order_id": oid, "position_id": pid, "type": "open", "direction": data["side"],
                    "instrument": sym, "volume": data["volume"], "price": f"{px}", "commission": "0.50",
                    "profit": {"amount": "0", "currency": self.currency}, "create_time": now}
            self.deals.append(deal)
            self.balance -= 0.5
            orders = [{"order_id": oid, "position_id": pid, "order_type": "market", "state": "filled",
                       "direction": data["side"], "instrument": sym, "price": f"{px}", "volume": data["volume"], "create_time": now}]
            if data.get("stop_loss_price") or data.get("take_profit_price"):
                so = {"order_id": self.next_id(), "position_id": pid, "order_type": "sltp", "state": "placed",
                      "stop_loss_price": data.get("stop_loss_price"), "take_profit_price": data.get("take_profit_price"),
                      "create_time": now}
                self.orders[so["order_id"]] = so
                orders.append(so)
            payload = {"orders": orders, "positions": [pos], "deals": [deal], "account_state": self.account_state()}
        elif method == "POST" and path == f"/v1/trading{acct}/orders":
            self.executions += 1
            if data["type"] == "sltp":
                ex = next((o for o in self.orders.values() if o.get("position_id") == data["position_id"]), None)
                so = ex or {"order_id": self.next_id(), "position_id": data["position_id"], "order_type": "sltp",
                            "state": "placed", "create_time": now}
                so.update({k: data.get(k) for k in ("stop_loss_price", "take_profit_price")})
                self.orders[so["order_id"]] = so
                payload = {"orders": [so]}
            else:
                o = {"order_id": self.next_id(), "order_type": data["type"], "state": "placed", "direction": data["side"],
                     "instrument": data["instrument"], "price": data["price"], "volume": data["volume"],
                     "stop_loss_price": data.get("stop_loss_price"), "take_profit_price": data.get("take_profit_price"),
                     "create_time": now}
                self.orders[o["order_id"]] = o
                payload = {"orders": [o], "account_state": self.account_state()}
        elif method == "PATCH":
            oid = path.rsplit("/", 1)[1]
            o = self.orders.get(oid)
            if not o:
                return httpx.Response(404, json={"code": 3012, "error_message": "REQUEST_ORDER_NOT_FOUND"})
            for k in ("price", "stop_loss_price", "take_profit_price"):
                if k in data:
                    o[k] = data[k]
            payload = {"orders": [o]}
        elif method == "DELETE" and "/orders/" in path:
            oid = path.rsplit("/", 1)[1]
            o = self.orders.pop(oid, None)
            if not o:
                return httpx.Response(404, json={"code": 3012, "error_message": "REQUEST_ORDER_NOT_FOUND"})
            payload = {"orders": [{**o, "state": "cancelled"}]}
        elif method == "DELETE" and "/positions/" in path:
            pid = path.rsplit("/", 1)[1]
            p = self.positions.get(pid)
            if not p:
                return httpx.Response(404, json={"code": 3013, "error_message": "REQUEST_POSITION_NOT_FOUND"})
            bid, ask = self.prices[p["instrument"]]
            px = bid if p["direction"] == "buy" else ask
            vol = float(q.get("volume") or p["volume"])
            deal = self._close_deal(p, vol, px)
            left = round(float(p["volume"]) - vol, 8)
            if left <= 1e-9:
                self.positions.pop(pid)
                self.orders = {k: o for k, o in self.orders.items() if str(o.get("position_id")) != pid}
                pos = {**p, "state": "closed", "volume": "0"}
            else:
                p["volume"] = f"{left:.2f}"
                pos = p
            payload = {"positions": [pos], "deals": [deal], "account_state": self.account_state()}
        else:
            return httpx.Response(404, json={"code": 3000, "error_message": "REQUEST_INVALID"})
        op = self._op(kind, idem)
        self.idem[idem] = (kind, bh, op)
        self._tx(op, idem, payload)
        return httpx.Response(202, json={"operation_id": op, "client_request_id": idem, "status": "accepted"})

    # ----- WebSocket --------------------------------------------------------------------------------
    def ws_connect(self, url: str, headers: dict[str, str], timeout: float) -> FakeConn:
        u = urlsplit(url)
        assert u.scheme == "wss" and u.hostname == "ap-test0001.exness.com", url
        path = u.path + (f"?{u.query}" if u.query else "")
        bad = self.verify("GET", path, headers, b"")
        if bad:
            self.sig_failures.append("ws:" + bad)
            raise ConnectionError("handshake refused: " + bad)
        if getattr(self, "refuse_ws", 0):
            self.refuse_ws -= 1
            raise ConnectionError("refused")
        c = FakeConn(self, path)
        self.conns.append(c)
        return c

    def _ws_command(self, c: FakeConn, msg: dict[str, Any]) -> None:
        sub = msg.get("subscribe") or {}
        c.subscribed = True  # type: ignore[attr-defined]
        if sub.get("event") == "transactions":
            with self.lock:
                c.push({"event_type": "trading_state_snapshot", "payload": self.snapshot()})
        elif sub.get("event") == "ticks":
            assert c.path.endswith("/ws/ticks")
            for s in sub.get("instruments", []):
                if s in self.prices and sub.get("send-last-ticks-on-subscribe"):
                    b, a = self.prices[s]
                    c.push({"instrument": s, "bid": b, "ask": a, "timestamp": _iso(int(time.time() * 1000))})

    def drop_all(self) -> None:
        for c in list(self.conns):
            c.drop()
        self.conns.clear()
