"""Monte Carlo on a backtest's trades: how bad could it have been with the same edge?

Two ways to resample the closed trades:
- "shuffle": the same trades in a random order. The net result never changes; the drawdown and the
  losing streak do. This answers "was my max drawdown just lucky ordering?".
- "bootstrap": draw trades with replacement. Both the result and the drawdown vary, so it shows a
  range of outcomes for the same win rate and payoff.
Trades are replayed either as money (each P/L added as it was) or as R multiples at a fixed risk
percent of current equity (compounding, the way the live ticket sizes trades), which is closer to how
the account would really have grown.
"""
from __future__ import annotations

from typing import Literal, Optional, Sequence

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

PCTS = (5, 25, 50, 75, 95)
MAX_CELLS = 4_000_000  # runs x trades; keeps one request well under 1 GB of working memory


class MonteCarloRequest(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    pnls: list[float] = Field(default_factory=list, max_length=20_000)
    r: Optional[list[float]] = Field(None, max_length=20_000)  # R multiples; with risk_pct, compounding
    initial: float = Field(10_000.0, gt=0)
    risk_pct: float = Field(1.0, gt=0, le=10)
    method: Literal["shuffle", "bootstrap"] = "bootstrap"
    runs: int = Field(2_000, ge=100, le=20_000)
    dd_limit_pct: float = Field(20.0, gt=0, le=100)  # account rule: max drawdown
    target_pct: Optional[float] = Field(None, gt=0, le=1_000)  # e.g. a prop challenge target
    paths: int = Field(30, ge=0, le=100)  # sample equity paths to draw
    seed: Optional[int] = None

    @model_validator(mode="after")
    def has_trades(self) -> "MonteCarloRequest":
        n = len(self.r) if self.r is not None else len(self.pnls)
        if n < 5:
            raise ValueError("need at least 5 closed trades")
        if self.runs * n > MAX_CELLS:
            raise ValueError(f"runs x trades must stay under {MAX_CELLS:,}; use fewer runs ({MAX_CELLS // n} at most here)")
        return self


def _drawdowns(eq: np.ndarray) -> np.ndarray:
    peak = np.maximum.accumulate(eq, axis=1)
    return ((peak - eq) / peak * 100).max(axis=1)


def _streaks(losing: np.ndarray) -> np.ndarray:
    out = np.zeros(losing.shape[0], dtype=int)
    cur = np.zeros(losing.shape[0], dtype=int)
    for k in range(losing.shape[1]):
        cur = np.where(losing[:, k], cur + 1, 0)
        out = np.maximum(out, cur)
    return out


def simulate(req: MonteCarloRequest) -> dict:
    rng = np.random.default_rng(req.seed)
    use_r = req.r is not None
    base = np.asarray(req.r if use_r else req.pnls, dtype=float)
    n = len(base)
    if req.method == "shuffle":
        idx = np.argsort(rng.random((req.runs, n)), axis=1)
    else:
        idx = rng.integers(0, n, size=(req.runs, n))
    seq = base[idx]
    if use_r:
        growth = 1.0 + seq * req.risk_pct / 100.0
        growth = np.maximum(growth, 0.0)
        eq = req.initial * np.cumprod(growth, axis=1)
    else:
        eq = req.initial + np.cumsum(seq, axis=1)
    eq = np.concatenate([np.full((req.runs, 1), req.initial), eq], axis=1)
    eq = np.maximum(eq, 0.0)
    final_pct = (eq[:, -1] / req.initial - 1) * 100
    dd = _drawdowns(np.maximum(eq, 1e-9))
    streak = _streaks(seq < 0)
    pct = lambda a: {str(p): round(float(np.percentile(a, p)), 2) for p in PCTS}  # noqa: E731
    out = {
        "runs": req.runs, "trades": n, "method": req.method, "basis": "r" if use_r else "money",
        "final_return_pct": pct(final_pct), "max_dd_pct": pct(dd), "losing_streak": pct(streak),
        "prob_loss": round(float((final_pct < 0).mean() * 100), 2),
        "prob_dd_limit": round(float((dd >= req.dd_limit_pct).mean() * 100), 2),
        "dd_limit_pct": req.dd_limit_pct,
    }
    if req.target_pct is not None:
        # reached the target before breaching the drawdown limit, as a prop challenge scores it
        peak = np.maximum.accumulate(eq, axis=1)
        breach = ((peak - eq) / np.maximum(peak, 1e-9) * 100) >= req.dd_limit_pct
        hit = eq >= req.initial * (1 + req.target_pct / 100)
        first_breach = np.where(breach.any(axis=1), breach.argmax(axis=1), eq.shape[1])
        first_hit = np.where(hit.any(axis=1), hit.argmax(axis=1), eq.shape[1] + 1)
        out["target_pct"] = req.target_pct
        out["prob_target_first"] = round(float((first_hit < first_breach).mean() * 100), 2)
    if req.paths:
        step = max(1, eq.shape[1] // 200)
        order = np.argsort(final_pct)
        pick = order[np.linspace(0, req.runs - 1, min(req.paths, req.runs)).astype(int)]
        out["paths"] = [[round(float(v), 2) for v in eq[i, ::step]] for i in pick]
        out["median_path"] = [round(float(v), 2) for v in np.median(eq, axis=0)[::step]]
    return out


def from_trades(trades: Sequence[dict]) -> tuple[list[float], Optional[list[float]]]:
    """P/L and (when every trade has one) R multiples of closed backtest trades."""
    closed = [t for t in trades if t.get("exit_time")]
    pnls = [float(t["pnl"]) for t in closed]
    rs = [t.get("r") for t in closed]
    return pnls, ([float(x) for x in rs] if rs and all(isinstance(x, (int, float)) for x in rs) else None)
