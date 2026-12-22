"""Look-ahead and repaint checker for rule strategies (the idea behind freqtrade's lookahead-analysis and
recursive-analysis, re-implemented; no code taken).

The strategy's signals are computed once on the full history. Then, at sampled points, they are computed
again on only the bars up to that point (what the strategy would have seen live). For a strategy that
uses only past data both runs agree on every shared bar. A bar where they differ is reported:
- "repaint": the newest bar's signal, as seen live, changed once later bars arrived;
- "future data": a signal on an older bar changed when later bars were added, so it reads data from
  bars after itself.
A warm-up check also runs the signals on histories that start later and reports how many bars the
indicators need before the signals stop depending on where the history starts.
"""
from __future__ import annotations

from typing import Any, Callable, Optional, Sequence

import numpy as np

from . import conditions as cnd

Evaluate = Callable[[Sequence[dict[str, Any]], Any], np.ndarray]
SIGNALS = ("long", "short", "exit_long", "exit_short")
MAX_CHANGES = 200


def _signals(bars: Sequence[dict[str, Any]], conds: dict[str, Any], evaluate: Evaluate) -> dict[str, np.ndarray]:
    return {k: np.asarray(evaluate(bars, c), dtype=bool) for k, c in conds.items()}


def checkpoints(n: int, checks: int, start: int) -> list[int]:
    """Prefix lengths to test: spread evenly from start to n, the newest bars always included."""
    if n <= start:
        return []
    ks = set(np.linspace(start, n - 1, num=max(1, checks - 3), dtype=int).tolist())
    ks.update(range(max(start, n - 3), n))  # the last few bars
    return sorted(k for k in ks if start <= k < n)


def check(bars: Sequence[dict[str, Any]], conds: dict[str, Any], checks: int = 40, evaluate: Evaluate = cnd.evaluate,
          min_history: int = 50, warmup_offsets: Sequence[int] = (100, 300)) -> dict[str, Any]:
    """conds: {"long": cond, "short": cond, ...}, the conditions to test (None values are skipped)."""
    conds = {k: v for k, v in conds.items() if v}
    n = len(bars)
    full = _signals(bars, conds, evaluate)
    changed: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()
    n_repaint = n_future = 0
    ks = checkpoints(n, checks, min(max(min_history, 2), max(2, n - 1)))
    for k in ks:
        part = _signals(bars[: k + 1], conds, evaluate)  # bars 0..k: bar k is the newest one
        for name, live in part.items():
            ref = full[name][: k + 1]
            diff = np.nonzero(live != ref)[0]
            for j in diff:
                j = int(j)
                if (name, j) in seen:
                    continue
                seen.add((name, j))
                kind = "repaint" if j == k else "future data"
                if kind == "repaint":
                    n_repaint += 1
                else:
                    n_future += 1
                if len(changed) < MAX_CHANGES:
                    changed.append({"time": int(bars[j]["time"]), "index": j, "signal": name, "kind": kind,
                                    "seen_live": bool(live[j]), "in_full_history": bool(ref[j]),
                                    "checked_at": int(bars[k]["time"])})
    changed.sort(key=lambda c: c["index"])
    warm = warmup(bars, conds, evaluate, warmup_offsets, full)
    ok = not changed
    return {
        "ok": ok, "bars": n, "checks": len(ks), "repaint": n_repaint, "future_data": n_future, "changed": changed,
        "signals": {k: int(v.sum()) for k, v in full.items()}, "warmup": warm,
        "summary": (f"no repaint or look-ahead found on {len(ks)} checks" if ok else
                    f"{n_repaint} repainted and {n_future} look-ahead signal changes found on {len(ks)} checks"),
    }


def warmup(bars: Sequence[dict[str, Any]], conds: dict[str, Any], evaluate: Evaluate, offsets: Sequence[int],
           full: Optional[dict[str, np.ndarray]] = None) -> dict[str, Any]:
    """Run the signals on the history from bar s onwards and find how many bars it takes before they
    match the full run for good. The largest such count is the warm-up the strategy needs."""
    full = full or _signals(bars, conds, evaluate)
    n = len(bars)
    worst: Optional[int] = None
    rows = []
    for s in offsets:
        if s >= n - 50:
            continue
        part = _signals(bars[s:], conds, evaluate)
        need = 0
        for name, v in part.items():
            diff = np.nonzero(v != full[name][s:])[0]
            if len(diff):
                need = max(need, int(diff[-1]) + 1)
        settled = need < (n - s) - 1 or need == 0
        rows.append({"start": s, "bars_until_match": need, "settled": settled})
        worst = need if worst is None else max(worst, need)
    return {"needed_bars": worst, "runs": rows}
