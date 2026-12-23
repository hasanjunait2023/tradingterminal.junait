"""Research queries split out of the Engine god-object (2026-12-23, tt/engine-split).

History paging, backtests, optimisation sweeps, the screener and the
technicals/planner read models. Read-only analytics: nothing here places,
modifies or closes an order, and no risk check lives here -- the order path
stays in engine.py (request -> risk.check_order -> worker -> broker).

ResearchMixin is mixed into Engine, so every public name keeps working
exactly as before (``engine.backtest(...)``, ``engine.screen(...)`` ...).
Host contract -- provided by Engine: ``rt()``, ``bars()``, ``instrument()``,
``_call()``, ``_heavy_pool``, ``_screen_cache`` and the optional
``datastore`` attribute. Method bodies moved verbatim; no behaviour change.
"""
from __future__ import annotations

import asyncio
import functools
import logging
import time
from typing import Any, Optional

from . import backtest as bt, market, optimize, planner, technicals
from .db import now_ms
from .models import Side, Tick

log = logging.getLogger("tt.engine")  # same logger as engine.py, on purpose


class ResearchMixin:
    # ----- research: backtests and screener ----------------------------------------------------
    async def history(self, account_id: str, symbol: str, timeframe: str, from_ms: int, to_ms: int, max_bars: int = 200_000) -> list[dict[str, Any]]:
        """Bars between two times, fetched backwards in pages of 5000."""
        ds = getattr(self, "datastore", None)  # local market-data store (datastore.py): used when it covers the range
        if ds is not None:
            local = await ds.history(account_id, symbol, timeframe, from_ms, to_ms, max_bars)
            if local is not None:
                return local
        out: list[dict[str, Any]] = []
        end = to_ms
        while len(out) < max_bars:
            raw = await self.bars(account_id, symbol, timeframe, from_ms, end, 5000, priority="bulk")
            page = [b for b in raw if b["time"] < end] if out else raw
            if not page:
                break
            out = page + out
            if page[0]["time"] <= from_ms or len(raw) < 5000:
                break
            end = page[0]["time"]
        return [b for b in out if from_ms <= b["time"] <= to_ms]

    async def backtest(self, account_id: str, symbol: str, timeframe: str, spec: bt.StrategySpec, from_ms: int, to_ms: int) -> dict[str, Any]:
        rt = self.rt(account_id)
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        t0 = time.perf_counter()
        bars = await self.history(account_id, symbol, timeframe, from_ms, to_ms)
        minute = None
        if spec.magnifier and bt_minutes(timeframe) > 1:
            minute = await self.history(account_id, symbol, "1", from_ms, to_ms + bt_minutes(timeframe) * 60_000, max_bars=600_000)
        from . import realism  # variable spread and real-tick fills from the local store
        extra, real = await realism.prepare(self, account_id, symbol, timeframe, spec, bars, bt_minutes(timeframe) * 60_000)
        res = await asyncio.get_running_loop().run_in_executor(
            self._heavy_pool, functools.partial(bt.run, spec, bars, inst, minute, bt_minutes(timeframe) * 60_000, **extra))
        eq = res.equity
        step = max(1, len(eq) // 1500)  # keep the curve light for the UI
        return {
            "symbol": symbol, "timeframe": timeframe, "bars": len(bars), "minute_bars": len(minute or []),
            "metrics": res.metrics(), "trades": [t.as_dict() for t in res.trades][-2000:],
            "equity": [{"time": t, "equity": round(v, 2)} for t, v in eq[::step]] + ([{"time": eq[-1][0], "equity": round(eq[-1][1], 2)}] if eq else []),
            "elapsed_ms": round((time.perf_counter() - t0) * 1000),
            "realism": real, "costs": realism.costs(res, spec, inst),
        }

    async def optimize(self, account_id: str, symbol: str, timeframe: str, strategy: dict[str, Any],
                       spec: "optimize.OptimizeSpec", from_ms: int, to_ms: int) -> dict[str, Any]:
        rt = self.rt(account_id)
        bt.StrategySpec.model_validate(strategy)  # fail fast on the base strategy
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        t0 = time.perf_counter()
        bars = await self.history(account_id, symbol, timeframe, from_ms, to_ms)
        minute = None
        if strategy.get("magnifier", True) and bt_minutes(timeframe) > 1:
            minute = await self.history(account_id, symbol, "1", from_ms, to_ms + bt_minutes(timeframe) * 60_000, max_bars=600_000)
        fn = optimize.walk_forward if spec.mode == "walk_forward" else optimize.sweep
        out = await asyncio.get_running_loop().run_in_executor(
            self._heavy_pool, functools.partial(fn, strategy, spec, bars, inst, minute, bt_minutes(timeframe) * 60_000))
        out.update({"symbol": symbol, "timeframe": timeframe, "bars": len(bars), "elapsed_ms": round((time.perf_counter() - t0) * 1000)})
        return out

    FANOUT = 4  # analytics read at most this many bar sets at once, so orders never queue behind them

    async def _limited(self, coros: Any) -> list[Any]:
        sem = asyncio.Semaphore(self.FANOUT)

        async def gate(c: Any) -> Any:
            async with sem:
                return await c
        return list(await asyncio.gather(*(gate(c) for c in coros)))

    async def screen(self, account_id: str, symbols: list[str], timeframe: str, condition: Optional[dict[str, Any]] = None) -> list[dict[str, Any]]:
        # Watchlist stats refresh every 30s for ~45 symbols; cache 25s so a second
        # window/panel never doubles the burst on the account pipe.
        cache_key = (account_id, timeframe, tuple(symbols[:200]), str(condition))
        hit = self._screen_cache.get(cache_key)
        if hit and time.monotonic() - hit[0] < 25.0:
            return hit[1]
        async def one(sym: str) -> dict[str, Any]:
            try:
                return market.screen_row(sym, await self.bars(account_id, sym, timeframe, None, None, 300, priority="bulk"), condition)
            except Exception as e:  # noqa: BLE001
                return {"symbol": sym, "error": str(e)}
        rows = list(await self._limited(one(s) for s in symbols[:200]))
        self._screen_cache[cache_key] = (time.monotonic(), rows)
        return rows

    async def technicals(self, account_id: str, symbol: str, timeframe: str) -> dict[str, Any]:
        bars = await self.bars(account_id, symbol, timeframe, None, None, 400, priority="bulk")
        out = technicals.analyse(bars)
        try:
            daily = await self.bars(account_id, symbol, "D", None, None, 5, priority="bulk")
            out["pivots"] = technicals.pivots_from_daily(daily)
        except Exception as e:  # noqa: BLE001 - pivots are optional
            out["pivots"] = None
            log.info("pivots for %s failed: %s", symbol, e)
        out.update({"symbol": symbol, "timeframe": timeframe})
        return out

    async def technicals_mtf(self, account_id: str, symbol: str) -> list[dict[str, Any]]:
        async def one(tf: str) -> dict[str, Any]:
            try:
                r = technicals.rating_only(await self.bars(account_id, symbol, tf, None, None, 300, priority="bulk"))
                return {"timeframe": tf, "rating": r, "label": technicals.label(r)}
            except Exception as e:  # noqa: BLE001
                return {"timeframe": tf, "rating": None, "label": "No data", "error": str(e)}
        return list(await self._limited(one(tf) for tf in technicals.MTF_TIMEFRAMES))

    async def fx_strength(self, account_id: str, timeframe: str = "60", length: int = 200) -> dict[str, Any]:
        """Currency ranking from 28 pairs against their EMA (default 1h EMA 200)."""
        async def vote(pair: str) -> tuple[str, Optional[int]]:
            try:
                return pair, technicals.above_ema(await self.bars(account_id, pair, timeframe, None, None, length + 50, priority="bulk"), length)
            except Exception:  # noqa: BLE001 - a pair the broker does not offer is left out
                return pair, None
        votes = dict(await self._limited(vote(p) for p in technicals.FX_PAIRS))
        return {"timeframe": timeframe, "length": length, "time_ms": now_ms(),
                "pairs_used": sum(v is not None for v in votes.values()), "rows": technicals.fx_strength(votes)}

    async def mtf_trend(self, account_id: str, symbol: str, timeframes: tuple[str, ...] = ("1", "5", "15", "60", "240"),
                        length: int = 200, adx_timeframe: str = "15") -> dict[str, Any]:
        async def one(tf: str) -> tuple[str, Optional[int]]:
            try:
                return tf, technicals.above_ema(await self.bars(account_id, symbol, tf, None, None, length + 50), length)
            except Exception:  # noqa: BLE001
                return tf, None
        per_tf = dict(await self._limited(one(tf) for tf in timeframes))
        try:
            adx = technicals.adx_last(await self.bars(account_id, symbol, adx_timeframe, None, None, 200, priority="bulk"))
        except Exception:  # noqa: BLE001
            adx = None
        out = technicals.mtf_trend(per_tf, adx)
        out.update({"symbol": symbol, "length": length, "adx_timeframe": adx_timeframe, "time_ms": now_ms()})
        return out

    async def instrument_info(self, account_id: str, symbol: str) -> dict[str, Any]:
        rt = self.rt(account_id)
        bsym = rt.broker_symbol(symbol)
        inst = await self.instrument(rt, bsym)
        tick: Tick = await self._call(rt, "tick", bsym)
        info = rt.info
        return {"instrument": inst.model_dump(), "point": inst.point, "pip_size": planner.pip_size(inst),
                "bid": tick.bid, "ask": tick.ask, "time_ms": tick.time_ms,
                "balance": info.balance if info else None, "equity": info.equity if info else None,
                "leverage": info.leverage if info else None, "currency": info.currency if info else "USD"}

    async def plan(self, account_id: str, symbol: str, req: "planner.PlanRequest") -> dict[str, Any]:
        rt = self.rt(account_id)
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        info = rt.info
        if info is None and req.balance is None:
            raise ValueError("the account is not connected; enter a balance")
        bal = info.balance if info else 0.0
        return planner.plan(req, inst, bal, info.leverage if info else 0, info.currency if info else "USD")

    async def level_price(self, account_id: str, symbol: str, side: Side, entry: float, kind: str, value: float,
                          volume: float, role: str) -> float:
        rt = self.rt(account_id)
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        equity = rt.info.equity if rt.info else 0.0
        return planner.price_from_offset(inst, side, entry, kind, value, volume, equity, role)

    async def strength(self, account_id: str, timeframe: str = "1D") -> dict[str, Any]:
        pairs = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY", "GBPJPY",
                 "AUDJPY", "EURAUD", "EURCHF", "GBPCHF", "CADJPY", "AUDNZD", "EURCAD", "GBPAUD", "NZDJPY", "CHFJPY"]
        rows = await self.screen(account_id, pairs, timeframe)
        changes = {r["symbol"]: r["change_pct"] for r in rows if "change_pct" in r}
        return {"pairs": changes, "currencies": market.currency_strength(changes)}


def bt_minutes(timeframe: str) -> int:
    from .brokers.base import TIMEFRAME_MINUTES, normalize_timeframe

    return TIMEFRAME_MINUTES.get(normalize_timeframe(timeframe), 1)
