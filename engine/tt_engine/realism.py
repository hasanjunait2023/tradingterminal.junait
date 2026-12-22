"""Backtest realism from the local market-data store: variable spread and real-tick stop/target fills.

Variable spread (spread_mode "variable"): each entry pays the spread seen at that bar's open, taken from
stored quotes (median ask - bid within a minute either side of the open). Bars with no quotes there use a
time-of-day profile (median spread per UTC hour, learned from every stored quote of the symbol); with
no quotes at all the strategy's fixed spread is used. The result says how many entries used each.

Real-tick fills (fills "ticks"): while a trade is open, stop and target are checked tick by tick against
stored bid ticks inside each bar. A stop fills at the first tick at or beyond it (so a jump through the
stop costs the real gap); a target fills at its price. Bars without stored ticks fall back to the
one-minute magnifier. Ticks are bid prices, like the bars; the spread is paid once, on entry.
"""
from __future__ import annotations

import asyncio
from typing import Any, Optional, Sequence

import numpy as np

from . import backtest as bt
from .models import Instrument
from .sizing import money_per_price_unit

MIN = 60_000
MIN_PROFILE_SAMPLES = 20


def spread_profile(times: np.ndarray, spreads: np.ndarray) -> Optional[np.ndarray]:
    """Median spread per UTC hour (24 values); hours with few samples take the overall median."""
    ok = np.isfinite(spreads) & (spreads >= 0)
    times, spreads = times[ok], spreads[ok]
    if len(spreads) < MIN_PROFILE_SAMPLES:
        return None
    overall = float(np.median(spreads))
    hours = (times // 3_600_000) % 24
    prof = np.full(24, overall)
    for hr in range(24):
        s = spreads[hours == hr]
        if len(s) >= MIN_PROFILE_SAMPLES:
            prof[hr] = float(np.median(s))
    return prof


def bar_spreads(bar_times: np.ndarray, q_times: np.ndarray, q_spreads: np.ndarray, profile: Optional[np.ndarray],
                fixed: float, window_ms: int = MIN) -> tuple[np.ndarray, dict[str, int]]:
    """Spread at each bar's open: quotes near the open, else the hour profile, else the fixed spread."""
    out = np.full(len(bar_times), float(fixed))
    used = {"quotes": 0, "profile": 0, "fixed": 0}
    ok = np.isfinite(q_spreads) & (q_spreads >= 0)
    q_times, q_spreads = q_times[ok], q_spreads[ok]
    lo = np.searchsorted(q_times, bar_times - window_ms, "left")
    hi = np.searchsorted(q_times, bar_times + window_ms, "right")
    for i, t in enumerate(bar_times):
        if hi[i] > lo[i]:
            out[i] = float(np.median(q_spreads[lo[i]:hi[i]]))
            used["quotes"] += 1
        elif profile is not None:
            out[i] = float(profile[int((t // 3_600_000) % 24)])
            used["profile"] += 1
        else:
            used["fixed"] += 1
    return out, used


def make_tick_hit(bar_times: np.ndarray, bar_ms: int, t_times: np.ndarray, t_px: np.ndarray):
    """tick_hit(i, side, sl, tp) for bt.run: the first stop/target touch inside bar i from real ticks,
    None when neither is touched, False when bar i has no ticks (the bars then decide)."""
    starts = np.searchsorted(t_times, bar_times, "left")
    ends = np.searchsorted(t_times, bar_times + bar_ms, "left")

    def tick_hit(i: int, side: int, sl: float, tp: Optional[float]) -> Any:
        a, z = int(starts[i]), int(ends[i])
        if z <= a:
            return False
        p = t_px[a:z]
        s_idx = np.nonzero(p <= sl if side > 0 else p >= sl)[0]
        t_idx = np.nonzero(p >= tp if side > 0 else p <= tp)[0] if tp is not None else np.zeros(0, int)
        s = int(s_idx[0]) if len(s_idx) else None
        g = int(t_idx[0]) if len(t_idx) else None
        if s is None and g is None:
            return None
        if g is not None and (s is None or g < s):
            return "target", float(tp), int(t_times[a + g])  # type: ignore[arg-type]
        return "stop", float(p[s]), int(t_times[a + s])  # type: ignore[index]

    return tick_hit


def costs(res: bt.Result, spec: bt.StrategySpec, inst: Instrument) -> dict[str, Any]:
    """Money spent on each cost over the closed trades, and as a share of gross profit."""
    vpu = money_per_price_unit(inst, 1.0)
    closed = [t for t in res.trades if t.exit_time]
    spread = sum(t.spread * vpu * t.volume for t in closed)
    slip = sum(spec.slippage * vpu * t.volume * (1 if t.reason == "target" else 2) for t in closed)
    comm = sum(t.commission for t in closed)
    swap = sum(t.swap for t in closed)  # signed: positive = credited
    gross_before = sum(t.pnl for t in closed) + spread + slip + comm - swap
    total = spread + slip + comm - swap
    return {"spread": round(spread, 2), "slippage": round(slip, 2), "commission": round(comm, 2), "swap": round(swap, 2),
            "total": round(total, 2), "pnl_before_costs": round(gross_before, 2),
            "avg_spread": round(sum(t.spread for t in closed) / len(closed), 6) if closed else None,
            "share_of_gross_pct": round(total / gross_before * 100, 1) if gross_before > 0 else None}


async def prepare(engine: Any, account_id: str, symbol: str, timeframe: str, spec: bt.StrategySpec,
                  bars: Sequence[dict[str, Any]], bar_ms: int) -> tuple[dict[str, Any], dict[str, Any]]:
    """Extra keyword arguments for bt.run and a description of what was used."""
    info: dict[str, Any] = {"spread_mode": spec.spread_mode, "fills": spec.fills,
                            "data_source": getattr(engine, "_hist_source", {}).pop((account_id, symbol, timeframe), "broker")}
    extra: dict[str, Any] = {}
    filler = getattr(engine, "datastore", None)
    if not bars or (spec.spread_mode == "fixed" and spec.fills == "bars"):
        return extra, info
    if filler is None:
        info["note"] = "no local data store; fixed spread and bar fills used"
        return extra, info
    from .datastore import source_key
    rt = engine.rt(account_id)
    src, bsym = source_key(rt.cfg), rt.broker_symbol(symbol)
    store = filler.store
    times = np.array([int(b["time"]) for b in bars], dtype=np.int64)
    a, z = int(times[0]) - MIN, int(times[-1]) + bar_ms
    if spec.spread_mode == "variable":
        def load() -> tuple[np.ndarray, np.ndarray, Optional[np.ndarray]]:
            tt, bid, ask = store.ticks(src, bsym, a, z)
            pt, ps = store.recent_spreads(src, bsym)
            return tt, ask - bid, spread_profile(pt, ps)
        qt, qs, prof = await asyncio.to_thread(load)
        spreads, used = bar_spreads(times, qt, qs, prof, spec.spread)
        extra["spreads"] = spreads
        info["spread_used"] = used
        info["spread_profile"] = [round(float(x), 6) for x in prof] if prof is not None else None
        info["avg_bar_spread"] = round(float(spreads.mean()), 6)
    if spec.fills == "ticks":
        tt, bid, _ask = await asyncio.to_thread(store.ticks, src, bsym, a, z)
        if len(tt):
            extra["tick_hit"] = make_tick_hit(times, bar_ms, tt, bid)
            info["ticks_used"] = int(len(tt))
            first = int(np.searchsorted(times, tt[0], "right")) - 1
            info["tick_bars_from"] = int(times[max(0, first)])
        else:
            info["ticks_used"] = 0
            info["note"] = "no stored ticks in this range: bar fills used (backfill ticks in Data manager)"
    return extra, info
