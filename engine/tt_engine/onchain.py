"""Basic BTC on-chain stats from the mempool.space public API (free, no key, read-only):
block height, mempool size, recommended fees, hashrate, difficulty and the next
difficulty adjustment. Fetched by the engine (the renderer CSP allows only the local
engine), cached briefly, each upstream call isolated so one failure never blanks the
rest. SOPR / realized-cap / supply-in-profit class metrics need paid data
(Glassnode etc.) and are deliberately not faked here.
"""
from __future__ import annotations

import asyncio
import time
from typing import Any, Optional

import httpx

BASE = "https://mempool.space/api"
SOURCE = "mempool.space"


def _f(x: Any) -> Optional[float]:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if v == v and abs(v) != float("inf") else None


def summarize(height: Any, mempool: Any, fees: Any, mining: Any, adjustment: Any,
              fetched_at_ms: int, errors: Optional[list[str]] = None) -> dict[str, Any]:
    """Pure: raw mempool.space responses (any may be None) -> one honest payload.
    Missing/invalid fields stay None; nothing is estimated or carried over."""
    mp = mempool if isinstance(mempool, dict) else {}
    fe = fees if isinstance(fees, dict) else {}
    mi = mining if isinstance(mining, dict) else {}
    ad = adjustment if isinstance(adjustment, dict) else {}
    h = _f(height)
    return {
        "source": SOURCE,
        "fetched_at_ms": fetched_at_ms,
        "block_height": int(h) if h is not None and h > 0 else None,
        "mempool_count": int(_f(mp.get("count"))) if _f(mp.get("count")) is not None else None,
        "mempool_vsize": int(_f(mp.get("vsize"))) if _f(mp.get("vsize")) is not None else None,
        "mempool_total_fee_sat": int(_f(mp.get("total_fee"))) if _f(mp.get("total_fee")) is not None else None,
        "fees_sat_vb": {
            "fastest": _f(fe.get("fastestFee")),
            "half_hour": _f(fe.get("halfHourFee")),
            "hour": _f(fe.get("hourFee")),
            "economy": _f(fe.get("economyFee")),
            "minimum": _f(fe.get("minimumFee")),
        },
        "hashrate_hs": _f(mi.get("currentHashrate")),
        "difficulty": _f(mi.get("currentDifficulty")),
        "difficulty_adjustment": {
            "progress_pct": _f(ad.get("progressPercent")),
            "change_pct": _f(ad.get("difficultyChange")),
            "remaining_blocks": int(_f(ad.get("remainingBlocks"))) if _f(ad.get("remainingBlocks")) is not None else None,
            "estimated_retarget_ms": int(_f(ad.get("estimatedRetargetDate"))) if _f(ad.get("estimatedRetargetDate")) else None,
        },
        "errors": list(errors or []),
    }


class OnChainStats:
    def __init__(self, ttl_s: float = 55.0) -> None:
        self.ttl = ttl_s
        self._cache: Optional[tuple[float, dict]] = None

    async def snapshot(self, force: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        if not force and self._cache and now - self._cache[0] < self.ttl:
            return self._cache[1]
        paths = {
            "block height": "/blocks/tip/height",
            "mempool": "/mempool",
            "fees": "/v1/fees/recommended",
            "hashrate": "/v1/mining/hashrate/3d",
            "difficulty adjustment": "/v1/difficulty-adjustment",
        }
        async with httpx.AsyncClient(timeout=10) as c:
            results = await asyncio.gather(
                *(c.get(BASE + p) for p in paths.values()), return_exceptions=True)
        raw: dict[str, Any] = {}
        errors: list[str] = []
        for label, r in zip(paths, results):
            try:
                if isinstance(r, BaseException):
                    raise r
                r.raise_for_status()
                raw[label] = r.json()
            except Exception:
                raw[label] = None
                errors.append(label)  # plain label only: raw httpx text carries URLs
        out = summarize(raw["block height"], raw["mempool"], raw["fees"], raw["hashrate"],
                        raw["difficulty adjustment"], int(time.time() * 1000), errors)
        self._cache = (now, out)
        return out
