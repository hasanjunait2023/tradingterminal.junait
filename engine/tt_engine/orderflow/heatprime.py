"""Heatmap depth-history preload: prime a freshly opened stream's heatmap from
the newest recorded session for the same venue+symbol, so the chart does not
start blank and fill column by column.

Honesty rules:
- Crypto venues prime from their real recorded book (`kind: recorded`). Rithmic
  primes too, but only as what it is: the recorded CME futures book that proxies
  FX/gold spot (chart XAUUSD -> GC, EURUSD -> 6E, ...), labelled
  `kind: recorded-proxy` with `proxy: true` and the futures symbol in the state
  (`heat_preload`) end to end — never presented as a real FX/gold spot book.
  Sim/replay books are never primed here; replay already primes itself on seek.
- Rithmic matching is exact-symbol (an exchange suffix like GC.COMEX is the same
  contract as GC): a recorded GCG7 never primes a GC front-month stream or vice
  versa, because different contracts carry different prices. No recorded session
  for the mapped venue, or only a stale one, primes nothing — the heatmap stays
  honestly empty/live-only, never fabricated.
- Primed columns are the recorded book sampled exactly as live sampling would
  (same HeatmapHistory grid/step), but they are labelled in the state
  (`heat_preload`) so the UI can distinguish preloaded from live-sampled columns.
- Freshness: only the window ending where live columns begin is primed, and only
  when the recording actually overlaps that window. An old session never paints
  stale depth as if it were recent; any gap stays a visible gap on the time axis.
- Bounded: at most PRIME_WINDOW_MS of history, at most the heat deque's cap of
  columns in total (oldest primed columns drop first), and a hard cap on book
  records read, applied in SQL so a busy symbol never loads the whole window
  into memory. Truncation keeps the NEWEST records (primed columns still reach
  the live edge; the dropped span stays a visible gap), anchored on the book
  as of the first kept record. Nothing here places orders or touches risk/alerts.
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Any, Optional

from .core import Book, HeatmapHistory
from .recorder import SNAP, SessionReader, list_sessions, session_path

log = logging.getLogger(__name__)

CRYPTO_SOURCES = frozenset({
    "binance-futures", "binance-spot", "bybit-linear", "bybit-spot", "okx-swap", "okx-spot",
})
# Futures-proxy venue: primes only under recorded-proxy labelling (see docstring).
PROXY_SOURCES = frozenset({"rithmic"})
PRIME_SOURCES = CRYPTO_SOURCES | PROXY_SOURCES


def _match_symbol(source: str, symbol: str) -> str:
    """Symbol identity for session matching. Rithmic GC.COMEX == GC (same contract,
    exchange suffix only); a month code (GCG7) stays distinct from the front root."""
    sym = str(symbol or "").strip().upper()
    return sym.partition(".")[0] if source in PROXY_SOURCES else sym
PRIME_WINDOW_MS = 10 * 60_000   # same horizon replay primes on seek (HEAT_PRIME_MS)
PRIME_MAX_RECORDS = 20_000      # book records kept per prime, newest first (10 min at 500 ms is ~1.2k)
# Anchor-book delta replay cap. book_at streams chunk-wise (flat memory), and with
# the recorder's 15 s snapshots the replay is normally a few hundred records; the cap
# only bites on a snapshot-starved session, where no prime beats a wrong book.
PRIME_MAX_ANCHOR_RECORDS = 60_000


def prime_cols(root: Path, source: str, symbol: str, step: float, rows: int,
               every_ms: int, before_ms: int, max_cols: int,
               window_ms: int = PRIME_WINDOW_MS) -> tuple[list[tuple], Optional[dict[str, Any]]]:
    """Recorded heat columns in [before_ms-window, before_ms) for source+symbol.

    Synchronous (sqlite + sampling); call via asyncio.to_thread. Returns
    (cols, info) or ([], None) when no fresh-enough recording exists.
    """
    if source not in PRIME_SOURCES or not (step > 0) or max_cols <= 0:
        return [], None
    win_from = before_ms - max(0, int(window_ms))
    sym = _match_symbol(source, symbol)
    best: Optional[dict[str, Any]] = None
    for m in list_sessions(root):
        if str(m.get("source") or "").lower() != source:
            continue
        if _match_symbol(source, str(m.get("symbol") or "")) != sym:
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
        # Cap in SQL, newest kept: one extra row detects truncation without ever
        # loading a busy window (tens of thousands of records) into memory.
        records = reader.book_records(win_from + 1, before_ms,
                                      limit=PRIME_MAX_RECORDS + 1, newest=True)
        truncated = len(records) > PRIME_MAX_RECORDS
        if truncated:
            records = records[-PRIME_MAX_RECORDS:]
            log.info("heat preload %s %s: window over %s book records, keeping newest "
                     "from %s (older span stays a gap)", source, sym, PRIME_MAX_RECORDS, records[0][0])
            # Anchor on the book as of just before the first kept record, so the
            # kept deltas apply to a true book; no column is painted at win_from.
            book = reader.book_at(records[0][0] - 1, max_records=PRIME_MAX_ANCHOR_RECORDS)
            anchor_ms = None
        else:
            book = reader.book_at(win_from, max_records=PRIME_MAX_ANCHOR_RECORDS)
            anchor_ms = win_from
    finally:
        reader.close()
    if book is None:  # no usable snapshot at/before the anchor: start from the first one kept
        first = next((i for i, r in enumerate(records) if r[1] == SNAP), None)
        if first is None:
            return [], None
        records = records[first:]
        book = Book()
        anchor_ms = None
    heat = HeatmapHistory(every_ms=every_ms, max_cols=max_cols, rows=rows)
    if anchor_ms is not None and (book.bids or book.asks):
        heat.sample(anchor_ms, book, step)  # the book as of the window start
    for t, kind, bids, asks in records:
        (book.reset if kind == SNAP else book.apply)(bids, asks)
        heat.sample(t, book, step)
    cols = [c for c in heat.cols if c[0] < before_ms]
    if not cols:
        return [], None
    proxy = source in PROXY_SOURCES
    info = {"kind": "recorded-proxy" if proxy else "recorded", "proxy": proxy,
            "source": source, "symbol": sym,
            "session": str(best["id"]), "cols": len(cols),
            "from_ms": cols[0][0], "to_ms": cols[-1][0]}
    if proxy:
        info["label"] = (f"{sym} futures via Rithmic — recorded proxy book, "
                         "not an FX/gold spot book")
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
