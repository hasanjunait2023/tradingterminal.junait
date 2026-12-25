"""HTTP routes for the order-flow recorder, Binance backfill, replay control, footprint analytics and
the multi-venue heatmap. Registered by server.create_app: `routes.register(app, engine, deps)`.

All read-only market data. Nothing here places, changes or closes an order.
"""
from __future__ import annotations

import asyncio
import copy
import logging
import math
import time
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

from . import analytics, heatprime, replay
from .core import Bar, Book
from .backfill import Backfiller
from .recorder import Recorder, delete_session, list_sessions, valid_session_id
from .replay import ReplaySource
from .venues import MultiVenueService

log = logging.getLogger(__name__)

SOURCE_RX = r"^(binance-futures|binance-spot|bybit-linear|bybit-spot|okx-swap|okx-spot|rithmic|sim)$"


class RecordBody(BaseModel):
    source: str = Field(..., pattern=SOURCE_RX)
    symbol: str = Field(..., pattern=r"^[A-Za-z0-9/_.-]{2,24}$")
    depth: int = Field(1000, ge=20, le=2000)


class IdBody(BaseModel):
    id: str = Field(..., min_length=1, max_length=128)


class RecSettingsBody(BaseModel):
    session_cap_mb: Optional[int] = Field(None, ge=1, le=100_000)
    total_cap_mb: Optional[int] = Field(None, ge=1, le=2_000_000)
    retention_days: Optional[float] = Field(None, ge=0, le=3650)


class BackfillBody(BaseModel):
    source: str = Field("binance-futures", pattern=r"^(binance-futures|binance-spot)$")
    symbol: str = Field(..., pattern=r"^[A-Za-z0-9/-]{3,24}$")
    start_ms: int = Field(..., gt=1_262_304_000_000)  # after 2010
    end_ms: int = Field(..., gt=1_262_304_000_000)
    max_requests: int = Field(3000, ge=1, le=20_000)


class ReplayControlBody(BaseModel):
    key: str = Field(..., min_length=1, max_length=200)
    action: str = Field(..., pattern=r"^(play|pause|speed|seek|step)$")
    value: Optional[float] = None


class VenuesBody(BaseModel):
    symbol: str = Field("BTCUSDT", pattern=r"^[A-Za-z0-9/-]{3,24}$")
    venues: Optional[list[str]] = Field(None, max_length=8)
    step: Optional[float] = Field(None, gt=0)
    rows: int = Field(150, ge=20, le=400)


class KeyBody(BaseModel):
    key: str = Field(..., min_length=1, max_length=300)


class OrderFlowExtras:
    """Recorder, backfiller and multi-venue service for one engine."""

    def __init__(self, engine: Any, root: Path) -> None:
        self.engine = engine
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        replay.set_root(root)
        svc = engine.orderflow
        self.recorder = Recorder(root, lambda kind, sym: svc.factory(kind, sym), engine.emit, protect=self.replaying)
        self.backfiller = Backfiller(root, engine.emit)
        self.venues = MultiVenueService(engine.emit)
        # only a real engine (file database) resumes recordings; test engines must not start network streams
        on_disk = str(getattr(getattr(engine, "store", None), "path", ":memory:")) not in (":memory:", "")
        self._resume: list[dict[str, Any]] = self.recorder.load_state() if on_disk else []

    def replaying(self) -> set[str]:
        return {st.source.session_id for st in list(self.engine.orderflow.streams.values())
                if isinstance(st.source, ReplaySource)}

    def resume(self) -> None:
        """Restarts the recordings that ran when the engine last stopped."""
        todo, self._resume = self._resume, []
        for r in todo:
            asyncio.create_task(self._resume_one(r))

    async def _resume_one(self, r: dict[str, Any]) -> None:
        try:
            await self.recorder.start(str(r["source"]), str(r["symbol"]), int(r.get("depth", 1000)))
        except Exception as e:  # noqa: BLE001
            log.info("recording %s %s not resumed: %s", r.get("source"), r.get("symbol"), e)

    async def close(self) -> None:
        for part in (self.recorder, self.backfiller, self.venues):
            try:
                await part.close_all()
            except Exception as e:  # noqa: BLE001
                log.info("order-flow shutdown: %s", e)


def _copy_bar(b: Bar) -> Bar:
    c = copy.copy(b)
    c.rows = {p: [r[0], r[1]] for p, r in b.rows.items()}
    return c


def _root_for(engine: Any) -> Path:
    db = str(getattr(getattr(engine, "store", None), "path", ":memory:"))
    if db != ":memory:" and db:
        return Path(db).resolve().parent / "orderflow" / "recordings"
    from ..config import data_dir
    return data_dir() / "orderflow" / "recordings"


def register(app: FastAPI, engine: Any, deps: list[Any], root: Optional[Path] = None) -> OrderFlowExtras:
    ex = OrderFlowExtras(engine, root or _root_for(engine))
    app.state.orderflow_extras = ex
    svc = engine.orderflow

    # lifecycle: resume recordings after the engine starts, close them cleanly when it stops
    orig_start, orig_close = engine.start, svc.close_all

    async def start(*a: Any, **k: Any) -> None:
        await orig_start(*a, **k)
        ex.resume()

    async def close_all() -> None:
        await ex.close()
        await orig_close()

    engine.start = start
    svc.close_all = close_all

    # a replay stream is bound to its source as soon as it opens, so seek and session-time heatmap work
    orig_open = svc.open

    async def open_stream(*a: Any, **k: Any) -> dict[str, Any]:
        state = await orig_open(*a, **k)
        st = svc.streams.get(state.get("key", ""))
        if st is not None and isinstance(st.source, ReplaySource):
            st.source.bind(st, svc.emit)
            state["replay"] = st.source.status()
        elif st is not None and st.agg is not None and st.heat_preload is None \
                and not st.heat_preload_tried:
            # Depth-history preload: a fresh stream starts with an empty heatmap;
            # prime it from the newest recorded session for the same venue+symbol
            # (crypto: real recorded book; Rithmic: recorded futures-proxy book,
            # labelled recorded-proxy in the state, never as spot/FX).
            # Best-effort: any failure leaves the live-only heatmap untouched.
            cap = st.heat.cols.maxlen or 0
            if len(st.heat.cols) < cap:
                st.heat_preload_tried = True  # once per stream, hit or miss (no rescan on reconnect)
                before = st.heat.cols[0][0] if st.heat.cols else int(time.time() * 1000)
                try:
                    cols, info = await asyncio.to_thread(
                        heatprime.prime_cols, ex.root, st.source.name, st.source.symbol,
                        st.agg.step, st.heat.rows, st.heat.every_ms, before, cap)
                    added = heatprime.merge_prime(st.heat, cols)  # loop thread: pump appends here too
                    if added and info:
                        kept = list(st.heat.cols)[:added]
                        st.heat_preload = {**info, "cols": added,
                                           "from_ms": kept[0][0], "to_ms": kept[-1][0]}
                        state = st.state()
                except Exception as e:  # noqa: BLE001 - preload must never break opening a stream
                    log.info("heat preload skipped for %s: %s", st.key, e)
        return state

    svc.open = open_stream

    def stream(key: str):
        st = svc.streams.get(key)
        if st is None:
            raise HTTPException(404, "stream not open")
        return st

    # ----- footprint analytics -------------------------------------------------------------------
    @app.get("/orderflow/analytics", dependencies=deps)
    async def of_analytics(key: str, ratio: float = Query(3.0, ge=1.1, le=50), count: int = Query(3, ge=2, le=20),
                           min_vol: float = Query(0.0, ge=0), npoc: str = Query("both", pattern=r"^(bar|day|both|none)$"),
                           wall_mult: float = Query(4.0, ge=1.5, le=100), wall_min: float = Query(0.0, ge=0),
                           wall_persist_ms: int = Query(5000, ge=0, le=3_600_000),
                           abs_vol_mult: float = Query(2.0, ge=1.1, le=20)):
        st = stream(key)
        if st.agg is None:
            return {"step": None, "stacked": [], "naked_pocs": [], "unfinished": [], "walls": [], "absorption": []}
        now = st.source.clock_ms() if hasattr(st.source, "clock_ms") else None
        # copy what the stream keeps changing, then compute off the event loop so pushes stay smooth
        bars = [_copy_bar(b) for b in st.agg.bars]
        cols = list(st.heat.cols)[-240:]
        book = Book()
        book.reset(list(st.book.bids.items()), list(st.book.asks.items()))
        res = await asyncio.to_thread(
            analytics.compute, bars, st.agg.step, book, cols, ratio=ratio, count=count, min_vol=min_vol,
            npoc=npoc, wall_mult=wall_mult, wall_min=wall_min, wall_persist_ms=wall_persist_ms,
            abs_vol_mult=abs_vol_mult, now_ms=now)
        res["key"] = key
        return res

    # ----- recorder ------------------------------------------------------------------------------
    @app.get("/orderflow/recordings", dependencies=deps)
    async def rec_list():
        sessions = await asyncio.to_thread(list_sessions, ex.root)
        return {"sessions": sessions, "active": ex.recorder.list(), "settings": ex.recorder.settings(),
                "backfills": ex.backfiller.list(), "replaying": sorted(ex.replaying())}

    @app.post("/orderflow/recordings/start", dependencies=deps)
    async def rec_start(body: RecordBody):
        try:
            return await ex.recorder.start(body.source, body.symbol, body.depth)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/orderflow/recordings/stop", dependencies=deps)
    async def rec_stop(body: IdBody):
        try:
            return await ex.recorder.stop(body.id)
        except KeyError as e:
            raise HTTPException(404, "not recording") from e

    @app.post("/orderflow/recordings/delete", dependencies=deps)
    async def rec_delete(body: IdBody):
        if not valid_session_id(body.id):
            raise HTTPException(400, "bad session id")
        if body.id in ex.recorder.active or body.id in ex.replaying():
            raise HTTPException(409, "stop the recording or the replay first")
        await asyncio.to_thread(delete_session, ex.root, body.id)
        return {"ok": True}

    @app.post("/orderflow/recordings/settings", dependencies=deps)
    async def rec_settings(body: RecSettingsBody):
        mb = 1024 * 1024
        return ex.recorder.configure(body.session_cap_mb * mb if body.session_cap_mb else None,
                                     body.total_cap_mb * mb if body.total_cap_mb else None, body.retention_days)

    # ----- backfill ------------------------------------------------------------------------------
    @app.post("/orderflow/backfill", dependencies=deps)
    async def bf_start(body: BackfillBody):
        try:
            return ex.backfiller.start(body.source, body.symbol, body.start_ms, body.end_ms, body.max_requests)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/orderflow/backfill/cancel", dependencies=deps)
    async def bf_cancel(body: IdBody):
        try:
            return ex.backfiller.cancel(body.id)
        except KeyError as e:
            raise HTTPException(404, "no such backfill") from e

    # ----- replay --------------------------------------------------------------------------------
    def replay_source(key: str) -> tuple[Any, ReplaySource]:
        st = stream(key)
        if not isinstance(st.source, ReplaySource):
            raise HTTPException(400, "not a replay stream")
        st.source.bind(st, svc.emit)
        return st, st.source

    @app.get("/orderflow/replay", dependencies=deps)
    async def rp_status(key: str):
        return replay_source(key)[1].status()

    @app.post("/orderflow/replay/control", dependencies=deps)
    async def rp_control(body: ReplayControlBody):
        _, src = replay_source(body.key)
        if body.value is not None and not math.isfinite(body.value):
            raise HTTPException(400, "bad value")
        try:
            return await src.control(body.action, body.value)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    # ----- multi-venue ---------------------------------------------------------------------------
    @app.get("/orderflow/venues", dependencies=deps)
    async def mv_list():
        return {"venues": ex.venues.venue_list()}

    @app.post("/orderflow/venues/open", dependencies=deps)
    async def mv_open(body: VenuesBody):
        try:
            return await ex.venues.open(body.symbol, body.venues, body.step, body.rows)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/orderflow/venues/keepalive", dependencies=deps)
    async def mv_keepalive(body: KeyBody):
        return {"ok": ex.venues.keepalive(body.key)}

    @app.get("/orderflow/venues/state", dependencies=deps)
    async def mv_state(key: str):
        try:
            return ex.venues.state(key)
        except KeyError as e:
            raise HTTPException(404, "not open") from e

    return ex
