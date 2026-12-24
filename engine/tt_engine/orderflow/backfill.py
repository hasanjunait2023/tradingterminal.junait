"""Binance historical trades backfill: aggregated trades (aggTrades REST) for a time range, written to a
recorder session so the range can be replayed through the footprint.

Paging follows Binance's documented rules: the first request uses startTime/endTime inside one hour
(an empty hour moves to the next), later requests page by fromId (inclusive) with limit=1000 until a
trade passes the range end. Requests are paced to stay far under the IP weight limit (futures
aggTrades costs 20 of 2400 per minute; spot costs 4 of 6000) and HTTP 429/418 waits for Retry-After.

Public market data only: no key, no account. The HTTP client is injected, so tests use a mocked transport.
"""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

import httpx

from .core import Trade
from .recorder import SessionWriter, make_session_id, session_path

log = logging.getLogger(__name__)

HOUR_MS = 3_600_000
MAX_RANGE_MS = 7 * 86_400_000
REST = {"binance-futures": "https://fapi.binance.com/fapi/v1", "binance-spot": "https://api.binance.com/api/v3"}
PACE_S = {"binance-futures": 0.6, "binance-spot": 0.15}


class BackfillError(Exception):
    pass


async def fetch_agg_trades(client: httpx.AsyncClient, rest: str, symbol: str, start_ms: int, end_ms: int,
                           on_page: Callable[[list[Trade], int], Any], max_requests: int = 3000, pace_s: float = 0.6,
                           sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                           cancelled: Callable[[], bool] = lambda: False) -> dict[str, Any]:
    """Pages aggTrades for [start_ms, end_ms]. Calls on_page(trades, last_time_ms) per page.
    Returns {"requests", "trades", "complete", "last_ms"}."""
    if end_ms <= start_ms:
        raise BackfillError("the end must be after the start")
    url = f"{rest}/aggTrades"
    window = start_ms
    from_id: Optional[int] = None
    requests = total = 0
    last_ms = start_ms
    complete = False
    retries = 0
    while requests < max_requests and not cancelled():
        if from_id is None:
            params: dict[str, Any] = {"symbol": symbol, "startTime": window,
                                      "endTime": min(end_ms, window + HOUR_MS - 1), "limit": 1000}
        else:
            params = {"symbol": symbol, "fromId": from_id, "limit": 1000}
        r = await client.get(url, params=params)
        requests += 1
        if r.status_code in (418, 429):
            retries += 1
            if retries > 5:
                raise BackfillError(f"Binance kept rate-limiting (HTTP {r.status_code})")
            wait = float(r.headers.get("Retry-After") or 30)
            await sleep(min(max(wait, 1.0), 300.0))
            continue
        if r.status_code >= 400:
            try:
                msg = r.json().get("msg", "")
            except ValueError:
                msg = r.text[:200]
            raise BackfillError(f"Binance answered HTTP {r.status_code}: {msg}")
        retries = 0
        rows = r.json()
        if not isinstance(rows, list):
            raise BackfillError("unexpected answer from Binance")
        if not rows:
            if from_id is None:
                window += HOUR_MS
                if window > end_ms:
                    complete = True
                    break
                await sleep(pace_s)
                continue
            complete = True  # paged past the newest trade
            break
        trades = [Trade(int(x["T"]), float(x["p"]), float(x["q"]), not x["m"]) for x in rows]
        keep = [t for t in trades if start_ms <= t.time_ms <= end_ms]
        last_ms = trades[-1].time_ms
        if keep:
            total += len(keep)
            on_page(keep, last_ms)
        if last_ms >= end_ms:
            complete = True
            break
        if len(rows) < 1000:
            if from_id is None and min(end_ms, window + HOUR_MS - 1) < end_ms:
                window += HOUR_MS  # this hour is done; the next request starts the next hour
                from_id = None
                await sleep(pace_s)
                continue
            complete = True  # reached the newest trade
            break
        from_id = int(rows[-1]["a"]) + 1
        await sleep(pace_s)
    return {"requests": requests, "trades": total, "complete": complete, "last_ms": last_ms}


@dataclass
class BackfillJob:
    id: str
    source: str
    symbol: str
    start_ms: int
    end_ms: int
    session_id: str
    status: str = "running"
    detail: str = ""
    trades: int = 0
    requests: int = 0
    progress: float = 0.0
    task: Optional[asyncio.Task] = None
    cancel: bool = False
    started: float = field(default_factory=time.time)

    def info(self) -> dict[str, Any]:
        return {"id": self.id, "source": self.source, "symbol": self.symbol, "start_ms": self.start_ms,
                "end_ms": self.end_ms, "session_id": self.session_id, "status": self.status, "detail": self.detail,
                "trades": self.trades, "requests": self.requests, "progress": round(self.progress, 4)}


class Backfiller:
    def __init__(self, root: Path, emit: Callable[[dict], None] = lambda e: None,
                 client_factory: Callable[[], httpx.AsyncClient] = lambda: httpx.AsyncClient(timeout=15),
                 pace: Optional[dict[str, float]] = None, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                 session_cap: int = 1024 * 1024 * 1024) -> None:
        self.root = root
        self.emit = emit
        self.client_factory = client_factory
        self.pace = pace or PACE_S
        self.sleep = sleep
        self.session_cap = session_cap
        self.jobs: dict[str, BackfillJob] = {}

    def start(self, source: str, symbol: str, start_ms: int, end_ms: int, max_requests: int = 3000) -> dict[str, Any]:
        if source not in REST:
            raise ValueError("backfill works for Binance spot and USD-M futures")
        symbol = symbol.upper().replace("/", "").replace("-", "")
        if not symbol.isalnum() or not 3 <= len(symbol) <= 20:
            raise ValueError("bad symbol")
        now = int(time.time() * 1000)
        end_ms = min(end_ms, now)
        if end_ms - start_ms <= 0:
            raise ValueError("the range is empty")
        if end_ms - start_ms > MAX_RANGE_MS:
            raise ValueError("backfill at most 7 days at a time")
        if any(j.status == "running" for j in self.jobs.values()):
            raise ValueError("a backfill is already running; wait for it or cancel it")
        sid = make_session_id(source, symbol, start_ms, "backfill")
        n = 2
        while session_path(self.root, sid).exists():
            sid = f"{make_session_id(source, symbol, start_ms, 'backfill')}-{n}"
            n += 1
        job = BackfillJob(uuid.uuid4().hex[:12], source, symbol, start_ms, end_ms, sid)
        self.jobs[job.id] = job
        # Keep the newest 20 (what list() shows) plus anything still running.
        if len(self.jobs) > 20:
            keep = {j.id for j in sorted(self.jobs.values(), key=lambda j: -j.started)[:20]}
            self.jobs = {i: j for i, j in self.jobs.items() if i in keep or j.status == "running"}
        job.task = asyncio.create_task(self._run(job, max(1, min(20_000, int(max_requests)))))
        return job.info()

    def cancel(self, job_id: str) -> dict[str, Any]:
        job = self.jobs.get(job_id)
        if job is None:
            raise KeyError(job_id)
        job.cancel = True
        return job.info()

    def list(self) -> list[dict[str, Any]]:
        return [j.info() for j in sorted(self.jobs.values(), key=lambda j: -j.started)][:20]

    async def close_all(self) -> None:
        for j in self.jobs.values():
            j.cancel = True
            if j.task and not j.task.done():
                j.task.cancel()

    async def _run(self, job: BackfillJob, max_requests: int) -> None:
        writer = SessionWriter(session_path(self.root, job.session_id),
                               {"source": job.source, "symbol": job.symbol, "kind": "backfill",
                                "range_ms": [job.start_ms, job.end_ms], "created_ms": int(time.time() * 1000)},
                               self.session_cap)

        def on_page(trades: list[Trade], last_ms: int) -> None:
            writer.write(trades, [], [])
            job.trades += len(trades)
            job.progress = min(1.0, max(0.0, (last_ms - job.start_ms) / (job.end_ms - job.start_ms)))
            self.emit({"type": "of_backfill", "job": job.info()})

        try:
            async with self.client_factory() as client:
                res = await fetch_agg_trades(client, REST[job.source], job.symbol, job.start_ms, job.end_ms, on_page,
                                             max_requests, self.pace.get(job.source, 0.6), self.sleep,
                                             lambda: job.cancel)
            job.requests = res["requests"]
            if job.cancel:
                job.status, job.detail = "cancelled", "stopped by you; the part fetched so far is kept"
            elif res["complete"]:
                job.status, job.progress = "done", 1.0
            else:
                job.status, job.detail = "partial", f"stopped after {res['requests']} requests"
        except asyncio.CancelledError:
            job.status = "cancelled"
            raise
        except (BackfillError, httpx.HTTPError, ValueError, KeyError) as e:
            job.status, job.detail = "error", str(e)[:300]
            log.info("backfill %s failed: %s", job.id, e)
        finally:
            await asyncio.to_thread(writer.close, "done" if job.status in ("done", "partial", "cancelled") else "error", job.detail)
            self.emit({"type": "of_backfill", "job": job.info()})
