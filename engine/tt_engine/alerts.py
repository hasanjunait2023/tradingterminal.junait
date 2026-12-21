"""Alerts: price, indicator, drawing and multi-condition rules in the condition language.

A rule watches one symbol/timeframe on one account's data feed. `trigger`:
- "tick": checked on the forming bar every pass (price touches, crosses as they happen)
- "bar_close": checked once per closed bar (indicator signals that must not repaint)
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
                 emit: Callable[[dict[str, Any]], None], http: Optional[httpx.AsyncClient] = None) -> None:
        self.store = store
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
        for (acc, sym, tf), rs in groups.items():
            try:
                bars = await self.fetch_bars(acc, sym, tf, 600)
            except Exception as e:  # noqa: BLE001 - one bad feed must not stop the others
                log.warning("alert bars %s %s %s: %s", acc, sym, tf, e)
                continue
            if len(bars) < 3:
                continue
            for r in rs:
                try:
                    if await self._check(r, bars, now):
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

    async def _fire(self, r: AlertRule, price: float, now: int) -> None:
        text = f"{r.text()} @ {price:g}"
        delivered: list[str] = []
        if "app" in r.delivery:
            self.emit({"type": "alert", "alert_id": r.id, "symbol": r.symbol, "message": text, "price": price, "time": now})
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
            log.warning("alert delivery to %s failed: %s", url.split("/bot")[0], e)  # never log a bot token
            return False
        finally:
            if self.http is None:
                await client.aclose()
