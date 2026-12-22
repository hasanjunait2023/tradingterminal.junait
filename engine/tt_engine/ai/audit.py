"""The AI audit log (ai_calls) as a hash chain, so it cannot be edited or thinned out silently.

Every row the assistant writes (model calls, tool calls, grounding checks, errors) gets
  prev_hash = row_hash of the row before it (or "genesis" for the first chained row)
  row_hash  = SHA-256 of prev_hash plus the row's own fields, as canonical JSON.
verify() walks the chain: an edited field, a deleted or inserted row, or a reordered row breaks it at that id.
The newest hash is also kept in kv (ai.audit_head) so dropping rows from the end shows up too.
Rows written before the chain existed (row_hash NULL) are counted as legacy and left alone.

This is tamper evidence for one PC, not a signature: someone who can rewrite the whole database file can also
rewrite the chain. It catches accidental edits, partial restores and a quiet "clean-up" of an awkward row.

The same table carries two cost columns for prompt caching: cache_read and cache_write (tokens, already
included in tokens_in), so the budget prices cached tokens at the provider's discounted rate.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
from typing import Any, Optional

from ..db import Store, now_ms
from .common import tx

HEAD_KEY = "ai.audit_head"
GENESIS = "genesis"
FIELDS = ("session_id", "time_ms", "provider", "model", "kind", "name", "args", "result", "tokens_in", "tokens_out",
          "cache_read", "cache_write")
_COLUMNS = (("prev_hash", "TEXT"), ("row_hash", "TEXT"), ("cache_read", "INTEGER NOT NULL DEFAULT 0"),
            ("cache_write", "INTEGER NOT NULL DEFAULT 0"))


def ensure_columns(store: Store, force: bool = False) -> None:
    if getattr(store, "_tt_audit_cols", False) and not force:
        return
    have = {r["name"] for r in store.query("PRAGMA table_info(ai_calls)")}
    for name, typ in _COLUMNS:
        if name not in have:
            try:
                store.execute(f"ALTER TABLE ai_calls ADD COLUMN {name} {typ}")
            except sqlite3.OperationalError:
                pass  # another connection added it first
    store._tt_audit_cols = True  # type: ignore[attr-defined]


def row_hash(prev: str, row: dict[str, Any], rid: int) -> str:
    body = {"id": int(rid), **{k: row.get(k) for k in FIELDS}}
    for k in ("tokens_in", "tokens_out", "cache_read", "cache_write"):
        body[k] = int(body.get(k) or 0)
    canon = json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
    return hashlib.sha256((prev + "\n" + canon).encode("utf-8")).hexdigest()


def append(store: Store, session_id: str, provider: str, model: str, kind: str, name: str = "", args: Any = None,
           result: Any = None, tokens_in: int = 0, tokens_out: int = 0, cache_read: int = 0, cache_write: int = 0,
           time_ms: Optional[int] = None) -> int:
    """Writes one chained row and returns its id."""
    row = {"session_id": session_id, "time_ms": int(time_ms or now_ms()), "provider": provider, "model": model,
           "kind": kind, "name": name,
           "args": json.dumps(args, default=str)[:4000] if args is not None else None,
           "result": json.dumps(result, default=str)[:4000] if result is not None else None,
           "tokens_in": int(tokens_in or 0), "tokens_out": int(tokens_out or 0),
           "cache_read": int(cache_read or 0), "cache_write": int(cache_write or 0)}
    for attempt in range(2):
        ensure_columns(store, force=attempt > 0)
        try:
            with tx(store):
                last = store.one("SELECT id, row_hash FROM ai_calls WHERE row_hash IS NOT NULL ORDER BY id DESC LIMIT 1")
                prev = last["row_hash"] if last else GENESIS
                cur = store.execute(
                    "INSERT INTO ai_calls(session_id,time_ms,provider,model,kind,name,args,result,tokens_in,tokens_out,"
                    "cache_read,cache_write,prev_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    tuple(row[k] for k in FIELDS) + (prev,))
                rid = int(cur.lastrowid)
                h = row_hash(prev, row, rid)
                store.execute("UPDATE ai_calls SET row_hash=? WHERE id=?", (h, rid))
                store.execute("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                              (HEAD_KEY, json.dumps({"id": rid, "hash": h})))
            return rid
        except sqlite3.OperationalError as e:
            if attempt or "column" not in str(e).lower():
                raise
    raise RuntimeError("unreachable")


def verify(store: Store) -> dict[str, Any]:
    """Recomputes the chain. ok is False at the first row that does not match; its id is reported."""
    ensure_columns(store)
    legacy = store.one("SELECT COUNT(*) AS n FROM ai_calls WHERE row_hash IS NULL")["n"]  # type: ignore[index]
    first = store.one("SELECT MIN(id) AS id FROM ai_calls WHERE row_hash IS NOT NULL")
    first_id = first["id"] if first else None
    if first_id is not None:
        # legacy rows can only come before the chain: a row without a hash after it was added (or had its hash
        # wiped) by hand, and get_row would show it as a genuine audit row
        late = store.one("SELECT MIN(id) AS id FROM ai_calls WHERE row_hash IS NULL AND id > ?", (first_id,))
        if late and late["id"] is not None:
            return {"ok": False, "checked": 0, "legacy": legacy, "broken_at": late["id"],
                    "reason": "a row without a hash sits inside the chain (added or wiped after the chain began)"}
    prev = GENESIS
    n = 0
    last_id = None
    for r in store.query("SELECT * FROM ai_calls WHERE row_hash IS NOT NULL ORDER BY id"):
        if r["prev_hash"] != prev:
            return {"ok": False, "checked": n, "legacy": legacy, "broken_at": r["id"],
                    "reason": "a row before this one was deleted, inserted or edited (the link does not match)"}
        if row_hash(prev, r, r["id"]) != r["row_hash"]:
            return {"ok": False, "checked": n, "legacy": legacy, "broken_at": r["id"],
                    "reason": "this row was edited after it was written"}
        prev, n, last_id = r["row_hash"], n + 1, r["id"]
    head = store.kv_get(HEAD_KEY, None)
    if n and not head:  # every append writes the head in the same transaction: chained rows without one = removed
        return {"ok": False, "checked": n, "legacy": legacy, "broken_at": last_id,
                "reason": "the recorded head of the chain is missing (removed together with the newest rows?)"}
    if head and (head.get("hash") != (prev if n else None) or head.get("id") != last_id):
        return {"ok": False, "checked": n, "legacy": legacy, "broken_at": head.get("id"),
                "reason": "the newest rows were removed (the chain ends before the recorded head)"}
    return {"ok": True, "checked": n, "legacy": legacy, "head": prev if n else None, "head_id": last_id}


def get_row(store: Store, rid: int) -> Optional[dict[str, Any]]:
    ensure_columns(store)
    r = store.one("SELECT id, session_id, time_ms, provider, model, kind, name, args, result, row_hash FROM ai_calls "
                  "WHERE id=?", (int(rid),))
    if r is None:
        return None
    for k in ("args", "result"):
        try:
            r[k] = json.loads(r[k]) if r[k] else None
        except (TypeError, ValueError):
            pass  # cut at 4,000 characters: shown as text
    return r
