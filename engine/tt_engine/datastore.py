"""Local market-data store: one-minute bars and ticks per broker and symbol, in their own SQLite file.

Why: MT5 hands out at most "Max bars in chart" bars, and every backtest re-downloads its history over
the same pipe that sends orders. The store keeps M1 bars (and ticks, with bid and ask when the broker
gives them) in marketdata.db next to terminal.db, filled by a paged backfill and topped up on use.

Rules:
- Rows are keyed by a *source* (platform + server, or the account id for the simulator, whose prices are
  its own) and the broker's own symbol, so a Standard account's EURUSDm never mixes with a Pro EURUSD.
- A coverage table records each time range that was fetched from the broker in full. A minute with no
  bar inside covered time is a real gap (market shut, or a hole in the broker's history); outside
  coverage the store knows nothing and engine.history falls back to the broker.
- Quality checks report gaps, spikes and invalid bars. Nothing is ever repaired silently.
- Bars above one minute are built from M1 here. For timeframes above an hour the bucket phase is read
  from one broker bar, so H4 and D1 buckets start where the broker's own (server-time) buckets start.
"""
from __future__ import annotations

import asyncio
import logging
from contextlib import contextmanager
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterator, Optional, Sequence

import numpy as np
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

log = logging.getLogger(__name__)

from . import diskguard as dg  # noqa: E402

MIN = 60_000
DAY = 86_400_000
CHUNK_MINUTES = 4_000  # one broker page (< 5000 bars, MT5's usual page) per backfill request
TICK_CHUNK_MS = 3_600_000
MAX_TICK_LOAD = 5_000_000


def now_ms() -> int:
    return int(time.time() * 1000)


def source_key(cfg: Any) -> str:
    """Rows from accounts on the same broker server share one series; the simulator's prices are per account."""
    if getattr(cfg, "platform", "") == "sim" or not (getattr(cfg, "server", "") or getattr(cfg, "broker", "")):
        return f"{getattr(cfg, 'platform', 'x')}:{cfg.id}"
    return f"{cfg.platform}:{cfg.server or cfg.broker}"


class DataSettings(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    ticks_days: int = Field(30, ge=1, le=3650, description="ticks older than this are deleted")
    m1_days: int = Field(0, ge=0, le=36500, description="0 keeps one-minute bars for ever; a finite retention deletes history, so it is only ever Junait's explicit setting, never a default")
    use_for_backtests: bool = True
    record_live_quotes: bool = True


SCHEMA = """
CREATE TABLE IF NOT EXISTS m1(src TEXT NOT NULL, sym TEXT NOT NULL, t INTEGER NOT NULL,
  o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL, v REAL NOT NULL DEFAULT 0,
  PRIMARY KEY(src, sym, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ticks(src TEXT NOT NULL, sym TEXT NOT NULL, t INTEGER NOT NULL, bid REAL NOT NULL, ask REAL);
-- covering: every tick read wants (t, bid, ask) for one series in time order; the old
-- (src, sym, t) index sent each row back to the table heap, which dominated tick loads
CREATE INDEX IF NOT EXISTS ix_ticks_cover ON ticks(src, sym, t, bid, ask);
CREATE TABLE IF NOT EXISTS coverage(src TEXT NOT NULL, sym TEXT NOT NULL, kind TEXT NOT NULL, a INTEGER NOT NULL, z INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_cov ON coverage(src, sym, kind, a);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
"""


def merge_intervals(iv: Sequence[tuple[int, int]], join_ms: int = MIN) -> list[tuple[int, int]]:
    out: list[list[int]] = []
    for a, z in sorted(iv):
        if out and a <= out[-1][1] + join_ms:
            out[-1][1] = max(out[-1][1], z)
        else:
            out.append([a, z])
    return [(a, z) for a, z in out]


class MarketStore:
    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        if self.path != ":memory:":
            self._db.execute("PRAGMA journal_mode=WAL")
        # NORMAL is right here (unlike terminal.db): bars/ticks are re-downloadable from the
        # broker, and coverage is only recorded after the rows it covers are committed
        for pragma in ("PRAGMA synchronous=NORMAL", "PRAGMA cache_size=-65536",  # 64 MiB (default 2)
                       "PRAGMA temp_store=MEMORY", "PRAGMA mmap_size=536870912",
                       "PRAGMA busy_timeout=5000"):
            self._db.execute(pragma)
        self._db.executescript(SCHEMA)
        # pre-covering-index databases: the old index is a strict prefix of the new one
        self._db.execute("DROP INDEX IF EXISTS ix_ticks")

    def close(self) -> None:
        with self._lock:
            self._db.close()

    @contextmanager
    def _txn(self) -> Iterator[None]:
        """One commit per batch; a failure rolls back instead of leaving the connection inside
        an open transaction (the old BEGIN...COMMIT pairs did, so the next write then failed
        with 'cannot start a transaction within a transaction' and rows sat uncommitted)."""
        with self._lock:
            self._db.execute("BEGIN")
            try:
                yield
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
            self._db.execute("COMMIT")

    # ----- settings ---------------------------------------------------------------------------
    def settings(self) -> DataSettings:
        with self._lock:
            row = self._db.execute("SELECT v FROM meta WHERE k='settings'").fetchone()
        try:
            return DataSettings.model_validate_json(row[0]) if row else DataSettings()
        except ValueError:
            return DataSettings()

    def save_settings(self, s: DataSettings) -> None:
        with self._lock:
            self._db.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('settings', ?)", (s.model_dump_json(),))

    # ----- writes -----------------------------------------------------------------------------
    def put_m1(self, src: str, sym: str, bars: Sequence[dict[str, Any]]) -> int:
        rows = [(src, sym, int(b["time"]), float(b["open"]), float(b["high"]), float(b["low"]), float(b["close"]),
                 float(b.get("volume") or 0.0)) for b in bars]
        with self._txn():
            self._db.executemany("INSERT OR REPLACE INTO m1 VALUES(?,?,?,?,?,?,?,?)", rows)
        return len(rows)

    def put_ticks(self, src: str, sym: str, a: int, z: int, ticks: Sequence[Sequence[Any]]) -> int:
        """Replace the ticks in [a, z] with these (t, bid[, ask]) rows."""
        rows = [(src, sym, int(x[0]), float(x[1]), (float(x[2]) if len(x) > 2 and x[2] is not None else None))
                for x in ticks if a <= int(x[0]) <= z]
        with self._txn():
            self._db.execute("DELETE FROM ticks WHERE src=? AND sym=? AND t BETWEEN ? AND ?", (src, sym, a, z))
            self._db.executemany("INSERT INTO ticks VALUES(?,?,?,?,?)", rows)
        return len(rows)

    def append_quotes(self, src: str, sym: str, quotes: Sequence[tuple[int, float, float]]) -> int:
        """Live quotes (t, bid, ask): only those newer than the newest stored tick."""
        with self._txn():  # read-last + insert under one lock, one commit for the 2 s flush
            last = self._db.execute("SELECT MAX(t) FROM ticks WHERE src=? AND sym=?", (src, sym)).fetchone()[0] or 0
            rows = [(src, sym, int(t), float(b), float(a)) for t, b, a in quotes if t > last and b > 0 and a > 0]
            if rows:
                self._db.executemany("INSERT INTO ticks VALUES(?,?,?,?,?)", rows)
        return len(rows)

    def add_coverage(self, src: str, sym: str, kind: str, a: int, z: int) -> None:
        if z < a:
            return
        with self._txn():  # read-merge-rewrite under one lock: no interval lost to a racing writer
            cur = [(r[0], r[1]) for r in self._db.execute(
                "SELECT a, z FROM coverage WHERE src=? AND sym=? AND kind=?", (src, sym, kind))]
            merged = merge_intervals(cur + [(a, z)], MIN if kind == "m1" else 1000)
            self._db.execute("DELETE FROM coverage WHERE src=? AND sym=? AND kind=?", (src, sym, kind))
            self._db.executemany("INSERT INTO coverage VALUES(?,?,?,?,?)", [(src, sym, kind, x, y) for x, y in merged])

    # ----- reads ------------------------------------------------------------------------------
    def coverage(self, src: str, sym: str, kind: str = "m1") -> list[tuple[int, int]]:
        with self._lock:
            return [(r[0], r[1]) for r in self._db.execute(
                "SELECT a, z FROM coverage WHERE src=? AND sym=? AND kind=? ORDER BY a", (src, sym, kind))]

    def covering(self, src: str, sym: str, t: int, kind: str = "m1") -> Optional[tuple[int, int]]:
        """The covered interval that holds time t, if any."""
        for a, z in self.coverage(src, sym, kind):
            if a <= t <= z:
                return a, z
        return None

    def m1(self, src: str, sym: str, a: int, z: int) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute("SELECT t, o, h, l, c, v FROM m1 WHERE src=? AND sym=? AND t BETWEEN ? AND ? ORDER BY t",
                                    (src, sym, a, z)).fetchall()
        return [{"time": t, "open": o, "high": h, "low": lo, "close": c, "volume": v} for t, o, h, lo, c, v in rows]

    def ticks(self, src: str, sym: str, a: int, z: int, limit: int = MAX_TICK_LOAD) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """(times int64, bid, ask with NaN where unknown), oldest first."""
        with self._lock:
            rows = self._db.execute("SELECT t, bid, ask FROM ticks WHERE src=? AND sym=? AND t BETWEEN ? AND ? ORDER BY t LIMIT ?",
                                    (src, sym, a, z, limit)).fetchall()
        if not rows:
            return np.zeros(0, np.int64), np.zeros(0), np.zeros(0)
        arr = np.array(rows, dtype=float)  # a missing ask (None) becomes NaN
        return arr[:, 0].astype(np.int64), arr[:, 1], arr[:, 2]

    def recent_spreads(self, src: str, sym: str, limit: int = 200_000) -> tuple[np.ndarray, np.ndarray]:
        """(times, ask - bid) of the newest stored quotes that carry an ask."""
        with self._lock:
            rows = self._db.execute("SELECT t, ask - bid FROM ticks WHERE src=? AND sym=? AND ask IS NOT NULL "
                                    "ORDER BY t DESC LIMIT ?", (src, sym, limit)).fetchall()
        if not rows:
            return np.zeros(0, np.int64), np.zeros(0)
        a = np.array(rows[::-1], dtype=float)
        return a[:, 0].astype(np.int64), a[:, 1]

    def status(self) -> list[dict[str, Any]]:
        with self._lock:
            m = self._db.execute("SELECT src, sym, COUNT(*), MIN(t), MAX(t) FROM m1 GROUP BY src, sym").fetchall()
            tk = {(r[0], r[1]): r[2:] for r in self._db.execute(
                "SELECT src, sym, COUNT(*), MIN(t), MAX(t), SUM(ask IS NOT NULL) FROM ticks GROUP BY src, sym")}
        keys = {(r[0], r[1]): r[2:] for r in m}
        out = []
        for k in sorted(set(keys) | set(tk)):
            mc = keys.get(k, (0, None, None))
            tc = tk.get(k, (0, None, None, 0))
            out.append({"source": k[0], "symbol": k[1], "m1_bars": mc[0], "m1_from": mc[1], "m1_to": mc[2],
                        "ticks": tc[0], "ticks_from": tc[1], "ticks_to": tc[2], "quotes_with_ask": int(tc[3] or 0),
                        "coverage": [list(x) for x in self.coverage(k[0], k[1])][-20:]})
        return out

    def file_bytes(self) -> int:
        if self.path == ":memory:":
            return 0
        return sum(p.stat().st_size for p in Path(self.path).parent.glob(Path(self.path).name + "*") if p.exists())

    def prune(self, s: Optional[DataSettings] = None, now: Optional[int] = None) -> dict[str, int]:
        s = s or self.settings()
        now = now or now_ms()
        out = {"ticks": 0, "m1": 0}
        with self._txn():
            # per-series range deletes: a bare "WHERE t < ?" cannot use the (src, sym, t)
            # indexes and full-scanned what can be tens of millions of ticks every 6 hours
            cut = now - s.ticks_days * DAY
            for src, sym in self._db.execute("SELECT DISTINCT src, sym FROM ticks").fetchall():
                out["ticks"] += self._db.execute(
                    "DELETE FROM ticks WHERE src=? AND sym=? AND t < ?", (src, sym, cut)).rowcount
            self._db.execute("UPDATE coverage SET a = ? WHERE kind='ticks' AND a < ? AND z >= ?", (cut, cut, cut))
            self._db.execute("DELETE FROM coverage WHERE kind='ticks' AND z < ?", (cut,))
            if s.m1_days:
                cut = now - s.m1_days * DAY
                for src, sym in self._db.execute("SELECT DISTINCT src, sym FROM m1").fetchall():
                    out["m1"] += self._db.execute(
                        "DELETE FROM m1 WHERE src=? AND sym=? AND t < ?", (src, sym, cut)).rowcount
                self._db.execute("UPDATE coverage SET a = ? WHERE kind='m1' AND a < ? AND z >= ?", (cut, cut, cut))
                self._db.execute("DELETE FROM coverage WHERE kind='m1' AND z < ?", (cut,))
        return out


# ----- aggregation ------------------------------------------------------------------------------
def aggregate(m1: Sequence[dict[str, Any]], minutes: int, phase_ms: int = 0) -> list[dict[str, Any]]:
    """M1 -> bars of `minutes`, buckets starting at phase_ms modulo the bar size."""
    if minutes <= 1:
        return list(m1)
    size = minutes * MIN
    out: list[dict[str, Any]] = []
    cur: Optional[dict[str, Any]] = None
    for b in m1:
        k = (int(b["time"]) - phase_ms) // size * size + phase_ms
        if cur is None or cur["time"] != k:
            if cur is not None:
                out.append(cur)
            cur = {"time": k, "open": b["open"], "high": b["high"], "low": b["low"], "close": b["close"],
                   "volume": b.get("volume", 0.0)}
        else:
            cur["high"] = max(cur["high"], b["high"])
            cur["low"] = min(cur["low"], b["low"])
            cur["close"] = b["close"]
            cur["volume"] += b.get("volume", 0.0)
    if cur is not None:
        out.append(cur)
    return out


# ----- quality ------------------------------------------------------------------------------------
def _block_median(x: np.ndarray, block: int = 240) -> np.ndarray:
    """A robust local scale: the median of each block of bars, spread over the block."""
    out = np.empty_like(x)
    for a in range(0, len(x), block):
        seg = x[a:a + block]
        pos = seg[seg > 0]
        out[a:a + block] = float(np.median(pos)) if len(pos) else 0.0
    return out


def gap_kind(a: int, z: int) -> str:
    """a = time of the last bar before the gap, z = time of the first bar after it (UTC ms)."""
    missing_min = (z - a) // MIN - 1
    t = a
    sat_noon = None
    # the Saturday noon after a (1970-01-01 was a Thursday, so day % 7 == 2 is a Saturday)
    d = a // DAY
    while (d + 4) % 7 != 6:  # 0 = Monday
        d += 1
    sat_noon = d * DAY + DAY // 2
    if a < sat_noon < z and z - a <= int(3.5 * DAY):
        return "weekend"
    hour = (t // 3_600_000) % 24
    if missing_min <= 120 and hour in (20, 21, 22, 23, 0):
        return "daily break"
    if missing_min >= 12 * 60:
        return "long (holiday or missing history)"
    return "gap"


def quality(bars: Sequence[dict[str, Any]], coverage: Sequence[tuple[int, int]] = (), min_gap_minutes: int = 3,
            spike_mult: float = 12.0, jump_mult: float = 10.0, max_items: int = 200) -> dict[str, Any]:
    """Report gaps, spikes, price jumps and invalid bars in M1 data. Reports only; never edits."""
    n = len(bars)
    out: dict[str, Any] = {"bars": n, "gaps": [], "spikes": [], "invalid": [], "summary": {}}
    if not n:
        out["summary"] = {"gaps": 0, "small_gaps": 0, "missing_minutes": 0, "spikes": 0, "jumps": 0, "invalid": 0}
        return out
    t = np.array([int(b["time"]) for b in bars], dtype=np.int64)
    o, h, lo, c = (np.array([float(b[k]) for b in bars]) for k in ("open", "high", "low", "close"))
    gaps: list[dict[str, Any]] = []
    small = missing = 0
    d = np.diff(t)
    for i in np.nonzero(d > MIN)[0]:
        m = int(d[i] // MIN) - 1
        missing += m
        if m < min_gap_minutes:
            small += 1
            continue
        gaps.append({"from": int(t[i]) + MIN, "to": int(t[i + 1]) - MIN, "missing_minutes": m, "kind": gap_kind(int(t[i]), int(t[i + 1]))})
    for a, z in coverage:  # covered time with no bars at its ends
        inside = t[(t >= a) & (t <= z)]
        if not len(inside):
            continue
        for x, y in ((a - MIN, int(inside[0])), (int(inside[-1]), z + MIN)):
            m = int((y - x) // MIN) - 1
            if m >= min_gap_minutes and gap_kind(x, y) != "weekend":
                gaps.append({"from": x + MIN, "to": y - MIN, "missing_minutes": m, "kind": "edge of coverage"})
    invalid = []
    bad = (h < np.maximum(o, c) - 1e-12) | (lo > np.minimum(o, c) + 1e-12) | (lo <= 0) | ~np.isfinite(o + h + lo + c) | (t % MIN != 0)
    for i in np.nonzero(bad)[0][:max_items]:
        why = "not on a minute" if t[i] % MIN else "price <= 0 or not a number" if not (lo[i] > 0 and np.isfinite(o[i] + h[i] + lo[i] + c[i])) else "high/low do not hold open/close"
        invalid.append({"time": int(t[i]), "why": why, "open": o[i], "high": h[i], "low": lo[i], "close": c[i]})
    rng = h - lo
    scale = _block_median(rng)
    spikes: list[dict[str, Any]] = []
    n_spike = n_jump = 0
    with np.errstate(divide="ignore", invalid="ignore"):
        mult = np.where(scale > 0, rng / scale, 0.0)
        body_top, body_bot = np.maximum(o, c), np.minimum(o, c)
        wick = np.maximum(h - body_top, body_bot - lo)
        for i in np.nonzero(mult > spike_mult)[0]:
            n_spike += 1
            if len(spikes) < max_items:
                kind = "wick spike" if wick[i] > 0.7 * rng[i] else "range spike"
                spikes.append({"time": int(t[i]), "kind": kind, "x_median_range": round(float(mult[i]), 1),
                               "open": o[i], "high": h[i], "low": lo[i], "close": c[i]})
        jump = np.abs(o[1:] - c[:-1])
        jm = np.where(scale[1:] > 0, jump / scale[1:], 0.0)
        for i in np.nonzero((jm > jump_mult) & (d == MIN))[0]:
            n_jump += 1
            if len(spikes) < max_items:
                spikes.append({"time": int(t[i + 1]), "kind": "price jump between bars", "x_median_range": round(float(jm[i]), 1),
                               "prev_close": c[i], "open": o[i + 1]})
    spikes.sort(key=lambda s: s["time"])
    gaps.sort(key=lambda g: g["from"])
    real = [g for g in gaps if g["kind"] not in ("weekend", "daily break")]
    out.update({"gaps": gaps[:max_items], "spikes": spikes, "invalid": invalid, "from": int(t[0]), "to": int(t[-1])})
    out["summary"] = {"gaps": len(gaps), "unexpected_gaps": len(real), "small_gaps": small, "missing_minutes": missing,
                      "spikes": n_spike, "jumps": n_jump, "invalid": int(bad.sum())}
    return out


def tick_quality(times: np.ndarray, bid: np.ndarray, ask: np.ndarray) -> dict[str, Any]:
    n = len(times)
    if not n:
        return {"ticks": 0}
    has_ask = ~np.isnan(ask)
    spr = (ask - bid)[has_ask]
    return {"ticks": int(n), "with_ask": int(has_ask.sum()), "crossed": int((spr < 0).sum()),
            "out_of_order": int((np.diff(times) < 0).sum()), "nonpositive": int((bid <= 0).sum()),
            "median_spread": float(np.median(spr)) if len(spr) else None,
            "p95_spread": float(np.percentile(spr, 95)) if len(spr) else None,
            "max_spread": float(spr.max()) if len(spr) else None}


# ----- broker side ------------------------------------------------------------------------------
class Backfiller:
    """Fills the store from the broker in pages, newest first, skipping covered time."""

    def __init__(self, engine: Any, store: MarketStore, disk_free=None) -> None:
        self.engine = engine
        self.store = store
        self.disk_free = disk_free or dg.disk_free
        self.job: Optional[dict[str, Any]] = None
        self._task: Optional[asyncio.Task] = None
        self._phase: dict[tuple[str, str, int], int] = {}
        self.pause_s = 0.02  # between pages, so order calls on the same broker pipe never wait long

    def resolve(self, account_id: str, symbol: str) -> tuple[Any, str, str]:
        rt = self.engine.rt(account_id)
        return rt, source_key(rt.cfg), rt.broker_symbol(symbol)

    async def fetch_m1(self, account_id: str, symbol: str, a: int, z: int, cover: bool = True,
                       progress: Optional[dict[str, Any]] = None) -> int:
        """Fetch [a, z] from the broker in pages, newest first, and store them. Returns bars stored.
        Coverage is only recorded up to the last fully closed minute."""
        rt, src, bsym = self.resolve(account_id, symbol)
        closed_to = min(z, now_ms() // MIN * MIN - MIN)
        stored = 0
        empty_run = 0
        end = z
        covered = self.store.coverage(src, bsym)
        while end >= a:
            start = max(a, end - CHUNK_MINUTES * MIN + MIN)
            if any(x <= start and end <= y for x, y in covered):
                end = start - MIN
                continue
            raw = await self.engine.bars(account_id, symbol, "1", start, end, 5000, priority="bulk")
            page = [b for b in raw if start <= b["time"] <= end]
            if page:
                stored += await asyncio.to_thread(self.store.put_m1, src, bsym, page)
                empty_run = 0
            else:
                empty_run += 1
            if cover:
                self.store.add_coverage(src, bsym, "m1", start, min(end, closed_to))
            if progress is not None:
                progress["bars"] = progress.get("bars", 0) + len(page)
                progress["reached"] = start
            if empty_run >= 4 and start > a:  # four empty pages (about 11 days): the broker has no older history
                if progress is not None:
                    progress["note"] = "the broker has no older one-minute history"
                break
            end = start - MIN
            await asyncio.sleep(self.pause_s)
        return stored

    async def fetch_ticks(self, account_id: str, symbol: str, a: int, z: int, progress: Optional[dict[str, Any]] = None) -> int:
        rt, src, bsym = self.resolve(account_id, symbol)
        closed_to = min(z, now_ms() - 1000)
        n = 0
        end = z
        covered = self.store.coverage(src, bsym, "ticks")
        while end > a:
            start = max(a, end - TICK_CHUNK_MS)
            if not any(x <= start and end <= y for x, y in covered):
                rows: list[Any]
                try:  # bid and ask, where the adapter offers them (MT5, simulator)
                    rows = list(await self.engine._call(rt, "quote_ticks", bsym, start, end, 0))
                except Exception:  # noqa: BLE001 - older adapters: bid only
                    rows = [(t, b) for t, b in await self.engine._call(rt, "ticks", bsym, start, end, 0)]
                n += await asyncio.to_thread(self.store.put_ticks, src, bsym, start, end, rows)
                self.store.add_coverage(src, bsym, "ticks", start, min(end, closed_to))
                if progress is not None:
                    progress["ticks"] = progress.get("ticks", 0) + len(rows)
            end = start - 1
            await asyncio.sleep(self.pause_s)
        return n

    async def phase(self, account_id: str, symbol: str, minutes: int) -> int:
        """Where the broker's buckets of this size start (server time), read from one broker bar."""
        if minutes <= 60 and 60 % minutes == 0:
            return 0
        rt, src, bsym = self.resolve(account_id, symbol)
        key = (src, bsym, minutes)
        if key in self._phase:
            return self._phase[key]
        size = minutes * MIN
        ph = 0
        try:
            tf = {120: "120", 180: "180", 240: "240", 360: "360", 480: "480", 720: "720", 1440: "D"}.get(minutes, str(minutes))
            raw = await self.engine.bars(account_id, symbol, tf, None, None, 3, priority="bulk")
            if raw:
                ph = int(raw[-1]["time"]) % size
        except Exception:  # noqa: BLE001 - offline: buckets on UTC
            ph = 0
        self._phase[key] = ph
        return ph

    # ----- the engine.history hook ------------------------------------------------------------
    async def history(self, account_id: str, symbol: str, timeframe: str, from_ms: int, to_ms: int,
                      max_bars: int = 200_000) -> Optional[list[dict[str, Any]]]:
        """Bars from the store when it covers from_ms (the tail past the coverage is fetched now and
        stored), else None so the caller asks the broker. Never raises."""
        self.engine._hist_source = getattr(self.engine, "_hist_source", {})
        self.engine._hist_source[(account_id, symbol, timeframe)] = "broker"
        try:
            from .brokers.base import sub_minute
            from .engine import bt_minutes
            if sub_minute(timeframe) or not self.store.settings().use_for_backtests:
                return None
            minutes = bt_minutes(timeframe)
            if minutes >= 10080:
                return None
            rt, src, bsym = self.resolve(account_id, symbol)
            if self.store.covering(src, bsym, from_ms) is None:  # cheap test first: no broker call when not stored
                return None
            size = minutes * MIN
            ph = await self.phase(account_id, symbol, minutes) if minutes > 1 else 0
            a = (from_ms - ph) // size * size + ph  # the bucket that holds from_ms, whole
            cov = self.store.covering(src, bsym, a)
            if cov is None:
                return None
            want_to = to_ms + size - MIN
            if cov[1] < min(want_to, now_ms() // MIN * MIN - MIN):
                await self.fetch_m1(account_id, symbol, cov[1] - MIN, min(want_to, now_ms() + MIN))
                cov = self.store.covering(src, bsym, a)
                if cov is None or cov[1] < min(to_ms, now_ms() // MIN * MIN - MIN):
                    return None
            m1 = await asyncio.to_thread(self.store.m1, src, bsym, a, want_to)
            bars = aggregate(m1, minutes, ph)
            bars = [b for b in bars if from_ms <= b["time"] <= to_ms]
            self.engine._hist_source[(account_id, symbol, timeframe)] = "local store"
            return bars[-max_bars:]
        except Exception as e:  # noqa: BLE001 - the broker path still works
            log.warning("local store history failed, using the broker: %s", e)
            return None

    # ----- jobs -------------------------------------------------------------------------------
    def start(self, account_id: str, symbol: str, days: int, ticks_days: int = 0, timeframe: str = "1") -> dict[str, Any]:
        if self._task and not self._task.done():
            raise HTTPException(429, "a backfill is already running; wait for it to finish")
        free = self.disk_free(Path(store_path(self.engine)).parent if store_path(self.engine) != ":memory:" else ".")
        if not dg.recording_allowed(free):
            raise HTTPException(507, dg.block_message("history backfill download", free))
        self.resolve(account_id, symbol)  # KeyError -> 404 upstream
        end = now_ms()
        self.job = {"account_id": account_id, "symbol": symbol, "timeframe": timeframe, "days": days, "ticks_days": ticks_days,
                    "state": "running", "started": end, "from": end - days * DAY, "bars": 0, "ticks": 0, "reached": end}

        async def run(job: dict[str, Any]) -> None:
            try:
                await self.fetch_m1(account_id, symbol, job["from"], end, progress=job)
                if ticks_days:
                    await self.fetch_ticks(account_id, symbol, end - ticks_days * DAY, end, progress=job)
                job["pruned"] = await asyncio.to_thread(self.store.prune)
                job["state"] = "done"
            except Exception as e:  # noqa: BLE001
                job["state"], job["error"] = "error", str(e)[:300]
            job["finished"] = now_ms()

        self._task = asyncio.create_task(run(self.job))
        return self.job


class QuoteRecorder:
    """Keeps the live bid/ask the engine already polls for open charts (spread history for the backtester)."""

    def __init__(self, engine: Any, store: MarketStore, disk_free=None) -> None:
        self.engine = engine
        self.store = store
        self.disk_free = disk_free or dg.disk_free
        self._disk_warned = False
        self.buf: dict[tuple[str, str], list[tuple[int, float, float]]] = {}
        self.last: dict[tuple[str, str], int] = {}

    def take(self, ev: dict[str, Any]) -> None:
        if ev.get("type") != "tick":
            return
        try:
            rt = self.engine.rt(ev["account_id"])
            key = (source_key(rt.cfg), rt.broker_symbol(ev["symbol"]))
        except KeyError:
            return
        t = int(ev.get("time_ms") or 0)
        if not t or t <= self.last.get(key, 0):
            return
        self.last[key] = t
        self.buf.setdefault(key, []).append((t, float(ev["bid"]), float(ev["ask"])))

    def flush(self) -> int:
        if self.buf and not dg.recording_allowed(self.disk_free(Path(self.store.path).parent
                                                                 if self.store.path != ":memory:" else ".")):
            if not self._disk_warned:
                log.warning("live quote recording paused: disk guard (free space below 2 GiB); orders unaffected")
                self._disk_warned = True
            self.buf = {}
            return 0
        self._disk_warned = False
        n = 0
        buf, self.buf = self.buf, {}
        for (src, sym), rows in buf.items():
            n += self.store.append_quotes(src, sym, rows)
        return n

    async def run(self) -> None:
        q = self.engine.subscribe_events()
        last_flush = last_prune = time.monotonic()
        try:
            while True:
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=2.0)
                    if self.store.settings().record_live_quotes:
                        self.take(ev)
                except asyncio.TimeoutError:
                    pass
                except Exception as e:  # noqa: BLE001 - one bad tick event must not end recording
                    log.warning("live quote recorder: %s", e)
                try:  # a failed write or prune (disk full, file busy) must not end recording for good
                    if time.monotonic() - last_flush >= 2.0:
                        last_flush = time.monotonic()
                        if self.buf:
                            await asyncio.to_thread(self.flush)
                    if time.monotonic() - last_prune >= 6 * 3600:
                        last_prune = time.monotonic()
                        await asyncio.to_thread(self.store.prune)
                except Exception as e:  # noqa: BLE001
                    log.warning("live quote recorder: %s", e)
        finally:
            self.engine.unsubscribe_events(q)
            if self.buf:
                self.flush()


# ----- routes -------------------------------------------------------------------------------------
class BackfillBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str
    symbol: str = Field(..., min_length=1, max_length=40)
    timeframe: str = "1"
    days: int = Field(30, ge=1, le=3650)
    ticks_days: int = Field(0, ge=0, le=60)


def store_path(engine: Any) -> str:
    p = str(getattr(engine.store, "path", ":memory:"))
    return ":memory:" if p == ":memory:" else str(Path(p).parent / "marketdata.db")


def register(app: Any, engine: Any, deps: list[Any], start: bool = True) -> Backfiller:
    from contextlib import asynccontextmanager

    store = MarketStore(store_path(engine))
    filler = Backfiller(engine, store)
    engine.datastore = filler
    recorder = QuoteRecorder(engine, store)
    app.state.datastore = filler

    def known(account_id: str) -> None:
        if account_id not in engine.accounts:
            raise HTTPException(404, f"no account {account_id}")

    @app.get("/data/status", dependencies=deps)
    async def data_status():
        rows = await asyncio.to_thread(store.status)
        return {"series": rows, "settings": store.settings().model_dump(), "job": filler.job,
                "file_bytes": store.file_bytes(), "path": store.path,
                "disk": dg.disk_status(Path(store.path).parent if store.path != ":memory:" else ".")}

    @app.post("/data/backfill", dependencies=deps)
    async def data_backfill(body: BackfillBody):
        known(body.account_id)
        return filler.start(body.account_id, body.symbol, body.days, body.ticks_days, body.timeframe)

    @app.get("/data/quality", dependencies=deps)
    async def data_quality(account_id: str, symbol: str, days: int = 30, min_gap_minutes: int = 3):
        known(account_id)
        _rt, src, bsym = filler.resolve(account_id, symbol)
        end = now_ms()
        a = end - max(1, min(days, 3650)) * DAY

        def work() -> dict[str, Any]:
            bars = store.m1(src, bsym, a, end)
            cov = [(max(x, a), min(y, end)) for x, y in store.coverage(src, bsym) if y >= a]
            rep = quality(bars, cov, max(1, min_gap_minutes))
            rep["ticks"] = tick_quality(*store.ticks(src, bsym, a, end, 2_000_000))
            rep["coverage"] = [list(x) for x in cov]
            return rep

        rep = await asyncio.to_thread(work)
        rep.update({"source": src, "symbol": bsym, "days": days})
        return rep

    @app.put("/data/settings", dependencies=deps)
    async def data_settings(body: DataSettings):
        store.save_settings(body)
        pruned = await asyncio.to_thread(store.prune, body)
        return {"settings": body.model_dump(), "pruned": pruned}

    @app.get("/data/source", dependencies=deps)
    async def data_source(account_id: str, symbol: str, from_ms: int, to_ms: int):
        """Would a backtest over this range read the local store?"""
        known(account_id)
        _rt, src, bsym = filler.resolve(account_id, symbol)
        cov = store.covering(src, bsym, from_ms)
        local = bool(cov) and store.settings().use_for_backtests
        return {"source": "local store" if local else "broker", "covered_to": cov[1] if cov else None}

    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(a: Any):
        async with inner(a) as state:
            task = asyncio.create_task(recorder.run()) if start else None
            try:
                yield state
            finally:
                if task:
                    task.cancel()
                    with __import__("contextlib").suppress(BaseException):
                        await task

    app.router.lifespan_context = lifespan
    return filler
