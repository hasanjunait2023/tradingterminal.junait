"""Crypto derivatives data from Binance USD-M futures public endpoints (free, no key, read-only):
mark/index price, premium (basis), funding, open interest and its history, long/short account
ratio, taker buy/sell ratio and 24h volume. Liquidations stream through the order-flow module.
"""
from __future__ import annotations

import asyncio
import time
from typing import Any, Optional

import httpx

FAPI = "https://fapi.binance.com"
DEFAULT_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "BNBUSDT", "DOGEUSDT"]


def _f(x: Any) -> Optional[float]:
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def summarize(symbol: str, premium: dict, oi: dict, ticker: dict, oi_hist: list, ls: list, taker: list) -> dict[str, Any]:
    """Pure: raw Binance responses -> one row. Tested with recorded shapes."""
    mark, index = _f(premium.get("markPrice")), _f(premium.get("indexPrice"))
    funding = _f(premium.get("lastFundingRate"))
    oi_base = _f(oi.get("openInterest"))
    hist = [(int(h["timestamp"]), _f(h.get("sumOpenInterestValue"))) for h in oi_hist if h.get("sumOpenInterestValue") is not None]
    oi_usd = oi_base * mark if oi_base is not None and mark else None
    oi_chg = None
    if len(hist) >= 2 and hist[0][1]:
        oi_chg = (hist[-1][1] - hist[0][1]) / hist[0][1] * 100
    return {
        "symbol": symbol,
        "mark": mark, "index": index,
        "premium_pct": (mark - index) / index * 100 if mark and index else None,
        "funding_pct": funding * 100 if funding is not None else None,
        "funding_apr_pct": funding * 100 * 3 * 365 if funding is not None else None,  # 8-hour funding
        "next_funding_ms": int(premium.get("nextFundingTime") or 0) or None,
        "open_interest": oi_base, "open_interest_usd": oi_usd, "oi_change_pct": oi_chg,
        "oi_history": [[t, v] for t, v in hist],
        "volume_24h_usd": _f(ticker.get("quoteVolume")), "change_24h_pct": _f(ticker.get("priceChangePercent")),
        "long_short_ratio": _f(ls[-1].get("longShortRatio")) if ls else None,
        "taker_buy_sell_ratio": _f(taker[-1].get("buySellRatio")) if taker else None,
    }


class CryptoDerivs:
    def __init__(self, ttl_s: float = 15.0) -> None:
        self.ttl = ttl_s
        self._cache: dict[str, tuple[float, dict]] = {}

    async def _one(self, c: httpx.AsyncClient, symbol: str, period: str) -> dict[str, Any]:
        q = {"symbol": symbol}
        h = {"symbol": symbol, "period": period, "limit": 48}
        r = await asyncio.gather(
            c.get(f"{FAPI}/fapi/v1/premiumIndex", params=q), c.get(f"{FAPI}/fapi/v1/openInterest", params=q),
            c.get(f"{FAPI}/fapi/v1/ticker/24hr", params=q), c.get(f"{FAPI}/futures/data/openInterestHist", params=h),
            c.get(f"{FAPI}/futures/data/globalLongShortAccountRatio", params=h),
            c.get(f"{FAPI}/futures/data/takerlongshortRatio", params=h))
        for x in r:
            x.raise_for_status()
        return summarize(symbol, *(x.json() for x in r))

    async def snapshot(self, symbols: list[str], period: str = "1h") -> list[dict[str, Any]]:
        now = time.monotonic()
        key = f"{','.join(symbols)}|{period}"
        hit = self._cache.get(key)
        if hit and now - hit[0] < self.ttl:
            return hit[1]
        async with httpx.AsyncClient(timeout=10) as c:
            rows = await asyncio.gather(*(self._one(c, s, period) for s in symbols), return_exceptions=True)
        out = [r if isinstance(r, dict) else {"symbol": s, "error": "data unavailable — retry"} for s, r in zip(symbols, rows)]  # plain: raw httpx text carries URLs
        self._cache[key] = (now, out)
        return out
