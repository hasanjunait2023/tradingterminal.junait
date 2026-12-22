"""Alerts: price, indicator, drawing and multi-condition rules in the condition language.

A rule watches one symbol/timeframe on one account's data feed. `trigger`:
- "tick": checked on the forming bar every pass (price touches, crosses as they happen)
- "bar_close": checked once per closed bar (indicator signals that must not repaint)
Price-level rules on "tick" (close vs a value or a drawn line) are wick-safe: they fire when the
high/low since the last pass reached across the level, from ticks, M1 bars and the rule's bars
(tt_engine/wick.py), so a spike through a level and back between two passes still fires once.
It fires on a false->true edge, then follows `frequency` ("once" switches the rule off,
"once_per_bar" waits for the next bar, "every_time" re-arms when the condition turns false).

Delivery: "app" (event to every open window, shown as a toast with sound), "telegram" (bot token
from the credential store, chat id in the rule), "webhook" (POST JSON to the rule's https URL).
Alerts never place orders.
"""
from __future__ import annotations

import json
import logging
import time
import uuid
from typing import Any, Awaitable, Callable, Optional

import httpx
from pydantic import BaseModel, Field, field_validator

from . import conditions as cnd
from . import wick
from .brokers.base import sub_minute
from .db import Store, now_ms
from .secrets import get_secret

log = logging.getLogger(__name__)
TELEGRAM_REF = "telegram:bot"

SCHEMA = """
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_ms INTEGER NOT NULL,
  last_fired_ms INTEGER,
  fired_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS alert_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id TEXT NOT NULL,
  time_ms INTEGER NOT NULL,
  price REAL,
  message TEXT,
  delivered TEXT
);
"""


class AlertRule(BaseModel):
    id: str = Field(default_factory=lambda: "al-" + uuid.uuid4().hex[:12])
    name: str = Field("", max_length=120)
    account_id: str
    symbol: str = Field(min_length=1, max_length=40)
    timeframe: str = "1"
    condition: dict[str, Any]
    trigger: str = Field("tick", pattern="^(tick|bar_close)$")
    frequency: str = Field("once", pattern="^(once|once_per_bar|every_time)$")
    delivery: list[str] = Field(default_factory=lambda: ["app"])
    message: str = Field("", max_length=500)
    telegram_chat_id: str = Field("", max_length=40)
    webhook_url: str = Field("", max_length=500)
    expires_ms: Optional[int] = None

    @field_validator("delivery")
    @classmethod
    def _delivery(cls, v: list[str]) -> list[str]:
        bad = [d for d in v if d not in ("app", "telegram", "webhook")]
        if bad:
            raise ValueError(f"unknown delivery {bad}")
        return v or ["app"]

    @field_validator("webhook_url")
    @classmethod
    def _url(cls, v: str) -> str:
        if v and not v.startswith("https://"):
            raise ValueError("webhook URL must start with https://")
        return v

    def text(self) -> str:
        return self.message or f"{self.symbol}: {self.name or cnd.describe(self.condition)}"


class AlertService:
    def __init__(self, store: Store, fetch_bars: Callable[[str, str, str, int], Awaitable[list[dict[str, Any]]]],
                 emit: Callable[[dict[str, Any]], None], http: Optional[httpx.AsyncClient] = None,
                 tape: Optional[wick.TickTape] = None) -> None:
        self.store = store
        self.tape = tape if tape is not None else wick.TickTape()  # the engine feeds it its tick events
        self.fetch_bars = fetch_bars
        self.emit = emit
        self.http = http
        self._state: dict[str, dict[str, Any]] = {}  # per rule: last truth, last bar time fired
        store.executescript(SCHEMA)

    # ----- CRUD -------------------------------------------------------------------------------
    def save(self, rule: AlertRule) -> AlertRule:
        cnd.evaluate([{"time": 0, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}] * 3, rule.condition)  # validates
        self.store.execute("INSERT INTO alerts(id, body, active, created_ms) VALUES (?,?,1,?) "
                           "ON CONFLICT(id) DO UPDATE SET body=excluded.body, active=1",
                           (rule.id, rule.model_dump_json(), now_ms()))
        self._state.pop(rule.id, None)
        return rule

    def list(self) -> list[dict[str, Any]]:
        rows = self.store.query("SELECT id, body, active, last_fired_ms, fired_count FROM alerts ORDER BY created_ms DESC")
        out = []
        for r in rows:
            body = json.loads(r["body"])
            body.update(active=bool(r["active"]), last_fired_ms=r["last_fired_ms"], fired_count=r["fired_count"],
                        description=cnd.describe(body["condition"]))
            out.append(body)
        return out

    def set_active(self, alert_id: str, active: bool) -> None:
        self.store.execute("UPDATE alerts SET active=? WHERE id=?", (1 if active else 0, alert_id))
        self._state.pop(alert_id, None)

    def delete(self, alert_id: str) -> None:
        self.store.execute("DELETE FROM alerts WHERE id=?", (alert_id,))
        self._state.pop(alert_id, None)

    def log(self, limit: int = 100) -> list[dict[str, Any]]:
        return [dict(r) for r in self.store.query("SELECT * FROM alert_log ORDER BY id DESC LIMIT ?", (limit,))]

    def _active(self) -> list[AlertRule]:
        return [AlertRule.model_validate_json(r["body"]) for r in self.store.query("SELECT body FROM alerts WHERE active=1")]

    # ----- evaluation -------------------------------------------------------------------------
    async def check_all(self, now: Optional[int] = None) -> int:
        """One pass over every active rule. Returns how many fired."""
        now = now or now_ms()
        rules = self._active()
        groups: dict[tuple[str, str, str], list[AlertRule]] = {}
        for r in rules:
            if r.expires_ms and now > r.expires_ms:
                self.set_active(r.id, False)
                continue
            groups.setdefault((r.account_id, r.symbol, r.timeframe), []).append(r)
        fired = 0
        m1_cache: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for (acc, sym, tf), rs in groups.items():
            try:
                bars = await self.fetch_bars(acc, sym, tf, 600)
            except Exception as e:  # noqa: BLE001 - one bad feed must not stop the others
                log.warning("alert bars %s %s %s: %s", acc, sym, tf, e)
                continue
            if len(bars) < 3:
                continue
            m1: list[dict[str, Any]] = []
            if tf != "1" and not sub_minute(tf) and any(r.trigger == "tick" and wick.leaves(r.condition) for r in rs):
                if (acc, sym) not in m1_cache:
                    try:  # finer path for wick-safe level rules on a higher timeframe
                        m1_cache[(acc, sym)] = await self.fetch_bars(acc, sym, "1", 120)
                    except Exception as e:  # noqa: BLE001 - the rule's own bars still count
                        log.warning("alert M1 bars %s %s: %s", acc, sym, e)
                        m1_cache[(acc, sym)] = []
                m1 = m1_cache[(acc, sym)]
            for r in rs:
                try:
                    lv = wick.leaves(r.condition) if r.trigger == "tick" else None
                    if lv and await self._check_level(r, lv, bars, m1, now):
                        fired += 1
                    elif not lv and await self._check(r, bars, now):
                        fired += 1
                except cnd.ConditionError as e:
                    log.warning("alert %s disabled: %s", r.id, e)
                    self.set_active(r.id, False)
        return fired

    async def _check(self, r: AlertRule, bars: list[dict[str, Any]], now: int) -> bool:
        st = self._state.setdefault(r.id, {"prev": None, "fired_bar": None})
        if r.trigger == "bar_close":
            closed = bars[:-1]
            if len(closed) < 2:
                return False
            bar_t = int(closed[-1]["time"])
            if st.get("seen_bar") == bar_t:
                return False
            st["seen_bar"] = bar_t
            truth = cnd.evaluate(closed, r.condition)
            now_true, was_true = bool(truth[-1]), bool(truth[-2])
            price = float(closed[-1]["close"])
        else:
            truth = cnd.evaluate(bars, r.condition)
            now_true = bool(truth[-1])
            was_true = st["prev"] if st["prev"] is not None else now_true  # first pass only arms the rule
            bar_t = int(bars[-1]["time"])
            price = float(bars[-1]["close"])
        st["prev"] = now_true
        if not now_true or was_true:
            return False
        if r.frequency == "once_per_bar" and st.get("fired_bar") == bar_t:
            return False
        st["fired_bar"] = bar_t
        await self._fire(r, price, now)
        if r.frequency == "once":
            self.set_active(r.id, False)
        return True

    async def _check_level(self, r: AlertRule, lv: list[wick.Leaf], bars: list[dict[str, Any]],
                           m1: list[dict[str, Any]], now: int) -> bool:
        """Wick-safe check of a price-level rule: the path since the last pass, not only the close."""
        cur = bars[-1]
        p_now, t_now = float(cur["close"]), int(cur["time"])
        key = (r.account_id, r.symbol)
        st = self._state.get(r.id)
        base = {"p": p_now, "t": t_now, "at": now, "mk": wick.bar_mark(bars), "mk1": wick.bar_mark(m1),
                "seq": self.tape.last_seq}
        if not st or "p" not in st or now - st["at"] > wick.MAX_GAP_MS or now < st["at"]:
            # first pass after a start or save, or a long gap: only record where the price is
            self._state[r.id] = {**base, "fired_bar": (st or {}).get("fired_bar")}
            return False
        pieces = wick.bar_pieces(bars, st["mk"]) + wick.bar_pieces(m1, st["mk1"])
        pieces += self.tape.pieces(key, st["seq"]) + [(t_now, p_now, p_now)]
        found = wick.hit(lv, st["p"], st["t"], pieces)
        if found and r.frequency == "once_per_bar" and st.get("fired_bar") == t_now:
            found = None
        self._state[r.id] = {**base, "fired_bar": t_now if found else st.get("fired_bar")}
        if not found:
            return False
        leaf, extreme = found
        is_wick = not wick.close_on_side(leaf, p_now, t_now)
        await self._fire(r, extreme if is_wick else p_now, now, wick_now=p_now if is_wick else None)
        if r.frequency == "once":
            self.set_active(r.id, False)
        return True

    async def _fire(self, r: AlertRule, price: float, now: int, wick_now: Optional[float] = None) -> None:
        text = f"{r.text()} @ {price:g}" + (f" (wick, now {wick_now:g})" if wick_now is not None else "")
        delivered: list[str] = []
        if "app" in r.delivery:
            self.emit({"type": "alert", "alert_id": r.id, "symbol": r.symbol, "message": text, "price": price, "time": now,
                       "wick": wick_now is not None})
            delivered.append("app")
        if "telegram" in r.delivery and r.telegram_chat_id:
            token = get_secret(TELEGRAM_REF)
            if token and await self._post(f"https://api.telegram.org/bot{token}/sendMessage", {"chat_id": r.telegram_chat_id, "text": text}):
                delivered.append("telegram")
        if "webhook" in r.delivery and r.webhook_url:
            if await self._post(r.webhook_url, {"alert_id": r.id, "symbol": r.symbol, "price": price, "message": text, "time": now}):
                delivered.append("webhook")
        self.store.execute("UPDATE alerts SET last_fired_ms=?, fired_count=fired_count+1 WHERE id=?", (now, r.id))
        self.store.execute("INSERT INTO alert_log(alert_id, time_ms, price, message, delivered) VALUES (?,?,?,?,?)",
                           (r.id, now, price, text, ",".join(delivered)))

    async def _post(self, url: str, body: dict[str, Any]) -> bool:
        client = self.http or httpx.AsyncClient(timeout=10)
        try:
            res = await client.post(url, json=body)
            return res.status_code < 300
        except Exception as e:  # noqa: BLE001
            msg = str(e)
            if "/bot" in url:  # never log a bot token: not in the address, not inside the error text either
                tok = url.split("/bot", 1)[1].split("/", 1)[0]
                if tok:
                    msg = msg.replace(tok, "***")
            log.warning("alert delivery to %s failed: %s", url.split("/bot")[0], msg)
            return False
        finally:
            if self.http is None:
                await client.aclose()


# ----- account notifications (away from the desk) -------------------------------------------------------
NOTIFY_KEY = "notify.settings"
NOTIFY_SENT_KEY = "notify.sent"
NOTIFY_KINDS = ("margin", "drawdown", "lock", "disconnect", "no_sl", "guard", "manage", "news")


class NotifySettings(BaseModel):
    """Account alerts to the app and Telegram. The bot token is the same one price alerts use
    (credential store, telegram:bot); only the chat id is kept here."""

    enabled: bool = True
    telegram: bool = True
    telegram_chat_id: str = Field("", max_length=40)
    app: bool = True
    margin_level_pct: float = Field(150.0, ge=0, le=100_000)  # alert below this margin level (0 = off)
    disconnect_s: int = Field(60, ge=5, le=86_400)  # broker down this long
    no_sl_grace_s: int = Field(30, ge=0, le=3_600)  # a position this old without a stop loss
    cooldown_min: int = Field(30, ge=1, le=1_440)  # the same condition at most once per cooldown
    kinds: dict[str, bool] = Field(default_factory=lambda: {k: True for k in NOTIFY_KINDS})

    @field_validator("kinds")
    @classmethod
    def _kinds(cls, v: dict[str, bool]) -> dict[str, bool]:
        bad = [k for k in v if k not in NOTIFY_KINDS]
        if bad:
            raise ValueError(f"unknown notification kind {bad}")
        return {k: bool(v.get(k, True)) for k in NOTIFY_KINDS}


class AccountNotifier:
    """Deduplicated account notifications: one message per condition key per cooldown, whatever how
    often the engine reports it. Telegram delivery runs in the background so a slow network never
    holds up the poll loop or the equity guard."""

    def __init__(self, store: Store, emit: Callable[[dict[str, Any]], None],
                 post: Callable[[str, dict[str, Any]], Awaitable[bool]],
                 token: Callable[[], Optional[str]] = lambda: get_secret(TELEGRAM_REF)) -> None:
        self.store = store
        self.emit = emit
        self.post = post
        self.token = token
        self._sent: dict[str, int] = dict(store.kv_get(NOTIFY_SENT_KEY, {}) or {})
        self._tasks: set[Any] = set()

    def settings(self) -> NotifySettings:
        return NotifySettings.model_validate(self.store.kv_get(NOTIFY_KEY, {}) or {})

    def save_settings(self, s: NotifySettings) -> NotifySettings:
        self.store.kv_set(NOTIFY_KEY, s.model_dump())
        return s

    def was_sent(self, key: str) -> bool:
        return key in self._sent

    def clear(self, key: str) -> None:
        """The condition ended (margin back up, broker back): the next occurrence may notify at once."""
        if self._sent.pop(key, None) is not None:
            self.store.kv_set(NOTIFY_SENT_KEY, self._sent)

    def notify(self, kind: str, key: str, text: str, account_id: str = "", severity: str = "warning",
               now: Optional[int] = None, force: bool = False) -> bool:
        """Send unless the same key went out within the cooldown. Returns True when it was sent."""
        s = self.settings()
        if not s.enabled or not s.kinds.get(kind, True):
            return False
        now = now or now_ms()
        last = self._sent.get(key)
        if not force and last is not None and now - last < s.cooldown_min * 60_000:
            return False
        self._sent[key] = now
        self._sent = {k: v for k, v in self._sent.items() if now - v < 7 * 86_400_000}
        self.store.kv_set(NOTIFY_SENT_KEY, self._sent)
        delivered = []
        if s.app:
            self.emit({"type": "notify", "kind": kind, "key": key, "account_id": account_id, "severity": severity,
                       "message": text, "time": now})
            delivered.append("app")
        if s.telegram and s.telegram_chat_id:
            tok = self.token()
            if tok:
                import asyncio
                body = {"chat_id": s.telegram_chat_id, "text": f"[{account_id or 'terminal'}] {text}"}
                try:
                    task = asyncio.get_running_loop().create_task(
                        self.post(f"https://api.telegram.org/bot{tok}/sendMessage", body))
                    self._tasks.add(task)
                    task.add_done_callback(self._tasks.discard)
                    delivered.append("telegram")
                except RuntimeError:  # no loop (sync caller): skip Telegram, the app event still went out
                    log.info("notify %s: no event loop for Telegram", key)
        self.store.execute("INSERT INTO alert_log(alert_id, time_ms, price, message, delivered) VALUES (?,?,?,?,?)",
                           (f"notify:{kind}", now, None, f"[{account_id}] {text}", ",".join(delivered)))
        return True

    async def drain(self) -> None:
        """Tests and shutdown: wait for Telegram posts in flight."""
        import asyncio
        if self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
