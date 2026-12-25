"""Heatmap depth-history preload: prime a freshly opened crypto stream's heatmap
from the newest recorded session for the same venue+symbol, so the chart does not
start blank and fill column by column.

Honesty rules:
- Only a real recorded venue book is primed (crypto venues whose book is the real
  book). Sim/replay/Rithmic-proxy books are never primed here: a proxy must keep
  its proxy labelling end to end, and replay already primes itself on seek.
- Primed columns are the recorded book sampled exactly as live sampling would
  (same HeatmapHistory grid/step), but they are labelled `recorded` in the state
  (`heat_preload`) so the UI can distinguish preloaded from live-sampled columns.
- Freshness: only the window ending where live columns begin is primed, and only
  when the recording actually overlaps that window. An old session never paints
  stale depth as if it were recent; any gap stays a visible gap on the time axis.
- Bounded: at most PRIME_WINDOW_MS of history, at most the heat deque's cap of
  columns in total (oldest primed columns drop first), and a hard cap on book
  records read. Nothing here places orders or touches risk/alerts.
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Any, Optional

from .core import Book, HeatmapHistory
from .recorder import SNAP, SessionReader, list_sessions, session_path

log = logging.getLogger(__name__)

# Real venue books only. Rithmic (futures proxy for FX/gold) is deliberately absent.
CRYPTO_SOURCES = frozenset({
    "binance-futures", "binance-spot", "bybit-linear", "bybit-spot", "okx-swap", "okx-spot",
})
PRIME_WINDOW_MS = 10 * 60_000   # same horizon replay primes on seek (HEAT_PRIME_MS)
PRIME_MAX_RECORDS = 20_000      # book records read per prime (10 min at 500 ms is ~1.2k)


def prime_cols(root: Path, source: str, symbol: str, step: float, rows: int,
               every_ms: int, before_ms: int, max_cols: int,
               window_ms: int = PRIME_WINDOW_MS) -> tuple[list[tuple], Optional[dict[str, Any]]]:
    """Recorded heat columns in [before_ms-window, before_ms) for source+symbol.

    Synchronous (sqlite + sampling); call via asyncio.to_thread. Returns
    (cols, info) or ([], None) when no fresh-enough recording exists.
    """
    if source not in CRYPTO_SOURCES or not (step > 0) or max_cols <= 0:
        return [], None
    win_from = before_ms - max(0, int(window_ms))
    sym = str(symbol or "").upper()
    best: Optional[dict[str, Any]] = None
    for m in list_sessions(root):
        if str(m.get("source") or "").lower() != source:
            continue
        if str(m.get("symbol") or "").upper() != sym:
            continue
        if not m.get("book_records"):
            continue  # trade-only backfill sessions hold no book to prime from
        end = m.get("end_ms") or 0
        if end < win_from:
            continue  # stale: priming it would paint old depth as recent
        if best is None or end > (best.get("end_ms") or 0):
            best = m
    if best is None:
        return [], None
    reader = SessionReader(session_path(root, str(best["id"])))
    try:
        book = reader.book_at(win_from)
        records = reader.book_records(win_from + 1, before_ms)
    finally:
        reader.close()
    if book is None:  # no snapshot at/before the window: start from the first one inside it
        first = next((i for i, r in enumerate(records) if r[1] == SNAP), None)
        if first is None:
            return [], None
        records = records[first:]
        book = Book()
    heat = HeatmapHistory(every_ms=every_ms, max_cols=max_cols, rows=rows)
    if book.bids or book.asks:
        heat.sample(win_from, book, step)  # the book as of the window start
    for t, kind, bids, asks in records[:PRIME_MAX_RECORDS]:
        (book.reset if kind == SNAP else book.apply)(bids, asks)
        heat.sample(t, book, step)
    cols = [c for c in heat.cols if c[0] < before_ms]
    if not cols:
        return [], None
    info = {"kind": "recorded", "session": str(best["id"]), "cols": len(cols),
            "from_ms": cols[0][0], "to_ms": cols[-1][0]}
    return cols, info


def merge_prime(heat: HeatmapHistory, primed: list[tuple]) -> int:
    """Prepend primed columns older than every live column, keeping the deque cap.

    Live columns always win: primed columns at/after the earliest live column are
    dropped, and when the total would exceed the cap the oldest primed columns go
    first. Returns how many primed columns were kept. Call on the event-loop
    thread only (the pump appends live columns there too).
    """
    if not primed:
        return 0
    cap = heat.cols.maxlen or len(heat.cols) + len(primed)
    earliest = heat.cols[0][0] if heat.cols else None
    older = [c for c in primed if earliest is None or c[0] < earliest]
    room = max(0, cap - len(heat.cols))
    kept = older[-room:] if room else []
    if not kept:
        return 0
    combined = kept + list(heat.cols)
    heat.cols.clear()
    heat.cols.extend(combined)
    return len(kept)
