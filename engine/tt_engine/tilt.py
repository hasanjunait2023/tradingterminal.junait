"""Tilt meter: a gentle 0-100 score of how far today's trading drifts from calm, with what drives it.

It reads behaviour only (no prices): quick re-entries after a loss, a bigger size right after a
loss, rule breaks (trades marked "plan not followed" or with mistake tags, orders the risk engine
blocked), more trades than the usual day and the current loss streak. It never blocks anything:
the risk engine's loss-streak pause and symbol cooldown do that. Deterministic, so the weekly
review can replay it day by day.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional

REVENGE_MIN = 15
SIZE_UP = 1.25
LEVELS = ((25, "calm"), (50, "watch"), (75, "elevated"), (101, "high"))
HOT_EMOTIONS = ("revenge", "greedy")


def _list(v: Any) -> list[Any]:
    if isinstance(v, list):
        return v
    if isinstance(v, str) and v.strip():
        try:
            j = json.loads(v)
            return j if isinstance(j, list) else []
        except ValueError:
            return [x.strip() for x in v.split(",") if x.strip()]
    return []


def day_bounds(ms: int, tz_min: int) -> tuple[int, int]:
    """Start and end (ms, exclusive) of the user's local day that holds ``ms``."""
    off = timedelta(minutes=tz_min)
    local = datetime.fromtimestamp(ms / 1000, tz=timezone.utc) + off
    start = datetime(local.year, local.month, local.day, tzinfo=timezone.utc) - off
    s = int(start.timestamp() * 1000)
    return s, s + 86_400_000


def level(score: float) -> str:
    for edge, name in LEVELS:
        if score < edge:
            return name
    return "high"


def score(trades: Iterable[dict[str, Any]], now_ms: int, tz_min: int = 0, blocked_today: int = 0,
          revenge_min: int = REVENGE_MIN) -> dict[str, Any]:
    """Tilt as of ``now_ms`` for the local day that holds it. ``trades`` are journal rows (trades
    joined with journal entries), any order; only those opened or closed by ``now_ms`` count."""
    rows = [t for t in trades if (t.get("open_ms") or 0) <= now_ms]
    d0, _ = day_bounds(now_ms, tz_min)
    closed = sorted((t for t in rows if t.get("status") == "closed" and t.get("close_ms") and t["close_ms"] <= now_ms),
                    key=lambda t: t["close_ms"])
    today = sorted((t for t in rows if d0 <= (t.get("open_ms") or 0) <= now_ms), key=lambda t: t["open_ms"])
    drivers: list[dict[str, Any]] = []

    def add(key: str, label: str, n: int, each: float, cap: float, detail: str) -> None:
        if n <= 0:
            return
        drivers.append({"key": key, "label": label, "count": n, "points": round(min(cap, n * each), 1), "detail": detail})

    # 1-2. what happened right after each loss
    quick, bigger = 0, 0
    for t in today:
        prior = [c for c in closed if c["close_ms"] <= t["open_ms"] and c is not t]
        if not prior:
            continue
        last = prior[-1]
        if (last.get("net") or 0) >= 0:
            continue
        if t["open_ms"] - last["close_ms"] <= revenge_min * 60_000:
            quick += 1
        a, b = t.get("initial_risk"), last.get("initial_risk")
        if a and b:
            if a >= b * SIZE_UP:
                bigger += 1
        elif t.get("symbol") == last.get("symbol") and (t.get("volume") or 0) >= (last.get("volume") or 0) * SIZE_UP > 0:
            bigger += 1
    add("quick_reentry", "Quick re-entry after a loss", quick, 12, 30,
        f"{quick} trade{'s' if quick != 1 else ''} opened within {revenge_min} min of a losing close")
    add("size_up", "Bigger size after a loss", bigger, 12, 24,
        f"{bigger} trade{'s' if bigger != 1 else ''} with at least {int((SIZE_UP - 1) * 100)}% more risk than the loss before")

    # 3. rule breaks: plan not followed, mistake tags, hot emotions, orders the risk engine blocked
    broke = sum(1 for t in today if t.get("plan_followed") == 0 or _list(t.get("mistakes"))
                or (t.get("emotion") or "") in HOT_EMOTIONS)
    add("rule_breaks", "Rule breaks", broke, 8, 24,
        f"{broke} trade{'s' if broke != 1 else ''} marked as plan not followed, with a mistake tag or a revenge/greed mood")
    add("blocked", "Orders the risk engine blocked", int(blocked_today), 4, 12,
        f"{blocked_today} order{'s' if blocked_today != 1 else ''} refused by the risk rules today")

    # 4. overtrading: today's count against the usual active day of the 20 days before
    per_day: dict[int, int] = {}
    for t in rows:
        o = t.get("open_ms") or 0
        if d0 - 20 * 86_400_000 <= o < d0:
            k = day_bounds(o, tz_min)[0]
            per_day[k] = per_day.get(k, 0) + 1
    n = len(today)
    base = (sum(per_day.values()) / len(per_day)) if len(per_day) >= 3 else None
    over = 0.0
    if base and n > base * 1.5 and n >= 3:
        over = min(20.0, round((n / base - 1.5) * 20) + 6)
        detail = f"{n} trades today against {base:.1f} on a usual day"
    elif base is None and n > 10:
        over, detail = 10.0, f"{n} trades today"
    if over:
        drivers.append({"key": "overtrading", "label": "More trades than usual", "count": n, "points": over, "detail": detail})

    # 5. the current loss streak
    streak = 0
    for c in reversed(closed):
        if (c.get("net") or 0) < 0:
            streak += 1
        else:
            break
    if streak >= 2:
        add("loss_streak", "Loss streak", streak - 1, 8, 24, f"{streak} losses in a row")

    total = round(min(100.0, sum(d["points"] for d in drivers)), 1)
    drivers.sort(key=lambda d: -d["points"])
    return {"score": total, "level": level(total), "drivers": drivers, "trades_today": n,
            "usual_trades": round(base, 1) if base else None, "loss_streak": streak, "as_of_ms": now_ms}


def history(trades: list[dict[str, Any]], end_ms: int, days: int, tz_min: int = 0,
            blocked_by_day: Optional[dict[int, int]] = None) -> list[dict[str, Any]]:
    """The score at the end of each of the last ``days`` local days up to ``end_ms``, oldest first."""
    out = []
    d0, _ = day_bounds(end_ms, tz_min)
    for i in range(days - 1, -1, -1):
        s = d0 - i * 86_400_000
        at = min(end_ms, s + 86_400_000 - 1)
        r = score(trades, at, tz_min, (blocked_by_day or {}).get(s, 0))
        local = datetime.fromtimestamp(s / 1000, tz=timezone.utc) + timedelta(minutes=tz_min)
        out.append({"date": local.strftime("%Y-%m-%d"), "score": r["score"], "level": r["level"],
                    "trades": r["trades_today"]})
    return out
