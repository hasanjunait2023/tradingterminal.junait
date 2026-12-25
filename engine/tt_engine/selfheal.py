"""Advanced self-healing (Boss 2026-12-24 9:24 PM BD): any error is caught,
classified, deduplicated, auto-recovered by playbook, and ledgered — Boss
should not notice it happened, and it must never repeat silently.

Money chapter first: broker/worker failures outrank everything; recovery is
automatic (supervisor restart with bounded backoff, last-good data, circuit
breaker against retry storms); the only surface is the warnings centre
(one deduped entry per incident, resolved on recovery). Nothing here places,
modifies or closes an order, and no playbook weakens a risk check.

Incident ledger: one row per fingerprint (source+category+account+normalised
message). Repeats increment count; a recurrence after resolution increments
episodes and is flagged `regression` so the team sees "this came back" —
the never-repetitive guard. Recovery time is recorded per episode.
"""
from __future__ import annotations

import hashlib
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Callable, Optional, TypedDict, cast

from .db import Store, now_ms

log = logging.getLogger("tt.selfheal")


class IncidentEvent(TypedDict, total=False):
    """Warnings-centre event emitted per incident episode / resolution."""
    type: str
    fingerprint: str
    source: str
    category: str
    severity: str
    account_id: str
    message: str
    playbook: str
    regression: bool
    status: str
    time: int


class RecordResult(TypedDict):
    fingerprint: str
    category: str
    severity: str
    playbook: str
    regression: bool
    new_episode: bool


class IncidentRow(TypedDict):
    """One incidents-table row (see SCHEMA below)."""
    fingerprint: str
    source: str
    category: str
    severity: str
    account_id: str
    message: str
    playbook: str
    status: str
    first_ms: int
    last_ms: int
    resolved_ms: Optional[int]
    count: int
    episodes: int
    regression: int
    last_recovery_ms: Optional[int]


class SelfHealStatus(TypedDict):
    open: int
    regressions: int
    breakers_open: list[str]
    heartbeats: dict[str, float]

# --- error taxonomy -----------------------------------------------------------
# category -> (severity, playbook). Playbook = the automatic recovery the
# engine runs; it is recorded on the incident so the team can audit it.
TAXONOMY: dict[str, tuple[str, str]] = {
    "worker_dead": ("high", "supervisor restarts the account worker (bounded backoff); last-good symbols/bars served meanwhile"),
    "broker_disconnect": ("high", "supervisor reconnects; broker-side SL/TP still hold; trade manager resumes on reconnect"),
    "broker_timeout": ("warn", "call abandoned, last-good data served, watchdog retries; repeated timeouts trip the circuit breaker"),
    "queue_full": ("warn", "bulk work shed first (watchlist ticks), chart/trade lanes keep priority; breaker pauses bulk retries"),
    "bars_stale": ("warn", "last-good bars stay painted; watchdog reseeds and re-watches the symbol"),
    "loop_crash": ("high", "watchdog restarts the crashed engine loop; other loops keep running"),
    "auth": ("high", "no retry storm: breaker opens, Boss action needed in Settings (secrets are his hands only)"),
    "data_malformed": ("warn", "payload rejected, last-good state kept, source re-polled"),
    "unknown": ("warn", "logged + ledgered, generic retry with backoff; team reviews the ledger"),
}

_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("worker_dead", re.compile(r"worker is not running|worker.*(dead|died|exited|not alive)|account worker", re.I)),
    ("auth", re.compile(r"invalid (login|password|account)|authorization failed|auth.*fail|credential", re.I)),
    ("queue_full", re.compile(r"queue (is )?full|queuefull", re.I)),
    ("broker_timeout", re.compile(r"timed? ?out|timeout|no answer|not responding", re.I)),
    ("broker_disconnect", re.compile(r"disconnected|connection (lost|down|closed)|not connected|no connection", re.I)),
    ("bars_stale", re.compile(r"bars?.*(stale|timed|refresh|seed)|stale.*bars?", re.I)),
    ("loop_crash", re.compile(r"loop (crashed|failed|died)|task.*exception", re.I)),
    ("data_malformed", re.compile(r"malformed|unreadable|invalid payload|validation", re.I)),
]


def classify(message: str) -> str:
    for cat, pat in _PATTERNS:
        if pat.search(message or ""):
            return cat
    return "unknown"


def _normalise(message: str) -> str:
    """Strip volatile numbers/ids so the same failure fingerprints once."""
    s = re.sub(r"\d+(\.\d+)?", "#", (message or "").lower())
    s = re.sub(r"\s+", " ", s).strip()
    return s[:200]


def fingerprint(source: str, category: str, account_id: str, message: str) -> str:
    raw = f"{source}|{category}|{account_id}|{_normalise(message)}"
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


# --- circuit breaker ----------------------------------------------------------
@dataclass
class CircuitBreaker:
    """Stops retry storms against a dead dependency. Closed -> open after
    `threshold` failures; open for a doubling cooldown (cap 60 s); then one
    half-open probe decides. Trade sends never consult this breaker — the
    risk engine + broker remain the authority there; it guards refresh /
    bulk / poll paths only."""
    threshold: int = 3
    base_cooldown_s: float = 5.0
    max_cooldown_s: float = 60.0
    failures: int = 0
    opened_at: float = 0.0  # monotonic, 0 = closed
    cooldown_s: float = 5.0
    probing: bool = False

    def allow(self, now: Optional[float] = None) -> bool:
        now = time.monotonic() if now is None else now
        if not self.opened_at:
            return True
        if now - self.opened_at < self.cooldown_s:
            return False
        if self.probing:
            return False  # one probe at a time
        self.probing = True
        return True

    def success(self) -> None:
        self.failures = 0
        self.opened_at = 0.0
        self.cooldown_s = self.base_cooldown_s
        self.probing = False

    def failure(self, now: Optional[float] = None) -> bool:
        """Record a failure; True when the breaker is (now) open."""
        now = time.monotonic() if now is None else now
        self.probing = False
        self.failures += 1
        if self.opened_at or self.failures >= self.threshold:
            if self.opened_at:  # probe failed: back off harder
                self.cooldown_s = min(self.max_cooldown_s, self.cooldown_s * 2)
            self.opened_at = now
            return True
        return False

    @property
    def is_open(self) -> bool:
        return bool(self.opened_at) and time.monotonic() - self.opened_at < self.cooldown_s


SCHEMA = """
CREATE TABLE IF NOT EXISTS incidents (
    fingerprint TEXT PRIMARY KEY,
    source TEXT NOT NULL, category TEXT NOT NULL, severity TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '', message TEXT NOT NULL,
    playbook TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, resolved_ms INTEGER,
    count INTEGER NOT NULL DEFAULT 1, episodes INTEGER NOT NULL DEFAULT 1,
    regression INTEGER NOT NULL DEFAULT 0, last_recovery_ms INTEGER
);
CREATE INDEX IF NOT EXISTS incidents_status_last ON incidents(status, last_ms);
"""


@dataclass
class SelfHealer:
    store: Store
    emit: Callable[[IncidentEvent], None] = lambda e: None
    breakers: dict[str, CircuitBreaker] = field(default_factory=dict)
    heartbeats: dict[str, float] = field(default_factory=dict)  # loop name -> monotonic
    _open: set[str] = field(default_factory=set)

    def __post_init__(self) -> None:
        try:
            self.store.executescript(SCHEMA)
            self._open = {r["fingerprint"] for r in
                          self.store.query("SELECT fingerprint FROM incidents WHERE status='open'")}
        except Exception as e:  # noqa: BLE001 - healing must never break the engine
            log.warning("incident ledger unavailable: %s", e)

    # --- incidents ------------------------------------------------------------
    def record(self, source: str, message: str, account_id: str = "",
               category: Optional[str] = None) -> RecordResult:
        """Ledger one error (deduped). Emits ONE warnings-centre event per
        episode — repeats only bump the count, never re-light the badge."""
        cat = category or classify(message)
        severity, playbook = TAXONOMY.get(cat, TAXONOMY["unknown"])
        fp = fingerprint(source, cat, account_id, message)
        now = now_ms()
        first_of_episode = fp not in self._open
        regression = False
        try:
            row = self.store.one("SELECT status, episodes FROM incidents WHERE fingerprint=?", (fp,))
            if row is None:
                self.store.execute(
                    "INSERT INTO incidents(fingerprint,source,category,severity,account_id,message,playbook,"
                    "status,first_ms,last_ms) VALUES(?,?,?,?,?,?,?,'open',?,?)",
                    (fp, source, cat, severity, account_id, str(message)[:500], playbook, now, now))
            elif row["status"] == "resolved":
                regression = True  # it came back: flag it, never silent
                self.store.execute(
                    "UPDATE incidents SET status='open', last_ms=?, count=count+1, episodes=episodes+1,"
                    " regression=1, message=? WHERE fingerprint=?", (now, str(message)[:500], fp))
            else:
                self.store.execute(
                    "UPDATE incidents SET last_ms=?, count=count+1, message=? WHERE fingerprint=?",
                    (now, str(message)[:500], fp))
        except Exception as e:  # noqa: BLE001
            log.warning("incident ledger write failed: %s", e)
        self._open.add(fp)
        if first_of_episode:
            log.warning("incident %s [%s/%s] %s — playbook: %s", fp, source, cat, message, playbook)
            self.emit({"type": "incident", "fingerprint": fp, "source": source, "category": cat,
                       "severity": severity, "account_id": account_id, "message": str(message)[:300],
                       "playbook": playbook, "regression": regression, "status": "open", "time": now})
        return {"fingerprint": fp, "category": cat, "severity": severity,
                "playbook": playbook, "regression": regression, "new_episode": first_of_episode}

    def resolve(self, source: str, category: str, account_id: str = "",
                message: str = "", fingerprint: str = "") -> int:
        """Close open incidents for a recovered source/category; returns how
        many closed. Emits a resolved event so the warnings centre clears."""
        now = now_ms()
        closed = 0
        try:
            if fingerprint:
                rows = self.store.query(
                    "SELECT fingerprint, first_ms, last_ms FROM incidents WHERE status='open' AND fingerprint=?",
                    (fingerprint,))
            else:
                rows = self.store.query(
                    "SELECT fingerprint, first_ms, last_ms FROM incidents WHERE status='open' AND source=?"
                    " AND category=? AND account_id=?", (source, category, account_id))
            for r in rows:
                self.store.execute(
                    "UPDATE incidents SET status='resolved', resolved_ms=?, last_recovery_ms=? WHERE fingerprint=?",
                    (now, max(0, now - int(r["first_ms"])), r["fingerprint"]))
                self._open.discard(r["fingerprint"])
                closed += 1
                self.emit({"type": "incident", "fingerprint": r["fingerprint"], "source": source,
                           "category": category, "account_id": account_id, "status": "resolved",
                           "message": message or "recovered", "time": now})
        except Exception as e:  # noqa: BLE001
            log.warning("incident resolve failed: %s", e)
        return closed

    def resolve_account(self, account_id: str) -> int:
        """Broker back: close every open broker/worker incident for the account."""
        n = 0
        for cat in ("worker_dead", "broker_disconnect", "broker_timeout", "queue_full"):
            n += self.resolve("broker", cat, account_id, "broker connection is back")
        return n

    def incidents(self, limit: int = 100) -> list[IncidentRow]:
        try:
            return [cast("IncidentRow", dict(r)) for r in self.store.query(
                "SELECT * FROM incidents ORDER BY (status='open') DESC, last_ms DESC LIMIT ?", (limit,))]
        except Exception:  # noqa: BLE001
            return []

    def status(self) -> SelfHealStatus:
        rows = self.incidents(200)
        return {"open": sum(1 for r in rows if r["status"] == "open"),
                "regressions": sum(1 for r in rows if r["regression"]),
                "breakers_open": [k for k, b in self.breakers.items() if b.is_open],
                "heartbeats": {k: round(time.monotonic() - v, 1) for k, v in self.heartbeats.items()}}

    # --- breakers + heartbeats --------------------------------------------------
    def breaker(self, key: str) -> CircuitBreaker:
        return self.breakers.setdefault(key, CircuitBreaker())

    def beat(self, loop: str) -> None:
        self.heartbeats[loop] = time.monotonic()

    def stale_loops(self, max_age_s: dict[str, float]) -> list[str]:
        now = time.monotonic()
        return [name for name, age in max_age_s.items()
                if name in self.heartbeats and now - self.heartbeats[name] > age]
