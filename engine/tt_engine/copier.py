"""Trade copier: one master account's positions mirrored on follower accounts.

Safety rules, all enforced here and tested:
- OFF by default. Turning it on records the master's open tickets as a baseline: only positions opened after that
  are copied, and a master position older than max_delay_s (measured on the master's own broker clock) is never
  copied late.
- Every follower open is a normal order through Engine.place, so the follower's own risk rules (1%/5%/20%, open
  risk, exposure caps, prop rules, kill switch, lock) decide. Sizing is the follower's own risk % or a lot
  multiplier of the master's volume. A refused copy is recorded and never retried, so there is no order storm.
- Idempotent: the follower's client order id is derived from (master, ticket, follower), and Engine.place returns
  the first result for a repeated id; the link row is written before the order is sent, so a crash or restart
  resumes and never opens a second copy.
- Never opens on a follower whose kill switch or lock is on, that is paused, or that is a prop account without
  allow_copy_trading (the same flag is needed on a prop master). Closes and stop tightening still follow the
  master on such a follower, because they only take risk away.
- Stop loss changes: a follower stop is tightened when the master tightens; it is widened only when the master
  widened AND the follower's risk rules allow it (Engine.modify re-checks risk that grows). A stop is never removed.
- Partial closes are proportional to the follower's opening volume and computed from the current volumes every
  pass, so a repeat can never close twice; a close in flight waits for the broker before anything is resent.
- A master account that is not connected, or whose refresh fails, is never read as "position closed".
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
from typing import TYPE_CHECKING, Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .db import now_ms
from .models import OrderRequest, OrderSource, OrderType, Position, Side
from .sizing import round_volume_down

if TYPE_CHECKING:  # pragma: no cover
    from .engine import AccountRuntime, Engine

log = logging.getLogger("tt.copier")
STRICT = ConfigDict(allow_inf_nan=False, extra="forbid")

SCHEMA = """
CREATE TABLE IF NOT EXISTS copier_links (
  master_account TEXT NOT NULL,
  master_ticket INTEGER NOT NULL,
  follower_account TEXT NOT NULL,
  client_order_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  follower_ticket INTEGER,
  symbol TEXT NOT NULL DEFAULT '',
  follower_symbol TEXT NOT NULL DEFAULT '',
  side TEXT NOT NULL DEFAULT '',
  master_volume0 REAL,
  follower_volume0 REAL,
  master_sl REAL,
  master_tp REAL,
  pending TEXT NOT NULL DEFAULT '{}',
  tries INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (master_account, master_ticket, follower_account)
);
CREATE TABLE IF NOT EXISTS copier_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time_ms INTEGER NOT NULL,
  master_account TEXT NOT NULL,
  master_ticket INTEGER NOT NULL,
  follower_account TEXT NOT NULL,
  action TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT
);
"""

CONFIG_KEY = "copier.config"
BASELINE_KEY = "copier.baseline"
ACTIVE = ("opening", "unknown", "open", "closing")
FINAL = ("closed", "refused", "skipped", "failed")
CLOSE_TRIES = 5
RETRY_MS = 10_000
INFLIGHT_WAIT_MS = 10_000
UNKNOWN_GIVE_UP_MS = 15 * 60_000
EPS = 1e-9


class FollowerConfig(BaseModel):
    model_config = STRICT
    account_id: str = Field(min_length=1, max_length=64)
    mode: Literal["risk_pct", "multiplier"] = "risk_pct"
    risk_pct: float = Field(0.5, gt=0, le=100, description="the follower's own risk per copied trade")
    multiplier: float = Field(1.0, gt=0, le=100, description="follower lots = master lots x this")
    symbol_map: dict[str, str] = Field(default_factory=dict, description="master symbol -> follower symbol")
    symbols: list[str] = Field(default_factory=list, max_length=200, description="copy only these (empty = all)")
    paused: bool = False
    copy_tp: bool = True

    @field_validator("symbol_map")
    @classmethod
    def _map(cls, v: dict[str, str]) -> dict[str, str]:
        import re
        for k, x in v.items():
            if not (re.fullmatch(r"[A-Za-z0-9._#-]{1,32}", k) and re.fullmatch(r"[A-Za-z0-9._#-]{1,32}", x)):
                raise ValueError("symbol map entries are broker-style names")
        return v


class CopierConfig(BaseModel):
    model_config = STRICT
    enabled: bool = False
    master: str = Field("", max_length=64)
    followers: list[FollowerConfig] = Field(default_factory=list, max_length=20)
    max_delay_s: int = Field(120, ge=0, le=86_400, description="never copy a master trade older than this (0 = no limit)")


def client_id(master: str, ticket: int, follower: str) -> str:
    h = hashlib.sha1(f"{master}|{ticket}|{follower}".encode()).hexdigest()[:24]
    return f"cp-{h}"


def tighter(side: Side, new: float, old: Optional[float]) -> bool:
    return old is None or (new - old) * side.sign > EPS


def _same(a: Optional[float], b: Optional[float]) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return abs(a - b) <= 1e-9 * max(1.0, abs(a))


class Copier:
    def __init__(self, engine: "Engine") -> None:
        self.engine = engine
        self.store = engine.store
        self.store.executescript(SCHEMA)
        self._lock = asyncio.Lock()
        self.last_pass_ms = 0
        self.last_error = ""
        self.passes = 0
        self._cfg: Optional[CopierConfig] = None

    # ----- config --------------------------------------------------------------------------------------------
    def config(self) -> CopierConfig:
        if self._cfg is None:
            raw = self.store.kv_get(CONFIG_KEY)
            try:
                self._cfg = CopierConfig.model_validate(raw) if raw else CopierConfig()
            except Exception:  # noqa: BLE001 - a damaged saved config fails safe: off
                self._cfg = CopierConfig()
        return self._cfg

    def validate(self, cfg: CopierConfig) -> list[str]:
        """Problems that stop the config from being saved (empty = fine)."""
        errs: list[str] = []
        accs = self.engine.accounts
        if cfg.enabled and not cfg.master:
            errs.append("pick a master account")
        if cfg.master and cfg.master not in accs:
            errs.append(f"no account {cfg.master}")
        seen: set[str] = set()
        for f in cfg.followers:
            if f.account_id == cfg.master:
                errs.append("the master can't follow itself")
            if f.account_id in seen:
                errs.append(f"{f.account_id} is listed twice")
            seen.add(f.account_id)
            if f.account_id not in accs:
                errs.append(f"no account {f.account_id}")
        if cfg.enabled:
            for acc in [cfg.master, *seen]:
                rt = accs.get(acc)
                if rt is not None and rt.cfg.kind == "prop" and not (rt.cfg.prop and rt.cfg.prop.allow_copy_trading):
                    errs.append(f"{acc} is a prop account without 'allow copy trading' (many firms forbid copying)")
            m = accs.get(cfg.master)
            if m is not None and m.status != "connected":
                errs.append(f"the master {cfg.master} must be connected to turn the copier on")
        return errs

    def warnings(self, cfg: CopierConfig) -> list[str]:
        out = []
        for f in cfg.followers:
            rt = self.engine.accounts.get(f.account_id)
            if rt and f.mode == "risk_pct" and f.risk_pct > rt.cfg.risk.risk_per_trade_pct:
                out.append(f"{f.account_id}: {f.risk_pct:g}% is above its {rt.cfg.risk.risk_per_trade_pct:g}% per-trade "
                           "limit; copies are sized at the limit")
        return out

    async def set_config(self, cfg: CopierConfig) -> dict[str, Any]:
        errs = self.validate(cfg)
        if errs:
            raise ValueError("; ".join(errs))
        async with self._lock:  # never while a pass is acting
            old = self.config()
            if cfg.enabled and (not old.enabled or old.master != cfg.master):
                rt = self.engine.rt(cfg.master)
                await self.engine.refresh(cfg.master)
                self.store.kv_set(BASELINE_KEY, {"master": cfg.master, "tickets": [p.ticket for p in rt.positions],
                                                 "since_ms": now_ms()})
            self.store.kv_set(CONFIG_KEY, cfg.model_dump())
            self._cfg = cfg
        self._log(cfg.master or "-", 0, "-", "config", True,
                  ("on" if cfg.enabled else "off") + f", {len(cfg.followers)} follower(s)")
        return {"ok": True, "config": cfg.model_dump(), "warnings": self.warnings(cfg)}

    def baseline(self, master: str) -> set[int]:
        b = self.store.kv_get(BASELINE_KEY) or {}
        return set(b.get("tickets", [])) if b.get("master") == master else set()

    # ----- views ---------------------------------------------------------------------------------------------
    def links(self, status: Optional[str] = None, limit: int = 200) -> list[dict[str, Any]]:
        limit = max(1, min(limit, 1000))
        if status == "active":
            rows = self.store.query(f"SELECT * FROM copier_links WHERE status IN ({','.join('?' * len(ACTIVE))}) "
                                    "ORDER BY updated_ms DESC LIMIT ?", (*ACTIVE, limit))
        elif status:
            rows = self.store.query("SELECT * FROM copier_links WHERE status=? ORDER BY updated_ms DESC LIMIT ?",
                                    (status, limit))
        else:
            rows = self.store.query("SELECT * FROM copier_links ORDER BY updated_ms DESC LIMIT ?", (limit,))
        for r in rows:
            r["pending"] = json.loads(r["pending"] or "{}")
        return rows

    def log_rows(self, limit: int = 100) -> list[dict[str, Any]]:
        return self.store.query("SELECT * FROM copier_log ORDER BY id DESC LIMIT ?", (max(1, min(limit, 1000)),))

    def status(self) -> dict[str, Any]:
        n = self.store.one(f"SELECT COUNT(*) AS n FROM copier_links WHERE status IN ({','.join('?' * len(ACTIVE))})", ACTIVE)
        return {"enabled": self.config().enabled, "last_pass_ms": self.last_pass_ms, "last_error": self.last_error,
                "passes": self.passes, "active_links": n["n"] if n else 0}

    # ----- bookkeeping ---------------------------------------------------------------------------------------
    def _log(self, master: str, ticket: int, follower: str, action: str, ok: bool, detail: str) -> None:
        self.store.execute("INSERT INTO copier_log(time_ms,master_account,master_ticket,follower_account,action,ok,detail) "
                           "VALUES(?,?,?,?,?,?,?)", (now_ms(), master, ticket, follower, action, 1 if ok else 0, detail[:500]))
        self.engine.emit({"type": "copier", "master": master, "ticket": ticket, "follower": follower, "action": action,
                          "ok": ok, "detail": detail})

    def _link(self, master: str, ticket: int, follower: str) -> Optional[dict[str, Any]]:
        r = self.store.one("SELECT * FROM copier_links WHERE master_account=? AND master_ticket=? AND follower_account=?",
                           (master, ticket, follower))
        if r:
            r["pending"] = json.loads(r["pending"] or "{}")
        return r

    def _insert(self, master: str, p: Position, follower: str, status: str, detail: str = "",
                follower_symbol: str = "") -> None:
        t = now_ms()
        self.store.execute(
            "INSERT OR IGNORE INTO copier_links(master_account,master_ticket,follower_account,client_order_id,status,"
            "symbol,follower_symbol,side,master_volume0,master_sl,master_tp,detail,created_ms,updated_ms) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (master, p.ticket, follower, client_id(master, p.ticket, follower), status, p.symbol, follower_symbol,
             p.side.value, p.volume, p.sl, p.tp, detail[:500], t, t))

    def _update(self, link: dict[str, Any], **kw: Any) -> None:
        if "pending" in kw:
            kw["pending"] = json.dumps(kw["pending"])
        kw["updated_ms"] = now_ms()
        cols = ", ".join(f"{k}=?" for k in kw)
        self.store.execute(f"UPDATE copier_links SET {cols} WHERE master_account=? AND master_ticket=? AND follower_account=?",
                           (*kw.values(), link["master_account"], link["master_ticket"], link["follower_account"]))
        for k, v in kw.items():
            link[k] = json.loads(v) if k == "pending" else v

    def _skip(self, master: str, p: Position, follower: str, why: str) -> None:
        self._insert(master, p, follower, "skipped", why)
        self._log(master, p.ticket, follower, "skip", False, why)

    # ----- the pass ------------------------------------------------------------------------------------------
    async def run_once(self) -> bool:
        """One copier pass. Returns False when a pass is already running (nothing is done twice)."""
        if self._lock.locked():
            return False
        async with self._lock:
            cfg = self.config()
            if not cfg.enabled:
                return True
            try:
                await self._pass(cfg)
                self.last_error = ""
            except Exception as e:  # noqa: BLE001 - the loop must keep running; the error is shown in the UI
                self.last_error = str(e)[:300]
                log.exception("copier pass failed")
            self.passes += 1
            self.last_pass_ms = now_ms()
            return True

    async def _fresh(self, acc: str, cache: dict[str, bool]) -> bool:
        """Refresh an account once per pass. False (never 'empty') when it can't be read now."""
        if acc in cache:
            return cache[acc]
        rt = self.engine.accounts.get(acc)
        ok = False
        if rt is not None and rt.status == "connected":
            try:
                await self.engine.refresh(acc)
                ok = True
            except Exception as e:  # noqa: BLE001
                log.info("copier: %s could not be refreshed: %s", acc, e)
        cache[acc] = ok
        return ok

    async def _pass(self, cfg: CopierConfig) -> None:
        fresh: dict[str, bool] = {}
        # 1. existing copies, whatever master they came from
        active = self.store.query(f"SELECT * FROM copier_links WHERE status IN ({','.join('?' * len(ACTIVE))}) "
                                  "ORDER BY created_ms", ACTIVE)
        for link in active:
            link["pending"] = json.loads(link["pending"] or "{}")
            try:
                await self._manage(cfg, link, fresh)
            except Exception as e:  # noqa: BLE001 - one link failing must not stop the others
                self._log(link["master_account"], link["master_ticket"], link["follower_account"], "error", False, str(e))
        # 2. new master positions
        if not cfg.master or not await self._fresh(cfg.master, fresh):
            return
        mrt = self.engine.rt(cfg.master)
        if mrt.cfg.kind == "prop" and not (mrt.cfg.prop and mrt.cfg.prop.allow_copy_trading):
            self.last_error = f"{cfg.master} is a prop account without 'allow copy trading': nothing is copied"
            return
        base = self.baseline(cfg.master)
        for p in list(mrt.positions):
            if p.ticket in base:
                continue
            for f in cfg.followers:
                if self._link(cfg.master, p.ticket, f.account_id):
                    continue
                try:
                    await self._open(cfg, f, mrt, p, fresh)
                except Exception as e:  # noqa: BLE001
                    self._log(cfg.master, p.ticket, f.account_id, "error", False, str(e))

    async def _age_ms(self, mrt: "AccountRuntime", p: Position) -> Optional[int]:
        """How old the master position is on the master's own broker clock: 0 when the broker gives no open time,
        None when the master's clock can't be read right now (then the copy waits: never copied late by accident)."""
        if not p.open_time_ms:
            return 0
        try:
            tick = await self.engine._call(mrt, "tick", p.symbol)
        except Exception:  # noqa: BLE001
            return None
        return max(0, tick.time_ms - p.open_time_ms) if tick.time_ms else 0

    async def _open(self, cfg: CopierConfig, f: FollowerConfig, mrt: "AccountRuntime", p: Position,
                    fresh: dict[str, bool]) -> None:
        master, acc = cfg.master, f.account_id
        frt = self.engine.accounts.get(acc)
        mcanon = mrt.canonical(p.symbol)
        if frt is None:
            return self._skip(master, p, acc, "follower account is not running")
        if f.symbols and mcanon not in f.symbols:
            return self._skip(master, p, acc, f"{mcanon} is not in this follower's symbol list")
        if f.paused:
            return self._skip(master, p, acc, "follower is paused")
        if frt.cfg.kind == "prop" and not (frt.cfg.prop and frt.cfg.prop.allow_copy_trading):
            return self._skip(master, p, acc, "prop account without 'allow copy trading'")
        if frt.state.kill_switch:
            return self._skip(master, p, acc, "kill switch is on")
        if frt.state.locked:
            return self._skip(master, p, acc, f"account is locked: {frt.state.lock_reason}")
        if cfg.max_delay_s:
            age = await self._age_ms(mrt, p)
            if age is None:
                return  # the master's clock can't be read now: wait (the next pass measures again)
            if age > cfg.max_delay_s * 1000:
                return self._skip(master, p, acc, f"master trade is older than {cfg.max_delay_s}s: not copied late")
        if p.sl is None:
            return  # wait (within max_delay) for the master's stop loss: an order without one is refused anyway
        if not await self._fresh(acc, fresh):
            return  # not connected now: try again next pass, within max_delay
        fsym = f.symbol_map.get(mcanon, mcanon)
        cid = client_id(master, p.ticket, acc)
        kw: dict[str, Any] = {}
        if f.mode == "multiplier":
            inst = await self.engine.instrument(frt, frt.broker_symbol(fsym))
            vol = round_volume_down(inst, p.volume * f.multiplier + inst.lot_step * 1e-6)
            if vol < inst.min_lot - EPS:
                return self._skip(master, p, acc, f"{p.volume:g} x {f.multiplier:g} is below the minimum lot")
            kw["volume"] = vol
        else:
            kw["risk_pct"] = f.risk_pct
        req = OrderRequest(client_order_id=cid, account_id=acc, symbol=fsym, side=p.side, type=OrderType.MARKET,
                           sl=p.sl, tp=p.tp if f.copy_tp else None, source=OrderSource.ALGO,
                           comment=f"copy {master}#{p.ticket}"[:31], **kw)
        self._insert(master, p, acc, "opening", follower_symbol=fsym)  # written before the send: a restart resumes
        link = self._link(master, p.ticket, acc)
        assert link is not None
        try:
            res = await self.engine.place(req)
        except Exception as e:
            if self.store.one("SELECT 1 AS x FROM orders WHERE client_order_id=?", (cid,)) is None:
                # it failed before anything reached the broker: recorded and never retried (no retry storm, and no
                # copy sent minutes later by a loop that keeps deleting and re-creating the link)
                self._update(link, status="failed", detail=f"not sent: {type(e).__name__}: {str(e)[:250]}")
                self._log(master, p.ticket, acc, "open", False, f"not sent: {str(e)[:250]}")
                return
            raise  # the order row exists: the link stays and _resolve reads what the broker did
        self._apply_place(link, res)

    def _apply_place(self, link: dict[str, Any], res: dict[str, Any]) -> None:
        m, t, acc = link["master_account"], link["master_ticket"], link["follower_account"]
        if res.get("duplicate"):
            order = res["order"]
            st = order.get("status")
            if st in ("filled", "partially_filled") and order.get("position_ticket"):
                self._update(link, status="open", follower_ticket=order["position_ticket"],
                             follower_volume0=order.get("filled_volume") or order.get("volume"), detail="")
                self._log(m, t, acc, "open", True, f"copied {order.get('volume')} lots (resumed)")
            elif st in ("rejected", "not_executed"):
                self._update(link, status="failed", detail=order.get("message") or st)
                self._log(m, t, acc, "open", False, order.get("message") or st)
            else:
                self._update(link, status="unknown", detail=f"order status {st}")
            return
        if res.get("ok"):
            r = res.get("result") or {}
            vol = r.get("filled_volume") or r.get("volume") or (res.get("decision") or {}).get("volume")
            if not r.get("position_ticket"):  # filled but no ticket in the reply: find it by its tag
                self._update(link, status="unknown", follower_volume0=vol, detail="filled; looking up the position")
                return
            self._update(link, status="open", follower_ticket=r.get("position_ticket"), follower_volume0=vol, detail="")
            self._log(m, t, acc, "open", True, f"copied {vol} lots")
            return
        if res.get("status") == "unknown":
            self._update(link, status="unknown", detail=str(res.get("message", ""))[:300])
            self._log(m, t, acc, "open", False, "outcome unknown; checking the broker before anything else")
            return
        dec = res.get("decision") or {}
        if dec and not dec.get("allowed", True):
            why = "; ".join(dec.get("reasons") or ["refused by the risk rules"])
            self._update(link, status="refused", detail=why)
            self._log(m, t, acc, "refused", False, why)
            return
        why = (res.get("result") or {}).get("message") or res.get("message") or "the broker rejected the order"
        self._update(link, status="failed", detail=str(why))
        self._log(m, t, acc, "open", False, str(why))

    async def _resolve(self, link: dict[str, Any], fresh: dict[str, bool]) -> None:
        """An 'opening' (crash before the send result was stored) or 'unknown' link: read what the broker did."""
        order = self.store.one("SELECT * FROM orders WHERE client_order_id=?", (link["client_order_id"],))
        if order is None:
            # never reached the broker (crash between the link and the order row): drop the link, the next pass
            # decides again (and the max-delay rule keeps it from being copied late)
            self.store.execute("DELETE FROM copier_links WHERE client_order_id=?", (link["client_order_id"],))
            return
        if order["status"] in ("filled", "partially_filled") and order.get("position_ticket"):
            self._update(link, status="open", follower_ticket=order["position_ticket"],
                         follower_volume0=order.get("filled_volume") or order["volume"])
            self._log(link["master_account"], link["master_ticket"], link["follower_account"], "open", True,
                      "copy confirmed at the broker")
            return
        if order["status"] in ("rejected", "not_executed"):
            self._update(link, status="failed", detail=order.get("message") or order["status"])
            return
        acc = link["follower_account"]
        if link["status"] == "opening":
            self._update(link, status="unknown", detail=f"order status {order['status']}")
        if await self._fresh(acc, fresh):
            tag = link["client_order_id"][:31]
            hit = next((p for p in self.engine.rt(acc).positions if p.comment == tag), None)
            if hit:
                self._update(link, status="open", follower_ticket=hit.ticket, follower_volume0=hit.volume)
                return
        if now_ms() - link["created_ms"] > UNKNOWN_GIVE_UP_MS and link["status"] == "unknown":
            self._log(link["master_account"], link["master_ticket"], acc, "unknown", False,
                      "copy outcome still unknown; check the follower's positions by hand")
            self._update(link, detail="outcome unknown: check by hand", created_ms=now_ms())

    async def _manage(self, cfg: CopierConfig, link: dict[str, Any], fresh: dict[str, bool]) -> None:
        if link["status"] in ("opening", "unknown"):
            await self._resolve(link, fresh)
            if link.get("status") not in ("open",):
                return
        m, mt, acc = link["master_account"], link["master_ticket"], link["follower_account"]
        if not await self._fresh(acc, fresh):
            return
        frt = self.engine.rt(acc)
        fpos = next((p for p in frt.positions if p.ticket == link["follower_ticket"]), None)
        if fpos is None:
            self._update(link, status="closed", pending={},
                         detail=link["detail"] if link["status"] == "closing" else "follower position closed")
            self._log(m, mt, acc, "closed", True, "follower position is closed")
            return
        if not await self._fresh(m, fresh):
            return  # master can't be read now: never take that as 'closed'
        mpos = next((p for p in self.engine.rt(m).positions if p.ticket == mt), None)
        if mpos is None:
            await self._close(link, frt, fpos)
            return
        fcfg = next((f for f in cfg.followers if f.account_id == acc), None)
        await self._partial(link, frt, fpos, mpos)
        fpos = next((p for p in frt.positions if p.ticket == link["follower_ticket"]), None)
        if fpos is not None:
            await self._stops(link, frt, fpos, mpos, copy_tp=fcfg.copy_tp if fcfg else True)

    async def _close(self, link: dict[str, Any], frt: "AccountRuntime", fpos: Position) -> None:
        m, mt, acc = link["master_account"], link["master_ticket"], link["follower_account"]
        pend = link["pending"]
        now = now_ms()
        if link["status"] == "closing" and now - pend.get("close_t", 0) < RETRY_MS:
            return
        if link["tries"] >= CLOSE_TRIES:
            if not pend.get("gave_up"):
                msg = f"copier could not close {acc} #{fpos.ticket} after {CLOSE_TRIES} tries; close it by hand"
                self._update(link, pending={**pend, "gave_up": 1}, detail=msg)
                self._log(m, mt, acc, "close", False, msg)
                self.engine.notifier.notify("guard", f"{acc}:copier_close:{fpos.ticket}", msg, acc, "critical", force=True)
            return
        self._update(link, status="closing", tries=link["tries"] + 1, pending={**pend, "close_t": now},
                     detail="master closed")
        res = await self.engine.close(acc, fpos.ticket, None, idempotency_key=f"{link['client_order_id']}:close")
        gone = not any(p.ticket == fpos.ticket for p in frt.positions)
        if gone:
            self._update(link, status="closed", pending={}, detail="closed with the master")
            self._log(m, mt, acc, "close", True, "closed with the master")
        else:
            self._log(m, mt, acc, "close", False, str(res.get("message", "still open"))[:300])

    async def _partial(self, link: dict[str, Any], frt: "AccountRuntime", fpos: Position, mpos: Position) -> None:
        m0, f0 = link["master_volume0"] or 0.0, link["follower_volume0"] or 0.0
        if not (m0 > 0 and f0 > 0) or mpos.volume >= m0 - EPS:
            return
        pend = link["pending"]
        now = now_ms()
        inflight = pend.get("partial")
        if inflight and fpos.volume >= inflight["before"] - EPS and now - inflight["t"] < INFLIGHT_WAIT_MS:
            return  # the last partial may still be on its way: never send a second one meanwhile
        inst = await self.engine.instrument(frt, fpos.symbol)
        target = max(inst.min_lot, round_volume_down(inst, f0 * mpos.volume / m0 + inst.lot_step * 1e-6))
        close_vol = round_volume_down(inst, fpos.volume - target + inst.lot_step * 1e-6)
        if close_vol < inst.min_lot - EPS:
            if inflight:
                self._update(link, pending={k: v for k, v in pend.items() if k != "partial"})
            return
        self._update(link, pending={**pend, "partial": {"before": fpos.volume, "t": now}})
        key = f"{link['client_order_id']}:p{int(round(mpos.volume * 1e6))}"
        res = await self.engine.close(link["follower_account"], fpos.ticket, close_vol, idempotency_key=key)
        ok = bool(res.get("ok"))
        self._log(link["master_account"], link["master_ticket"], link["follower_account"], "partial", ok,
                  f"closed {close_vol:g} of {fpos.volume:g} lots (master {mpos.volume:g} of {m0:g})" if ok
                  else str(res.get("message", ""))[:300])

    async def _stops(self, link: dict[str, Any], frt: "AccountRuntime", fpos: Position, mpos: Position,
                     copy_tp: bool) -> None:
        old_sl, old_tp = link["master_sl"], link["master_tp"]
        sl_changed = mpos.sl is not None and not _same(mpos.sl, old_sl)
        tp_changed = copy_tp and not _same(mpos.tp, old_tp)
        if not (sl_changed or tp_changed):
            return
        pend = link["pending"]
        if now_ms() < pend.get("modify_until", 0):
            return
        sl_arg: Any = "keep"
        note = []
        if sl_changed and not _same(mpos.sl, fpos.sl):
            if tighter(fpos.side, mpos.sl, fpos.sl):
                sl_arg = mpos.sl
            elif old_sl is not None and not tighter(fpos.side, mpos.sl, old_sl):
                sl_arg = mpos.sl  # the master widened: the follower follows only if its own risk rules allow it
            else:
                note.append("follower stop is already tighter: kept")
        tp_arg: Any = mpos.tp if tp_changed and not _same(mpos.tp, fpos.tp) else "keep"
        if sl_arg == "keep" and tp_arg == "keep":
            self._update(link, master_sl=mpos.sl, master_tp=mpos.tp if copy_tp else old_tp)
            if note:
                self._log(link["master_account"], link["master_ticket"], link["follower_account"], "modify", True, note[0])
            return
        res = await self.engine.modify(link["follower_account"], fpos.ticket, sl_arg, tp_arg)
        ok = bool(res.get("ok"))
        msg = str(res.get("message", ""))[:300]
        widening = sl_arg != "keep" and not tighter(fpos.side, sl_arg, fpos.sl)
        if ok or widening:
            # done, or a widening the follower's rules refused (never retried); a failed tightening is retried
            self._update(link, master_sl=mpos.sl, master_tp=mpos.tp if copy_tp else old_tp,
                          pending={k: v for k, v in pend.items() if k not in ("modify_fails", "modify_until")})
        else:
            fails = pend.get("modify_fails", 0) + 1
            self._update(link, pending={**pend, "modify_fails": fails,
                                        "modify_until": now_ms() + min(300_000, RETRY_MS * 2 ** (fails - 1))})
        self._log(link["master_account"], link["master_ticket"], link["follower_account"], "modify", ok,
                  (f"SL {sl_arg if sl_arg != 'keep' else 'kept'}, TP {tp_arg if tp_arg != 'keep' else 'kept'}"
                   + (f": {msg}" if not ok else "")))

    # ----- loop ----------------------------------------------------------------------------------------------
    async def loop(self, interval_s: float = 1.0) -> None:
        while True:
            try:
                await self.run_once()
            except Exception:  # noqa: BLE001
                log.exception("copier loop")
            await asyncio.sleep(interval_s)
