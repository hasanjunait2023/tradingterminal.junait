"""Seating Time signals: the n8n workflow is the single brain, the terminal displays + triggers.

n8n (old VPS) cannot reach the PC's localhost engine, so results travel through a relay:
the workflow posts each result JSON to a relay, and this engine polls
GET {relay base}/latest?since=<id> (settings.signals.relay_url = base URL,
X-Seating-Token header, token in the credential store) and ingests new payloads.
"hi" in the terminal POSTs {relay base}/hi; the result
comes back through the same relay/ingest path. Direct POST /signals/ingest also works
for a relay that can reach the engine.

Payload schema (JSON; a text-only payload is parsed too):
    {
      "id": "optional stable id from n8n (dedupe key)",
      "session": "NEW YORK SCALP",
      "ts": 1797945180000,            // epoch ms (or ISO string, or "19:33" label)
      "source": "schedule" | "hi",
      "go":   [{"symbol": "XAUUSD", "side": "buy", "score": 82, "note": "OR break"}],
      "wait": [{"symbol": "Silver", "side": "sell", "score": 77, "note": "OR break"}],
      "skip": [{"symbol": "EUR/JPY", "score": 21}],
      "text": "the exact Telegram text (fallback / raw view)"
    }
Items may also be plain strings. A payload with only "text" is parsed from its
GO / WAIT / SKIP sections. Signals never place orders: a GO item only prefills the
order ticket in the UI, and Boss confirms.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from typing import Any, Callable, Optional

import httpx

from . import secrets
from .config import SignalsConfig  # module-level: FastAPI must resolve the annotation
from .db import Store, now_ms

log = logging.getLogger("tt.signals")

SCHEMA = """
CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY,
    dedupe_key TEXT NOT NULL UNIQUE,
    external_id TEXT,
    ts_ms INTEGER NOT NULL,
    session TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'schedule',
    payload TEXT NOT NULL,
    received_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS signals_ts ON signals(ts_ms DESC);
"""

# display name -> chart symbol (only well-known aliases; anything else is uppercased, slashes removed)
ALIASES = {
    "SILVER": "XAGUSD", "GOLD": "XAUUSD", "OIL": "USOIL", "WTI": "USOIL", "WTIOIL": "USOIL",
    "OILUSD": "USOIL", "CRUDEOIL": "USOIL", "BRENT": "UKOIL", "BRENTOIL": "UKOIL",
    "BITCOIN": "BTCUSD", "ETHEREUM": "ETHUSD",
}
_EMOJI = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]")

_SECTION = re.compile(r"^\s*[🟢🟡🔴⚪]?\s*(GO|WAIT|SKIP)\b", re.I)
_ITEM = re.compile(
    r"^\s*(?P<sym>[A-Za-z]{3,6}(?:/[A-Za-z]{3})?|[A-Za-z][A-Za-z ]{2,14}?)\s+"
    r"(?:(?P<side>BUY|SELL|LONG|SHORT)\s+)?(?P<score>\d{1,3})\b\s*(?:[→\-–—:]\s*(?P<note>.*))?$", re.I)
_HEADER = re.compile(r"🎯?\s*(?P<session>.+?)\s*[·•]\s*(?P<clock>\d{1,2}:\d{2})\s*$")


def chart_symbol(symbol: str) -> str:
    s = re.sub(r"[^A-Za-z]", "", str(symbol or "")).upper()
    return ALIASES.get(s, s)


def _item(raw: Any) -> Optional[dict[str, Any]]:
    if isinstance(raw, str):
        raw = {"symbol": raw}
    if not isinstance(raw, dict):
        return None
    symbol = str(raw.get("symbol") or "").strip()
    note = str(raw.get("note") or "").strip()
    if not symbol and not note:
        return None
    side = str(raw.get("side") or "").strip().lower()
    side = {"long": "buy", "short": "sell"}.get(side, side)
    score = raw.get("score")
    try:
        score = int(round(float(score))) if score is not None and str(score) != "" else None
    except (TypeError, ValueError):
        score = None
    return {
        "symbol": symbol,
        "chart_symbol": chart_symbol(symbol) if symbol else "",
        "side": side if side in ("buy", "sell") else "",
        "score": score,
        "note": note,
        "raw": str(raw.get("raw") or "").strip(),
    }


def parse_text(text: str) -> dict[str, Any]:
    """Parse the Telegram result text into session/go/wait/skip (best effort, never invents)."""
    out: dict[str, Any] = {"session": "", "clock": "", "go": [], "wait": [], "skip": []}
    section: Optional[str] = None
    for line in str(text or "").splitlines():
        line = line.strip()
        if not line:
            continue
        m = _HEADER.match(line)
        if m and not out["session"]:
            out["session"], out["clock"] = m.group("session").strip(), m.group("clock")
            continue
        m = _SECTION.match(line)
        if m:
            section = m.group(1).lower()
            continue
        if section is None:
            continue
        body = line.lstrip("•·-* ").strip()
        # SKIP lines pack several items: "EUR/JPY 21 · GBP/JPY 38 · USD/JPY 43"
        parts = [p.strip() for p in body.split("·")] if section == "skip" else [body]
        for part in parts:
            if not part:
                continue
            im = _ITEM.match(re.sub(r"\s+", " ", _EMOJI.sub(" ", part)).strip())
            if im and im.group("sym").strip().lower() not in ("এখন",):
                out[section].append(_item({
                    "symbol": im.group("sym").strip(), "side": im.group("side") or "",
                    "score": im.group("score"), "note": (im.group("note") or "").strip(), "raw": part,
                }))
            else:
                out[section].append(_item({"symbol": "", "note": part, "raw": part}))
    for k in ("go", "wait", "skip"):
        out[k] = [i for i in out[k] if i]
    return out


def _ts_ms(raw: Any, fallback: int) -> int:
    if isinstance(raw, (int, float)) and raw > 0:
        return int(raw * 1000) if raw < 10_000_000_000 else int(raw)  # seconds vs ms
    if isinstance(raw, str) and raw.strip():
        s = raw.strip()
        try:
            from datetime import datetime
            return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            pass
    return fallback


def normalize(payload: Any, source: str = "schedule", received_ms: Optional[int] = None) -> dict[str, Any]:
    """Any accepted payload -> the stored record shape. Raises ValueError on an empty payload."""
    received = received_ms or now_ms()
    if isinstance(payload, str):
        payload = {"text": payload}
    if not isinstance(payload, dict):
        raise ValueError("signal payload must be a JSON object or text")
    # relay envelopes: {"signal": {...}} / {"result": {...}} / {"data": {...}}
    for key in ("signal", "result", "data"):
        if isinstance(payload.get(key), dict) and not any(k in payload for k in ("go", "wait", "skip", "text")):
            payload = payload[key]
            break
    text = str(payload.get("text") or payload.get("message") or "").strip()
    parsed = parse_text(text) if text else {"session": "", "clock": "", "go": [], "wait": [], "skip": []}
    raw_ts = payload.get("ts", payload.get("time_ms", payload.get("timestamp")))
    rec: dict[str, Any] = {
        "ts_explicit": raw_ts is not None and str(raw_ts).strip() != "",
        "external_id": str(payload.get("id") or payload.get("execution_id") or "") or None,
        "session": str(payload.get("session") or parsed["session"] or "").strip(),
        "clock": str(payload.get("clock") or parsed["clock"] or ""),
        "ts_ms": _ts_ms(raw_ts, received),
        "source": str(payload.get("source") or source or "schedule"),
        "text": text,
    }
    for k in ("go", "wait", "skip"):
        items = payload.get(k)
        if isinstance(items, list) and items:
            rec[k] = [i for i in (_item(x) for x in items) if i]
        else:
            rec[k] = parsed[k]
    if not (rec["go"] or rec["wait"] or rec["skip"] or text):
        raise ValueError("signal payload has no go/wait/skip items and no text")
    return rec


def dedupe_key(rec: dict[str, Any]) -> str:
    if rec.get("external_id"):
        return f"id:{rec['external_id']}"
    # Fallback ts (received time) must NOT enter the hash: a text-only/no-ts payload
    # re-polled every few seconds would look new each time and re-pulse the strip.
    keys = ("session", "clock", "go", "wait", "skip", "text")
    body_dict = {k: rec.get(k) for k in keys}
    if rec.get("ts_explicit"):
        body_dict["ts_ms"] = rec["ts_ms"]
    body = json.dumps(body_dict, ensure_ascii=False, sort_keys=True)
    return "hash:" + hashlib.sha256(body.encode("utf-8")).hexdigest()


class SignalService:
    def __init__(self, store: Store, settings: Any, emit: Callable[[dict[str, Any]], None],
                 http: Optional[httpx.AsyncClient] = None) -> None:
        self.store = store
        self.settings = settings  # live Settings object; signals config read per poll (edits apply at once)
        self.emit = emit
        self.http = http
        self._task: Optional[asyncio.Task] = None
        self.last_error = ""
        store.executescript(SCHEMA)

    # ----- store ---------------------------------------------------------------------------------
    def ingest(self, payload: Any, source: str = "schedule") -> tuple[dict[str, Any], bool]:
        rec = normalize(payload, source)
        key = dedupe_key(rec)
        cur = self.store.execute(
            "INSERT OR IGNORE INTO signals(dedupe_key,external_id,ts_ms,session,source,payload,received_ms)"
            " VALUES(?,?,?,?,?,?,?)",
            (key, rec["external_id"], rec["ts_ms"], rec["session"], rec["source"],
             json.dumps(rec, ensure_ascii=False), now_ms()))
        row = self.store.one("SELECT * FROM signals WHERE dedupe_key=?", (key,))
        created = bool(cur.rowcount)
        out = self._view(row)
        if created:
            self.emit({"type": "signal", "signal": out})
        return out, created

    @staticmethod
    def _view(row: Optional[dict[str, Any]]) -> Optional[dict[str, Any]]:
        if not row:
            return None
        rec = json.loads(row["payload"])
        return {"id": row["id"], "received_ms": row["received_ms"], **rec}

    def latest(self) -> Optional[dict[str, Any]]:
        return self._view(self.store.one("SELECT * FROM signals ORDER BY ts_ms DESC, id DESC LIMIT 1"))

    def history(self, limit: int = 30) -> list[dict[str, Any]]:
        rows = self.store.query("SELECT * FROM signals ORDER BY ts_ms DESC, id DESC LIMIT ?",
                                (max(1, min(200, int(limit))),))
        return [self._view(r) for r in rows]

    def status(self) -> dict[str, Any]:
        cfg = self.settings.signals
        return {"relay_configured": bool(cfg.relay_url), "run_configured": bool(cfg.run_url or cfg.relay_url),
                "poll_seconds": cfg.poll_seconds, "has_token": secrets.has_secret(cfg.token_ref),
                "last_error": self.last_error, "latest": self.latest()}

    # ----- relay ---------------------------------------------------------------------------------
    def _headers(self) -> dict[str, str]:
        token = secrets.get_secret(self.settings.signals.token_ref)
        return {"X-Seating-Token": token} if token else {}

    def _relay_base(self) -> str:
        """Settings hold the relay BASE url (live: https://n8n.ecomex.cloud/seating-relay);
        /latest and /hi derive from it. A full .../latest url is accepted too."""
        base = str(self.settings.signals.relay_url or "").strip().rstrip("/")
        return base[:-len("/latest")] if base.endswith("/latest") else base

    async def _client(self) -> httpx.AsyncClient:
        return self.http or httpx.AsyncClient(timeout=15)

    async def poll_once(self) -> int:
        """Fetch the relay once; ingest new payloads. Returns how many were new.
        Live relay: GET {base}/latest?since=<last id> -> {"changed": bool, "result": {...}}.
        Generic relays returning a result/list directly still work."""
        cfg = self.settings.signals
        if not cfg.relay_url:
            return 0
        base = self._relay_base()
        latest = self.latest()
        since = (latest or {}).get("external_id") or ""
        url = f"{base}/latest" + (f"?since={since}" if since else "")
        client = await self._client()
        try:
            r = await client.get(url, headers=self._headers())
            r.raise_for_status()
            data = r.json()
        finally:
            if self.http is None:
                await client.aclose()
        if isinstance(data, dict) and "changed" in data:
            if not data.get("changed") or not data.get("result"):
                self.last_error = ""
                return 0
            items = [data["result"]]
        else:
            items = data if isinstance(data, list) else [data]
        new = 0
        for item in items:
            if item in (None, {}, []):
                continue
            try:
                _, created = self.ingest(item, source="schedule")
                new += int(created)
            except ValueError as e:
                log.warning("relay payload skipped: %s", e)
        self.last_error = ""
        return new

    async def _poll_loop(self) -> None:
        while True:
            cfg = self.settings.signals
            try:
                if cfg.relay_url:
                    await self.poll_once()
            except Exception as e:  # noqa: BLE001 - relay down must never hurt trading
                # user-facing status stays plain (no raw URL/httpx text); detail goes to the log
                self.last_error = "relay did not answer — check Settings > Signals"
                log.warning("signals relay poll failed: %s", str(e)[:300])
            await asyncio.sleep(max(2, int(cfg.poll_seconds or 5)))

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._poll_loop())

    def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            self._task = None

    async def run_now(self) -> dict[str, Any]:
        """Boss typed "hi": trigger the n8n workflow webhook. The result returns via relay/ingest;
        if the webhook itself answers with a result payload, ingest that too."""
        cfg = self.settings.signals
        run_url = cfg.run_url or (f"{self._relay_base()}/hi" if cfg.relay_url else "")
        if not run_url:
            raise ValueError("signals relay URL is not set (Settings > Signals: paste the relay base URL)")
        client = await self._client()
        try:
            r = await client.post(run_url, json={"text": "hi", "source": "hi"}, headers=self._headers())
            r.raise_for_status()
            try:
                data = r.json()
            except ValueError:
                data = None
        finally:
            if self.http is None:
                await client.aclose()
        ingested = None
        if isinstance(data, dict) and any(k in data for k in ("go", "wait", "skip", "text", "signal", "result")):
            try:
                ingested, _ = self.ingest(data, source="hi")
            except ValueError:
                ingested = None
        return {"ok": True, "triggered_ms": now_ms(), "signal": ingested}


def register(app: Any, engine: Any, A: list, settings_file: Any = None) -> None:
    from fastapi import Body, HTTPException

    from .config import save_settings

    svc: SignalService = engine.signals

    @app.post("/signals/ingest", dependencies=A)
    async def ingest(body: Any = Body(...)):
        try:
            rec, created = svc.ingest(body, source="schedule")
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"ok": True, "created": created, "signal": rec}

    @app.get("/signals/latest", dependencies=A)
    async def latest():
        return {"signal": svc.latest()}

    @app.get("/signals/history", dependencies=A)
    async def history(limit: int = 30):
        return {"signals": svc.history(limit)}

    @app.get("/signals/status", dependencies=A)
    async def status():
        return svc.status()

    @app.post("/signals/run", dependencies=A)
    async def run():
        try:
            return await svc.run_now()
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        except (httpx.HTTPError, httpx.InvalidURL) as e:
            log.warning("signals run failed: %s", str(e)[:300])
            raise HTTPException(502, "Signal run failed — the relay did not answer. Retry in a moment.") from e

    @app.put("/settings/signals", dependencies=A)
    async def put_signals(cfg: SignalsConfig):
        for label, url in (("relay URL", cfg.relay_url), ("run URL", cfg.run_url)):
            u = (url or "").strip()
            host = u.split("://", 1)[1].split("/")[0] if "://" in u else ""
            if u and not (u.startswith(("http://", "https://")) and ("." in host or host.startswith("localhost"))):
                raise HTTPException(400, f"{label} must be a full http(s) address, e.g. https://example.com/seating-relay")
        if cfg.token_ref != "signals:relay":
            raise HTTPException(400, "token_ref must be signals:relay")
        engine.settings.signals = cfg
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        return {"ok": True, **svc.status()}
