"""Restart safety and backups, wired into the engine's API.

* Start-up reconciliation report: right after the engine connects its accounts, one report of what
  the brokers hold (accounts, open positions, pending orders) against what the database expects:
  positions with no stop loss, positions this app did not open, trades the journal still shows open
  but the broker has closed (journal re-synced), orders whose send result is still unknown, locks.
  Each position without a stop loss becomes a risk_event (shown as a toast and kept in risk_events)
  and a notification event. Accounts that were down at start get their report when they connect.
* No-stop-loss watch: the same alarm, once per position, for any position that appears later
  without a stop loss (opened in MT5 by hand, or the SL was removed there).
* Backups: GET/POST /backups, POST /backups/{name}/restore (body {"confirm": "RESTORE"}), and the
  nightly scheduler (backup.py). Restore and manual backups are refused through the remote gateway.
* Keep-awake is released when the engine stops (keepawake.py; set from the engine's poll loop).

register() adds the routes and wraps the app's lifespan, so server.py needs one call.
"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

from . import backup, keepawake
from .db import now_ms

log = logging.getLogger(__name__)

SL_GRACE_MS = 60_000      # a position may be opened and get its stop a moment later
WATCH_EVERY_S = 5.0
REPORT_KEY = "startup_report"


def _no_sl(x: Any) -> bool:
    return not getattr(x, "sl", None)  # MT5 reports "no stop loss" as 0.0


class Reliability:
    def __init__(self, engine: Any) -> None:
        self.engine = engine
        self.report: Optional[dict[str, Any]] = None
        self._alerted: set[tuple[str, int]] = set()
        self._reported: set[str] = set()

    # ----- reconciliation ------------------------------------------------------------------------
    def account_report(self, rt: Any) -> dict[str, Any]:
        acc = rt.cfg.id
        st = self.engine.store
        out: dict[str, Any] = {
            "account_id": acc, "name": rt.cfg.name, "kind": rt.cfg.kind, "platform": rt.cfg.platform,
            "status": rt.status, "error": rt.error, "issues": [],
        }
        if rt.status != "connected":
            out["issues"].append(f"not connected: {rt.error or rt.status}")
            return out
        positions, pendings = list(rt.positions), list(rt.pendings)
        app_tickets = {r["t"] for r in st.query(
            "SELECT position_ticket AS t FROM orders WHERE account_id=? AND position_ticket IS NOT NULL "
            "UNION SELECT broker_ticket FROM orders WHERE account_id=? AND broker_ticket IS NOT NULL", (acc, acc))}
        open_in_db = {r["position_id"] for r in st.query(
            "SELECT position_id FROM trades WHERE account_id=? AND status='open'", (acc,))}
        live = {p.ticket for p in positions}
        unknown = st.query("SELECT client_order_id, symbol, created_ms FROM orders WHERE account_id=? AND status='unknown'",
                           (acc,))
        no_sl = [{"ticket": p.ticket, "symbol": p.symbol, "side": str(getattr(p.side, "value", p.side)),
                  "volume": p.volume, "open_price": p.open_price, "open_time_ms": p.open_time_ms} for p in positions if _no_sl(p)]
        pend_no_sl = [{"ticket": o.ticket, "symbol": o.symbol, "type": str(getattr(o.type, "value", o.type)),
                       "price": o.price} for o in pendings if _no_sl(o)]
        outside = [p.ticket for p in positions if p.ticket not in app_tickets]
        closed_away = sorted(open_in_db - live)
        s = rt.state
        out.update({
            "positions": len(positions), "pendings": len(pendings),
            "positions_without_sl": no_sl, "pendings_without_sl": pend_no_sl,
            "opened_outside_app": outside, "closed_while_away": closed_away,
            "unknown_orders": [r["client_order_id"] for r in unknown],
            "locked": s.locked, "lock_reason": s.lock_reason, "kill_switch": s.kill_switch,
            "equity": getattr(rt.info, "equity", None), "balance": getattr(rt.info, "balance", None),
        })
        for p in no_sl:
            out["issues"].append(f"{p['symbol']} {p['side']} {p['volume']} #{p['ticket']} has no stop loss")
        if pend_no_sl:
            out["issues"].append(f"{len(pend_no_sl)} pending order(s) without a stop loss")
        if outside:
            out["issues"].append(f"{len(outside)} open position(s) were not opened from this app")
        if closed_away:
            out["issues"].append(f"{len(closed_away)} trade(s) closed while the app was off (journal re-synced)")
        if unknown:
            out["issues"].append(f"{len(unknown)} order(s) with an unknown send result: new orders wait until resolved")
        if s.locked:
            out["issues"].append(f"account locked: {s.lock_reason}")
        if s.kill_switch:
            out["issues"].append("kill switch is on")
        return out

    def _flag(self, acc: str, p: dict[str, Any], when: str) -> None:
        key = (acc, int(p["ticket"]))
        if key in self._alerted:
            return
        self._alerted.add(key)
        text = f"{p['symbol']} {p['side']} {p['volume']} #{p['ticket']} has no stop loss"
        rule = f"position without stop loss: {p['symbol']} #{p['ticket']}"
        risk_event = getattr(self.engine, "_risk_event", None)
        if callable(risk_event):
            risk_event(acc, rule, "alert", f"{when}: {text}")
        else:  # pragma: no cover - engine always has it today
            self.engine.store.execute("INSERT INTO risk_events(account_id,time_ms,rule,action,detail) VALUES(?,?,?,?,?)",
                                      (acc, now_ms(), rule, "alert", f"{when}: {text}"))
        self.engine.emit({"type": "notification", "kind": "risk", "tone": "bad", "account_id": acc,
                          "title": "Position without stop loss", "text": text, "ticket": p["ticket"]})

    def _add(self, rep: dict[str, Any], when: str) -> None:
        self._reported.add(rep["account_id"])
        for p in rep.get("positions_without_sl", []):
            self._flag(rep["account_id"], p, when)
        if rep.get("closed_while_away") and callable(getattr(self.engine, "sync_deals", None)):
            try:
                asyncio.get_running_loop().create_task(self._sync(rep["account_id"]))
            except RuntimeError:  # no loop (direct call in a test): the journal loop syncs later
                pass

    async def _sync(self, acc: str) -> None:
        try:
            await self.engine.sync_deals(acc)
        except Exception as e:  # noqa: BLE001 - the journal loop retries
            log.info("start-up deal sync %s failed: %s", acc, e)

    def _save(self) -> None:
        assert self.report is not None
        accs = self.report["accounts"]
        self.report["issues"] = [f"{a['name']}: {i}" for a in accs for i in a["issues"]]
        self.report["ok"] = not self.report["issues"]
        try:
            self.engine.store.kv_set(REPORT_KEY, self.report)
        except Exception as e:  # noqa: BLE001
            log.warning("could not save start-up report: %s", e)
        self.engine.emit({"type": "startup_report", "report": self.report})

    async def startup(self) -> dict[str, Any]:
        self.report = {"time_ms": now_ms(), "accounts": [], "ok": True, "issues": []}
        for rt in list(self.engine.accounts.values()):
            rep = self.account_report(rt)
            self.report["accounts"].append(rep)
            if rt.status == "connected":
                self._add(rep, "at start-up")
        self._save()
        if self.report["issues"]:
            log.warning("start-up reconciliation: %s", " | ".join(self.report["issues"]))
        else:
            log.info("start-up reconciliation: all accounts reconciled, nothing to flag")
        return self.report

    async def rerun(self) -> dict[str, Any]:
        """Fresh report on demand (after a refresh of every connected account)."""
        for rt in list(self.engine.accounts.values()):
            if rt.status == "connected":
                try:
                    await self.engine.refresh(rt.cfg.id)
                except Exception as e:  # noqa: BLE001
                    log.info("refresh %s for report failed: %s", rt.cfg.id, e)
        return await self.startup()

    # ----- live watch ------------------------------------------------------------------------------
    def watch_once(self, now: Optional[int] = None) -> list[tuple[str, int]]:
        """Late reports for accounts that connected after start-up, and the no-SL alarm."""
        now = now if now is not None else now_ms()
        flagged: list[tuple[str, int]] = []
        for rt in list(self.engine.accounts.values()):
            if rt.status != "connected":
                continue
            acc = rt.cfg.id
            if acc not in self._reported and self.report is not None:
                rep = self.account_report(rt)
                self.report["accounts"] = [a for a in self.report["accounts"] if a["account_id"] != acc] + [rep]
                self._add(rep, "when it connected")
                self._save()
            for p in rt.positions:
                if not _no_sl(p) or (acc, p.ticket) in self._alerted:
                    continue
                if p.open_time_ms and now - p.open_time_ms < SL_GRACE_MS:
                    continue
                self._flag(acc, {"ticket": p.ticket, "symbol": p.symbol, "side": str(getattr(p.side, "value", p.side)),
                                 "volume": p.volume}, "live check")
                flagged.append((acc, p.ticket))
            # a position that got its stop (or closed) may alarm again if the stop is removed later
            by_ticket = {p.ticket: p for p in rt.positions}
            self._alerted = {k for k in self._alerted
                             if k[0] != acc or (k[1] in by_ticket and _no_sl(by_ticket[k[1]]))}
        return flagged

    async def watch_loop(self) -> None:
        while True:
            await asyncio.sleep(WATCH_EVERY_S)
            try:
                self.watch_once()
            except Exception as e:  # noqa: BLE001
                log.warning("no-SL watch failed: %s", e)


class RestoreBody(BaseModel):
    confirm: str = ""
    settings: bool = False  # also put the backup's settings.json back (accounts, risk, AI providers)


def _local_only(x_tt_remote: str) -> None:
    if x_tt_remote == "1":
        raise HTTPException(403, "backups and restores can only be run on the PC")


def register(app: FastAPI, engine: Any, deps: list[Any], settings_file: Any = None, start: bool = True) -> Reliability:
    rel = Reliability(engine)
    db_path = Path(engine.store.path)
    file_db = str(db_path) != ":memory:"
    root = backup.backups_root(db_path.parent) if file_db else None
    sched = backup.BackupScheduler(db_path, settings_file, root, emit=engine.emit) if file_db and root else None
    app.state.reliability = rel
    app.state.backups = sched

    def need_root() -> Path:
        if root is None:
            raise HTTPException(400, "the engine runs on an in-memory database; backups are off")
        return root

    @app.get("/backups", dependencies=deps)
    async def list_backups():
        r = need_root()
        return {"backups": backup.list_backups(r), "keep": backup.KEEP,
                "scheduler": sched.status() if sched else None}

    @app.post("/backups", dependencies=deps)
    async def backup_now(x_tt_remote: str = Header(default="")):
        _local_only(x_tt_remote)
        r = need_root()
        try:
            return await asyncio.to_thread(backup.make_backup, db_path, settings_file, r, "manual")
        except backup.BackupError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/backups/{name}/restore", dependencies=deps)
    async def restore_backup(name: str, body: RestoreBody, x_tt_remote: str = Header(default="")):
        _local_only(x_tt_remote)
        r = need_root()
        if body.confirm != "RESTORE":
            raise HTTPException(400, 'restore replaces the journal database; send {"confirm": "RESTORE"}')
        locks = getattr(engine, "_order_locks", {}) or {}
        if any(lk.locked() for lk in locks.values()):
            raise HTTPException(409, "an order is being sent; try again in a moment")
        try:
            out = await asyncio.to_thread(backup.restore, engine.store, settings_file, r, name,
                                          body.settings)
        except backup.BackupError as e:
            raise HTTPException(400, str(e)) from e
        engine.emit({"type": "alert", "alert_id": "system:restore", "symbol": "", "price": None, "time": now_ms(),
                     "message": f"Backup {name} restored. Restart the app now."})
        return out

    @app.get("/reliability/startup_report", dependencies=deps)
    async def startup_report():
        return rel.report or engine.store.kv_get(REPORT_KEY) or {"ok": None, "accounts": [], "issues": []}

    @app.post("/reliability/reconcile", dependencies=deps)
    async def reconcile():
        return await rel.rerun()

    @app.get("/reliability/status", dependencies=deps)
    async def status():
        healer = getattr(engine, "healer", None)
        return {"keep_awake": keepawake.status(), "backups": sched.status() if sched else None,
                "report_ok": rel.report["ok"] if rel.report else None,
                "self_heal": healer.status() if healer else None}

    @app.get("/reliability/incidents", dependencies=deps)
    async def incidents(limit: int = 100):
        """Self-healing incident ledger: every error, its playbook, recovery
        time and regression flag (Boss 2026-12-24 — never repetitive)."""
        healer = getattr(engine, "healer", None)
        return {"incidents": healer.incidents(max(1, min(limit, 500))) if healer else [],
                "status": healer.status() if healer else None}

    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(a: Any):
        async with inner(a) as state:
            tasks: list[asyncio.Task] = []
            if start:
                try:
                    await rel.startup()
                except Exception as e:  # noqa: BLE001 - never stop the engine over the report
                    log.error("start-up reconciliation failed: %s", e)
                tasks.append(asyncio.create_task(rel.watch_loop()))
                if sched:
                    tasks.append(asyncio.create_task(sched.run()))
            try:
                yield state
            finally:
                for t in tasks:
                    t.cancel()
                keepawake.release()

    app.router.lifespan_context = lifespan
    return rel
