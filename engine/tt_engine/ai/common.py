"""Small helpers shared by the AI knowledge base, skills, memory and evals.

Every table of the AI modules is created here with CREATE TABLE IF NOT EXISTS on first use, so
the main schema in db.py stays untouched. Text read back from the database is handed to the model
inside clearly marked data blocks (see data_block), never as instructions.
"""
from __future__ import annotations

import contextlib
import math
import re
import sqlite3
from typing import Any, Iterator

from ..db import Store

AI_SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_kb_docs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    body TEXT NOT NULL,
    source TEXT NOT NULL,
    builtin_key TEXT,
    builtin_version INTEGER,
    user_edited INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_kb_docs_builtin ON ai_kb_docs(builtin_key) WHERE builtin_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS ai_kb_chunks (
    id INTEGER PRIMARY KEY,
    doc_id TEXT NOT NULL REFERENCES ai_kb_docs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    text TEXT NOT NULL,
    vec BLOB,
    vec_model TEXT
);
CREATE INDEX IF NOT EXISTS ai_kb_chunks_doc ON ai_kb_chunks(doc_id);
CREATE TABLE IF NOT EXISTS ai_skill_versions (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    source TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    UNIQUE(name, version)
);
CREATE TABLE IF NOT EXISTS ai_memory (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('preference','fact','lesson','analysis')),
    text TEXT NOT NULL,
    symbol TEXT,
    source TEXT NOT NULL DEFAULT 'user',
    source_session TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    expires_ms INTEGER,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_analyses (
    id INTEGER PRIMARY KEY,
    created_ms INTEGER NOT NULL,
    session_id TEXT,
    account_id TEXT,
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    bias TEXT NOT NULL CHECK (bias IN ('bullish','bearish','neutral')),
    levels TEXT NOT NULL DEFAULT '[]',
    invalidation REAL,
    horizon_bars INTEGER NOT NULL,
    confidence REAL NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    ref_price REAL,
    ref_time_ms INTEGER,
    atr REAL,
    status TEXT NOT NULL DEFAULT 'open',
    checked_ms INTEGER,
    final_price REAL,
    move_atr REAL,
    direction_hit INTEGER,
    invalidated INTEGER,
    outcome TEXT,
    brier REAL
);
CREATE INDEX IF NOT EXISTS ai_analyses_sym ON ai_analyses(symbol, timeframe);
CREATE TABLE IF NOT EXISTS ai_eval_runs (
    id INTEGER PRIMARY KEY,
    time_ms INTEGER NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    mode TEXT NOT NULL,
    score REAL NOT NULL,
    passed INTEGER NOT NULL,
    total INTEGER NOT NULL,
    results TEXT NOT NULL
);
"""


def ensure_schema(store: Store) -> None:
    if getattr(store, "_tt_ai_schema", False):
        return
    store.executescript(AI_SCHEMA)
    store._tt_ai_schema = True  # type: ignore[attr-defined]


@contextlib.contextmanager
def tx(store: Store) -> Iterator[None]:
    """One SQLite transaction, holding the store's lock so no other thread interleaves."""
    with store._lock:  # noqa: SLF001 - the Store's own re-entrant lock
        store._conn.execute("BEGIN")  # noqa: SLF001
        try:
            yield
        except BaseException:
            store._conn.execute("ROLLBACK")  # noqa: SLF001
            raise
        store._conn.execute("COMMIT")  # noqa: SLF001


def fts5_available(store: Store) -> bool:
    try:
        store.execute("CREATE VIRTUAL TABLE IF NOT EXISTS temp._tt_fts_probe USING fts5(x)")
        store.execute("DROP TABLE IF EXISTS temp._tt_fts_probe")
        return True
    except sqlite3.OperationalError:
        return False


# Words: Latin letters/digits plus the Bengali block (its vowel signs are not "alnum" in Python).
_WORD = re.compile(r"[0-9A-Za-z_\u00C0-\u024F\u0980-\u09FF]+")
STOP = {"the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "what", "my", "me", "i", "it",
        "with", "at", "by", "be", "this", "that", "how", "do", "does", "কী", "কি", "আমার", "এর", "আর", "ও", "এবং", "কত"}


def tokens(text: str) -> list[str]:
    return [t.lower() for t in _WORD.findall(text or "") if t.lower() not in STOP]


MARK_OPEN = "<<<DATA"
MARK_CLOSE = "<<<END DATA>>>"


def neutralize(text: str) -> str:
    """Stored text can't fake the end of a data block or a tool call block."""
    return (text or "").replace("<<<", "‹‹‹").replace(">>>", "›››").replace("```tool", "``` tool")


def data_block(label: str, text: str) -> str:
    return f"{MARK_OPEN} {neutralize(label)[:120]}>>>\n{neutralize(text)}\n{MARK_CLOSE}"


def clip(text: str, n: int) -> str:
    text = text or ""
    return text if len(text) <= n else text[: max(0, n - 1)].rstrip() + "…"


def finite(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


# timeframe string -> minutes; accepts engine style (15, 60, 240, D, W) and trader style (M15, H4, D1)
_TF = {"D": 1440, "1D": 1440, "D1": 1440, "W": 10080, "1W": 10080, "W1": 10080, "M": 43200, "1M": 43200, "MN": 43200}


def tf_minutes(tf: str) -> int | None:
    s = str(tf or "").strip().upper()
    if s in _TF:
        return _TF[s]
    if s.isdigit():
        return int(s) if 0 < int(s) <= 43200 else None
    m = re.fullmatch(r"([MH])(\d{1,3})", s)
    if m:
        n = int(m.group(2))
        return n if m.group(1) == "M" else n * 60
    return None


def engine_tf(tf: str) -> str:
    """Trader style timeframe to the engine's (M15 -> 15, H4 -> 240, D1 -> D)."""
    m = tf_minutes(tf)
    if m is None:
        return str(tf)
    return {1440: "D", 10080: "W", 43200: "M"}.get(m, str(m))
