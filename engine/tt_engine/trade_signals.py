"""Trade signals (HVN + absorption first): ingest, store, expiry gate. Display + prefill only.

This is the per-symbol signal feed, separate from the Seating Time session results in
signals.py (GO/WAIT/SKIP strip). A trade signal is one idea from one source: symbol, side,
price, the HVN zone it came from, the absorption event that confirmed it, and a hard expiry.
Sources are a registry (SOURCES below): adding a source is one registry entry plus its
validation flags, never a new table or route. Unknown sources are rejected, so a typo'd or
rogue producer cannot fill the store with unlabelled rows.

Expiry is enforced here, server-side: status is derived from expires_ms on every read
(never trusted from storage), and POST /trade-signals/{id}/prepare — the only path that
turns a signal into an order-ticket prefill — refuses an expired signal with HTTP 410.
Prepare places nothing, previews nothing and touches no risk rule: it returns symbol/side/
price for the desktop ticket, and Boss confirms there as usual. The order endpoints are
deliberately unchanged (docs/SIGNALS.md records the residual manual-order path honestly).

Read-only relay integration mirrors Seating: the detector (Contabo) publishes to an HTTPS
relay it can reach; this engine polls GET {relay base}/latest?since=<external_id> with an
X-Trade-Signals-Token header whose token lives in the credential store (settings hold only
the ref). Nothing inbound reaches the PC, and the detector never holds the engine token.
Relay polling is off until Boss sets a URL and enables it; alerts are not created at all —
the WebSocket event only refreshes the desktop list (no sound, no notification).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import re
from typing import Any, Callable, Optional

import httpx

from . import secrets
from .config import TradeSignalsConfig  # module-level: FastAPI must resolve the annotation
from .db import Store, now_ms
from .signals import chart_symbol

log = logging.getLogger("tt.trade_signals")

SCHEMA = """
CREATE TABLE IF NOT EXISTS trade_signals (
    id INTEGER PRIMARY KEY,
    dedupe_key TEXT NOT NULL UNIQUE,
    external_id TEXT,
    source TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chart_symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy','sell')),
    price REAL NOT NULL,
    created_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired')),
    payload TEXT NOT NULL,
    received_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trade_signals_active ON trade_signals(status, expires_ms);
CREATE INDEX IF NOT EXISTS trade_signals_source ON trade_signals(source, created_ms DESC);
CREATE INDEX IF NOT EXISTS trade_signals_symbol ON trade_signals(chart_symbol, created_ms DESC);
"""

# Source registry: the extensibility point. A new producer adds one entry here (and a test);
# ingest, storage, expiry, relay polling and the desktop contract stay identical.
SOURCES: dict[str, dict[str, Any]] = {
    "hvn_absorption": {
        "label": "HVN + absorption",
        "description": "Price at a high-volume node with a heavy absorption event "
                       "(Contabo detector; Binance-basis levels, see docs/SIGNALS.md).",
        "default_ttl_seconds": 900,       # 15 min: the setup is a 5-minute coincidence
        "max_ttl_seconds": 3600,
        "requires_hvn": True,
        "requires_absorption": True,
    },
    "manual": {
        "label": "Manual",
        "description": "Typed or pasted by Boss in the terminal.",
        "default_ttl_seconds": 3600,
        "max_ttl_seconds": 86400,
        "requires_hvn": False,
        "requires_absorption": False,
    },
    "external": {
        "label": "External feed",
        "description": "Generic authenticated producer using the same payload contract.",
        "default_ttl_seconds": 3600,
        "max_ttl_seconds": 86400,
        "requires_hvn": False,
        "requires_absorption": False,
    },
}

MAX_BATCH = 100
MAX_META_BYTES = 8192
FUTURE_SKEW_MS = 5 * 60_000  # producer clocks may drift a little, not a lot
_SECRET_KEY = re.compile(r"(token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)", re.I)


class SignalExpired(Exception):
    """Prepare was asked for a signal past its expiry; carries the signal view."""

    def __init__(self, signal: dict[str, Any]) -> None:
        super().__init__("signal expired")
        self.signal = signal


def _num(raw: Any, field: str) -> float:
    if isinstance(raw, bool) or raw is None or str(raw).strip() == "":
        raise ValueError(f"{field} is required and must be a number")
    try:
        v = float(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{field} must be a number") from None
    if not math.isfinite(v):
        raise ValueError(f"{field} must be finite")
    return v


def _time_ms(raw: Any, field: str) -> int:
    """Epoch ms, epoch seconds, or ISO-8601 -> epoch ms."""
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        return int(raw * 1000) if raw < 10_000_000_000 else int(raw)
    if isinstance(raw, str) and raw.strip():
        s = raw.strip()
        try:
            from datetime import datetime
            return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            pass
        try:
            return _time_ms(float(s), field)
        except ValueError:
            pass
    raise ValueError(f"{field} must be epoch ms, epoch seconds, or an ISO-8601 time")


def _optional_time(payload: dict[str, Any], *keys: str) -> Optional[int]:
    for k in keys:
        if payload.get(k) is not None and str(payload.get(k)).strip() != "":
            return _time_ms(payload[k], k)
    return None


def _check_meta(meta: Any) -> dict[str, Any]:
    if meta is None:
        return {}
    if not isinstance(meta, dict):
        raise ValueError("meta must be a JSON object")
    for k in meta:
        if _SECRET_KEY.search(str(k)):
            raise ValueError(f"meta must not carry secrets (key {k!r}); tokens live in the credential store")
    if len(json.dumps(meta, ensure_ascii=False).encode("utf-8")) > MAX_META_BYTES:
        raise ValueError(f"meta is too large (max {MAX_META_BYTES} bytes)")
    return meta


def normalize(payload: Any, default_source: str = "external",
              received_ms: Optional[int] = None) -> dict[str, Any]:
    """One producer payload -> the stored record shape. Raises ValueError with a plain reason.

    Accepted aliases (producer-friendly, stored canonically): side long/short; hvn nested
    {lo,hi,poc} or flat hvn_lo/hvn_hi/hvn_poc; absorption nested {time_ms|ts,strength} or
    flat absorption_time_ms/absorption_strength; created_ms|created_at|ts; expires_ms|
    expires_at or ttl_seconds.
    """
    received = received_ms if received_ms is not None else now_ms()
    if not isinstance(payload, dict):
        raise ValueError("trade signal payload must be a JSON object")
    for key in ("signal", "result", "data"):  # relay envelopes, same as Seating
        if isinstance(payload.get(key), dict) and "symbol" not in payload:
            payload = payload[key]
            break

    source = str(payload.get("source") or default_source or "").strip().lower()
    if source not in SOURCES:
        raise ValueError(f"unknown signal source {source!r} (known: {', '.join(sorted(SOURCES))})")
    spec = SOURCES[source]

    symbol = str(payload.get("symbol") or "").strip()
    if not symbol or len(symbol) > 32:
        raise ValueError("symbol is required (max 32 chars)")
    chart = chart_symbol(symbol)
    if not chart:
        raise ValueError("symbol has no chart symbol form")

    side = str(payload.get("side") or "").strip().lower()
    side = {"long": "buy", "short": "sell"}.get(side, side)
    if side not in ("buy", "sell"):
        raise ValueError("side must be buy or sell")

    price = _num(payload.get("price"), "price")
    if price <= 0:
        raise ValueError("price must be > 0")

    # HVN zone: all-or-nothing, POC inside the zone.
    hvn_raw = payload.get("hvn") if isinstance(payload.get("hvn"), dict) else {}
    hvn_vals = {
        "lo": hvn_raw.get("lo", payload.get("hvn_lo")),
        "hi": hvn_raw.get("hi", payload.get("hvn_hi")),
        "poc": hvn_raw.get("poc", payload.get("hvn_poc")),
    }
    hvn: Optional[dict[str, float]] = None
    if any(v is not None and str(v).strip() != "" for v in hvn_vals.values()):
        hvn = {k: _num(v, f"hvn.{k}") for k, v in hvn_vals.items()}
        if not hvn["lo"] < hvn["hi"]:
            raise ValueError("hvn.lo must be below hvn.hi")
        if not hvn["lo"] <= hvn["poc"] <= hvn["hi"]:
            raise ValueError("hvn.poc must lie inside the hvn zone [lo, hi]")
    elif spec["requires_hvn"]:
        raise ValueError(f"source {source} requires an hvn zone (lo, hi, poc)")

    # Absorption event: when it happened and how heavy (strength = volume multiple, e.g. 3.2x).
    abs_raw = payload.get("absorption") if isinstance(payload.get("absorption"), dict) else {}
    abs_time = _optional_time(abs_raw, "time_ms", "ts", "time") or _optional_time(
        payload, "absorption_time_ms", "absorption_ts")
    abs_strength_raw = abs_raw.get("strength", payload.get("absorption_strength"))
    absorption: Optional[dict[str, Any]] = None
    if abs_time is not None or abs_strength_raw is not None:
        if abs_time is None or abs_strength_raw is None:
            raise ValueError("absorption needs both time and strength")
        strength = _num(abs_strength_raw, "absorption.strength")
        if not 0 < strength <= 1000:
            raise ValueError("absorption.strength must be > 0 (a volume multiple, e.g. 3.2)")
        absorption = {"time_ms": abs_time, "strength": strength}
        if abs_raw.get("price") is not None:  # where the absorption printed (chart marker)
            absorption["price"] = _num(abs_raw["price"], "absorption.price")
            if absorption["price"] <= 0:
                raise ValueError("absorption.price must be > 0")
        for k in ("volume", "delta"):
            if abs_raw.get(k) is not None:
                absorption[k] = _num(abs_raw[k], f"absorption.{k}")
    elif spec["requires_absorption"]:
        raise ValueError(f"source {source} requires an absorption event (time and strength)")

    created = _optional_time(payload, "created_ms", "created_at", "ts", "timestamp")
    created_explicit = created is not None
    created = created if created is not None else received
    if created > received + FUTURE_SKEW_MS:
        raise ValueError("created time is in the future (producer clock skew?)")
    if absorption and absorption["time_ms"] > created + FUTURE_SKEW_MS:
        raise ValueError("absorption time is after the signal was created")

    expires = _optional_time(payload, "expires_ms", "expires_at", "expiry_ms")
    if expires is None:
        ttl_raw = payload.get("ttl_seconds")
        ttl = _num(ttl_raw, "ttl_seconds") if ttl_raw is not None else float(spec["default_ttl_seconds"])
        if ttl <= 0:
            raise ValueError("ttl_seconds must be > 0")
        expires = created + int(ttl * 1000)
    if expires <= created:
        raise ValueError("expiry must be after the created time")
    if expires - created > int(spec["max_ttl_seconds"]) * 1000:
        raise ValueError(f"expiry exceeds the {source} maximum life of {spec['max_ttl_seconds']}s")

    score = payload.get("score", payload.get("confidence"))
    if score is not None and str(score).strip() != "":
        score = _num(score, "score")
        if not 0 <= score <= 100:
            raise ValueError("score must be between 0 and 100")
    else:
        score = None

    return {
        "external_id": str(payload.get("external_id") or payload.get("id") or "").strip() or None,
        "source": source,
        "symbol": symbol,
        "chart_symbol": chart,
        "side": side,
        "price": price,
        "hvn": hvn,
        "absorption": absorption,
        "score": score,
        "timeframe": str(payload.get("timeframe") or "").strip()[:16],
        "note": str(payload.get("note") or "").strip()[:500],
        "meta": _check_meta(payload.get("meta")),
        "created_ms": created,
        "created_explicit": created_explicit,
        "expires_ms": expires,
    }


def dedupe_key(rec: dict[str, Any]) -> str:
    if rec.get("external_id"):
        return f"{rec['source']}:id:{rec['external_id']}"
    # No producer id: hash the content. A fallback created time (receive time) must not enter
    # the hash or every relay re-poll would look new; producers that can legitimately repeat
    # identical content must send external_id (docs/SIGNALS.md).
    body = {k: rec.get(k) for k in ("source", "chart_symbol", "side", "price", "hvn",
                                     "absorption", "score", "timeframe", "note", "meta", "expires_ms")}
    if rec.get("created_explicit"):
        body["created_ms"] = rec["created_ms"]
    return f"{rec['source']}:hash:" + hashlib.sha256(
        json.dumps(body, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()


class TradeSignalService:
    def __init__(self, store: Store, settings: Any, emit: Callable[[dict[str, Any]], None],
                 http: Optional[httpx.AsyncClient] = None,
                 now_fn: Callable[[], int] = now_ms) -> None:
        self.store = store
        self.settings = settings  # live Settings; relay config read per poll (edits apply at once)
        self.emit = emit
        self.http = http
        self.now_fn = now_fn
        self._task: Optional[asyncio.Task] = None
        self.last_error = ""
        store.executescript(SCHEMA)

    # ----- store ---------------------------------------------------------------------------------
    def _status_of(self, expires_ms: int, at_ms: Optional[int] = None) -> str:
        return "active" if (at_ms if at_ms is not None else self.now_fn()) < expires_ms else "expired"

    def _view(self, row: Optional[dict[str, Any]]) -> Optional[dict[str, Any]]:
        if not row:
            return None
        rec = json.loads(row["payload"])
        rec.pop("created_explicit", None)
        # Compatibility aliases for the desktop Signals workspace parser (deskSignals.ts),
        # which reads ts_ms / expires_at_ms / hvn.low|high. Canonical names stay primary.
        rec["ts_ms"] = rec["created_ms"]
        rec["expires_at_ms"] = rec["expires_ms"]
        if rec.get("hvn"):
            rec["hvn"] = {**rec["hvn"], "low": rec["hvn"]["lo"], "high": rec["hvn"]["hi"]}
        # Status is always derived from the clock, never trusted from the stored column:
        # a row written active yesterday reads expired today even if no sweep ran.
        return {"id": row["id"], "received_ms": row["received_ms"],
                **rec, "status": self._status_of(row["expires_ms"])}

    def _sweep(self) -> None:
        """Keep the stored status column honest for indexed queries (view derivation is the
        authority; this only keeps WHERE status='active' from scanning dead rows)."""
        self.store.execute(
            "UPDATE trade_signals SET status='expired' WHERE status='active' AND expires_ms<=?",
            (self.now_fn(),))

    def ingest(self, payload: Any, default_source: str = "external") -> tuple[dict[str, Any], bool]:
        rec = normalize(payload, default_source, received_ms=self.now_fn())
        return self._insert(rec)

    def ingest_many(self, payloads: list[Any],
                    default_source: str = "external") -> list[tuple[dict[str, Any], bool]]:
        if not isinstance(payloads, list) or not payloads:
            raise ValueError("signals must be a non-empty list")
        if len(payloads) > MAX_BATCH:
            raise ValueError(f"batch too large (max {MAX_BATCH} signals)")
        # Validate everything before writing anything: a bad item rejects the whole batch.
        recs = [normalize(p, default_source, received_ms=self.now_fn()) for p in payloads]
        return [self._insert(r) for r in recs]

    def _insert(self, rec: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        key = dedupe_key(rec)
        cur = self.store.execute(
            "INSERT OR IGNORE INTO trade_signals(dedupe_key,external_id,source,symbol,chart_symbol,"
            "side,price,created_ms,expires_ms,status,payload,received_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (key, rec["external_id"], rec["source"], rec["symbol"], rec["chart_symbol"], rec["side"],
             rec["price"], rec["created_ms"], rec["expires_ms"], self._status_of(rec["expires_ms"]),
             json.dumps(rec, ensure_ascii=False), self.now_fn()))
        row = self.store.one("SELECT * FROM trade_signals WHERE dedupe_key=?", (key,))
        created = bool(cur.rowcount)
        out = self._view(row)
        if created:
            # List-refresh event only: no alert, no sound, no order. Desktop filters by status.
            self.emit({"type": "trade_signal", "signal": out})
        return out, created

    def get(self, signal_id: int) -> Optional[dict[str, Any]]:
        return self._view(self.store.one("SELECT * FROM trade_signals WHERE id=?", (int(signal_id),)))

    def list(self, status: str = "active", source: str = "", symbol: str = "",
             limit: int = 100) -> list[dict[str, Any]]:
        if status not in ("active", "expired", "all"):
            raise ValueError("status must be active, expired, or all")
        self._sweep()
        where, params = [], []
        if status != "all":
            where.append("status=?")
            params.append(status)
        if source:
            where.append("source=?")
            params.append(source.strip().lower())
        if symbol:
            where.append("chart_symbol=?")
            params.append(chart_symbol(symbol))
        sql = "SELECT * FROM trade_signals"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY created_ms DESC, id DESC LIMIT ?"
        params.append(max(1, min(500, int(limit))))
        return [self._view(r) for r in self.store.query(sql, tuple(params))]

    def counts(self) -> dict[str, int]:
        self._sweep()
        rows = self.store.query("SELECT status, COUNT(*) AS n FROM trade_signals GROUP BY status")
        out = {"active": 0, "expired": 0}
        for r in rows:
            out[r["status"]] = int(r["n"])
        return out

    def prepare(self, signal_id: int) -> dict[str, Any]:
        """The expiry gate: an active signal -> order-ticket prefill; expired -> SignalExpired.

        Prefill carries only what the signal actually knows (symbol, side, reference price).
        No volume, SL or TP is invented here; the ticket's own defaults and the risk engine
        govern the order Boss then confirms. Nothing is placed or previewed.
        """
        sig = self.get(signal_id)
        if sig is None:
            raise KeyError(f"no trade signal {signal_id}")
        if sig["status"] != "active":
            self._sweep()
            raise SignalExpired(sig)
        return {
            "ok": True,
            "prepared_ms": self.now_fn(),
            "signal": sig,
            "prefill": {
                "signal_id": sig["id"],
                "source": sig["source"],
                "symbol": sig["chart_symbol"],
                "side": sig["side"],
                "price": sig["price"],
                "expires_ms": sig["expires_ms"],
                "note": sig["note"] or f"{SOURCES[sig['source']]['label']} signal",
            },
        }

    def status(self) -> dict[str, Any]:
        cfg = self.settings.trade_signals
        return {
            "enabled": bool(cfg.enabled),
            "relay_configured": bool(cfg.relay_url),
            "poll_seconds": cfg.poll_seconds,
            "has_token": secrets.has_secret(cfg.token_ref),
            "last_error": self.last_error,
            "counts": self.counts(),
            "sources": [{"id": k, **{f: v[f] for f in
                                     ("label", "description", "default_ttl_seconds", "max_ttl_seconds",
                                      "requires_hvn", "requires_absorption")}}
                        for k, v in SOURCES.items()],
        }

    # ----- read-only relay (detector publishes there; engine only ever GETs) ----------------------
    def _headers(self) -> dict[str, str]:
        token = secrets.get_secret(self.settings.trade_signals.token_ref)
        return {"X-Trade-Signals-Token": token} if token else {}

    def _relay_base(self) -> str:
        base = str(self.settings.trade_signals.relay_url or "").strip().rstrip("/")
        return base[:-len("/latest")] if base.endswith("/latest") else base

    def _cursor(self) -> str:
        row = self.store.one(
            "SELECT external_id FROM trade_signals WHERE external_id IS NOT NULL ORDER BY id DESC LIMIT 1")
        return (row or {}).get("external_id") or ""

    async def poll_once(self) -> int:
        """Fetch the relay once; ingest new signals. Returns how many were new.

        Relay contract (docs/SIGNALS.md): GET {base}/latest?since=<external_id> ->
        {"changed": bool, "signals": [...]} (a bare list or single signal also works).
        The relay feed is the HVN detector's, so payloads without a source default to
        hvn_absorption and must carry the zone + absorption fields.
        """
        cfg = self.settings.trade_signals
        if not cfg.enabled or not cfg.relay_url:
            return 0
        since = self._cursor()
        url = f"{self._relay_base()}/latest" + (f"?since={since}" if since else "")
        client = self.http or httpx.AsyncClient(timeout=15)
        try:
            r = await client.get(url, headers=self._headers())
            r.raise_for_status()
            data = r.json()
        finally:
            if self.http is None:
                await client.aclose()
        if isinstance(data, dict) and "changed" in data:
            if not data.get("changed"):
                self.last_error = ""
                return 0
            items = data.get("signals") or ([data["signal"]] if data.get("signal") else [])
        elif isinstance(data, dict) and isinstance(data.get("signals"), list):
            items = data["signals"]
        else:
            items = data if isinstance(data, list) else [data]
        items = [i for i in items if i not in (None, {}, [])]
        new = 0
        if items:
            try:
                results = self.ingest_many(items[:MAX_BATCH], default_source="hvn_absorption")
                new = sum(int(created) for _, created in results)
            except ValueError as e:
                # A malformed relay payload must never hurt trading; surface it in status.
                self.last_error = "relay sent a signal the engine rejected — check the detector payload"
                log.warning("trade-signals relay payload rejected: %s", e)
                return 0
        self.last_error = ""
        return new

    async def _poll_loop(self) -> None:
        while True:
            cfg = self.settings.trade_signals
            try:
                if cfg.enabled and cfg.relay_url:
                    await self.poll_once()
            except Exception as e:  # noqa: BLE001 - relay down must never hurt trading
                self.last_error = "signal relay did not answer — check Settings > Signals"
                log.warning("trade-signals relay poll failed: %s", str(e)[:300])
            await asyncio.sleep(max(2, int(cfg.poll_seconds or 5)))

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._poll_loop())

    def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            self._task = None


def register(app: Any, engine: Any, A: list, settings_file: Any = None) -> None:
    from fastapi import Body, HTTPException

    from .config import save_settings

    svc: TradeSignalService = engine.trade_signals

    @app.post("/trade-signals/ingest", dependencies=A)
    async def ingest(body: Any = Body(...)):
        try:
            if isinstance(body, dict) and isinstance(body.get("signals"), list):
                results = svc.ingest_many(body["signals"])
            else:
                results = [svc.ingest(body)]
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"ok": True, "created": sum(int(c) for _, c in results),
                "signals": [s for s, _ in results]}

    @app.get("/trade-signals", dependencies=A)
    async def list_signals(status: str = "active", source: str = "", symbol: str = "",
                           limit: int = 100):
        try:
            rows = svc.list(status=status, source=source, symbol=symbol, limit=limit)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"signals": rows, "counts": svc.counts(), "server_time_ms": svc.now_fn()}

    @app.get("/signals", dependencies=A)
    async def list_alias(limit: int = 200):
        # Desktop Signals workspace reads GET /signals (all rows; it greys expired itself).
        # Canonical route is GET /trade-signals; this alias is read-only and identical in shape.
        return {"signals": svc.list(status="all", limit=limit),
                "counts": svc.counts(), "server_time_ms": svc.now_fn()}

    @app.get("/trade-signals/status", dependencies=A)
    async def status():
        return svc.status()

    @app.get("/trade-signals/{signal_id}", dependencies=A)
    async def get_one(signal_id: int):
        sig = svc.get(signal_id)
        if sig is None:
            raise HTTPException(404, f"no trade signal {signal_id}")
        return {"signal": sig}

    @app.post("/trade-signals/{signal_id}/prepare", dependencies=A)
    async def prepare(signal_id: int):
        try:
            return svc.prepare(signal_id)
        except KeyError:
            raise HTTPException(404, f"no trade signal {signal_id}") from None
        except SignalExpired as e:
            # 410 Gone: the idea's life is over; the desktop must not prefill from it.
            raise HTTPException(410, {"error": "signal expired", "signal": e.signal}) from e

    @app.put("/settings/trade-signals", dependencies=A)
    async def put_trade_signals(cfg: TradeSignalsConfig):
        u = (cfg.relay_url or "").strip()
        host = u.split("://", 1)[1].split("/")[0] if "://" in u else ""
        if u and not (u.startswith(("http://", "https://")) and ("." in host or host.startswith("localhost"))):
            raise HTTPException(400, "relay URL must be a full http(s) address, "
                                     "e.g. https://example.com/trade-signals-relay")
        if cfg.token_ref != "trade-signals:relay":
            raise HTTPException(400, "token_ref must be trade-signals:relay")
        engine.settings.trade_signals = cfg
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        return {"ok": True, **svc.status()}
