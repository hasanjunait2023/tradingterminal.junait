"""Alert form helpers: the placeholder list and a preview of the message with the latest bars.

    GET  /alerts/placeholders   the whitelist ({{symbol}}, {{close}}...) with a line on each
    POST /alerts/preview        an alert rule as the form would save it -> {"text", "unknown", "symbol"}

The preview fills the placeholders exactly as a firing alert would (alert_text.py), with the last bar of the first
symbol as the price. Nothing is saved and nothing is sent.
"""
from __future__ import annotations

from typing import Any

from fastapi import HTTPException

from . import alert_text, wick
from .alerts import AlertRule, AlertService
from .db import now_ms


async def preview(svc: AlertService, rule: AlertRule) -> dict[str, Any]:
    sym = rule.symbols[0] if rule.symbols else rule.symbol
    bars: list[dict[str, Any]] = []
    note = ""
    try:
        bars = await svc.fetch_bars(rule.account_id, sym, rule.timeframe, 60)
    except Exception as e:  # noqa: BLE001 - the preview still shows the text parts
        note = f"no bars for {sym}: {str(e)[:120]}"
    price = float(bars[-1]["close"]) if bars else None
    now = now_ms()
    lv = wick.leaves(rule.condition)
    level = lv[0].level(now) if lv else alert_text.first_level(rule.condition)
    text = await svc.message(rule, sym, price if price is not None else float("nan"), now, bars, None, level)
    if price is None and not alert_text.has_placeholders(rule.message):
        text = text.replace(" @ nan", "")
    return {"text": text, "unknown": alert_text.unknown(rule.message), "symbol": sym, "note": note,
            "placeholders": alert_text.has_placeholders(rule.message)}


def register(app: Any, engine: Any, A: Any) -> None:
    @app.get("/alerts/placeholders", dependencies=A)
    async def alert_placeholders():
        return [{"name": k, "about": v} for k, v in alert_text.PLACEHOLDERS.items()]

    @app.post("/alerts/preview", dependencies=A)
    async def alert_preview(rule: AlertRule):
        if rule.account_id not in getattr(engine, "accounts", {}):
            raise HTTPException(404, f"no account {rule.account_id}")
        return await preview(engine.alerts, rule)
