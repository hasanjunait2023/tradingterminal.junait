"""Click-to-ack latency instrumentation for orders (audit F3).

One order, seven wall-clock stamps (epoch ms):

    t_click    the UI pressed Buy/Sell (OrderRequest.t_ui_ms, same PC normally)
    t_engine   engine.place() received it (before the per-account order lock,
               so queueing behind another order is inside the next segment)
    t_preview  the order-path preview has its context (refresh + deal sync +
               instrument/tick fetch done, risk check about to run)
    t_risk     risk.check_order decided (allowed orders only reach send)
    t_send     the broker send call starts
    t_ack      the broker result is back in the engine (fill or rejection)
    t_refresh  the post-send account refresh finished (what the UI then shows)

Segments are plain differences of neighbouring stamps, so they sum to
click-to-refresh. A segment is None when a stamp is missing or would be
negative (UI clock skew); click-based figures are also None when the click
stamp is implausibly old, so a skewed remote clock can never print a fake
number. Only orders that reached a broker ack are recorded in the tracker:
blocked orders never left, unknown outcomes have no ack to time.

Overhead: a handful of now_ms() calls and one dict per order; the summary is
computed on record and cached, so account_view never sorts on the poll path.
"""
from __future__ import annotations

import collections
import math
from typing import Any, Mapping, Optional

STAMPS = ("t_click_ms", "t_engine_ms", "t_preview_ms", "t_risk_ms",
          "t_send_ms", "t_ack_ms", "t_refresh_ms")

# (segment name, from stamp, to stamp); the first six partition click-to-refresh
_SEGMENTS = (
    ("ui_to_engine_ms", "t_click_ms", "t_engine_ms"),
    ("engine_to_preview_ms", "t_engine_ms", "t_preview_ms"),
    ("preview_to_risk_ms", "t_preview_ms", "t_risk_ms"),
    ("risk_to_send_ms", "t_risk_ms", "t_send_ms"),
    ("send_to_ack_ms", "t_send_ms", "t_ack_ms"),
    ("ack_to_refresh_ms", "t_ack_ms", "t_refresh_ms"),
    ("click_to_ack_ms", "t_click_ms", "t_ack_ms"),
    ("click_to_refresh_ms", "t_click_ms", "t_refresh_ms"),
    ("engine_to_ack_ms", "t_engine_ms", "t_ack_ms"),
)

# A click older than this by the time the engine sees it is a skewed/stale UI
# clock, not latency (the UI stamps t_ui_ms as it sends, after any confirm).
MAX_CLICK_AGE_MS = 60_000


def _diff(stamps: Mapping[str, Optional[int]], a: str, b: str) -> Optional[int]:
    va, vb = stamps.get(a), stamps.get(b)
    if va is None or vb is None or vb < va:
        return None
    return int(vb - va)


def segments(stamps: Mapping[str, Optional[int]]) -> dict[str, Optional[int]]:
    """Segment durations (ms) from a stamp dict; None where not honestly known."""
    out = {name: _diff(stamps, a, b) for name, a, b in _SEGMENTS}
    age = out["ui_to_engine_ms"]
    if age is None or age > MAX_CLICK_AGE_MS:
        for name in ("ui_to_engine_ms", "click_to_ack_ms", "click_to_refresh_ms"):
            out[name] = None
    return out


def breakdown(stamps: Mapping[str, Optional[int]], status: str = "") -> dict[str, Any]:
    """The per-order latency object returned by place() and kept as `last`."""
    return {"status": status,
            "stamps": {k: stamps.get(k) for k in STAMPS},
            "segments": segments(stamps)}


def percentile(xs: list[float], q: float) -> Optional[float]:
    """Nearest-rank percentile: p95 of 20 samples is the 19th smallest."""
    if not xs:
        return None
    s = sorted(xs)
    return round(s[max(0, math.ceil(q * len(s)) - 1)], 2)


def _pcts(xs: list[float]) -> dict[str, Optional[float]]:
    return {"p50": percentile(xs, 0.50), "p95": percentile(xs, 0.95), "p99": percentile(xs, 0.99)}


class LatencyTracker:
    """Bounded ring of acked-order breakdowns for one account, summary cached."""

    def __init__(self, cap: int = 500) -> None:
        self._samples: collections.deque[dict[str, Any]] = collections.deque(maxlen=cap)
        self._summary: Optional[dict[str, Any]] = None

    def record(self, stamps: Mapping[str, Optional[int]], status: str = "") -> dict[str, Any]:
        item = breakdown(stamps, status)
        self._samples.append(item)
        self._summary = None
        return item

    def summary(self) -> dict[str, Any]:
        if self._summary is None:
            seg_names = [name for name, _, _ in _SEGMENTS]
            per_segment = {}
            for name in seg_names:
                xs = [s["segments"][name] for s in self._samples if s["segments"][name] is not None]
                if xs:
                    per_segment[name] = _pcts(xs)
            self._summary = {
                "n": len(self._samples),
                "click_to_ack_ms": per_segment.get("click_to_ack_ms",
                                                   {"p50": None, "p95": None, "p99": None}),
                "segments_ms": per_segment,
                "last": self._samples[-1] if self._samples else None,
            }
        return self._summary
