"""Order-flow recorder: trades, order-book snapshots/deltas and liquidations per session, on disk.

One session is one SQLite file under <data>/orderflow/recordings/. Trades are stored in compressed
chunks (about one per second), the book as a full snapshot every `snap_every_ms` with compact deltas
between (sampled every `book_every_ms`, top `depth` levels per side; defaults 15 s, 500 ms, 1000 levels). Replay (replay.py) reads the
same files, so a recorded session plays back through the normal footprint/DOM/heatmap pipeline.

A recording runs its own copy of the market-data source, so it keeps going while no window shows that
symbol. Size caps stop a session that grows too large; retention and a total cap prune old sessions.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sqlite3
import struct
import threading
import time
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from .. import diskguard as dg
from .core import Book, Trade

log = logging.getLogger(__name__)

FORMAT = 1
SNAP, DELTA = 0, 1
DEFAULT_SESSION_CAP = 1024 * 1024 * 1024
DEFAULT_TOTAL_CAP = 10 * 1024 * 1024 * 1024
DEFAULT_RETENTION_DAYS = 30
# In-memory buffer caps. The flush loop drains these about once a second, so they only grow
# if a flush stalls (hung disk write) while the source keeps delivering. Dropping recorded
# trades silently would corrupt the session, so overflow stops the recording instead —
# status "capped", like the disk guard — keeping everything buffered up to the cap.
# (book_buf needs no cap: it is appended only by the flush loop itself, which drains it.)
MAX_TRADES_BUF = 500_000
MAX_LIQ_BUF = 10_000
_ID_RX = re.compile(r"^[A-Z0-9][A-Z0-9_.-]{0,120}$")


# ----- encoding -----------------------------------------------------------------------------------
def pack_trades(trades: list[Trade]) -> bytes:
    n = len(trades)
    raw = struct.pack(f"<I{n}q{n}d{n}d{n}B", n, *(t.time_ms for t in trades), *(t.price for t in trades),
                      *(t.qty for t in trades), *(1 if t.buy else 0 for t in trades))
    return zlib.compress(raw, 6)


def unpack_trades(blob: bytes) -> list[Trade]:
    raw = zlib.decompress(blob)
    (n,) = struct.unpack_from("<I", raw)
    vals = struct.unpack_from(f"<{n}q{n}d{n}d{n}B", raw, 4)
    return [Trade(vals[i], vals[n + i], vals[2 * n + i], bool(vals[3 * n + i])) for i in range(n)]


def pack_levels(bids: list[tuple[float, float]], asks: list[tuple[float, float]]) -> bytes:
    flat = [x for lv in (bids, asks) for p, q in lv for x in (p, q)]
    return zlib.compress(struct.pack(f"<II{len(flat)}d", len(bids), len(asks), *flat), 6)


def unpack_levels(blob: bytes) -> tuple[list[tuple[float, float]], list[tuple[float, float]]]:
    raw = zlib.decompress(blob)
    nb, na = struct.unpack_from("<II", raw)
    flat = struct.unpack_from(f"<{2 * (nb + na)}d", raw, 8)
    pairs = [(flat[2 * i], flat[2 * i + 1]) for i in range(nb + na)]
    return pairs[:nb], pairs[nb:]


def book_levels(book: Book, depth: int) -> tuple[dict[float, float], dict[float, float]]:
    bids = dict(sorted(book.bids.items(), reverse=True)[:depth])
    asks = dict(sorted(book.asks.items())[:depth])
    return bids, asks


def diff_levels(old: dict[float, float], new: dict[float, float]) -> list[tuple[float, float]]:
    out = [(p, q) for p, q in new.items() if old.get(p) != q]
    out += [(p, 0.0) for p in old if p not in new]
    return out


# ----- session files ------------------------------------------------------------------------------
SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trades (t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, n INTEGER NOT NULL, blob BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS trades_t0 ON trades(t0);
CREATE TABLE IF NOT EXISTS book (t INTEGER NOT NULL, kind INTEGER NOT NULL, blob BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS book_t ON book(t);
CREATE TABLE IF NOT EXISTS liq (t INTEGER NOT NULL, price REAL NOT NULL, qty REAL NOT NULL, side TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS liq_t ON liq(t);
"""


def make_session_id(source: str, symbol: str, start_ms: int, kind: str = "live") -> str:
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime(start_ms / 1000))
    sym = re.sub(r"[^A-Z0-9]", "", symbol.upper())[:30] or "SYM"
    src = re.sub(r"[^A-Z0-9-]", "", source.upper())[:30] or "SRC"
    return f"{src}_{sym}_{stamp}" + ("_BF" if kind == "backfill" else "")


def valid_session_id(sid: str) -> bool:
    return bool(_ID_RX.match(sid or "")) and ".." not in sid


def session_path(root: Path, sid: str) -> Path:
    if not valid_session_id(sid):
        raise ValueError("bad session id")
    return root / f"{sid}.sqlite"


def _file_bytes(path: Path) -> int:
    total = 0
    for suffix in ("", "-wal", "-shm"):
        try:
            total += os.path.getsize(str(path) + suffix)
        except OSError:
            pass
    return total


class SessionWriter:
    """Appends one session. Thread-safe: the recorder flushes from a worker thread."""

    def __init__(self, path: Path, meta: dict[str, Any], max_bytes: int = DEFAULT_SESSION_CAP) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.max_bytes = max_bytes
        self.lock = threading.Lock()
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript(SCHEMA)
        self.meta = {"format": FORMAT, "trades": 0, "book_records": 0, "liqs": 0, "status": "recording",
                     "start_ms": None, "end_ms": None, **meta}
        self._write_meta()
        self.closed = False

    def _write_meta(self) -> None:
        self.db.executemany("INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)",
                            [(k, json.dumps(v)) for k, v in self.meta.items()])

    def _span(self, t: int) -> None:
        if self.meta["start_ms"] is None or t < self.meta["start_ms"]:
            self.meta["start_ms"] = t
        if self.meta["end_ms"] is None or t > self.meta["end_ms"]:
            self.meta["end_ms"] = t

    def write(self, trades: list[Trade], book: list[tuple[int, int, bytes]], liqs: list[list[Any]]) -> int:
        """Writes one batch; returns the session size in bytes afterwards."""
        with self.lock:
            if self.closed:
                return _file_bytes(self.path)
            if trades:
                trades = sorted(trades, key=lambda t: t.time_ms)
                self.db.execute("INSERT INTO trades(t0, t1, n, blob) VALUES (?, ?, ?, ?)",
                                (trades[0].time_ms, trades[-1].time_ms, len(trades), pack_trades(trades)))
                self.meta["trades"] += len(trades)
                self._span(trades[0].time_ms)
                self._span(trades[-1].time_ms)
                if self.meta.get("first_price") is None:
                    self.meta["first_price"] = trades[0].price
                self.meta["last_price"] = trades[-1].price
            if book:
                self.db.executemany("INSERT INTO book(t, kind, blob) VALUES (?, ?, ?)", book)
                self.meta["book_records"] += len(book)
                for t, _, _ in book:
                    self._span(t)
            if liqs:
                self.db.executemany("INSERT INTO liq(t, price, qty, side) VALUES (?, ?, ?, ?)",
                                    [(int(x[0]), float(x[1]), float(x[2]), str(x[3])) for x in liqs])
                self.meta["liqs"] += len(liqs)
            self._write_meta()
            self.db.commit()
            return _file_bytes(self.path)

    def close(self, status: str = "done", detail: str = "") -> None:
        with self.lock:
            if self.closed:
                return
            self.meta["status"] = status
            if detail:
                self.meta["detail"] = detail
            self._write_meta()
            self.db.commit()
            try:
                self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                pass
            self.db.close()
            self.closed = True


def read_meta(path: Path) -> dict[str, Any]:
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        meta = {k: json.loads(v) for k, v in db.execute("SELECT k, v FROM meta")}
    finally:
        db.close()
    meta["id"] = path.stem
    meta["bytes"] = _file_bytes(path)
    return meta


class SessionReader:
    """Reads a session by time window. Safe while the session is still being recorded (WAL)."""

    def __init__(self, path: Path) -> None:
        if not path.exists():
            raise FileNotFoundError(path.name)
        self.path = path
        self.db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, check_same_thread=False)
        self.lock = threading.Lock()

    def meta(self) -> dict[str, Any]:
        with self.lock:
            m = {k: json.loads(v) for k, v in self.db.execute("SELECT k, v FROM meta")}
        m["id"] = self.path.stem
        return m

    def span(self) -> tuple[Optional[int], Optional[int]]:
        with self.lock:
            a = self.db.execute("SELECT MIN(t0), MAX(t1) FROM trades").fetchone()
            b = self.db.execute("SELECT MIN(t), MAX(t) FROM book").fetchone()
        lo = [x for x in (a[0], b[0]) if x is not None]
        hi = [x for x in (a[1], b[1]) if x is not None]
        return (min(lo) if lo else None, max(hi) if hi else None)

    def trades(self, t_from: int, t_to: int) -> list[Trade]:
        """Trades with t_from <= time < t_to, in time order."""
        with self.lock:
            rows = self.db.execute("SELECT blob FROM trades WHERE t1 >= ? AND t0 < ? ORDER BY t0",
                                   (t_from, t_to)).fetchall()
        out = [t for (blob,) in rows for t in unpack_trades(blob) if t_from <= t.time_ms < t_to]
        out.sort(key=lambda t: t.time_ms)
        return out

    def book_records(self, t_from: int, t_to: int, *, limit: Optional[int] = None,
                     newest: bool = False) -> list[tuple[int, int, list, list]]:
        """Book records in [t_from, t_to), chronological. With `limit`, the cap is
        applied in SQL (never fetch-then-slice): `newest=True` keeps the newest
        `limit` records, otherwise the earliest."""
        if limit is not None and limit <= 0:
            return []
        order = "t DESC, rowid DESC" if newest else "t, rowid"
        sql = f"SELECT t, kind, blob FROM book WHERE t >= ? AND t < ? ORDER BY {order}"
        params: tuple = (t_from, t_to)
        if limit is not None:
            sql += " LIMIT ?"
            params = (t_from, t_to, int(limit))
        with self.lock:
            rows = self.db.execute(sql, params).fetchall()
        if newest:
            rows.reverse()
        return [(t, k, *unpack_levels(blob)) for t, k, blob in rows]

    def last_snapshot_before(self, t: int) -> Optional[int]:
        with self.lock:
            r = self.db.execute("SELECT MAX(t) FROM book WHERE kind = ? AND t <= ?", (SNAP, t)).fetchone()
        return r[0] if r and r[0] is not None else None

    def book_at(self, t: int, *, max_records: Optional[int] = None) -> Optional[Book]:
        """The recorded book as of time t (last snapshot at or before t, then its deltas).

        Deltas are streamed in chunks and applied as they arrive, so memory stays
        flat however far back the snapshot is. With `max_records`, a replay longer
        than the cap returns None instead of a book built from a truncated delta
        chain (which would be silently wrong); callers fall back to a snapshot."""
        s = self.last_snapshot_before(t)
        if s is None:
            return None
        book = Book()
        n = 0
        with self.lock:
            cur = self.db.execute(
                "SELECT kind, blob FROM book WHERE t >= ? AND t < ? ORDER BY t, rowid", (s, t + 1))
            try:
                while True:
                    rows = cur.fetchmany(512)
                    if not rows:
                        break
                    for kind, blob in rows:
                        n += 1
                        if max_records is not None and n > max_records:
                            log.info("book_at(%s): delta replay exceeds cap %s records; no book",
                                     t, max_records)
                            return None
                        bids, asks = unpack_levels(blob)
                        (book.reset if kind == SNAP else book.apply)(bids, asks)
            finally:
                cur.close()
        return book

    def liqs(self, t_from: int, t_to: int) -> list[list[Any]]:
        with self.lock:
            rows = self.db.execute("SELECT t, price, qty, side FROM liq WHERE t >= ? AND t < ? ORDER BY t",
                                   (t_from, t_to)).fetchall()
        return [list(r) for r in rows]

    def close(self) -> None:
        with self.lock:
            self.db.close()


def list_sessions(root: Path) -> list[dict[str, Any]]:
    out = []
    if not root.exists():
        return out
    for p in root.glob("*.sqlite"):
        try:
            out.append(read_meta(p))
        except (sqlite3.Error, ValueError) as e:
            out.append({"id": p.stem, "status": "unreadable", "detail": str(e)[:200], "bytes": _file_bytes(p)})
    out.sort(key=lambda m: m.get("start_ms") or 0, reverse=True)
    return out


def delete_session(root: Path, sid: str) -> None:
    p = session_path(root, sid)
    for suffix in ("", "-wal", "-shm"):
        try:
            os.remove(str(p) + suffix)
        except FileNotFoundError:
            pass


def prune(root: Path, retention_days: float, total_cap: int, protect: Iterable[str] = (),
          now_ms: Optional[int] = None) -> list[str]:
    """Deletes sessions older than the retention, then the oldest until the total fits the cap.
    Sessions in `protect` (being recorded or replayed) are never deleted. Returns deleted ids."""
    keep = set(protect)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    sessions = sorted(list_sessions(root), key=lambda m: m.get("end_ms") or m.get("start_ms") or 0)
    deleted: list[str] = []
    for m in sessions:
        if m["id"] in keep:
            continue
        end = m.get("end_ms") or m.get("start_ms") or 0
        if retention_days > 0 and end and now - end > retention_days * 86_400_000:
            delete_session(root, m["id"])
            deleted.append(m["id"])
    left = [m for m in sessions if m["id"] not in deleted]
    total = sum(m.get("bytes", 0) for m in left)
    for m in left:
        if total <= total_cap:
            break
        if m["id"] in keep:
            continue
        delete_session(root, m["id"])
        deleted.append(m["id"])
        total -= m.get("bytes", 0)
    return deleted


# ----- live recording -----------------------------------------------------------------------------
@dataclass
class Recording:
    sid: str
    source_kind: str
    symbol: str
    writer: SessionWriter
    depth: int = 1000
    book_every_ms: int = 500    # the heatmap samples every 500 ms, so finer adds size, not detail
    snap_every_ms: int = 15_000
    flush_every_s: float = 1.0
    status: str = "starting"
    detail: str = ""
    book: Book = field(default_factory=Book)
    trades_buf: list[Trade] = field(default_factory=list)
    book_buf: list[tuple[int, int, bytes]] = field(default_factory=list)
    liq_buf: list[list[Any]] = field(default_factory=list)
    last_levels: tuple[dict[float, float], dict[float, float]] = field(default_factory=lambda: ({}, {}))
    last_snap_ms: int = 0
    book_changed: bool = False
    bytes: int = 0
    tasks: list[asyncio.Task] = field(default_factory=list)
    stopped: bool = False
    overflow: bool = False  # a buffer cap tripped; stop is already scheduled, drop the rest

    def info(self) -> dict[str, Any]:
        m = self.writer.meta
        return {"id": self.sid, "source": self.source_kind, "symbol": self.symbol, "status": self.status,
                "detail": self.detail, "trades": m["trades"], "book_records": m["book_records"],
                "bytes": self.bytes, "start_ms": m["start_ms"], "end_ms": m["end_ms"], "cap_bytes": self.writer.max_bytes}

    def sample_book(self, now_ms: int) -> None:
        if not self.book_changed and now_ms - self.last_snap_ms < self.snap_every_ms:
            return
        bids, asks = book_levels(self.book, self.depth)
        if not bids and not asks:
            return
        if now_ms - self.last_snap_ms >= self.snap_every_ms:
            self.book_buf.append((now_ms, SNAP, pack_levels(sorted(bids.items(), reverse=True), sorted(asks.items()))))
            self.last_snap_ms = now_ms
        else:
            db, da = diff_levels(self.last_levels[0], bids), diff_levels(self.last_levels[1], asks)
            if db or da:
                self.book_buf.append((now_ms, DELTA, pack_levels(db, da)))
        self.last_levels = (bids, asks)
        self.book_changed = False


class Recorder:
    """Starts, tracks and stops recordings. `source_factory(kind, symbol)` makes a market-data source."""

    def __init__(self, root: Path, source_factory: Callable[[str, str], Any], emit: Callable[[dict], None] = lambda e: None,
                 session_cap: int = DEFAULT_SESSION_CAP, total_cap: int = DEFAULT_TOTAL_CAP,
                 retention_days: float = DEFAULT_RETENTION_DAYS, clock: Callable[[], float] = time.time,
                 protect: Callable[[], set[str]] = set,
                 disk_free: Callable[[Any], int] = dg.disk_free) -> None:
        self.root = root
        self.factory = source_factory
        self.emit = emit
        self.session_cap = session_cap
        self.total_cap = total_cap
        self.retention_days = retention_days
        self.clock = clock
        self.active: dict[str, Recording] = {}
        self.protect = protect  # sessions open in replay, never pruned
        self.disk_free = disk_free  # injectable for tests; F4 disk guard
        self.custom: dict[str, Any] = {}  # settings the user changed; the rest follow the defaults of this version
        self.state_file = root / "recorder.json"

    def _now_ms(self) -> int:
        return int(self.clock() * 1000)

    def free_bytes(self) -> int:
        return self.disk_free(self.root)

    def existing_bytes(self) -> int:
        return sum(m.get("bytes", 0) for m in list_sessions(self.root))

    def new_recording_allowance(self) -> int:
        """Bytes a new session may write (F4): headroom under the configured total cap, also
        bounded by 25% of free space. Limits only the new session — existing recordings are
        never deleted because free space shrank; prune() enforces the configured cap alone,
        which is Junait's explicit choice."""
        return dg.new_recording_allowance(self.total_cap, self.existing_bytes(), self.free_bytes())

    def settings(self) -> dict[str, Any]:
        free = self.free_bytes()
        return {"session_cap": self.session_cap, "total_cap": self.total_cap, "retention_days": self.retention_days,
                "root": str(self.root),
                "new_recording_allowance": dg.new_recording_allowance(self.total_cap, self.existing_bytes(), free),
                "disk_free_bytes": free, "disk_level": dg.disk_level(free)}

    def configure(self, session_cap: Optional[int] = None, total_cap: Optional[int] = None,
                  retention_days: Optional[float] = None) -> dict[str, Any]:
        if session_cap is not None:
            self.session_cap = self.custom["session_cap"] = max(1024 * 1024, int(session_cap))
        if total_cap is not None:
            self.total_cap = self.custom["total_cap"] = max(self.session_cap, int(total_cap))
        if retention_days is not None:
            self.retention_days = self.custom["retention_days"] = max(0.0, float(retention_days))
        self._save_state()
        return self.settings()

    def _save_state(self) -> None:
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            data = {"settings": self.custom,
                    "active": [{"source": r.source_kind, "symbol": r.symbol, "depth": r.depth} for r in self.active.values()
                               if not r.stopped]}
            tmp = self.state_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(data))
            os.replace(tmp, self.state_file)
        except OSError as e:
            log.info("recorder state not saved: %s", e)

    def load_state(self) -> list[dict[str, Any]]:
        """Reads saved settings; returns the recordings that were running when the engine stopped."""
        try:
            data = json.loads(self.state_file.read_text())
        except (OSError, ValueError):
            return []
        s = data.get("settings") or {}
        try:
            if "session_cap" in s:
                self.session_cap = self.custom["session_cap"] = max(1024 * 1024, int(s["session_cap"]))
            if "total_cap" in s:
                self.total_cap = self.custom["total_cap"] = max(self.session_cap, int(s["total_cap"]))
            if "retention_days" in s:
                self.retention_days = self.custom["retention_days"] = max(0.0, float(s["retention_days"]))
        except (TypeError, ValueError):
            pass
        return [a for a in data.get("active") or [] if isinstance(a, dict)]

    def find(self, source: str, symbol: str) -> Optional[Recording]:
        for r in self.active.values():
            if r.source_kind == source and r.symbol == symbol.upper() and not r.stopped:
                return r
        return None

    def list(self) -> list[dict[str, Any]]:
        return [r.info() for r in self.active.values()]

    async def start(self, source: str, symbol: str, depth: int = 1000) -> dict[str, Any]:
        symbol = symbol.upper().strip()
        if source == "replay":
            raise ValueError("a replay can't be recorded again")
        if not re.fullmatch(r"[A-Z0-9_./-]{2,30}", symbol):
            raise ValueError("bad symbol")
        existing = self.find(source, symbol)
        if existing:
            return existing.info()
        free = self.free_bytes()
        if not dg.recording_allowed(free):
            raise ValueError(dg.block_message("order-flow recording", free))
        src = self.factory(source, symbol)  # raises ValueError for an unknown source
        # prune enforces only the configured cap/retention (Junait's explicit choices);
        # free space limits the new session below, it never deletes existing recordings.
        await asyncio.to_thread(prune, self.root, self.retention_days, self.total_cap,
                                set(self.active) | set(self.protect()))
        allowance = self.new_recording_allowance()
        if allowance <= 0:
            raise ValueError("disk guard: no room for a new recording under the configured total cap "
                             f"({self.total_cap // 1048576} MB) and free space; existing recordings were "
                             "left untouched — delete old sessions or raise the cap in Settings, then retry. "
                             "Orders are never blocked.")
        now = self._now_ms()
        sid = make_session_id(source, symbol, now)
        n = 2
        while session_path(self.root, sid).exists() or sid in self.active:
            sid = f"{make_session_id(source, symbol, now)}-{n}"
            n += 1
        writer = SessionWriter(session_path(self.root, sid),
                               {"source": source, "symbol": symbol, "kind": "live", "depth": depth,
                                "created_ms": now}, min(self.session_cap, allowance))
        rec = Recording(sid, source, symbol, writer, depth=max(20, min(2000, int(depth))))
        self.active[sid] = rec
        rec.tasks.append(asyncio.create_task(self._run_source(rec, src)))
        rec.tasks.append(asyncio.create_task(self._run_flush(rec)))
        self._save_state()
        self.emit({"type": "of_rec", "recording": rec.info()})
        return rec.info()

    async def stop(self, sid: str, status: str = "done", detail: str = "") -> dict[str, Any]:
        rec = self.active.get(sid)
        if rec is None:
            raise KeyError(sid)
        if not rec.stopped:
            rec.stopped = True
            for t in rec.tasks:
                if t is not asyncio.current_task():
                    t.cancel()
            await self._flush(rec)
            await asyncio.to_thread(rec.writer.close, status, detail)
            rec.status, rec.detail = status, detail
        self.active.pop(sid, None)
        self._save_state()
        self.emit({"type": "of_rec", "recording": rec.info(), "stopped": True})
        return rec.info()

    async def close_all(self) -> None:
        """Engine shutdown: flush and close every session, but remember them so they resume next start."""
        keep = [{"source": r.source_kind, "symbol": r.symbol, "depth": r.depth} for r in self.active.values()]
        for sid in list(self.active):
            try:
                await self.stop(sid, "done", "engine stopped")
            except Exception as e:  # noqa: BLE001
                log.info("recording %s did not close cleanly: %s", sid, e)
        if keep:
            try:
                data = {"settings": self.custom, "active": keep}
                self.state_file.write_text(json.dumps(data))
            except OSError:
                pass

    async def _run_source(self, rec: Recording, src: Any) -> None:
        def overflow(what: str) -> None:
            if not rec.overflow:
                rec.overflow = True
                asyncio.create_task(self.stop(
                    rec.sid, "capped",
                    f"{what} buffer overflow (flush stalled); recording stopped, orders unaffected"))

        def on_trades(trades: list[Trade]) -> None:
            if rec.overflow:
                return
            rec.trades_buf.extend(trades)
            if len(rec.trades_buf) > MAX_TRADES_BUF:
                del rec.trades_buf[MAX_TRADES_BUF:]
                overflow("trade")

        def on_book(bids, asks, snapshot: bool) -> None:
            (rec.book.reset if snapshot else rec.book.apply)(bids, asks)
            rec.book_changed = True

        def on_status(state: str, detail: str) -> None:
            rec.status = "recording" if state == "live" else state
            rec.detail = detail

        def on_liq(liq: list) -> None:
            if rec.overflow:
                return
            rec.liq_buf.append(liq)
            if len(rec.liq_buf) > MAX_LIQ_BUF:
                del rec.liq_buf[MAX_LIQ_BUF:]
                overflow("liquidation")

        try:
            await src.run(on_trades, on_book, on_status, on_liq)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            log.info("recording %s source failed: %s", rec.sid, e)
            rec.status, rec.detail = "error", str(e)[:200]
            asyncio.create_task(self.stop(rec.sid, "error", str(e)[:200]))

    async def _flush(self, rec: Recording) -> None:
        trades, rec.trades_buf = rec.trades_buf, []
        book, rec.book_buf = rec.book_buf, []
        liqs, rec.liq_buf = rec.liq_buf, []
        if trades or book or liqs:
            rec.bytes = await asyncio.to_thread(rec.writer.write, trades, book, liqs)

    async def _run_flush(self, rec: Recording) -> None:
        last_flush = time.monotonic()
        last_prune = time.monotonic()
        last_disk_check = time.monotonic()
        last_emit = 0.0
        while not rec.stopped:
            await asyncio.sleep(rec.book_every_ms / 1000)
            rec.sample_book(self._now_ms())
            if time.monotonic() - last_flush < rec.flush_every_s:
                continue
            last_flush = time.monotonic()
            try:
                await self._flush(rec)
            except Exception as e:  # noqa: BLE001  (disk full, file removed)
                log.info("recording %s write failed: %s", rec.sid, e)
                asyncio.create_task(self.stop(rec.sid, "error", f"write failed: {e}"[:200]))
                return
            if time.monotonic() - last_disk_check > 60:
                last_disk_check = time.monotonic()
                if not dg.recording_allowed(self.free_bytes()):
                    asyncio.create_task(self.stop(rec.sid, "capped",
                                                  "disk guard: free space fell below 2 GiB; recording stopped, orders unaffected"))
                    return
            if rec.bytes >= rec.writer.max_bytes:
                asyncio.create_task(self.stop(rec.sid, "capped", f"reached the {rec.writer.max_bytes // 1048576} MB session cap"))
                return
            if time.monotonic() - last_prune > 600:
                last_prune = time.monotonic()
                await asyncio.to_thread(prune, self.root, self.retention_days, self.total_cap,
                                        set(self.active) | set(self.protect()))
            if time.monotonic() - last_emit > 2:
                last_emit = time.monotonic()
                self.emit({"type": "of_rec", "recording": rec.info()})

