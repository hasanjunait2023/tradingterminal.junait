"""SQLite store: orders, broker deals, derived trades, journal notes, risk state and AI audit.

Broker deals are the source of truth; trades are rebuilt from them and can always be
recomputed. Passwords and API keys are never stored here (see secrets.py).
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable, Optional

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    client_order_id TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    broker_symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy','sell')),
    type TEXT NOT NULL,
    volume REAL NOT NULL CHECK (volume > 0),
    price REAL, sl REAL, tp REAL,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    proposal_id TEXT,
    group_id TEXT,
    risk_money REAL, risk_pct REAL,
    broker_ticket INTEGER, position_ticket INTEGER,
    retcode INTEGER, message TEXT,
    fill_price REAL,
    filled_volume REAL,  -- volume the broker actually filled (NULL on rows from before this column)
    partial INTEGER NOT NULL DEFAULT 0,  -- 1 when filled_volume < volume (a partial fill)
    t_ui INTEGER, t_engine INTEGER, t_broker_ack INTEGER,
    journal_setup TEXT, journal_note TEXT,
    t_preview INTEGER, t_risk INTEGER, t_send INTEGER, t_refresh INTEGER,
    created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_account_pos ON orders(account_id, position_ticket);
CREATE TABLE IF NOT EXISTS deals (
    account_id TEXT NOT NULL,
    deal_id INTEGER NOT NULL,
    position_id INTEGER NOT NULL,
    order_ticket INTEGER,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    entry TEXT NOT NULL,
    volume REAL NOT NULL,
    price REAL NOT NULL,
    time_ms INTEGER NOT NULL,
    commission REAL NOT NULL DEFAULT 0,
    swap REAL NOT NULL DEFAULT 0,
    profit REAL NOT NULL DEFAULT 0,
    comment TEXT,
    PRIMARY KEY (account_id, deal_id)
);
CREATE INDEX IF NOT EXISTS deals_pos ON deals(account_id, position_id);
CREATE TABLE IF NOT EXISTS trades (
    account_id TEXT NOT NULL,
    position_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','closed')),
    open_ms INTEGER, close_ms INTEGER,
    avg_entry REAL, avg_exit REAL,
    volume REAL,
    gross REAL, costs REAL, net REAL,
    initial_risk REAL, r_multiple REAL,
    mae REAL, mfe REAL,
    duration_ms INTEGER,
    PRIMARY KEY (account_id, position_id)
);
CREATE INDEX IF NOT EXISTS trades_close ON trades(close_ms);
CREATE TABLE IF NOT EXISTS journal_entries (
    account_id TEXT NOT NULL,
    position_id INTEGER NOT NULL,
    setup TEXT, strategy TEXT, tags TEXT, emotion TEXT,
    rating INTEGER CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
    mistakes TEXT, notes TEXT, plan_followed INTEGER,
    screenshots TEXT,
    updated_ms INTEGER,
    PRIMARY KEY (account_id, position_id)
);
CREATE TABLE IF NOT EXISTS risk_state (
    account_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS risk_events (
    id INTEGER PRIMARY KEY,
    account_id TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    rule TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT
);
CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    created_ms INTEGER NOT NULL,
    account_id TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('shown','accepted','rejected','expired','failed')),
    decided_ms INTEGER,
    client_order_id TEXT
);
CREATE TABLE IF NOT EXISTS ai_calls (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    provider TEXT, model TEXT,
    kind TEXT NOT NULL,
    name TEXT,
    args TEXT, result TEXT,
    tokens_in INTEGER, tokens_out INTEGER
);
CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


MIGRATIONS = (
    "ALTER TABLE journal_entries ADD COLUMN checklist TEXT",  # playbook rules ticked for the trade (JSON)
    "ALTER TABLE orders ADD COLUMN filled_volume REAL",  # SEC-04: actual filled volume (NULL = unknown, old rows)
    "ALTER TABLE orders ADD COLUMN partial INTEGER NOT NULL DEFAULT 0",  # SEC-04: partial-fill flag
    "ALTER TABLE orders ADD COLUMN journal_setup TEXT",  # setup captured in the ticket at entry
    "ALTER TABLE orders ADD COLUMN journal_note TEXT",  # one-line plan captured at entry
    # click-to-ack latency stamps (tt_engine/latency.py); t_ui/t_engine/t_broker_ack already existed
    "ALTER TABLE orders ADD COLUMN t_preview INTEGER",
    "ALTER TABLE orders ADD COLUMN t_risk INTEGER",
    "ALTER TABLE orders ADD COLUMN t_send INTEGER",
    "ALTER TABLE orders ADD COLUMN t_refresh INTEGER",
)


_WRITES = re.compile(r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE)\b", re.I)


def now_ms() -> int:
    return int(time.time() * 1000)


class Store:
    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._scripts: list[str] = []  # schema other modules added through executescript (replayed by reopen)
        self._open()

    def _open(self) -> None:
        self._conn = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.executescript(SCHEMA)
            for sql in MIGRATIONS:  # additive columns for databases made by an older version
                try:
                    self._conn.execute(sql)
                except sqlite3.OperationalError:
                    pass  # already there

    def close(self) -> None:
        self._conn.close()

    # ----- restore helper (backup.py) -------------------------------------------------------------
    def reopen(self, swap: Optional[Any] = None) -> None:
        """Close the connection, run `swap()` (e.g. replace the file) while every other call waits on
        the lock, then open again and re-run all schema scripts (each is CREATE ... IF NOT EXISTS)."""
        with self._lock:
            self._conn.close()
            try:
                if swap is not None:
                    swap()
            finally:
                self._open()
                for sql in self._scripts:
                    self._conn.executescript(sql)

    def execute(self, sql: str, params: Any = ()) -> sqlite3.Cursor:
        with self._lock:
            return self._conn.execute(sql, params if isinstance(params, dict) else tuple(params))

    def executescript(self, sql: str) -> None:
        with self._lock:
            self._conn.executescript(sql)
            # remember schema-only scripts so reopen() can re-create tables a restored file lacks
            if sql not in self._scripts and not _WRITES.search(sql):
                self._scripts.append(sql)

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, tuple(params)).fetchall()]

    def one(self, sql: str, params: Iterable[Any] = ()) -> Optional[dict[str, Any]]:
        rows = self.query(sql, params)
        return rows[0] if rows else None

    # ----- kv ---------------------------------------------------------------
    def kv_get(self, key: str, default: Any = None) -> Any:
        row = self.one("SELECT value FROM kv WHERE key=?", (key,))
        return json.loads(row["value"]) if row else default

    def kv_set(self, key: str, value: Any) -> None:
        self.execute("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     (key, json.dumps(value)))
