"""Sara bridge: Boss messages Sara from inside the terminal, Sara replies back.

Honest architecture (docs/SARA-BRIDGE.md): the terminal cannot reach Muse
directly. Like the Seating Time signals relay, both sides meet at an HTTPS
relay the Boss controls:

    terminal engine --POST {relay}/messages--> relay queue --> Sara side polls
    terminal engine <--GET  {relay}/replies--- relay queue <-- Sara side posts

The engine keeps every message in SQLite first (offline queue: send while the
relay is down, it flushes on reconnect, deduped by client_id end to end), then
a 1s poll loop flushes the outbox and pulls replies with retry/backoff.
Replies may arrive chunked (same id, ``chunk`` text, ``final`` flag) for a
streaming render, may carry a voice-note ``audio_url``, and may carry a
propose-only ``proposal`` ({symbol, side, ...}) that the UI can only
*Prepare* into the order ticket — this module never places, modifies or
closes an order, and there is no order tool here. Alerts stay OFF: a reply
only updates the panel (and its unread dot), it never pops or sounds.

Relay base URL lives in settings (Settings > Sara); the relay token lives in
the OS credential store under ``sara:relay`` (Windows Credential Manager),
never in settings.json or the repo. Empty relay URL = feature off, messages
still queue locally and show as queued.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from typing import Any, Callable, Optional

import httpx

from . import secrets
from .config import SaraConfig  # module-level: FastAPI must resolve the annotation
from .db import Store, now_ms

log = logging.getLogger("tt.sara")

SCHEMA = """
CREATE TABLE IF NOT EXISTS sara_messages (
    id INTEGER PRIMARY KEY,
    client_id TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('boss','sara')),
    text TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '{}',
    attachments TEXT NOT NULL DEFAULT '[]',
    proposal TEXT,
    audio_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    relay_seq INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sara_messages_created ON sara_messages(created_ms, id);
"""

MAX_TEXT = 8000
MAX_ATTACHMENTS = 4
MAX_ATTACHMENT_CHARS = 2_800_000  # ~2 MB image as a data URL, screenshot-sized
_SYMBOL = re.compile(r"^[A-Za-z0-9._-]{1,24}$")


def _clean_context(raw: Any) -> dict[str, Any]:
    """Chart context sent with a message: symbol/TF/account only, plain values."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for k in ("symbol", "timeframe", "account_id", "account_kind"):
        v = str(raw.get(k) or "").strip()[:40]
        if v:
            out[k] = v
    return out


def _clean_attachments(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out = []
    for a in raw[:MAX_ATTACHMENTS]:
        if not isinstance(a, dict):
            continue
        name = str(a.get("name") or "attachment")[:120]
        kind = str(a.get("kind") or "file")[:20]
        data_url = str(a.get("data_url") or "")
        url = str(a.get("url") or "")
        if data_url:
            if len(data_url) > MAX_ATTACHMENT_CHARS or not data_url.startswith("data:image/"):
                raise ValueError("attachment image is too large (2 MB max) or not an image")
            out.append({"name": name, "kind": kind, "data_url": data_url})
        elif url.startswith("https://"):
            out.append({"name": name, "kind": kind, "url": url[:1000]})
    return out


def clean_proposal(raw: Any) -> Optional[dict[str, Any]]:
    """Propose-only order idea from Sara. Sanitised to display/Prepare fields;
    anything executable-looking is dropped. The UI prefills the ticket and
    Boss confirms — nothing here can send an order."""
    if not isinstance(raw, dict):
        return None
    symbol = str(raw.get("symbol") or "").strip().upper()
    side = str(raw.get("side") or "").strip().lower()
    side = {"long": "buy", "short": "sell"}.get(side, side)
    if not _SYMBOL.match(symbol) or side not in ("buy", "sell"):
        return None
    out: dict[str, Any] = {"symbol": symbol, "side": side}
    for k in ("price", "sl", "tp", "volume"):
        v = raw.get(k)
        try:
            if v is not None and str(v) != "":
                out[k] = float(v)
        except (TypeError, ValueError):
            pass
    note = str(raw.get("note") or "").strip()[:300]
    if note:
        out["note"] = note
    return out


class SaraBridgeService:
    def __init__(self, store: Store, settings: Any, emit: Callable[[dict[str, Any]], None],
                 http: Optional[httpx.AsyncClient] = None) -> None:
        self.store = store
        self.settings = settings  # live Settings; sara config read per cycle (edits apply at once)
        self.emit = emit
        self.http = http
        self._task: Optional[asyncio.Task] = None
        self._wake = asyncio.Event()
        self.last_error = ""
        self.last_ok_ms = 0
        self.typing_until_ms = 0
        store.executescript(SCHEMA)

    # ----- store ---------------------------------------------------------------------------------
    @staticmethod
    def _view(row: Optional[dict[str, Any]]) -> Optional[dict[str, Any]]:
        if not row:
            return None
        return {
            "id": row["id"], "client_id": row["client_id"], "role": row["role"],
            "text": row["text"], "context": json.loads(row["context"] or "{}"),
            "attachments": json.loads(row["attachments"] or "[]"),
            "proposal": json.loads(row["proposal"]) if row["proposal"] else None,
            "audio_url": row["audio_url"], "status": row["status"],
            "relay_seq": row["relay_seq"], "created_ms": row["created_ms"],
            "updated_ms": row["updated_ms"],
        }

    def enqueue(self, text: str, context: Any = None, attachments: Any = None,
                client_id: str = "") -> dict[str, Any]:
        """Boss pressed Send. Stored first (offline queue), flushed by the loop.
        Same client_id twice = same message (UI retry / double-tap dedupe)."""
        text = str(text or "").strip()[:MAX_TEXT]
        atts = _clean_attachments(attachments)
        if not text and not atts:
            raise ValueError("message is empty")
        cid = str(client_id or "").strip()[:80] or f"boss-{uuid.uuid4().hex}"
        now = now_ms()
        cur = self.store.execute(
            "INSERT OR IGNORE INTO sara_messages(client_id,role,text,context,attachments,status,created_ms,updated_ms)"
            " VALUES(?,'boss',?,?,?,?,?,?)",
            (cid, text, json.dumps(_clean_context(context)), json.dumps(atts), "queued", now, now))
        row = self.store.one("SELECT * FROM sara_messages WHERE client_id=?", (cid,))
        view = self._view(row)
        if cur.rowcount:
            self.emit({"type": "sara_message", "message": view})
            self._wake.set()  # flush now, not at the next poll tick (latency budget)
        return view

    def ingest_reply(self, payload: Any) -> Optional[dict[str, Any]]:
        """One relay reply item. Chunked replies share an id: ``chunk`` appends,
        ``final`` (or a plain ``text``) completes. Returns the stored view, or
        None for a typing ping / junk item."""
        if not isinstance(payload, dict):
            return None
        if payload.get("type") == "typing":
            self.typing_until_ms = now_ms() + 15_000
            self.emit({"type": "sara_typing", "until_ms": self.typing_until_ms})
            return None
        cid = str(payload.get("id") or payload.get("client_id") or "").strip()[:80]
        if not cid:
            return None
        chunk = str(payload.get("chunk") or "")
        text = str(payload.get("text") or "")
        final = bool(payload.get("final", not chunk))
        audio = str(payload.get("audio_url") or "")
        audio = audio[:1000] if audio.startswith("https://") else ""
        proposal = clean_proposal(payload.get("proposal"))
        atts = _clean_attachments(payload.get("attachments"))
        seq = payload.get("seq")
        seq = int(seq) if isinstance(seq, (int, float)) and seq > 0 else 0
        now = now_ms()
        row = self.store.one("SELECT * FROM sara_messages WHERE client_id=?", (cid,))
        if row is None:
            status = "received" if final else "streaming"
            self.store.execute(
                "INSERT OR IGNORE INTO sara_messages(client_id,role,text,context,attachments,proposal,"
                "audio_url,status,relay_seq,created_ms,updated_ms) VALUES(?,'sara',?,?,?,?,?,?,?,?,?)",
                (cid, text or chunk, "{}", json.dumps(atts),
                 json.dumps(proposal) if proposal else None, audio, status, seq, now, now))
        else:
            # dedupe: a re-polled final reply must not duplicate or re-append its chunk
            if row["status"] == "received" and not chunk:
                if seq and seq > row["relay_seq"]:
                    self.store.execute("UPDATE sara_messages SET relay_seq=? WHERE client_id=?", (seq, cid))
                return self._view(self.store.one("SELECT * FROM sara_messages WHERE client_id=?", (cid,)))
            new_text = (row["text"] + chunk)[:MAX_TEXT * 4] if chunk else (text or row["text"])
            self.store.execute(
                "UPDATE sara_messages SET text=?, status=?, relay_seq=MAX(relay_seq,?),"
                " audio_url=CASE WHEN ?<>'' THEN ? ELSE audio_url END,"
                " proposal=COALESCE(?,proposal), updated_ms=? WHERE client_id=?",
                (new_text, "received" if final else "streaming", seq, audio, audio,
                 json.dumps(proposal) if proposal else None, now, cid))
        view = self._view(self.store.one("SELECT * FROM sara_messages WHERE client_id=?", (cid,)))
        if final:
            self.typing_until_ms = 0
        self.emit({"type": "sara_message", "message": view})
        return view

    def history(self, limit: int = 200, since_id: int = 0) -> list[dict[str, Any]]:
        limit = max(1, min(500, int(limit)))
        if since_id:
            rows = self.store.query(
                "SELECT * FROM sara_messages WHERE id>? ORDER BY id LIMIT ?", (int(since_id), limit))
            return [self._view(r) for r in rows]
        rows = self.store.query("SELECT * FROM sara_messages ORDER BY id DESC LIMIT ?", (limit,))
        return [self._view(r) for r in reversed(rows)]

    def queued_count(self) -> int:
        row = self.store.one("SELECT COUNT(*) AS n FROM sara_messages WHERE role='boss' AND status='queued'")
        return int(row["n"]) if row else 0

    def status(self) -> dict[str, Any]:
        cfg = self.settings.sara
        now = now_ms()
        return {
            "relay_configured": bool(cfg.relay_url),
            "has_token": secrets.has_secret(cfg.token_ref),
            "poll_seconds": cfg.poll_seconds,
            "queued": self.queued_count(),
            "online": bool(cfg.relay_url) and bool(self.last_ok_ms) and now - self.last_ok_ms < 30_000,
            "typing": now < self.typing_until_ms,
            "last_ok_ms": self.last_ok_ms,
            "last_error": self.last_error,
        }

    # ----- relay client --------------------------------------------------------------------------
    def _headers(self) -> dict[str, str]:
        token = secrets.get_secret(self.settings.sara.token_ref)
        return {"X-Sara-Token": token} if token else {}

    def _relay_base(self) -> str:
        return str(self.settings.sara.relay_url or "").strip().rstrip("/")

    async def _client(self) -> httpx.AsyncClient:
        return self.http or httpx.AsyncClient(timeout=20)

    async def flush_once(self) -> int:
        """POST queued Boss messages to the relay; mark acked ones sent.
        Relay answers {"acked": [client_id, ...]} (a bare 200 acks all sent)."""
        if not self._relay_base():
            return 0
        rows = self.store.query(
            "SELECT * FROM sara_messages WHERE role='boss' AND status='queued' ORDER BY id LIMIT 50")
        if not rows:
            return 0
        msgs = [self._view(r) for r in rows]
        client = await self._client()
        try:
            r = await client.post(f"{self._relay_base()}/messages",
                                  json={"messages": msgs}, headers=self._headers())
            r.raise_for_status()
            try:
                data = r.json()
            except ValueError:
                data = {}
        finally:
            if self.http is None:
                await client.aclose()
        acked = data.get("acked") if isinstance(data, dict) else None
        ack_set = {str(a) for a in acked} if isinstance(acked, list) else {m["client_id"] for m in msgs}
        now = now_ms()
        sent = 0
        for m in msgs:
            if m["client_id"] in ack_set:
                self.store.execute(
                    "UPDATE sara_messages SET status='sent', updated_ms=? WHERE client_id=? AND status='queued'",
                    (now, m["client_id"]))
                sent += 1
                self.emit({"type": "sara_message",
                           "message": self._view(self.store.one(
                               "SELECT * FROM sara_messages WHERE client_id=?", (m["client_id"],)))})
        return sent

    async def poll_once(self) -> int:
        """GET new replies since the highest relay seq stored. Returns items ingested."""
        if not self._relay_base():
            return 0
        row = self.store.one("SELECT COALESCE(MAX(relay_seq),0) AS s FROM sara_messages")
        since = int(row["s"]) if row else 0
        client = await self._client()
        try:
            r = await client.get(f"{self._relay_base()}/replies?since={since}", headers=self._headers())
            r.raise_for_status()
            data = r.json()
        finally:
            if self.http is None:
                await client.aclose()
        items = data.get("replies") if isinstance(data, dict) else data
        if isinstance(data, dict) and data.get("typing"):
            self.ingest_reply({"type": "typing"})
        n = 0
        for item in items if isinstance(items, list) else []:
            try:
                if self.ingest_reply(item) is not None:
                    n += 1
            except ValueError as e:
                log.warning("sara reply skipped: %s", e)
        return n

    async def sync_once(self) -> dict[str, int]:
        sent = await self.flush_once()
        got = await self.poll_once()
        self.last_ok_ms = now_ms()
        self.last_error = ""
        return {"sent": sent, "received": got}

    async def _loop(self) -> None:
        backoff = 1.0
        while True:
            cfg = self.settings.sara
            delay = max(1, int(cfg.poll_seconds or 1))
            try:
                if cfg.relay_url:
                    await self.sync_once()
                    backoff = 1.0
                else:
                    delay = 5  # idle until Boss pastes the relay URL in Settings > Sara
            except Exception as e:  # noqa: BLE001 - relay down must never hurt trading
                self.last_error = "Sara relay did not answer — messages stay queued"
                log.warning("sara relay sync failed: %s", str(e)[:300])
                delay = backoff
                backoff = min(30.0, backoff * 2)
            # wake instantly on Send; otherwise poll (1s default = reply latency floor)
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=delay)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop())

    def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            self._task = None


def register(app: Any, engine: Any, A: list, settings_file: Any = None) -> None:
    from fastapi import Body, HTTPException

    from .config import save_settings

    svc: SaraBridgeService = engine.sara

    @app.post("/sara/send", dependencies=A)
    async def send(body: Any = Body(...)):
        if not isinstance(body, dict):
            raise HTTPException(400, "message must be a JSON object")
        try:
            msg = svc.enqueue(body.get("text", ""), body.get("context"),
                              body.get("attachments"), str(body.get("client_id") or ""))
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"ok": True, "message": msg, "status": svc.status()}

    @app.get("/sara/history", dependencies=A)
    async def history(limit: int = 200, since_id: int = 0):
        return {"messages": svc.history(limit, since_id)}

    @app.get("/sara/status", dependencies=A)
    async def status():
        return svc.status()

    @app.put("/settings/sara", dependencies=A)
    async def put_sara(cfg: SaraConfig):
        u = (cfg.relay_url or "").strip()
        host = u.split("://", 1)[1].split("/")[0] if "://" in u else ""
        if u and not (u.startswith(("http://", "https://")) and ("." in host or host.startswith("localhost"))):
            raise HTTPException(400, "relay URL must be a full http(s) address, e.g. https://example.com/sara-relay")
        if u.startswith("http://") and not host.startswith("localhost"):
            raise HTTPException(400, "Sara relay must be https (messages + token travel over it)")
        if cfg.token_ref != "sara:relay":
            raise HTTPException(400, "token_ref must be sara:relay")
        engine.settings.sara = cfg
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        svc._wake.set()
        return {"ok": True, **svc.status()}
