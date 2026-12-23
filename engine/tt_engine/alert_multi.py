"""Watchlist alerts: one condition checked on every symbol of a watchlist (or a typed symbol list).

Each symbol is armed and fires on its own, with the rule's usual frequency:
- once: each symbol fires at most once (kept across restarts in alert_symbol_done); the rule switches itself off when
  every symbol has fired. Resume (or an edit) re-arms every symbol.
- once_per_bar / every_time: per symbol, exactly as for a one-symbol alert.

Performance. A pass checks about WATCH_BUDGET watchlist symbols in all (each watchlist alert gets at least
MIN_SHARE, and never more than MAX_PER_PASS in all however many watchlist alerts there are: past that the alerts
themselves take turns), rotating through each list, so a 28-pair list is fully checked every few passes (a few seconds) and a pass
never fans out to hundreds of bar requests. Watchlist symbols also fetch fewer bars (only the condition's warm-up,
mtf.base_limit) than one-symbol alerts. Wick-safe level rules stay wick-safe when staggered: they read the price path
since that symbol's previous check (ticks, M1 and own bars), however long ago that was (up to wick.MAX_GAP_MS).
"""
from __future__ import annotations

import re
from typing import Any, Iterable, Optional

from .db import Store

MAX_SYMBOLS = 60
WATCH_BUDGET = 16
MIN_SHARE = 2
MAX_PER_PASS = 64  # hard ceiling on (rule, symbol) checks per pass, whatever the number of watchlist alerts
_SYM = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._#+\-!/]{0,39}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS alert_symbol_done (
  alert_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  time_ms INTEGER NOT NULL,
  PRIMARY KEY (alert_id, symbol)
);
"""


def clean_symbols(v: Iterable[Any]) -> list[str]:
    out: list[str] = []
    for s in v or []:
        if not isinstance(s, str):
            raise ValueError("symbols must be text")
        s = s.strip()
        if not s:
            continue
        if not _SYM.match(s):
            raise ValueError(f"bad symbol {s[:40]!r}")
        if s not in out:
            out.append(s)
    if len(out) > MAX_SYMBOLS:
        raise ValueError(f"at most {MAX_SYMBOLS} symbols in one watchlist alert")
    return out


def state_key(alert_id: str, symbol: Optional[str], watchlist: bool) -> str:
    return f"{alert_id}|{symbol}" if watchlist else alert_id


class WatchState:
    def __init__(self, store: Store) -> None:
        self.store = store
        store.executescript(SCHEMA)
        self._cursor: dict[str, int] = {}
        self._rule_cursor = 0

    def done(self, alert_id: str) -> set[str]:
        return {r["symbol"] for r in self.store.query("SELECT symbol FROM alert_symbol_done WHERE alert_id=?", (alert_id,))}

    def mark(self, alert_id: str, symbol: str, now: int) -> None:
        self.store.execute("INSERT OR REPLACE INTO alert_symbol_done(alert_id, symbol, time_ms) VALUES (?,?,?)",
                           (alert_id, symbol, now))

    def clear(self, alert_id: str) -> None:
        self.store.execute("DELETE FROM alert_symbol_done WHERE alert_id=?", (alert_id,))
        self._cursor.pop(alert_id, None)

    def pick(self, rules: list[Any]) -> list[tuple[Any, str]]:
        """The (rule, symbol) pairs to check in this pass, rotating through each watchlist."""
        if not rules:
            return []
        rules = sorted(rules, key=lambda x: x.id)  # a stable order, so the alerts can take turns past MAX_PER_PASS
        share = max(MIN_SHARE, WATCH_BUDGET // len(rules))
        first = self._rule_cursor % len(rules)
        out: list[tuple[Any, str]] = []
        visited = 0
        for j in range(len(rules)):
            if len(out) >= MAX_PER_PASS:
                break
            r = rules[(first + j) % len(rules)]
            visited += 1
            todo = list(r.symbols)
            if r.frequency == "once":
                done = self.done(r.id)
                todo = [s for s in todo if s not in done]
            if not todo:
                continue
            start = self._cursor.get(r.id, 0) % len(todo)
            n = min(share, len(todo), MAX_PER_PASS - len(out))
            out += [(r, todo[(start + i) % len(todo)]) for i in range(n)]
            self._cursor[r.id] = start + n
        self._rule_cursor = first + visited
        return out
