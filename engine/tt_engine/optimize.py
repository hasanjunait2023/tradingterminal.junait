"""Parameter sweep and walk-forward for the rule backtester.

A sweep runs one backtest per combination of up to two parameters (a grid, shown as a heatmap). A
walk-forward splits the history into consecutive windows: each window is tuned on its first part
(in-sample) and then traded, untouched, on the part right after it (out-of-sample). Only the
out-of-sample trades count in the result, so an edge that exists only because it was fitted to the
past shows up as a weak out-of-sample score. Parameters are dotted paths into the strategy, such as
"stop.atr", "target.r", "risk_pct", or "long.right.value" for a number inside a condition.
"""
from __future__ import annotations

import itertools
import math
from typing import Any, Literal, Optional, Sequence

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import backtest as bt
from .models import Instrument

MAX_RUNS = 400
METRICS = ("net", "profit_factor", "expectancy", "avg_r", "sharpe_per_trade", "win_rate")


class Param(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    path: str = Field(min_length=1, max_length=80)
    values: list[float] = Field(min_length=1, max_length=40)

    @field_validator("path")
    @classmethod
    def plain(cls, v: str) -> str:
        if not all((part.isidentifier() and not part.startswith("_")) or part.isdigit() for part in v.split(".")):
            raise ValueError("path must be dotted names, like stop.atr")
        return v


class OptimizeSpec(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    params: list[Param] = Field(min_length=1, max_length=2)
    metric: Literal[METRICS] = "net"  # type: ignore[valid-type]
    min_trades: int = Field(5, ge=0, le=1000)
    mode: Literal["sweep", "walk_forward"] = "sweep"
    folds: int = Field(4, ge=2, le=12)
    in_sample_pct: float = Field(70.0, ge=40, le=90)


def _set(d: dict[str, Any], path: str, value: Any) -> None:
    """Write value at a dotted path; a path that runs through a number or text, or indexes a list
    out of range, is a ValueError (a 400 for the caller), never a crash."""
    keys = path.split(".")
    cur: Any = d
    try:
        for k in keys[:-1]:
            if isinstance(cur, list):
                cur = cur[int(k)]
            elif isinstance(cur, dict) and not k.isdigit():
                if cur.get(k) is None:
                    cur[k] = {}
                cur = cur[k]
            else:
                raise ValueError
        last = keys[-1]
        if isinstance(cur, list):
            cur[int(last)] = value
        elif isinstance(cur, dict) and not last.isdigit():
            cur[last] = value
        else:
            raise ValueError
    except (ValueError, TypeError, IndexError, KeyError):
        raise ValueError(f"bad parameter path {path}") from None


def _variant(base: dict[str, Any], combo: dict[str, float]) -> bt.StrategySpec:
    import copy
    d = copy.deepcopy(base)
    for path, v in combo.items():
        _set(d, path, int(v) if float(v).is_integer() and path.endswith(("len", "swing", "length", "period")) else v)
    return bt.StrategySpec.model_validate(d)


def _score(m: dict[str, Any], metric: str, min_trades: int) -> float:
    if m["trades"] < max(min_trades, 1):
        return -math.inf
    v = m[metric]
    return 1e9 if v == math.inf else float(v)


def combos(params: Sequence[Param]) -> list[dict[str, float]]:
    grid = [dict(zip([p.path for p in params], vals)) for vals in itertools.product(*[p.values for p in params])]
    if len(grid) > MAX_RUNS:
        raise ValueError(f"{len(grid)} combinations; keep it to {MAX_RUNS} or fewer")
    return grid


def sweep(base: dict[str, Any], opt: OptimizeSpec, bars: Sequence[dict], inst: Instrument,
          minute: Optional[Sequence[dict]] = None, bar_ms: int = 0) -> dict[str, Any]:
    rows = []
    mt = minute_index(minute)
    for combo in combos(opt.params):
        try:
            m = bt.run(_variant(base, combo), bars, inst, minute, bar_ms, minute_times=mt).metrics()
            rows.append({"params": combo, "metrics": _clean(m), "score": _score(m, opt.metric, opt.min_trades)})
        except ValueError as e:
            rows.append({"params": combo, "error": str(e)[:200], "score": -math.inf})
    best = max(rows, key=lambda r: r["score"]) if rows else None
    for r in rows:
        r["score"] = None if r["score"] == -math.inf else r["score"]
    return {"mode": "sweep", "metric": opt.metric, "params": [p.path for p in opt.params],
            "axes": [p.values for p in opt.params], "rows": rows,
            "best": best["params"] if best and best["score"] is not None else None}


MIN_TEST_BARS = 100
WARMUP_BARS = 500  # bars before each test window that only warm up indicators (past data, no trading)


def minute_index(minute: Optional[Sequence[dict]]) -> Optional[np.ndarray]:
    return np.array([int(b["time"]) for b in minute], dtype=np.int64) if minute else None


def walk_forward(base: dict[str, Any], opt: OptimizeSpec, bars: Sequence[dict], inst: Instrument,
                 minute: Optional[Sequence[dict]] = None, bar_ms: int = 0) -> dict[str, Any]:
    n = len(bars)
    win = n // opt.folds
    if win < 50:
        raise ValueError("not enough bars for this many folds; use more days or fewer folds")
    split = int(win * opt.in_sample_pct / 100)
    if win - split < MIN_TEST_BARS:
        raise ValueError(f"each test window has only {win - split} bars; need at least {MIN_TEST_BARS}: "
                         "use more days, fewer folds or a lower in-sample share")
    grid = combos(opt.params)
    mt = minute_index(minute)
    folds = []
    oos_trades: list[dict[str, Any]] = []
    equity = float(base.get("initial", 10_000.0))
    curve: list[dict[str, Any]] = []
    is_net = oos_net = 0.0
    is_bars = oos_bars = 0
    for f in range(opt.folds):
        a, z = f * win, (f + 1) * win if f < opt.folds - 1 else n
        train, test = bars[a:a + split], bars[a + split:z]
        best_combo, best_score, best_m = None, -math.inf, None
        for combo in grid:
            try:
                m = bt.run(_variant(base, combo), train, inst, minute, bar_ms, minute_times=mt).metrics()
            except ValueError:
                continue
            sc = _score(m, opt.metric, opt.min_trades)
            if sc > best_score:
                best_combo, best_score, best_m = combo, sc, m
        if best_combo is None:
            folds.append({"fold": f + 1, "params": None, "note": "no setting reached the minimum trades in-sample"})
            continue
        spec = _variant(base, best_combo).model_copy(update={"initial": equity})
        warm = min(a + split, WARMUP_BARS)
        res = bt.run(spec, bars[a + split - warm:z], inst, minute, bar_ms, trade_from=warm, minute_times=mt)
        m = res.metrics()
        is_net += best_m["net_pct"]
        oos_net += m["net_pct"]
        is_bars += len(train)
        oos_bars += len(test)
        for t in res.trades:
            if t.exit_time:
                oos_trades.append(t.as_dict())
        test_start = int(test[0]["time"])
        curve += [{"time": t, "equity": round(v, 2)} for t, v in res.equity if t >= test_start]
        equity = m["final_equity"]
        folds.append({"fold": f + 1, "params": best_combo, "in_sample": _clean(best_m), "out_of_sample": _clean(m),
                      "train": [int(train[0]["time"]), int(train[-1]["time"])], "test": [test_start, int(test[-1]["time"])]})
    initial = float(base.get("initial", 10_000.0))
    wins = [t for t in oos_trades if t["pnl"] > 0]
    gp = sum(t["pnl"] for t in wins)
    gl = -sum(t["pnl"] for t in oos_trades if t["pnl"] <= 0)
    is_rate = is_net / is_bars if is_bars else 0.0
    oos_rate = oos_net / oos_bars if oos_bars else 0.0
    return {
        "mode": "walk_forward", "metric": opt.metric, "params": [p.path for p in opt.params], "folds": folds,
        "out_of_sample": {"trades": len(oos_trades), "net": round(equity - initial, 2), "net_pct": round((equity / initial - 1) * 100, 2),
                          "win_rate": round(len(wins) / len(oos_trades) * 100, 2) if oos_trades else 0.0,
                          "profit_factor": round(gp / gl, 3) if gl > 0 else None},
        # out-of-sample return per bar as a share of the tuned in-sample return per bar (windows have
        # different lengths, so totals can't be compared); well below 50% hints at overfitting
        "efficiency_pct": round(oos_rate / is_rate * 100, 1) if is_rate > 0 else None,
        "trades": oos_trades[-2000:], "equity": curve[:: max(1, len(curve) // 1500)],
    }


def _clean(m: dict[str, Any]) -> dict[str, Any]:
    return {k: (None if isinstance(v, float) and math.isinf(v) else v) for k, v in m.items()}
