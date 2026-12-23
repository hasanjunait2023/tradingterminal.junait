"""Paper forward tests: a saved rule strategy runs on live bars as they close, with its own ledger.

Each closed bar is handled exactly like the backtester handles it (signal on the closed bar, entry at the
next bar's open, stop and target inside each later bar with the one-minute magnifier, the same sizing and
costs), but the signal is computed from the bars that existed at that moment, so a forward test records
what the strategy really did live. "Compare" then backtests the same period and lists the trades and
signals that differ: a strategy that repaints or peeks at future bars shows up there.

Modes:
- shadow: no orders anywhere; hypothetical fills only.
- paper: the same, and each entry is also sent to the simulator (platform "sim") account it runs on.
  A paper test is refused for any other account, and every send checks the platform again: a forward
  test never sends to a live, demo or prop broker account.
Tests and their state live in terminal.db and resume after a restart, catching up on bars closed while
the engine was off (each still judged only on the bars before it).
"""
from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import time
import uuid
from typing import Any, Literal, Optional, Sequence

import numpy as np
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import backtest as bt
from . import conditions as cnd
from .sizing import money_per_price_unit, round_volume_down

log = logging.getLogger(__name__)

WARMUP = 500  # closed bars kept before each new bar for the indicators
POLL_S = 2.0
MAX_TESTS = 20

SCHEMA = """
CREATE TABLE IF NOT EXISTS forward_tests(id TEXT PRIMARY KEY, name TEXT NOT NULL, account_id TEXT NOT NULL,
  symbol TEXT NOT NULL, timeframe TEXT NOT NULL, mode TEXT NOT NULL, strategy TEXT NOT NULL, created_at INTEGER NOT NULL,
  start_bar INTEGER NOT NULL, status TEXT NOT NULL, state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS forward_trades(test_id TEXT NOT NULL, entry_time INTEGER NOT NULL, trade TEXT NOT NULL,
  PRIMARY KEY(test_id, entry_time));
CREATE TABLE IF NOT EXISTS forward_signals(test_id TEXT NOT NULL, bar_time INTEGER NOT NULL, sig TEXT NOT NULL,
  PRIMARY KEY(test_id, bar_time));
"""


def now_ms() -> int:
    return int(time.time() * 1000)


class ForwardBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    name: str = Field("Forward test", min_length=1, max_length=80)
    account_id: str
    symbol: str = Field(..., min_length=1, max_length=40)
    timeframe: str = Field("15", min_length=1, max_length=4)
    mode: Literal["shadow", "paper"] = "shadow"
    strategy: dict[str, Any]


def _trade_from(d: dict[str, Any]) -> bt.Trade:
    names = {f.name for f in dataclasses.fields(bt.Trade)}
    return bt.Trade(**{k: v for k, v in d.items() if k in names})


class ForwardRunner:
    def __init__(self, engine: Any) -> None:
        self.engine = engine
        self.store = engine.store
        self.store.executescript(SCHEMA)
        self.clock = now_ms
        self._locks: dict[str, asyncio.Lock] = {}

    # ----- data ----------------------------------------------------------------------------
    def bar_ms(self, timeframe: str) -> int:
        from .engine import bt_minutes
        return bt_minutes(timeframe) * 60_000

    async def fetch(self, t: dict[str, Any], since: int) -> list[dict[str, Any]]:
        """Bars from WARMUP bars before `since` to now (the newest may still be forming)."""
        bms = self.bar_ms(t["timeframe"])
        missed = max(0, (self.clock() - since) // bms)
        if missed + WARMUP + 5 <= 4_500:
            return await self.engine.bars(t["account_id"], t["symbol"], t["timeframe"], None, None, int(missed + WARMUP + 5), priority="bulk")
        return await self.engine.history(t["account_id"], t["symbol"], t["timeframe"], since - (WARMUP + 5) * bms * 3, self.clock())

    async def minute_path(self, t: dict[str, Any], bar: dict[str, Any], bms: int) -> list[dict[str, Any]]:
        if bms <= 60_000:
            return [bar]
        try:
            m = await self.engine.bars(t["account_id"], t["symbol"], "1", int(bar["time"]), int(bar["time"]) + bms - 60_000, 5000, priority="bulk")
            m = [b for b in m if bar["time"] <= b["time"] < bar["time"] + bms]
            return m or [bar]
        except Exception:  # noqa: BLE001
            return [bar]

    def closed(self, bars: Sequence[dict[str, Any]], bms: int) -> list[dict[str, Any]]:
        """All bars but a still-forming newest one."""
        bars = sorted(bars, key=lambda b: b["time"])
        if bars and self.clock() < int(bars[-1]["time"]) + bms + 2_000:
            bars = bars[:-1]
        return list(bars)

    # ----- persistence ---------------------------------------------------------------------
    def row(self, tid: str) -> dict[str, Any]:
        r = self.store.one("SELECT * FROM forward_tests WHERE id=?", (tid,))
        if not r:
            raise HTTPException(404, "no such forward test")
        r["strategy"] = json.loads(r["strategy"])
        r["state"] = json.loads(r["state"])
        return r

    def save(self, t: dict[str, Any]) -> None:
        self.store.execute("UPDATE forward_tests SET status=?, state=?, error=?, updated_at=? WHERE id=?",
                           (t["status"], json.dumps(t["state"]), t.get("error", ""), now_ms(), t["id"]))

    def trades(self, tid: str) -> list[dict[str, Any]]:
        return [json.loads(r["trade"]) for r in self.store.query(
            "SELECT trade FROM forward_trades WHERE test_id=? ORDER BY entry_time", (tid,))]

    def signals(self, tid: str) -> dict[int, dict[str, bool]]:
        return {r["bar_time"]: json.loads(r["sig"]) for r in self.store.query(
            "SELECT bar_time, sig FROM forward_signals WHERE test_id=? ORDER BY bar_time", (tid,))}

    def _put_trade(self, tid: str, tr: bt.Trade, extra: Optional[dict[str, Any]] = None) -> None:
        d = dataclasses.asdict(tr)
        if extra:
            d["paper"] = extra
        self.store.execute("INSERT OR REPLACE INTO forward_trades(test_id, entry_time, trade) VALUES(?,?,?)",
                           (tid, tr.entry_time, json.dumps(d)))

    # ----- create / start / stop -----------------------------------------------------------
    def _paper_ok(self, account_id: str) -> None:
        rt = self.engine.rt(account_id)
        if rt.cfg.platform != "sim":
            raise HTTPException(400, "paper mode sends orders, so it runs only on a simulator account; "
                                     "use shadow mode for a broker account (no orders, recorded signals and fills)")

    async def create(self, body: ForwardBody) -> dict[str, Any]:
        if body.account_id not in self.engine.accounts:
            raise HTTPException(404, f"no account {body.account_id}")
        try:
            spec = bt.StrategySpec.model_validate(body.strategy)
        except ValueError as e:
            raise HTTPException(400, str(e)[:400]) from e
        if body.mode == "paper":
            self._paper_ok(body.account_id)
        n = self.store.one("SELECT COUNT(*) AS n FROM forward_tests WHERE status='running'")["n"]
        if n >= MAX_TESTS:
            raise HTTPException(429, f"{MAX_TESTS} forward tests are already running; stop one first")
        bms = self.bar_ms(body.timeframe)
        t = {"id": uuid.uuid4().hex[:12], "account_id": body.account_id, "symbol": body.symbol, "timeframe": body.timeframe}
        bars = self.closed(await self.fetch(t, self.clock()), bms)
        if len(bars) < 3:
            raise HTTPException(400, "not enough bars for this symbol and timeframe")
        try:
            sig = self._eval(spec, bars)
        except cnd.ConditionError as e:
            raise HTTPException(400, str(e)) from e
        last = int(bars[-1]["time"])
        state = {"equity": spec.initial, "last_bar": last, "prev": sig, "pos": None, "per_day": {}, "bars": 0,
                 "paper_ticket": None}
        self.store.execute(
            "INSERT INTO forward_tests(id, name, account_id, symbol, timeframe, mode, strategy, created_at, start_bar, status, state, error, updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (t["id"], body.name, body.account_id, body.symbol, body.timeframe, body.mode, json.dumps(spec.model_dump()),
             now_ms(), last + bms, "running", json.dumps(state), "", now_ms()))
        return self.view(t["id"])

    def set_status(self, tid: str, status: str) -> dict[str, Any]:
        t = self.row(tid)
        if status == "running" and t["mode"] == "paper":
            self._paper_ok(t["account_id"])
        t["status"], t["error"] = status, ""
        self.save(t)
        return self.view(tid)

    def delete(self, tid: str) -> None:
        self.row(tid)
        for tbl, col in (("forward_trades", "test_id"), ("forward_signals", "test_id"), ("forward_tests", "id")):
            self.store.execute(f"DELETE FROM {tbl} WHERE {col}=?", (tid,))

    # ----- the bar loop ----------------------------------------------------------------------
    @staticmethod
    def _eval(spec: bt.StrategySpec, bars: Sequence[dict[str, Any]]) -> dict[str, bool]:
        out = {}
        for k in ("long", "short", "exit_long", "exit_short"):
            c = getattr(spec, k)
            out[k] = bool(cnd.evaluate(bars, c)[-1]) if c else False
        return out

    async def step(self, tid: str) -> int:
        """Handle every bar that closed since the last call. Returns how many bars were handled."""
        lock = self._locks.setdefault(tid, asyncio.Lock())
        async with lock:
            t = self.row(tid)
            if t["status"] != "running":
                return 0
            spec = bt.StrategySpec.model_validate(t["strategy"])
            bms = self.bar_ms(t["timeframe"])
            st = t["state"]
            bars = self.closed(await self.fetch(t, st["last_bar"]), bms)
            new = [i for i, b in enumerate(bars) if b["time"] > st["last_bar"]]
            if not new:
                return 0
            rt = self.engine.rt(t["account_id"])
            inst = await self.engine.instrument(rt, rt.broker_symbol(t["symbol"]))
            for i in new:
                window = bars[max(0, i - WARMUP): i + 1]
                await self._bar(t, spec, inst, window, bms)
                self.save(t)
            return len(new)

    async def _bar(self, t: dict[str, Any], spec: bt.StrategySpec, inst: Any, window: list[dict[str, Any]], bms: int) -> None:
        st = t["state"]
        bar = window[-1]
        bt_open = float(bar["open"])
        when = int(bar["time"])
        prev = st["prev"]
        vpu = money_per_price_unit(inst, 1.0)
        pos = _trade_from(st["pos"]) if st["pos"] else None

        def close(tr: bt.Trade, price: float, at: int, why: str) -> None:
            if why != "target":
                price -= tr.side * spec.slippage
            tr.exit, tr.exit_time, tr.reason = price, at, why
            tr.commission += spec.commission_per_lot * tr.volume
            tr.nights = bt.rollover_nights(tr.entry_time, at, spec.triple_swap_weekday, spec.rollover_utc_hour)
            tr.swap = tr.nights * (spec.swap_long if tr.side > 0 else spec.swap_short) * tr.volume
            tr.pnl = (price - tr.entry) * tr.side * vpu * tr.volume - tr.commission + tr.swap
            tr.r = tr.pnl / tr.risk_money if tr.risk_money else 0.0
            st["equity"] += tr.pnl
            self._put_trade(t["id"], tr, st.get("pos_paper"))
            st["pos"], st["pos_paper"] = None, None

        path: Optional[list[dict[str, Any]]] = None
        if pos is not None:
            path = await self.minute_path(t, bar, bms) if spec.magnifier else [bar]
            hit = bt._first_hit(pos.side, pos.sl, pos.tp, path)
            if hit:
                close(pos, hit[1], hit[2], hit[0])
                pos = None
            elif (pos.side > 0 and prev["exit_long"]) or (pos.side < 0 and prev["exit_short"]):
                close(pos, bt_open, when, "exit rule")
                await self._paper_close(t)
                pos = None
        if pos is None:
            side = 1 if prev["long"] else -1 if prev["short"] else 0
            day = str(when // 86_400_000)
            if side and not (spec.max_trades_per_day and st["per_day"].get(day, 0) >= spec.max_trades_per_day):
                h, lo, c = (np.array([b[k] for b in window[:-1]], float) for k in ("high", "low", "close"))
                if len(c):
                    atr_v = cnd.rma(cnd.true_range(h, lo, c), spec.stop.len)
                    sw = spec.stop.swing or 1
                    lows, highs = cnd._rolling(lo, sw, np.min), cnd._rolling(h, sw, np.max)
                    entry = bt_open + side * (spec.spread + spec.slippage)
                    sl = bt._stop_price(spec.stop, side, entry, float(atr_v[-1]), float(lows[-1]), float(highs[-1]))
                    if sl is not None:
                        tp = bt._target_price(spec.target, side, entry, sl, float(atr_v[-1]))
                        money = st["equity"] * spec.risk_pct / 100
                        vol = round_volume_down(inst, money / (abs(entry - sl) * vpu)) if abs(entry - sl) > 0 else 0
                        if vol + 1e-9 >= inst.min_lot:
                            pos = bt.Trade(side=side, entry_time=when, entry=entry, sl=sl, tp=tp, volume=vol,
                                           risk_money=abs(entry - sl) * vpu * vol, commission=spec.commission_per_lot * vol,
                                           spread=spec.spread)
                            st["per_day"][day] = st["per_day"].get(day, 0) + 1
                            st["pos_paper"] = await self._paper_open(t, pos)
                            if path is None:
                                path = await self.minute_path(t, bar, bms) if spec.magnifier else [bar]
                            hit = bt._first_hit(side, sl, tp, path)
                            if hit:
                                close(pos, hit[1], hit[2], hit[0])
                                pos = None
        st["pos"] = dataclasses.asdict(pos) if pos is not None else None
        sig = self._eval(spec, window)
        if any(sig.values()):
            self.store.execute("INSERT OR REPLACE INTO forward_signals(test_id, bar_time, sig) VALUES(?,?,?)",
                               (t["id"], when, json.dumps(sig)))
        st["prev"], st["last_bar"], st["bars"] = sig, when, st.get("bars", 0) + 1
        if len(st["per_day"]) > 10:  # keep the state small
            for k in sorted(st["per_day"])[:-5]:
                st["per_day"].pop(k, None)

    # ----- paper orders (simulator only) --------------------------------------------------
    async def _paper_open(self, t: dict[str, Any], tr: bt.Trade) -> Optional[dict[str, Any]]:
        if t["mode"] != "paper":
            return None
        rt = self.engine.rt(t["account_id"])
        if rt.cfg.platform != "sim":  # checked at every send, not only at creation
            return {"ok": False, "message": "not a simulator account: no order sent"}
        from .models import OrderRequest, OrderSource, Side
        req = OrderRequest(client_order_id=f"fw-{t['id']}-{tr.entry_time // 1000}", account_id=t["account_id"],
                           symbol=t["symbol"], side=Side.BUY if tr.side > 0 else Side.SELL, volume=tr.volume,
                           sl=round(tr.sl, 8), tp=round(tr.tp, 8) if tr.tp else None, source=OrderSource.ALGO,
                           comment="forward test")
        try:
            out = await self.engine.place(req)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "message": str(e)[:200]}
        res = out.get("result") or {}
        return {"ok": bool(out.get("ok")), "ticket": res.get("position_ticket") or res.get("order_ticket"),
                "message": str(res.get("message") or out.get("message") or out.get("status") or "")[:200]}

    async def _paper_close(self, t: dict[str, Any]) -> None:
        info = t["state"].get("pos_paper") or {}
        if t["mode"] != "paper" or not info.get("ticket"):
            return
        rt = self.engine.rt(t["account_id"])
        if rt.cfg.platform != "sim":
            return
        try:
            await self.engine.close(t["account_id"], int(info["ticket"]))
        except Exception as e:  # noqa: BLE001
            log.warning("forward test %s: paper close failed: %s", t["id"], e)

    async def loop(self) -> None:
        while True:
            try:
                running = self.store.query("SELECT id FROM forward_tests WHERE status='running'")
            except Exception as e:  # noqa: BLE001 - a busy database must not end the loop for good
                log.warning("forward tests: could not read the running tests: %s", e)
                running = []
            for r in running:
                try:
                    await self.step(r["id"])
                except Exception as e:  # noqa: BLE001 - a broker hiccup: keep running, show the error
                    try:
                        t = self.row(r["id"])
                        t["error"] = str(e)[:300]
                        self.save(t)
                    except Exception:  # noqa: BLE001
                        pass
            await asyncio.sleep(POLL_S)

    # ----- views ---------------------------------------------------------------------------
    def view(self, tid: str, full: bool = False) -> dict[str, Any]:
        t = self.row(tid)
        trs = self.trades(tid)
        spec = t["strategy"]
        res = bt.Result(trades=[_trade_from(d) for d in trs], initial=float(spec.get("initial", 10_000.0)))
        eq = res.initial
        res.equity.append((t["start_bar"], eq))
        for tr in res.trades:
            eq += tr.pnl
            res.equity.append((tr.exit_time, eq))
        st = t["state"]
        out = {"id": tid, "name": t["name"], "account_id": t["account_id"], "symbol": t["symbol"], "timeframe": t["timeframe"],
               "mode": t["mode"], "status": t["status"], "error": t["error"], "created_at": t["created_at"],
               "start_bar": t["start_bar"], "last_bar": st["last_bar"], "bars": st.get("bars", 0),
               "open_trade": _trade_from(st["pos"]).as_dict() if st.get("pos") else None,
               "metrics": res.metrics(), "strategy_name": spec.get("name", "Strategy")}
        if full:
            out["trades"] = [_trade_from(d).as_dict() | ({"paper": d["paper"]} if d.get("paper") else {}) for d in trs]
            out["equity"] = [{"time": a, "equity": round(b, 2)} for a, b in res.equity]
            out["signals"] = [{"time": k, **v} for k, v in list(self.signals(tid).items())[-500:]]
            out["strategy"] = spec
        return out

    def list(self) -> list[dict[str, Any]]:
        return [self.view(r["id"]) for r in self.store.query("SELECT id FROM forward_tests ORDER BY created_at DESC")]

    async def compare(self, tid: str) -> dict[str, Any]:
        """Backtest the forward test's own period and list what differs."""
        t = self.row(tid)
        st = t["state"]
        spec = bt.StrategySpec.model_validate(t["strategy"])
        bms = self.bar_ms(t["timeframe"])
        start, last = int(t["start_bar"]), int(st["last_bar"])
        if last < start:
            return {"ready": False, "note": "no bar has closed since the test started"}
        bars = await self.engine.history(t["account_id"], t["symbol"], t["timeframe"], start - WARMUP * bms * 3, last)
        bars = [b for b in bars if b["time"] <= last]
        trade_from = next((i for i, b in enumerate(bars) if b["time"] >= start), len(bars))
        bars = bars[max(0, trade_from - WARMUP):]
        trade_from = min(trade_from, WARMUP)
        minute = None
        if spec.magnifier and bms > 60_000:
            minute = await self.engine.history(t["account_id"], t["symbol"], "1", start, last + bms, max_bars=600_000)
        rt = self.engine.rt(t["account_id"])
        inst = await self.engine.instrument(rt, rt.broker_symbol(t["symbol"]))
        res = await asyncio.to_thread(bt.run, spec, bars, inst, minute, bms, trade_from)
        live = [_trade_from(d) for d in self.trades(tid)]
        if st.get("pos"):
            live.append(_trade_from(st["pos"]))
        back = [x for x in res.trades if x.entry_time <= last]
        key = lambda x: (x.entry_time, x.side)  # noqa: E731
        lk, bk = {key(x): x for x in live}, {key(x): x for x in back}
        matched = [k for k in lk if k in bk]
        diff_exit = [{"entry_time": k[0], "side": "long" if k[1] > 0 else "short", "forward_exit": lk[k].exit, "backtest_exit": bk[k].exit,
                      "forward_reason": lk[k].reason, "backtest_reason": bk[k].reason}
                     for k in matched if abs((lk[k].exit or 0) - (bk[k].exit or 0)) > 1e-9 or lk[k].reason != bk[k].reason]
        recorded = self.signals(tid)
        sig_full = {k: (cnd.evaluate(bars, getattr(spec, k)) if getattr(spec, k) else np.zeros(len(bars), bool))
                    for k in ("long", "short", "exit_long", "exit_short")}
        mism = []
        for i, b in enumerate(bars):
            if b["time"] < start or b["time"] > last:
                continue
            live_sig = recorded.get(int(b["time"]), {})
            for k, arr in sig_full.items():
                if bool(arr[i]) != bool(live_sig.get(k, False)):
                    mism.append({"time": int(b["time"]), "signal": k, "forward": bool(live_sig.get(k, False)), "backtest": bool(arr[i])})
        fm = bt.Result(trades=live, initial=spec.initial)
        eq = spec.initial
        fm.equity.append((start, eq))
        for x in live:
            if x.exit_time:
                eq += x.pnl
                fm.equity.append((x.exit_time, eq))
        bres = bt.Result(trades=back, initial=spec.initial, equity=[(a, v) for a, v in res.equity if a <= last + bms])
        return {"ready": True, "from": start, "to": last, "forward": fm.metrics(), "backtest": bres.metrics(),
                "matched": len(matched), "only_forward": [lk[k].as_dict() for k in lk if k not in bk][:200],
                "only_backtest": [bk[k].as_dict() for k in bk if k not in lk][:200], "different_exits": diff_exit[:200],
                "signal_mismatches": mism[:300], "signal_mismatch_count": len(mism),
                "same": not mism and len(matched) == len(lk) == len(bk) and not diff_exit}


def register(app: Any, engine: Any, deps: list[Any], start: bool = True) -> ForwardRunner:
    from contextlib import asynccontextmanager, suppress

    from .server import heavy_slot

    runner = ForwardRunner(engine)
    app.state.forward = runner

    @app.get("/forward", dependencies=deps)
    async def fw_list():
        return {"tests": await asyncio.to_thread(runner.list)}

    @app.post("/forward", dependencies=deps)
    async def fw_create(body: ForwardBody):
        return await runner.create(body)

    @app.get("/forward/{tid}", dependencies=deps)
    async def fw_get(tid: str):
        return await asyncio.to_thread(runner.view, tid, True)

    @app.post("/forward/{tid}/stop", dependencies=deps)
    async def fw_stop(tid: str):
        return runner.set_status(tid, "stopped")

    @app.post("/forward/{tid}/start", dependencies=deps)
    async def fw_start(tid: str):
        return runner.set_status(tid, "running")

    @app.delete("/forward/{tid}", dependencies=deps)
    async def fw_delete(tid: str):
        runner.delete(tid)
        return {"ok": True}

    @app.get("/forward/{tid}/compare", dependencies=deps)
    async def fw_compare(tid: str):
        runner.row(tid)
        async with heavy_slot():
            return await runner.compare(tid)

    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(a: Any):
        async with inner(a) as state:
            task = asyncio.create_task(runner.loop()) if start else None
            try:
                yield state
            finally:
                if task:
                    task.cancel()
                    with suppress(BaseException):
                        await task

    app.router.lifespan_context = lifespan
    return runner
