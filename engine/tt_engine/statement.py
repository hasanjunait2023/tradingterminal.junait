"""Import closed trades from an MT5 account statement ("History" report saved as HTML, or CSV).

MT5 saves the report as UTF-16 HTML with a "Positions" section: one row per closed position with
open time, position id, symbol, type, volume, open price, S/L, T/P, close time, close price,
commission, swap and profit. Hidden helper cells (class="hidden") are skipped. Times in the report
are the broker's server time; server_utc_offset_h turns them into UTC (Exness servers run on UTC+0).
The R multiple is taken from price distance to the stop when the report has one (costs left out).
"""
from __future__ import annotations

import base64
import csv
import io
import math
import re
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from typing import Optional, TypedDict

from .db import Store

MAX_BYTES = 15 * 1024 * 1024


class StatementTrade(TypedDict):
    position_id: int
    symbol: str
    side: str
    open_ms: int
    close_ms: int
    avg_entry: float
    avg_exit: float
    volume: float
    gross: float
    costs: float
    net: float
    r_multiple: Optional[float]
    duration_ms: int


class ImportReport(TypedDict):
    source: str
    found: int
    added: int
    skipped_existing: int
    from_ms: int
    to_ms: int


class _Rows(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[list[str]] = []
        self._row: Optional[list[str]] = None
        self._cell: Optional[list[str]] = None
        self._skip = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        if tag == "tr":
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            hidden = any(k == "class" and v and "hidden" in v.split() for k, v in attrs)
            self._skip = 1 if hidden else 0
            self._cell = [] if not hidden else None

    def handle_endtag(self, tag: str) -> None:
        if tag in ("td", "th") and self._row is not None:
            if self._cell is not None:
                self._row.append(" ".join("".join(self._cell).split()))
            self._cell = None
            self._skip = 0
        elif tag == "tr" and self._row is not None:
            if any(c for c in self._row):
                self.rows.append(self._row)
            self._row = None

    def handle_data(self, data: str) -> None:
        if self._cell is not None and not self._skip:
            self._cell.append(data)


def decode(data: bytes) -> str:
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return data.decode("utf-16")
    if len(data) > 3 and data[1:2] == b"\x00" and data[3:4] == b"\x00":
        return data.decode("utf-16-le")
    return data.decode("utf-8-sig", errors="replace")


def _num(s: str) -> Optional[float]:
    s = (s or "").replace("\xa0", "").replace(" ", "").replace(",", "")
    if not s or s in ("-", "—"):
        return None
    try:
        v = float(s)
    except (ValueError, OverflowError):
        return None
    return v if math.isfinite(v) else None  # "nan", "inf", "1e400" never reach the journal


_T_MIN = int(datetime(2000, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
_T_MAX = int(datetime(2100, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)


def _time(s: str, off_h: float) -> Optional[int]:
    for fmt in ("%Y.%m.%d %H:%M:%S", "%Y.%m.%d %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            dt = datetime.strptime(s.strip(), fmt).replace(tzinfo=timezone.utc) - timedelta(hours=off_h)
            ms = int(dt.timestamp() * 1000)
        except (ValueError, OverflowError, OSError):
            continue
        return ms if _T_MIN <= ms < _T_MAX else None
    return None


_NORM = {"s / l": "sl", "s/l": "sl", "t / p": "tp", "t/p": "tp"}


def _positions_table(rows: list[list[str]]) -> tuple[list[str], list[list[str]]]:
    start = None
    for i, r in enumerate(rows):
        if len([c for c in r if c]) == 1 and r[0].strip().lower() in ("positions", "closed positions") or (
                len(r) == 1 and r[0].strip().lower() == "positions"):
            start = i
            break
    if start is None:
        # a CSV or a bare table: the first row that looks like the header
        for i, r in enumerate(rows):
            low = [c.strip().lower() for c in r]
            if "position" in low and "symbol" in low and "profit" in low:
                start = i - 1
                break
    if start is None:
        raise ValueError("no Positions table found; save the report from MT5: History tab, right-click, Report, HTML")
    header = [c.strip().lower() for c in rows[start + 1]]
    body = []
    for r in rows[start + 2:]:
        if len([c for c in r if c]) <= 1:  # next section title (Orders, Deals, ...)
            break
        body.append(r)
    return header, body


def parse(text: str, server_utc_offset_h: float = 0.0) -> list[StatementTrade]:
    if "<tr" in text.lower():
        p = _Rows()
        p.feed(text)
        rows = p.rows
    else:
        sample = text[:2000]
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
        except csv.Error:
            dialect = csv.excel
        try:
            rows = [r for r in csv.reader(io.StringIO(text), dialect) if any(c.strip() for c in r)]
        except csv.Error as e:
            raise ValueError(f"the CSV could not be read: {e}") from None
    header, body = _positions_table(rows)
    idx: dict[str, int] = {}
    for i, h in enumerate(header):
        k = _NORM.get(h, h)
        if k in ("time", "price") and k in idx:
            k = "close_" + k
        idx.setdefault(k, i)
    need = ("time", "position", "symbol", "type", "volume", "price", "close_time", "close_price", "profit")
    missing = [k for k in need if k not in idx]
    if missing:
        raise ValueError(f"the Positions table has no column for: {', '.join(missing)}")
    out: list[StatementTrade] = []
    for r in body:
        g = lambda k: r[idx[k]] if k in idx and idx[k] < len(r) else ""  # noqa: E731
        side = g("type").strip().lower()
        if side not in ("buy", "sell"):
            continue
        open_ms, close_ms = _time(g("time"), server_utc_offset_h), _time(g("close_time"), server_utc_offset_h)
        entry, exit_ = _num(g("price")), _num(g("close_price"))
        pid = _num(g("position"))
        vol = _num(g("volume").split("/")[0])
        if None in (open_ms, close_ms, entry, exit_, pid, vol) or close_ms < open_ms:  # type: ignore[operator]
            continue
        if not (0 < pid < 2 ** 63 and float(pid).is_integer()) or not (0 < vol < 1e6) or entry <= 0 or exit_ <= 0:  # type: ignore[operator]
            continue
        if _num(g("profit")) is None:
            continue
        profit = _num(g("profit")) or 0.0
        costs = (_num(g("commission")) or 0.0) + (_num(g("swap")) or 0.0)
        sl = _num(g("sl"))
        sign = 1 if side == "buy" else -1
        r_mult = None
        if sl and abs(entry - sl) > 0 and (entry - sl) * sign > 0:
            r_mult = round((exit_ - entry) * sign / abs(entry - sl), 3)
        out.append({"position_id": int(pid), "symbol": g("symbol").strip().upper(), "side": side, "open_ms": open_ms,
                    "close_ms": close_ms, "avg_entry": entry, "avg_exit": exit_, "volume": vol, "gross": round(profit, 2),
                    "costs": round(costs, 2), "net": round(profit + costs, 2), "r_multiple": r_mult,
                    "duration_ms": close_ms - open_ms})
    if not out:
        raise ValueError("the Positions table has no closed trades")
    return out


def import_report(store: Store, source_id: str, content_b64: str, server_utc_offset_h: float = 0.0) -> ImportReport:
    raw = base64.b64decode(content_b64, validate=True)
    if len(raw) > MAX_BYTES:
        raise ValueError("report is larger than 15 MB")
    trades = parse(decode(raw), server_utc_offset_h)
    new = 0
    for t in trades:
        row = {"account_id": source_id, "status": "closed", "initial_risk": None, **t}
        cur = store.execute(
            "INSERT INTO trades(account_id,position_id,symbol,side,status,open_ms,close_ms,avg_entry,avg_exit,volume,gross,"
            "costs,net,initial_risk,r_multiple,duration_ms) VALUES(:account_id,:position_id,:symbol,:side,:status,:open_ms,"
            ":close_ms,:avg_entry,:avg_exit,:volume,:gross,:costs,:net,:initial_risk,:r_multiple,:duration_ms) "
            "ON CONFLICT(account_id,position_id) DO NOTHING", row)
        new += cur.rowcount or 0
    return {"source": source_id, "found": len(trades), "added": new, "skipped_existing": len(trades) - new,
            "from_ms": min(t["open_ms"] for t in trades), "to_ms": max(t["close_ms"] for t in trades)}


def source_id(label: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9_.-]+", "-", label.strip())[:40].strip("-") or "statement"
    return f"import:{clean}"
