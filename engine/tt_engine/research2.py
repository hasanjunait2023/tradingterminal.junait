"""Routes for the research additions: local market-data store (/data/*), the look-ahead and repaint
checker (/backtest/repaint) and paper forward tests (/forward/*)."""
from __future__ import annotations

from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import backtest as bt
from . import conditions as cnd
from . import datastore, forward, repaint


class RepaintBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str
    symbol: str = Field(..., min_length=1, max_length=40)
    timeframe: str = "15"
    from_ms: int
    to_ms: int
    strategy: dict[str, Any]
    checks: int = Field(40, ge=5, le=200)


def register(app: Any, engine: Any, deps: list[Any], start: bool = True) -> None:
    from .server import heavy

    datastore.register(app, engine, deps, start)
    forward.register(app, engine, deps, start)

    @app.post("/backtest/repaint", dependencies=deps)
    async def run_repaint(body: RepaintBody):
        if body.to_ms <= body.from_ms:
            raise HTTPException(400, "to must be after from")
        if body.account_id not in engine.accounts:
            raise HTTPException(404, f"no account {body.account_id}")
        try:
            spec = bt.StrategySpec.model_validate(body.strategy)
        except ValueError as e:
            raise HTTPException(400, str(e)[:400]) from e
        bars = await engine.history(body.account_id, body.symbol, body.timeframe, body.from_ms, body.to_ms)
        if len(bars) < 60:
            raise HTTPException(400, f"only {len(bars)} bars in this range; the check needs at least 60")
        conds = {k: getattr(spec, k) for k in repaint.SIGNALS}
        try:
            out = await heavy(repaint.check, bars, conds, body.checks)
        except cnd.ConditionError as e:
            raise HTTPException(400, str(e)) from e
        out.update({"symbol": body.symbol, "timeframe": body.timeframe})
        return out
