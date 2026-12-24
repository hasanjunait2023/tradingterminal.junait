"""Append-only audit trail for mutations (SEC-09) + secret-ref allowlist / confirm gates (SEC-06).

Every modify/close/cancel, settings change and secret write that goes through the HTTP routes
writes one hash-chained row here: time, actor (local PC vs remote device), action, account,
ticket and a small detail dict. Secret VALUES are never recorded - only the ref name. Detail
keys that look like a secret are stripped before writing, as a second guard.

The chain works like ai/audit.py: prev_hash links each row to the one before it and the head
is kept in kv, so editing, deleting or truncating rows breaks verify(). Tamper evidence for
one PC, not a signature.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
from typing import Any, Optional

from .db import Store, now_ms

log = logging.getLogger("tt_engine.audit_events")

HEAD_KEY = "audit_events.head"
GENESIS = "genesis"
FIELDS = ("time_ms", "actor", "action", "account_id", "ticket", "detail")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY,
    time_ms INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    ticket INTEGER,
    detail TEXT NOT NULL DEFAULT '{}',
    prev_hash TEXT NOT NULL,
    row_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_time ON audit_events(time_ms);
"""

_SECRET_KEY = re.compile(r"(secret|password|passwd|token|api_?key|private|credential(?!_ref)|value)", re.I)
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def actor_of(x_tt_remote: str = "") -> str:
    """Who made the call: the remote gateway stamps X-TT-Remote: 1 on everything it forwards."""
    return "remote" if x_tt_remote == "1" else "local"


def _clean(detail: Any) -> Any:
    if isinstance(detail, dict):
        return {k: _clean(v) for k, v in detail.items() if not _SECRET_KEY.search(str(k))}
    if isinstance(detail, (list, tuple)):
        return [_clean(v) for v in detail][:50]
    if isinstance(detail, str):
        return detail[:300]
    if isinstance(detail, (int, float, bool)) or detail is None:
        return detail
    return str(detail)[:300]


def ensure_table(store: Store) -> None:
    if getattr(store, "_tt_audit_events", False):
        return
    store.executescript(_SCHEMA)  # schema-only: Store remembers it for reopen()/restore
    store._tt_audit_events = True  # type: ignore[attr-defined]


def _row_hash(prev: str, row: dict[str, Any], rid: int) -> str:
    body = {"id": int(rid), **{k: row.get(k) for k in FIELDS}}
    canon = json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
    return hashlib.sha256((prev + "\n" + canon).encode("utf-8")).hexdigest()


def append(store: Store, actor: str, action: str, account_id: str = "", ticket: Optional[int] = None,
           detail: Optional[dict[str, Any]] = None) -> int:
    """Write one chained row and return its id. Raises on DB failure - callers that must not
    fail the underlying action (a close already sent to the broker) use record() instead."""
    ensure_table(store)
    row = {"time_ms": now_ms(), "actor": actor or "local", "action": action,
           "account_id": account_id or "", "ticket": int(ticket) if ticket is not None else None,
           "detail": json.dumps(_clean(detail or {}), sort_keys=True, default=str)[:2000]}
    with store._lock:  # noqa: SLF001 - same transaction discipline as ai/audit.py
        store._conn.execute("BEGIN")  # noqa: SLF001
        try:
            last = store.one("SELECT id, row_hash FROM audit_events ORDER BY id DESC LIMIT 1")
            prev = last["row_hash"] if last else GENESIS
            cur = store.execute(
                "INSERT INTO audit_events(time_ms,actor,action,account_id,ticket,detail,prev_hash,row_hash) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (row["time_ms"], row["actor"], row["action"], row["account_id"], row["ticket"],
                 row["detail"], prev, ""))
            rid = int(cur.lastrowid)
            h = _row_hash(prev, row, rid)
            store.execute("UPDATE audit_events SET row_hash=? WHERE id=?", (h, rid))
            store.execute("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                          (HEAD_KEY, json.dumps({"id": rid, "hash": h})))
            store._conn.execute("COMMIT")  # noqa: SLF001
        except BaseException:
            store._conn.execute("ROLLBACK")  # noqa: SLF001
            raise
    return rid


def record(store: Store, actor: str, action: str, account_id: str = "", ticket: Optional[int] = None,
           detail: Optional[dict[str, Any]] = None) -> None:
    """Best-effort append: an audit failure is logged loudly but never turns a completed
    broker/settings action into a misleading error for the caller."""
    try:
        append(store, actor, action, account_id, ticket, detail)
    except Exception:  # noqa: BLE001
        log.exception("audit_events: could not record %s (account=%s ticket=%s)", action, account_id, ticket)


def list_events(store: Store, limit: int = 100) -> list[dict[str, Any]]:
    ensure_table(store)
    return store.query("SELECT id,time_ms,actor,action,account_id,ticket,detail FROM audit_events "
                       "ORDER BY id DESC LIMIT ?", (max(1, min(int(limit), 1000)),))


def verify(store: Store) -> dict[str, Any]:
    """Recompute the chain. ok is False at the first row that does not match."""
    ensure_table(store)
    prev, n, last_id = GENESIS, 0, None
    for r in store.query("SELECT * FROM audit_events ORDER BY id"):
        if r["prev_hash"] != prev:
            return {"ok": False, "checked": n, "broken_at": r["id"],
                    "reason": "a row before this one was deleted, inserted or edited (the link does not match)"}
        if _row_hash(prev, r, r["id"]) != r["row_hash"]:
            return {"ok": False, "checked": n, "broken_at": r["id"],
                    "reason": "this row was edited after it was written"}
        prev, n, last_id = r["row_hash"], n + 1, r["id"]
    head = store.kv_get(HEAD_KEY, None)
    if n and not head:
        return {"ok": False, "checked": n, "broken_at": last_id,
                "reason": "the recorded head of the chain is missing (removed with the newest rows?)"}
    if head and (head.get("hash") != (prev if n else None) or head.get("id") != last_id):
        return {"ok": False, "checked": n, "broken_at": head.get("id"),
                "reason": "the newest rows were removed (the chain ends before the recorded head)"}
    return {"ok": True, "checked": n, "head_id": last_id}


# ----- SEC-06: which secret refs POST /secrets may write -----------------------------------------
# A ref is writable only if it belongs to something already configured: an account's own
# credential ref (platform must match the prefix), a configured AI provider's key_ref, or one
# of the two fixed singletons. remote:totp is only ever written by /remote/setup, so a stray
# or hostile renderer call can never overwrite the authenticator secret or plant a ref for an
# account/provider that does not exist. New accounts are saved first (PUT /settings/accounts),
# then their password - the Settings screen does it in that order.
_FIXED_REFS = frozenset({"telegram:bot", "rithmic:password", "signals:relay", "sara:relay"})


def secret_ref_problem(ref: str, settings: Any) -> Optional[str]:
    """None if POST /secrets may write `ref`, else the refusal reason."""
    if not ref or len(ref) > 128 or ref.count(":") != 1:
        return "secret ref is not allowed here"
    prefix, _, suffix = ref.partition(":")
    if ref in _FIXED_REFS:
        return None
    if prefix in ("mt5", "exness_api"):
        if not _ID_RE.match(suffix):
            return "secret ref is not allowed here"
        acc = next((a for a in settings.accounts if a.id == suffix), None)
        if acc is None:
            return f"no account {suffix}: save the account first, then its password"
        if acc.platform != prefix:
            return f"account {suffix} is not a {prefix} account"
        if acc.credential_ref and acc.credential_ref != ref:
            return f"account {suffix} uses a different credential ref"
        return None
    if prefix == "ai":
        if any(p.key_ref == ref for p in settings.ai.providers):
            return None
        return "no AI provider uses that key ref"
    return "secret ref is not allowed here (remote:totp is only set by remote setup)"


# ----- SEC-06: dangerous account flips need a typed confirm --------------------------------------
# Tokens the caller must type into the `confirm` field. Turning a guard ON, going back to demo
# or disallowing live trading never needs one - only the direction that removes protection.
def dangerous_account_changes(old: Any, new: Any) -> list[str]:
    """Confirm tokens required to save `new` over `old` (old=None for a brand-new account)."""
    need: list[str] = []
    if new.kind in ("live", "prop") and (old is None or old.kind != new.kind):
        need.append(new.kind.upper())  # LIVE or PROP
    old_guard = bool(old is not None and old.prop is not None and old.prop.live_guard)
    new_guard = bool(new.prop is not None and new.prop.live_guard)
    if old_guard and not new_guard:
        need.append("GUARD-OFF")
    elif old is None and new.prop is not None and not new.prop.live_guard:
        need.append("GUARD-OFF")
    if new.allow_live_trading and not (old is not None and old.allow_live_trading):
        need.append("LIVE")
    if new.api_environment == "live" and not (old is not None and old.api_environment == "live"):
        need.append("LIVE")
    return sorted(set(need))


def confirm_ok(confirm: str, need: list[str]) -> bool:
    typed = {t.strip().upper() for t in re.split(r"[\s,]+", confirm or "") if t.strip()}
    return all(t in typed for t in need)
