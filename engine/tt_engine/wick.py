"""Wick-safe price-level alerts: did the price touch a level at any time since the last alert pass?

The alert loop runs every ~2 s and used to compare only the latest close, so a gold spike through a
level and back between two passes fired nothing. For *level-type* rules on `trigger: tick` the alert
service now asks this module whether the price path since the last pass reached across the level.

A level-type rule is a single comparison (or an `any` of them) between the close price and a level:
    {"left": {"src": "close"}, "op": ">"|"<"|">="|"<="|"crosses_above"|"crosses_below"|"crosses",
     "right": {"value": 2650} | 2650 | {"line": [t1, p1, t2, p2]}}
(the two sides may be swapped; the operator is mirrored). Anything else (indicators, `all`, sessions)
keeps the close-only check, because an indicator has no intra-bar path.

Where the path comes from, finest first; every source only ever adds prices that are known to have
happened after the last pass, so the combined high/low is a safe lower bound of the true extreme:
- ticks the engine polled for open charts (`TickTape`, filled from the engine's tick events),
- M1 bars (fetched for rules on a higher timeframe),
- the rule's own timeframe bars.
For a bar that was already forming at the last pass only a *new* high (or low) counts; bars that
opened after the last pass count whole.

Semantics (unchanged in spirit from the close check):
- ">" / ">=": fires when the price was not above the level at the last pass and the path since went
  above it. "<" / "<=" mirror this. `every_time` re-arms once the close is back on the other side.
- "crosses_above": the last-pass price was at or below the level and the path went above it
  ("crosses_below" mirrors; "crosses" is either).
- First pass after a start or a save only records where the price is (never fires on old history).
- A gap of more than MAX_GAP_MS between passes (PC asleep, feed down) re-arms the same way: a
  "crossing" hours ago is not news.
"""
from __future__ import annotations

import collections
import itertools
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Optional, Sequence

MAX_GAP_MS = 30 * 60_000
TAPE_MAX = 20_000  # ticks kept per symbol (polled at ~10/s: about half an hour)

_ABOVE = {">", ">=", "crosses_above"}
_BELOW = {"<", "<=", "crosses_below"}
OPS = _ABOVE | _BELOW | {"crosses"}
MIRROR = {">": "<", "<": ">", ">=": "<=", "<=": ">=", "crosses_above": "crosses_below",
          "crosses_below": "crosses_above", "crosses": "crosses"}

# (time ms, high or None, low or None): prices known to have traded after the last pass
Piece = tuple[int, Optional[float], Optional[float]]


@dataclass(frozen=True)
class Leaf:
    op: str  # always written as "price <op> level"
    level: Callable[[float], float]


def _is_price(x: Any) -> bool:
    return isinstance(x, dict) and set(x) == {"src"} and x["src"] == "close"


def _level(x: Any) -> Optional[Callable[[float], float]]:
    if isinstance(x, bool):
        return None
    if isinstance(x, (int, float)):
        v = float(x)
        return lambda t: v
    if not isinstance(x, dict):
        return None
    if set(x) == {"value"} and isinstance(x["value"], (int, float)) and not isinstance(x["value"], bool):
        v = float(x["value"])
        return lambda t: v
    if set(x) == {"line"}:
        try:
            t1, p1, t2, p2 = (float(v) for v in x["line"])
        except (TypeError, ValueError):
            return None
        if t2 == t1:
            return lambda t: p1
        return lambda t: p1 + (p2 - p1) * (t - t1) / (t2 - t1)
    return None


def leaves(cond: Any) -> Optional[list[Leaf]]:
    """The level comparisons of a level-type condition, or None when it is not one."""
    if not isinstance(cond, dict):
        return None
    if set(cond) == {"any"} and isinstance(cond["any"], list) and cond["any"]:
        out: list[Leaf] = []
        for c in cond["any"]:
            sub = leaves(c)
            if sub is None:
                return None
            out += sub
        return out
    op = cond.get("op")
    if op not in OPS or not set(cond) <= {"left", "op", "right"}:
        return None
    left, right = cond.get("left"), cond.get("right", {"value": 0})
    if _is_price(left):
        lv = _level(right)
        return [Leaf(op, lv)] if lv else None
    if _is_price(right):
        lv = _level(left)
        return [Leaf(MIRROR[op], lv)] if lv else None
    return None


# ----- the path since the last pass ---------------------------------------------------------------
def bar_mark(bars: Sequence[dict[str, Any]]) -> Optional[dict[str, float]]:
    if not bars:
        return None
    b = bars[-1]
    return {"t": int(b["time"]), "h": float(b["high"]), "l": float(b["low"])}


def bar_pieces(bars: Sequence[dict[str, Any]], mark: Optional[dict[str, float]]) -> list[Piece]:
    """Prices in `bars` that traded after the pass that recorded `mark`."""
    if not bars or not mark:
        return []
    out: list[Piece] = []
    for b in bars:
        t = int(b["time"])
        if t < mark["t"]:
            continue
        h, lo = float(b["high"]), float(b["low"])
        if t == mark["t"]:  # the bar that was forming then: only a new extreme is new
            out.append((t, h if h > mark["h"] else None, lo if lo < mark["l"] else None))
        else:
            out.append((t, h, lo))
    return out


class TickTape:
    """The last ticks per (account, symbol) from the engine's tick events, numbered so a pass can
    take exactly the ticks that arrived after the previous pass."""

    def __init__(self, maxlen: int = TAPE_MAX) -> None:
        self._seq = itertools.count(1)
        self.last_seq = 0
        self.tape: dict[tuple[str, str], collections.deque] = {}
        self.maxlen = maxlen

    def observe(self, ev: dict[str, Any]) -> None:
        if ev.get("type") != "tick":
            return
        try:
            key = (str(ev["account_id"]), str(ev["symbol"]))
            price = float(ev["bid"])
            t = int(ev.get("time_ms") or 0)
        except (KeyError, TypeError, ValueError):
            return
        self.last_seq = next(self._seq)
        self.tape.setdefault(key, collections.deque(maxlen=self.maxlen)).append((self.last_seq, t, price))

    def drain(self, q: Any) -> int:
        """Take every queued event (an asyncio.Queue from engine.subscribe_events) without waiting."""
        n = 0
        while True:
            try:
                ev = q.get_nowait()
            except Exception:  # noqa: BLE001 - QueueEmpty
                return n
            self.observe(ev)
            n += 1

    def pieces(self, key: tuple[str, str], after_seq: int) -> list[Piece]:
        d = self.tape.get(key)
        if not d:
            return []
        out: list[Piece] = []
        for seq, t, p in reversed(d):
            if seq <= after_seq:
                break
            out.append((t, p, p))
        return out


def hit(lv: Sequence[Leaf], p_prev: float, t_prev: float, pieces: Iterable[Piece]) -> Optional[tuple[Leaf, float]]:
    """The first leaf the path reached across since the last pass, with the price that did it."""
    pieces = list(pieces)
    for leaf in lv:
        lvl_prev = leaf.level(t_prev)
        up = leaf.op in _ABOVE or leaf.op == "crosses"
        dn = leaf.op in _BELOW or leaf.op == "crosses"
        if up:
            armed = p_prev <= lvl_prev if leaf.op in ("crosses_above", "crosses") else not (
                p_prev >= lvl_prev if leaf.op == ">=" else p_prev > lvl_prev)
            if armed:
                best = None
                for t, h, _ in pieces:
                    if h is None:
                        continue
                    lvl = leaf.level(t)
                    if (h >= lvl if leaf.op == ">=" else h > lvl) and (best is None or h > best):
                        best = h
                if best is not None:
                    return leaf, best
        if dn:
            armed = p_prev >= lvl_prev if leaf.op in ("crosses_below", "crosses") else not (
                p_prev <= lvl_prev if leaf.op == "<=" else p_prev < lvl_prev)
            if armed:
                best = None
                for t, _, lo in pieces:
                    if lo is None:
                        continue
                    lvl = leaf.level(t)
                    if (lo <= lvl if leaf.op == "<=" else lo < lvl) and (best is None or lo < best):
                        best = lo
                if best is not None:
                    return leaf, best
    return None


def close_on_side(leaf: Leaf, price: float, t: float) -> bool:
    """Is this price itself past the level in the leaf's direction (then the alert shows it, not the wick)?"""
    lvl = leaf.level(t)
    if leaf.op in (">", "crosses_above"):
        return price > lvl
    if leaf.op == ">=":
        return price >= lvl
    if leaf.op in ("<", "crosses_below"):
        return price < lvl
    if leaf.op == "<=":
        return price <= lvl
    return price != lvl
