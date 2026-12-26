"""Accounts without restart (ROADMAP 6): start, restart and stop one account's runtime while the engine runs.

What changes on a save from Settings:
- a new or re-enabled account: its worker starts in the background and the running poll loop picks it up (the
  same loop that runs the equity guard, trade manager and notifications);
- an edit of a connection field (platform, terminal, login, server, credential, Exness API host/environment):
  only that account's worker restarts, every other account keeps running;
- an edit of anything else (name, colour, symbol map, day reset): applied live, the worker keeps running;
- disabling or removing: the worker stops.

Stopping or restarting an account that has open positions, pending orders, active trade-management rules or a role
in the running copier is refused unless the caller confirms (the UI first shows what is open). A stop never closes
anything: positions stay at the broker with their own stop loss; this terminal just stops guarding them.

Risk: a new account without risk rules gets the defaults, cut to the ceiling when the ceiling is tighter; rules
looser than the ceiling are refused as before. An edit that sends no risk or prop rules keeps the saved ones. The
risk state (today's loss, peak, kill switch, pauses) is saved on stop and loaded on start, so a stop and start, or a
remove and add of the same id, never resets it.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import secrets as pysecrets
import threading
from typing import Any, Optional

from fastapi import Body, FastAPI, Header, HTTPException
from pydantic import BaseModel

from . import risk
from .config import save_settings
from .db import now_ms
from .engine import AccountRuntime, Engine
from .models import AccountConfig, RiskProfile

log = logging.getLogger("tt.accounts")

ORDER_WAIT_S = 30.0  # an order in flight is let finish before the worker stops
POLL_WAIT_S = 30.0  # a refresh in flight (it may be flattening) is let finish, never cut off
CONNECT_FIELDS = ("platform", "terminal_path", "login", "server", "credential_ref", "api_host", "api_environment",
                  "allow_live_trading", "allowed_symbols")


class OpenItems(Exception):
    """The account has something open; the caller must confirm before it stops or restarts."""

    def __init__(self, account_id: str, action: str, items: dict[str, Any]) -> None:
        super().__init__(f"{account_id} has open positions, orders or rules")
        self.account_id, self.action, self.items = account_id, action, items


# ----- pure helpers -------------------------------------------------------------------------------------
def connection_key(cfg: AccountConfig) -> tuple:
    key = tuple(tuple(v) if isinstance(v, list) else v for v in (getattr(cfg, f) for f in CONNECT_FIELDS))
    # the Exness API worker is told the account kind (live trading is checked against it)
    return key + ((cfg.kind,) if cfg.platform == "exness_api" else ())


def plan(old: Optional[AccountConfig], new: AccountConfig, running: bool) -> str:
    """What a save does: start | restart | update | stop | save (settings only)."""
    if not new.enabled:
        return "stop" if running else "save"
    if not running:
        return "start"
    if old is None or connection_key(old) != connection_key(new):
        return "restart"
    return "update"


def risk_for_new(ceiling: RiskProfile) -> RiskProfile:
    """The default rules for an account added without any: the defaults, or the ceiling when it is tighter."""
    d = RiskProfile()
    return d if d.is_not_looser_than(ceiling) else ceiling.model_copy(deep=True)


# ----- per-engine bookkeeping (kept on the engine object, so this module adds no engine fields) ---------------
def _ops(engine: Engine) -> dict[str, dict[str, Any]]:
    return engine.__dict__.setdefault("_account_ops", {})


def _connects(engine: Engine) -> dict[str, asyncio.Task]:
    return engine.__dict__.setdefault("_account_connects", {})


def _lock(engine: Engine, account_id: str) -> asyncio.Lock:
    locks = engine.__dict__.setdefault("_account_op_locks", {})
    if account_id not in locks:
        locks[account_id] = asyncio.Lock()
    return locks[account_id]


def _copier_role(engine: Engine, account_id: str) -> Optional[str]:
    cp = getattr(engine, "copier", None)
    if cp is None:
        return None
    try:
        cfg = cp.config()
    except Exception:  # noqa: BLE001
        return None
    if not cfg.enabled:
        return None
    if cfg.master == account_id:
        return "master"
    if any(f.account_id == account_id for f in cfg.followers):
        return "follower"
    return None


def _managed(engine: Engine, account_id: str) -> int:
    try:
        row = engine.store.one("SELECT COUNT(*) AS n FROM managed_positions WHERE account_id=? AND active=1",
                               (account_id,))
        return int(row["n"]) if row else 0
    except Exception:  # noqa: BLE001 - table made by the trade manager; absent in a bare store
        return 0


def open_items(engine: Engine, account_id: str) -> dict[str, Any]:
    """What is open on one account, as last read from the broker (at most one poll pass old)."""
    rt = engine.accounts.get(account_id)
    pos = [{"ticket": p.ticket, "symbol": rt.canonical(p.symbol), "side": p.side.value, "volume": p.volume,
            "profit": round(p.profit, 2), "sl": p.sl} for p in rt.positions] if rt else []
    pend = [{"ticket": o.ticket, "symbol": rt.canonical(o.symbol), "side": o.side.value, "type": o.type.value,
             "volume": o.volume, "price": o.price} for o in rt.pendings] if rt else []
    managed = _managed(engine, account_id)
    role = _copier_role(engine, account_id)
    return {
        "account_id": account_id, "name": rt.cfg.name if rt else account_id, "kind": rt.cfg.kind if rt else "",
        "status": rt.status if rt else "not running", "positions": pos, "pendings": pend, "managed": managed,
        "copier": role, "blocking": bool(pos or pend or managed or role),
    }


def open_summary(engine: Engine) -> dict[str, Any]:
    """Everything a quit stops guarding: for the quit confirm in the desktop app."""
    accs = [open_items(engine, aid) for aid in list(engine.accounts)]
    cp = getattr(engine, "copier", None)
    copier: dict[str, Any] = {"enabled": False, "master": "", "followers": []}
    if cp is not None:
        with contextlib.suppress(Exception):
            c = cp.config()
            copier = {"enabled": c.enabled, "master": c.master, "followers": [f.account_id for f in c.followers]}
    try:
        row = engine.store.one("SELECT COUNT(*) AS n FROM alerts WHERE active=1")
        alerts = int(row["n"]) if row else 0
    except Exception:  # noqa: BLE001
        alerts = 0
    return {
        "accounts": [a for a in accs if a["positions"] or a["pendings"] or a["managed"]],
        "running": [{"id": rt.cfg.id, "name": rt.cfg.name, "kind": rt.cfg.kind, "status": rt.status}
                    for rt in engine.accounts.values()],
        "totals": {"positions": sum(len(a["positions"]) for a in accs), "pendings": sum(len(a["pendings"]) for a in accs),
                   "managed": sum(a["managed"] for a in accs)},
        "copier": copier, "alerts_active": alerts,
    }


def statuses(engine: Engine) -> list[dict[str, Any]]:
    """One row per saved account: disabled | connecting | restarting | stopping | connected | error | not running."""
    ops = _ops(engine)
    out = []
    for cfg in engine.settings.accounts:
        op = ops.get(cfg.id)
        rt = engine.accounts.get(cfg.id)
        error = ""
        if op and op["state"] != "error":
            state = op["state"]
        elif not cfg.enabled:
            state = "disabled"
        elif rt is not None:
            state = {"connected": "connected", "starting": "connecting"}.get(rt.status, "error")
            error = rt.error if state == "error" else ""
        elif op:
            state, error = "error", op.get("error", "")
        else:
            state = "not running"
        out.append({"id": cfg.id, "name": cfg.name, "enabled": cfg.enabled, "state": state, "error": error[:300],
                    "positions": len(rt.positions) if rt else 0, "pendings": len(rt.pendings) if rt else 0})
    return out


def _emit_status(engine: Engine, account_id: str, state: str, error: str = "") -> None:
    engine.emit({"type": "account_runtime", "account_id": account_id, "state": state, "error": error})


# ----- runtime start / stop ---------------------------------------------------------------------------------
def _track(engine: Engine, task: asyncio.Task) -> None:
    """Keep the task where engine.stop() cancels it, and drop it once it is done (no growing list)."""
    engine._tasks.append(task)

    def done(t: asyncio.Task) -> None:
        with contextlib.suppress(ValueError):
            engine._tasks.remove(t)
    task.add_done_callback(done)


def _start(engine: Engine, cfg: AccountConfig, state: str = "connecting") -> None:
    """Start the account's worker in the background; the HTTP answer does not wait for MT5 to come up."""
    _ops(engine)[cfg.id] = {"state": state}
    _emit_status(engine, cfg.id, state)
    task = asyncio.create_task(_connect(engine, cfg), name=f"tt-connect-{cfg.id}")
    _connects(engine)[cfg.id] = task
    _track(engine, task)


async def _connect(engine: Engine, cfg: AccountConfig) -> None:
    acc = cfg.id
    ops = _ops(engine)
    try:
        try:
            worker = engine.factory(cfg)
        except Exception as e:  # noqa: BLE001 - e.g. a platform with no connector: shown in Settings
            ops[acc] = {"state": "error", "error": str(e)}
            _emit_status(engine, acc, "error", str(e))
            log.warning("account %s not started: %s", acc, e)
            return
        rt = AccountRuntime(cfg=cfg, worker=worker)
        saved = engine.store.one("SELECT state FROM risk_state WHERE account_id=?", (acc,))
        if saved:
            rt.state = risk.RiskState.model_validate_json(saved["state"])
        loop = asyncio.get_running_loop()
        fut = loop.run_in_executor(None, worker.start)
        try:
            await asyncio.shield(fut)
            rt.status, rt.error = "connected", ""
        except asyncio.CancelledError:
            # stopped while the terminal was still starting: stop it once its start returns
            fut.add_done_callback(lambda _f: threading.Thread(target=worker.stop, daemon=True).start())
            raise
        except Exception as e:  # noqa: BLE001 - kept "down": the poll loop's watchdog retries the start
            rt.status, rt.error = "down", str(e)
            rt.down_since_ms = now_ms()
            engine._note_connect_result(rt, False)
            log.warning("account %s failed to connect: %s", acc, e)
        engine._order_locks[acc] = asyncio.Lock()
        engine.accounts[acc] = rt
        ops.pop(acc, None)
        if rt.status == "connected":
            engine._back_online(rt)
            try:
                await engine.refresh(acc)
            except Exception as e:  # noqa: BLE001 - the next poll pass tries again
                log.info("first refresh of %s failed: %s", acc, e)
        engine.emit({"type": "account_status", "account_id": acc, "status": rt.status, "error": rt.error})
        _emit_status(engine, acc, "connected" if rt.status == "connected" else "error", rt.error)
        if rt.info is not None:
            engine._emit_account(rt)
    finally:
        if _connects(engine).get(acc) is asyncio.current_task():
            _connects(engine).pop(acc, None)


async def _stop(engine: Engine, account_id: str, keep_watch: bool, state: str = "stopping") -> None:
    """Stop one account's runtime: let a refresh and an order in flight finish, save its risk state, stop the
    worker and drop its locks. Every other account is untouched."""
    pending = _connects(engine).pop(account_id, None)
    if pending is not None and not pending.done():
        pending.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await pending
    rt = engine.accounts.get(account_id)
    if rt is None:
        return
    _ops(engine)[account_id] = {"state": state}
    _emit_status(engine, account_id, state)
    engine.accounts.pop(account_id, None)  # no new poll, tick, journal or manager work from here on
    task = engine._poll_tasks.pop(account_id, None)
    if task is not None and not task.done():
        done, _ = await asyncio.wait({task}, timeout=POLL_WAIT_S)
        if not done:
            log.warning("refresh of %s still running after %.0fs; cancelling it to stop the account", account_id,
                        POLL_WAIT_S)
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
    lock = engine._order_locks.get(account_id)
    got = bool(lock) and await engine._acquire_within(lock, ORDER_WAIT_S)
    try:
        with contextlib.suppress(Exception):
            engine._save_state(rt)
        try:
            await asyncio.to_thread(rt.worker.stop)
        except Exception as e:  # noqa: BLE001
            log.warning("stopping the worker of %s: %s", account_id, e)
        ex = getattr(rt.worker, "_exec", None)
        if ex is not None:
            with contextlib.suppress(Exception):
                ex.shutdown(wait=False)
    finally:
        engine._order_locks.pop(account_id, None)
        engine._order_lock_owner.pop(account_id, None)
        if got and lock is not None:
            lock.release()
    if not engine._state_locks.get(account_id, asyncio.Lock()).locked():
        engine._state_locks.pop(account_id, None)
    if not keep_watch:
        for key in [k for k in engine._tick_subs if k[0] == account_id]:
            engine._tick_subs.pop(key, None)
    _ops(engine).pop(account_id, None)


async def settle(engine: Engine, account_id: Optional[str] = None, timeout: float = 60.0) -> None:
    """Wait for background connects to finish (tests and the shutdown path)."""
    tasks = [t for a, t in list(_connects(engine).items()) if account_id in (None, a)]
    if tasks:
        await asyncio.wait(tasks, timeout=timeout)


async def stop_all(engine: Engine) -> None:
    """Cancel connects still in flight (engine.stop() stops the running workers)."""
    for t in list(_connects(engine).values()):
        t.cancel()
    for t in list(_connects(engine).values()):
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await t
    _connects(engine).clear()


def _check_open(engine: Engine, account_id: str, action: str, confirm: bool) -> None:
    if confirm or account_id not in engine.accounts:
        return
    items = open_items(engine, account_id)
    if items["blocking"]:
        raise OpenItems(account_id, action, items)


def _save(engine: Engine, settings_file: Any) -> None:
    if settings_file is not None:
        save_settings(engine.settings, settings_file)


def _running(engine: Engine, account_id: str) -> bool:
    return account_id in engine.accounts or account_id in _connects(engine)


# ----- operations ---------------------------------------------------------------------------------------------
async def apply_account(engine: Engine, body: AccountConfig, settings_file: Any, confirm: bool = False,
                        reconnect: bool = False) -> dict[str, Any]:
    """Save an account (new or edited) and apply it to the running engine. ValueError: rules or fields refused;
    OpenItems: a stop or restart needs the caller's confirm."""
    want_ref = f"exness_api:{body.id}" if body.platform == "exness_api" else f"mt5:{body.id}"
    if body.credential_ref and body.credential_ref != want_ref:
        raise ValueError(f"credential_ref must be {want_ref}")
    ceiling: RiskProfile = engine.settings.risk_ceiling
    sent = body.model_fields_set
    async with _lock(engine, body.id):
        old = next((a for a in engine.settings.accounts if a.id == body.id), None)
        upd: dict[str, Any] = {}
        if "risk" not in sent:
            upd["risk"] = old.risk if old is not None else risk_for_new(ceiling)
        if "prop" not in sent and old is not None:
            upd["prop"] = old.prop
        if "enabled" not in sent and old is not None:
            upd["enabled"] = old.enabled
        acc = body.model_copy(update=upd) if upd else body
        if not acc.risk.is_not_looser_than(ceiling):
            raise ValueError("risk settings above the ceiling in settings.json can only be changed in that file")
        running = _running(engine, acc.id)
        live = engine.accounts.get(acc.id)
        action = plan(live.cfg if live is not None else old, acc, running)
        if reconnect and action == "update":
            action = "restart"
        if action in ("stop", "restart"):
            _check_open(engine, acc.id, action, confirm)
        engine.settings.accounts = [a for a in engine.settings.accounts if a.id != acc.id] + [acc]
        _save(engine, settings_file)
        if action == "start":
            _start(engine, acc)
        elif action == "restart":
            await _stop(engine, acc.id, keep_watch=True, state="restarting")
            _start(engine, acc, state="restarting")
        elif action == "stop":
            await _stop(engine, acc.id, keep_watch=False)
            engine.emit({"type": "account_removed", "account_id": acc.id, "reason": "disabled"})
        elif action == "update" and live is not None:
            live.cfg = acc
            engine._emit_account(live)
    return {"ok": True, "action": action, "state": _state_of(engine, acc.id)}


async def set_enabled(engine: Engine, account_id: str, enabled: bool, settings_file: Any,
                      confirm: bool = False) -> dict[str, Any]:
    old = next((a for a in engine.settings.accounts if a.id == account_id), None)
    if old is None:
        raise KeyError(account_id)
    body = old.model_copy(update={"enabled": enabled})
    return await apply_account(engine, body, settings_file, confirm=confirm)


async def reconnect(engine: Engine, account_id: str, confirm: bool = False) -> dict[str, Any]:
    old = next((a for a in engine.settings.accounts if a.id == account_id), None)
    if old is None:
        raise KeyError(account_id)
    if not old.enabled:
        raise ValueError("the account is disabled; enable it first")
    async with _lock(engine, account_id):
        _check_open(engine, account_id, "restart", confirm)
        await _stop(engine, account_id, keep_watch=True, state="restarting")
        cfg = next(a for a in engine.settings.accounts if a.id == account_id)
        _start(engine, cfg, state="restarting")
    return {"ok": True, "action": "restart", "state": _state_of(engine, account_id)}


async def remove_account(engine: Engine, account_id: str, settings_file: Any, confirm: bool = False) -> dict[str, Any]:
    if not any(a.id == account_id for a in engine.settings.accounts) and not _running(engine, account_id):
        raise KeyError(account_id)
    async with _lock(engine, account_id):
        _check_open(engine, account_id, "remove", confirm)
        await _stop(engine, account_id, keep_watch=False)
        engine.settings.accounts = [a for a in engine.settings.accounts if a.id != account_id]
        engine.settings.groups = {g: [m for m in ms if m.account_id != account_id]
                                  for g, ms in engine.settings.groups.items()}
        _save(engine, settings_file)
        _ops(engine).pop(account_id, None)
        engine.emit({"type": "account_removed", "account_id": account_id, "reason": "removed"})
    return {"ok": True, "action": "removed", "state": "removed"}


def _state_of(engine: Engine, account_id: str) -> str:
    return next((s["state"] for s in statuses(engine) if s["id"] == account_id), "removed")


# ----- HTTP ------------------------------------------------------------------------------------------------------
def _pc_only(x_tt_remote: str) -> None:
    if x_tt_remote == "1":
        raise HTTPException(403, "accounts and the engine can only be changed on the PC")


def _http(e: Exception) -> HTTPException:
    if isinstance(e, OpenItems):
        what = {"remove": "removing", "stop": "disabling", "restart": "reconnecting"}.get(e.action, e.action)
        return HTTPException(409, {"code": "open_items", "action": e.action, "open": e.items,
                                   "message": f"{e.items['name']} has open positions, orders or rules; confirm "
                                              f"{what} it (nothing is closed: the broker keeps the stops)"})
    if isinstance(e, KeyError):
        return HTTPException(404, "no such account")
    return HTTPException(400, str(e))


async def put_account_route(engine: Engine, acc: AccountConfig, settings_file: Any, confirm: bool, reconnect_: bool,
                            x_tt_remote: str) -> dict[str, Any]:
    """PUT /settings/accounts (the route stays in server.py; the work is here)."""
    _pc_only(x_tt_remote)
    try:
        return await apply_account(engine, acc, settings_file, confirm=confirm, reconnect=reconnect_)
    except (OpenItems, KeyError, ValueError) as e:
        raise _http(e)


class EnabledBody(BaseModel):
    enabled: bool
    confirm: bool = False


class ConfirmBody(BaseModel):
    confirm: bool = False


def register(app: FastAPI, engine: Engine, deps: list[Any], settings_file: Any = None) -> None:
    @app.get("/settings/accounts/status", dependencies=deps)
    async def account_statuses():
        return {"accounts": statuses(engine)}

    @app.get("/settings/accounts/{account_id}/open", dependencies=deps)
    async def account_open(account_id: str):
        if account_id not in engine.accounts and not any(a.id == account_id for a in engine.settings.accounts):
            raise HTTPException(404, "no such account")
        return open_items(engine, account_id)

    @app.delete("/settings/accounts/{account_id}", dependencies=deps)
    async def account_delete(account_id: str, confirm: bool = False, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        try:
            return await remove_account(engine, account_id, settings_file, confirm=confirm)
        except (OpenItems, KeyError, ValueError) as e:
            raise _http(e)

    @app.post("/settings/accounts/{account_id}/enabled", dependencies=deps)
    async def account_enabled(account_id: str, body: EnabledBody, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        try:
            return await set_enabled(engine, account_id, body.enabled, settings_file, confirm=body.confirm)
        except (OpenItems, KeyError, ValueError) as e:
            raise _http(e)

    @app.post("/settings/accounts/{account_id}/reconnect", dependencies=deps)
    async def account_reconnect(account_id: str, body: ConfirmBody = Body(default=ConfirmBody()),
                                x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        try:
            return await reconnect(engine, account_id, confirm=body.confirm)
        except (OpenItems, KeyError, ValueError) as e:
            raise _http(e)

    # ----- desktop quit: what the quit confirm lists, and a graceful stop ------------------------------------------
    @app.get("/engine/open-summary", dependencies=deps)
    async def engine_open_summary():
        return open_summary(engine)

    @app.post("/engine/shutdown", dependencies=deps)
    async def engine_shutdown(x_tt_remote: str = Header(default=""), x_tt_control: str = Header(default="")):
        """Graceful stop for the desktop app's Quit (Windows has no SIGTERM): the servers exit, the lifespan runs
        engine.stop() (workers stopped, risk state saved) and the process ends. `__main__` sets the hook.

        Besides the API token it needs the control token (X-TT-Control), which `__main__` prints only for the
        Electron main process: the windows get the API token but never this one, so a page (or a script injected
        into one) can't stop the engine around the quit confirm that lists what stops being guarded."""
        _pc_only(x_tt_remote)
        fn = getattr(app.state, "tt_shutdown", None)
        ctl = getattr(app.state, "tt_control", None)
        if fn is None or not ctl:
            raise HTTPException(503, "this engine was not started by the app; stop it where it was started")
        if not pysecrets.compare_digest(x_tt_control.encode(), str(ctl).encode()):
            raise HTTPException(403, "only the desktop app's Quit can stop the engine")
        log.info("shutdown requested by the desktop app")
        asyncio.get_running_loop().call_later(0.2, fn)
        return {"ok": True}
