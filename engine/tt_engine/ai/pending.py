"""Persistent actions the model asked for without Junait's own words in this turn.

The capability rule: an action that persists or notifies (an alert, a memory, a note in the knowledge base)
runs at once only when the model quotes words Junait typed in his message of this turn (user_quote).
Otherwise it waits here as a card in the chat, and nothing is created until he clicks Confirm.
A text inside a tool result, news headline or knowledge document can therefore never create anything by
itself. Pending actions expire after a day. The card shows everything Confirm stores (display()), and a confirm
claims the action atomically (pending -> running -> done/failed), so it runs at most once.
"""
from __future__ import annotations

import json
import uuid
from typing import Any, Optional

from ..db import Store, now_ms
from .common import clip

KINDS = ("alert", "memory", "note")
TTL_MS = 24 * 3600 * 1000
SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_pending_actions (
    id TEXT PRIMARY KEY,
    created_ms INTEGER NOT NULL,
    session_id TEXT,
    account_id TEXT,
    kind TEXT NOT NULL,
    args TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_ms INTEGER,
    result TEXT
);
"""


class PendingActions:
    def __init__(self, store: Store):
        self.store = store
        store.executescript(SCHEMA)

    def add(self, kind: str, args: dict[str, Any], summary: str, session_id: str = "", account_id: str = "") -> dict[str, Any]:
        if kind not in KINDS:
            raise ValueError("bad pending action kind")
        pid = "pa-" + uuid.uuid4().hex[:12]
        self.store.execute("INSERT INTO ai_pending_actions(id,created_ms,session_id,account_id,kind,args,summary) "
                           "VALUES(?,?,?,?,?,?,?)", (pid, now_ms(), session_id, account_id, kind,
                                                     json.dumps(args, default=str), clip(summary, 400)))
        return self.get(pid)  # type: ignore[return-value]

    def get(self, pid: str) -> Optional[dict[str, Any]]:
        r = self.store.one("SELECT * FROM ai_pending_actions WHERE id=?", (pid,))
        if r is None:
            return None
        r["args"] = json.loads(r["args"] or "{}")
        r["result"] = json.loads(r["result"]) if r.get("result") else None
        if r["status"] == "pending" and now_ms() - r["created_ms"] > TTL_MS:
            r["status"] = "expired"
        return r

    def list(self, session_id: Optional[str] = None, status: str = "pending") -> list[dict[str, Any]]:
        q, p = "SELECT id FROM ai_pending_actions WHERE 1=1", []
        if session_id:
            q += " AND session_id=?"
            p.append(session_id)
        q += " ORDER BY created_ms DESC LIMIT 100"
        out = [self.get(r["id"]) for r in self.store.query(q, tuple(p))]
        return [x for x in out if x and (not status or x["status"] == status)]

    def decide(self, pid: str, status: str, result: Any = None) -> bool:
        """pending -> status (dismissed). False when it was no longer pending."""
        return self.store.execute(
            "UPDATE ai_pending_actions SET status=?, decided_ms=?, result=? WHERE id=? AND status='pending'",
            (status, now_ms(), json.dumps(result, default=str) if result is not None else None, pid)).rowcount == 1

    def claim(self, pid: str) -> bool:
        """Atomically moves a live pending action to 'running'. Only the caller that gets True may execute it, so two
        clicks (or two devices) can never run the same action twice. An expired action can't be claimed."""
        return self.store.execute(
            "UPDATE ai_pending_actions SET status='running', decided_ms=? WHERE id=? AND status='pending' AND created_ms>=?",
            (now_ms(), pid, now_ms() - TTL_MS)).rowcount == 1

    def finish(self, pid: str, status: str, result: Any = None) -> None:
        """running -> done or failed, with the result (or the error) for the record."""
        if status not in ("done", "failed"):
            raise ValueError("bad final status")
        self.store.execute("UPDATE ai_pending_actions SET status=?, decided_ms=?, result=? WHERE id=? AND status='running'",
                           (status, now_ms(), json.dumps(result, default=str) if result is not None else None, pid))

    def public(self, r: dict[str, Any]) -> dict[str, Any]:
        return {"id": r["id"], "kind": r["kind"], "summary": r["summary"], "status": r["status"], "created_ms": r["created_ms"],
                "args": r["args"], "display": display(r["kind"], r["args"])}


def display(kind: str, a: dict[str, Any]) -> dict[str, Any]:
    """Everything Confirm will store, in readable form, so the card hides nothing: the whole memory text, the note's
    title and whole body, and the alert's condition written out from the condition itself (never from a name or
    message the model chose)."""
    if kind == "memory":
        return {"kind": a.get("kind"), "text": str(a.get("text") or ""), "symbol": a.get("symbol") or None}
    if kind == "note":
        body = str(a.get("body") or "")
        return {"title": str(a.get("title") or ""), "kind": a.get("kind") or "research",
                "tags": [str(t) for t in (a.get("tags") or [])], "body": body, "chars": len(body)}
    if kind == "alert":
        from .. import conditions as cnd

        try:
            cond = cnd.describe(a.get("condition"))
        except Exception:  # noqa: BLE001 - shown as raw JSON when it can't be described
            cond = json.dumps(a.get("condition"), default=str)
        return {"symbol": a.get("symbol"), "timeframe": a.get("timeframe"), "condition": cond,
                "name": a.get("name") or "", "message": a.get("message") or "", "trigger": a.get("trigger") or "tick",
                "frequency": a.get("frequency") or "once", "delivery": list(a.get("delivery") or ["app"]),
                "expires_ms": a.get("expires_ms")}
    return {}


async def execute(engine: Any, r: dict[str, Any]) -> dict[str, Any]:
    """Runs a confirmed action. Validation errors raise ValueError."""
    from .services import services

    svc = services(engine.store)
    a = r["args"]
    if r["kind"] == "alert":
        from ..alerts import AlertRule

        # in-app delivery only, as the card shows; never a webhook or Telegram target from the model
        rule = AlertRule(**{**a, "delivery": ["app"], "webhook_url": "", "telegram_chat_id": ""})
        saved = engine.alerts.save(rule)
        return {"created": saved.id, "description": saved.text()}
    if r["kind"] == "memory":
        m = svc.memory.add(a["kind"], a["text"], symbol=a.get("symbol") or None, source="ai", session=r.get("session_id"))
        return {"remembered": m["id"]}
    if r["kind"] == "note":
        d = svc.kb.create(a["title"], a["body"], a.get("kind") or "research", list(a.get("tags") or [])[:10], source="ai")
        return {"saved": d["id"], "title": d["title"]}
    raise ValueError("bad pending action kind")
