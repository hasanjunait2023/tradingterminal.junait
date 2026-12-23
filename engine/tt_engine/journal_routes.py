"""Journal upgrade routes: screenshots, tilt meter, missed trades, own-trade replay data, weekly
reviews, and the exposure file the update script reads.

    POST   /journal/media/{account_id}/{position_id}           add a screenshot (or a skip note)
    GET    /journal/media/{account_id}/{position_id}           list a trade's screenshots
    DELETE /journal/media/{account_id}/{position_id}/{media}   remove one
    GET    /journal/media-file/{media}                         the picture itself
    GET    /journal/media-usage, PUT /journal/media-limits     folder size, cap and retention
    GET    /journal/tilt                                       today's tilt score and its drivers
    GET    /journal/missed, POST /journal/missed               missed-trade log
    PATCH  /journal/missed/{id}, DELETE /journal/missed/{id}
    POST   /journal/missed/{id}/evaluate                       outcome from bars
    GET    /journal/replay/{account_id}/{position_id}          trade, deals and first SL/TP for a replay
    GET    /journal/reviews, GET /journal/reviews/{week}       weekly auto reviews (POST .../regenerate)
    GET    /journal/exec-quality?account&since&tz_min          execution quality (exec_quality.py)
    POST   /journal/whatif, GET /journal/whatif/presets        past trades with other exit rules (whatif.py)
"""
from __future__ import annotations

import asyncio
import atexit
import base64
import logging
import shutil
import tempfile
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field

from . import journal_media as media, journal_review as review, missed, tilt, updater
from .db import now_ms

log = logging.getLogger(__name__)
_TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}
SYM = r"^[A-Za-z0-9/_.#:+-]{1,40}$"


class ShotBody(BaseModel):
    kind: Literal["entry", "exit", "manual"] = "manual"
    image_b64: Optional[str] = Field(None, max_length=media.MAX_IMAGE_BYTES * 4 // 3 + 64)
    symbol: str = Field("", max_length=40)
    timeframe: str = Field("", max_length=10)
    note: str = Field("", max_length=300)
    skipped_reason: str = Field("", max_length=200)


class LimitsBody(BaseModel):
    max_total_mb: Optional[int] = Field(None, ge=50, le=50_000)
    keep_days: Optional[int] = Field(None, ge=0, le=3650)


class MissedBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str = Field(min_length=1, max_length=80)
    symbol: str = Field(pattern=SYM)
    side: Literal["buy", "sell"]
    time_ms: int = Field(gt=0)
    timeframe: Optional[str] = Field(None, max_length=10)
    playbook: Optional[str] = Field(None, max_length=60)
    entry: Optional[float] = Field(None, gt=0)
    sl: float = Field(gt=0)
    tp: Optional[float] = Field(None, gt=0)
    reason: Optional[str] = Field(None, max_length=60)
    notes: Optional[str] = Field(None, max_length=2000)


class MissedPatch(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    symbol: Optional[str] = Field(None, pattern=SYM)
    side: Optional[Literal["buy", "sell"]] = None
    time_ms: Optional[int] = Field(None, gt=0)
    timeframe: Optional[str] = Field(None, max_length=10)
    playbook: Optional[str] = Field(None, max_length=60)
    entry: Optional[float] = Field(None, gt=0)
    sl: Optional[float] = Field(None, gt=0)
    tp: Optional[float] = Field(None, gt=0)
    reason: Optional[str] = Field(None, max_length=60)
    notes: Optional[str] = Field(None, max_length=2000)


def _tz(tz_min: int) -> int:
    return max(-840, min(840, int(tz_min)))


def journal_rows(store: Any, account_id: str, since_ms: int) -> list[dict[str, Any]]:
    return store.query(
        "SELECT t.*, j.plan_followed, j.mistakes, j.emotion FROM trades t LEFT JOIN journal_entries j ON "
        "j.account_id=t.account_id AND j.position_id=t.position_id WHERE t.account_id=? AND "
        "(t.open_ms >= ? OR t.close_ms >= ?)", (account_id, since_ms, since_ms))


def tilt_now(store: Any, account_id: str, tz_min: int = 0, now: Optional[int] = None) -> dict[str, Any]:
    now = now or now_ms()
    d0, _ = tilt.day_bounds(now, tz_min)
    rows = journal_rows(store, account_id, d0 - 22 * 86_400_000)
    blocked = store.one("SELECT COUNT(*) AS n FROM risk_events WHERE account_id=? AND action='blocked' AND time_ms>=?",
                        (account_id, d0))["n"]
    out = tilt.score(rows, now, tz_min, blocked)
    out["account_id"] = account_id
    return out


def watch_exposure(engine: Any, base: Optional[Path]) -> None:
    """Keep <data_dir>/runtime/exposure.json in step with each account's open positions and pending
    orders (written only when a count changes), for the update script's safety check."""
    if base is None:
        return
    last: dict[str, tuple[int, int]] = {}
    names: dict[str, str] = {}
    orig = engine.emit

    def emit(event: dict[str, Any]) -> None:
        orig(event)
        if event.get("type") != "account":
            return
        try:
            a = event.get("account") or {}
            aid = a.get("id")
            if not aid:
                return
            cur = (len(event.get("positions") or []), len(event.get("pendings") or []))
            names[aid] = a.get("name") or aid
            if last.get(aid) == cur:
                return
            last[aid] = cur
            updater.write_exposure(base, {k: {"name": names.get(k, k), "positions": v[0], "pendings": v[1]}
                                          for k, v in last.items()})
        except Exception as e:  # noqa: BLE001 - never let the file break the event stream
            log.info("exposure file not written: %s", e)

    engine.emit = emit


def register(app: FastAPI, engine: Any, deps: list[Any]) -> None:
    store = engine.store
    file_db = store.path != ":memory:"
    root_box: list[Path] = []

    def root() -> Path:
        """<data folder>/journal_media; an in-memory store (tests) gets a temp folder, made only on first
        use and removed at exit (making one per app left thousands behind)."""
        if not root_box:
            if file_db:
                root_box.append(media.media_root(store))
            else:
                tmp = Path(tempfile.mkdtemp(prefix="tt-media-"))
                atexit.register(shutil.rmtree, tmp, True)
                root_box.append(tmp)
        return root_box[0]

    missed.ensure(store)
    review.ensure(store)
    watch_exposure(engine, Path(store.path).parent if file_db else None)
    from . import exec_quality  # GET /journal/exec-quality: round trip, slippage, rejects
    exec_quality.register(app, engine, deps)
    from . import whatif  # POST /journal/whatif: past trades replayed with other exit rules
    whatif.register(app, engine, deps)
    state = {"pruned_ms": 0}

    async def maybe_prune() -> None:
        if now_ms() - state["pruned_ms"] < 600_000:
            return
        state["pruned_ms"] = now_ms()
        try:
            await asyncio.to_thread(media.prune, store, root())
        except Exception as e:  # noqa: BLE001
            log.info("screenshot prune skipped: %s", e)

    # ----- screenshots ----------------------------------------------------------------------
    @app.post("/journal/media/{account_id}/{position_id}", dependencies=deps)
    async def add_shot(account_id: str, position_id: int, body: ShotBody):
        try:
            item = await asyncio.to_thread(media.add, store, root(), account_id, position_id, body.kind, body.image_b64,
                                           body.symbol, body.timeframe, body.note, body.skipped_reason)
        except media.MediaError as e:
            raise HTTPException(400, str(e)) from e
        await maybe_prune()
        engine.emit({"type": "journal_media", "account_id": account_id, "position_id": position_id, "kind": body.kind})
        return item

    @app.get("/journal/media/{account_id}/{position_id}", dependencies=deps)
    async def list_shots(account_id: str, position_id: int):
        return media.list_items(store, account_id, position_id)

    @app.delete("/journal/media/{account_id}/{position_id}/{media_id}", dependencies=deps)
    async def del_shot(account_id: str, position_id: int, media_id: str):
        if not await asyncio.to_thread(media.remove, store, root(), account_id, position_id, media_id):
            raise HTTPException(404, "no such screenshot on this trade")
        return {"ok": True}

    @app.get("/journal/media-file/{media_id}", dependencies=deps)
    async def shot_file(media_id: str, format: Literal["raw", "dataurl"] = "raw"):
        try:
            p = media.file_path(root(), media_id)
        except media.MediaError as e:
            raise HTTPException(400, str(e)) from e
        if not p.exists():
            raise HTTPException(404, "screenshot not found (removed by the retention limit?)")
        data = await asyncio.to_thread(p.read_bytes)
        mt = _TYPES[media_id.rsplit(".", 1)[1]]
        if format == "dataurl":  # for the app, whose API helper sends the token as a header and reads JSON
            return {"id": media_id, "data_url": f"data:{mt};base64,{base64.b64encode(data).decode()}"}
        # nosniff + a sandbox CSP: the file is served as the picture type it was sniffed as, never run as a page
        return Response(data, media_type=mt, headers={"Cache-Control": "private, max-age=86400",
                                                      "X-Content-Type-Options": "nosniff",
                                                      "Content-Security-Policy": "default-src 'none'; sandbox"})

    @app.get("/journal/media-usage", dependencies=deps)
    async def shot_usage():
        return {**await asyncio.to_thread(media.usage, root()), **media.limits(store),
                "max_image_mb": media.MAX_IMAGE_BYTES // (1024 * 1024)}

    @app.put("/journal/media-limits", dependencies=deps)
    async def shot_limits(body: LimitsBody):
        lim = media.set_limits(store, body.max_total_mb, body.keep_days)
        state["pruned_ms"] = 0
        pr = await asyncio.to_thread(media.prune, store, root())
        return {**lim, "pruned": pr}

    # ----- tilt -------------------------------------------------------------------------------
    @app.get("/journal/tilt", dependencies=deps)
    async def tilt_route(account_id: str, tz_min: int = 0):
        return tilt_now(store, account_id, _tz(tz_min))

    # ----- missed trades ------------------------------------------------------------------------
    @app.get("/journal/missed", dependencies=deps)
    async def missed_list(account_id: Optional[str] = None, from_ms: int = 0, to_ms: int = 2**62,
                          limit: int = Query(500, ge=1, le=2000)):
        rows = missed.list_missed(store, account_id, from_ms, to_ms, limit)
        return {"missed": rows, "summary": missed.summary(rows), "reasons": list(missed.REASONS)}

    async def evaluate(mid: int, bars_account: Optional[str] = None) -> dict[str, Any]:
        m = missed.get(store, mid)
        if not m:
            raise HTTPException(404, "no such missed trade")
        acc = bars_account or m["account_id"]
        rts = getattr(engine, "accounts", {}) or {}
        if acc not in rts or getattr(rts[acc], "status", "") != "connected":
            acc = next((k for k, rt in rts.items() if getattr(rt, "status", "") == "connected"), None)
        if not acc:
            out = {"result": "no_data", "r": None, "detail": "no connected account to read prices from"}
        else:
            end = min(now_ms(), m["time_ms"] + 3 * 86_400_000)
            try:
                bars = await engine.bars(acc, m["symbol"], "1", m["time_ms"] - 60_000, end, 5000)
                out = missed.outcome(bars, m["side"], m["time_ms"], m["entry"], m["sl"], m["tp"], 3 * 86_400_000)
            except Exception as e:  # noqa: BLE001 - a symbol the broker lacks, a disconnect
                out = {"result": "no_data", "r": None, "detail": f"could not read prices: {e}"[:200]}
            out["bars_account"] = acc
        if out["result"] not in ("no_data",):
            missed.set_outcome(store, mid, out)
        got = missed.get(store, mid) or m
        if out["result"] == "no_data":
            got["outcome"] = out
        return got

    @app.post("/journal/missed", dependencies=deps)
    async def missed_add(body: MissedBody):
        try:
            m = missed.create(store, body.account_id, body.model_dump())
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return await evaluate(m["id"])

    @app.patch("/journal/missed/{mid}", dependencies=deps)
    async def missed_patch(mid: int, body: MissedPatch):
        try:
            m = missed.update(store, mid, body.model_dump(exclude_unset=True))
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        if not m:
            raise HTTPException(404, "no such missed trade")
        return await evaluate(mid) if m.get("outcome") is None else m

    @app.delete("/journal/missed/{mid}", dependencies=deps)
    async def missed_delete(mid: int):
        if not missed.delete(store, mid):
            raise HTTPException(404, "no such missed trade")
        return {"ok": True}

    @app.post("/journal/missed/{mid}/evaluate", dependencies=deps)
    async def missed_eval(mid: int, bars_account: Optional[str] = None):
        return await evaluate(mid, bars_account)

    # ----- replay -------------------------------------------------------------------------------
    @app.get("/journal/replay/{account_id}/{position_id}", dependencies=deps)
    async def replay(account_id: str, position_id: int):
        t = store.one("SELECT * FROM trades WHERE account_id=? AND position_id=?", (account_id, position_id))
        if not t:
            raise HTTPException(404, "no such trade")
        deals = store.query("SELECT deal_id, entry, side, volume, price, time_ms, profit FROM deals WHERE account_id=? AND "
                            "position_id=? ORDER BY time_ms, deal_id", (account_id, position_id))
        o = store.one("SELECT sl, tp, price, type FROM orders WHERE account_id=? AND position_ticket=? AND sl IS NOT NULL "
                      "ORDER BY created_ms LIMIT 1", (account_id, position_id))
        return {"trade": t, "deals": deals, "sl": o["sl"] if o else None, "tp": o["tp"] if o else None,
                "efficiency": review.exit_efficiency(t)}

    # ----- weekly reviews -----------------------------------------------------------------------
    @app.get("/journal/reviews", dependencies=deps)
    async def reviews(account_id: str, tz_min: int = 0, weeks: int = Query(review.AUTO_WEEKS, ge=1, le=52)):
        return {"weeks": await asyncio.to_thread(review.list_weeks, store, account_id, _tz(tz_min), None, weeks),
                "current": review.week_key(now_ms(), _tz(tz_min))}

    @app.get("/journal/reviews/{week}", dependencies=deps)
    async def review_one(week: str, account_id: str, tz_min: int = 0):
        try:
            return await asyncio.to_thread(review.get_or_build, store, account_id, week, _tz(tz_min))
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/journal/reviews/{week}/regenerate", dependencies=deps)
    async def review_regen(week: str, account_id: str, tz_min: int = 0):
        try:
            return await asyncio.to_thread(review.get_or_build, store, account_id, week, _tz(tz_min), True)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

