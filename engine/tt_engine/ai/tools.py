"""The AI agent's tools. There is deliberately NO tool that places, modifies or closes a live
order: the agent can only propose a trade, and the trader's click in the UI sends it through
the same risk engine as a manual order."""
from __future__ import annotations

import json
import uuid
from typing import Any, Awaitable, Callable, Optional

from .. import analysis, journal
from ..db import now_ms
from ..models import OrderRequest, OrderType, Side

UiCall = Callable[[str, dict[str, Any], float], Awaitable[Any]]


def _obj(props: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {"type": "object", "properties": props, "required": required, "additionalProperties": False}


S = {"type": "string"}
N = {"type": "number"}
I = {"type": "integer"}

TOOL_SPECS: list[dict[str, Any]] = [
    {"name": "get_account_state", "description": "Balance, equity, today's P/L, risk room left and lock status of an account.",
     "parameters": _obj({}, [])},
    {"name": "get_positions", "description": "Open positions and pending orders of an account.",
     "parameters": _obj({}, [])},
    {"name": "get_quote", "description": "Current bid/ask/spread of a symbol.", "parameters": _obj({"symbol": S}, ["symbol"])},
    {"name": "get_bars", "description": "OHLCV bars (time ms UTC). timeframe: 1,5,15,60,240,D,W. limit <= 500.",
     "parameters": _obj({"symbol": S, "timeframe": S, "limit": I}, ["symbol", "timeframe"])},
    {"name": "analyze", "description": "Deterministic analysis computed in code. kind: structure (trend, BOS/CHoCH), "
     "sr_levels, fvg, sessions (Asia/London/NY ranges), liquidity (equal highs/lows), atr.",
     "parameters": _obj({"symbol": S, "timeframe": S, "kind": {"type": "string", "enum": ["structure", "sr_levels", "fvg", "sessions", "liquidity", "atr"]},
                         "limit": I }, ["symbol", "timeframe", "kind"])},
    {"name": "chart_set", "description": "Switch the active chart to a symbol and timeframe.",
     "parameters": _obj({"symbol": S, "timeframe": S}, ["symbol"])},
    {"name": "chart_draw", "description": "Draw on the AI layer of the active chart. kind: hline (price), trendline "
     "(two points), rect (two points: zone), label (one point + text). points: [{time_ms, price}].",
     "parameters": _obj({"kind": {"type": "string", "enum": ["hline", "trendline", "rect", "label"]},
                         "points": {"type": "array", "items": _obj({"time_ms": I, "price": N}, ["price"])},
                         "text": S, "color": S}, ["kind", "points"])},
    {"name": "chart_clear_ai_layer", "description": "Remove everything the AI drew.", "parameters": _obj({}, [])},
    {"name": "chart_screenshot", "description": "PNG of the active chart for visual reading (vision models only).",
     "parameters": _obj({}, [])},
    {"name": "run_indicator", "description": "Compile and run a Pine Script v6 indicator on the active chart. Returns "
     "structured errors or a summary of the plotted values. Fix errors and call again (max 5 tries).",
     "parameters": _obj({"name": S, "source": S, "attach": {"type": "boolean"}}, ["name", "source"])},
    {"name": "propose_trade", "description": "Create a trade proposal card for the trader to accept or reject. "
     "This never sends an order. The risk engine sizes it and shows whether it would be allowed.",
     "parameters": _obj({"symbol": S, "side": {"type": "string", "enum": ["buy", "sell"]},
                         "order_type": {"type": "string", "enum": ["market", "limit", "stop"]}, "entry": N, "sl": N,
                         "tp": N, "risk_pct": N, "rationale": S}, ["symbol", "side", "order_type", "sl", "rationale"])},
    {"name": "query_journal", "description": "Recent closed trades with R multiple and notes, plus summary stats.",
     "parameters": _obj({"limit": I}, [])},
    {"name": "backtest_strategy", "description": "Backtest a rule strategy on this account's data with a 1-minute bar "
     "magnifier and the same 1%-risk sizing as live orders. strategy: {name, long?, short?, exit_long?, exit_short? "
     "(conditions), stop: {atr|points|pct|swing}, target?: {r|atr|points}, risk_pct, spread, commission_per_lot, "
     "max_trades_per_day}. A condition is {left: series, op: >|<|>=|<=|crosses_above|crosses_below, right: series} or "
     "{all:[...]}/{any:[...]}/{not:...}/{session: London}. A series is {src: close} or {ind: ema|sma|rsi|atr|macd|bb|stoch|"
     "supertrend|vwap|donchian|cci|roc, len, out?} or {value: 70}. days: how far back (max 365).",
     "parameters": _obj({"symbol": S, "timeframe": S, "days": I, "strategy": {"type": "object"}}, ["symbol", "timeframe", "strategy"])},
    {"name": "create_alert", "description": "Create an alert (never an order) that notifies the trader in the app when the "
     "condition becomes true. trigger: tick (as it happens) or bar_close.",
     "parameters": _obj({"symbol": S, "timeframe": S, "name": S, "condition": {"type": "object"}, "trigger": S}, ["symbol", "condition"])},
    {"name": "screen_symbols", "description": "Scan symbols: last, change %, ATR %, RSI, technical rating, and whether an "
     "optional condition matches on the latest bar.",
     "parameters": _obj({"symbols": {"type": "array", "items": S}, "timeframe": S, "condition": {"type": "object"}}, ["symbols"])},
    {"name": "economic_calendar", "description": "This week's economic calendar (time UTC, currency, impact, forecast, "
     "previous, actual). Optional currency filter like USD.",
     "parameters": _obj({"currency": S, "impact": S}, [])},
    {"name": "currency_strength", "description": "Average % move of the 8 major currencies across 20 pairs.",
     "parameters": _obj({"timeframe": S}, [])},
]


class ToolBox:
    def __init__(self, engine: Any, ui_call: Optional[UiCall], default_account: str, chart: dict[str, Any]):
        self.engine = engine
        self.ui_call = ui_call
        self.default_account = default_account
        self.chart = chart  # {"symbol":..., "timeframe":...} of the active chart

    def _acc(self, args: dict[str, Any]) -> str:
        # The chat is bound to the account it was opened on; the model can't pick another one
        # (a proposal for a live account must never appear in a demo chat).
        return self.default_account

    async def run(self, name: str, args: dict[str, Any]) -> Any:
        fn = getattr(self, f"t_{name}", None)
        if fn is None:
            return {"error": f"unknown tool {name}"}
        try:
            return await fn(args)
        except Exception as e:  # noqa: BLE001 - errors go back to the model, not up the stack
            return {"error": f"{type(e).__name__}: {e}"}

    async def t_get_account_state(self, a):
        rt = await self.engine.refresh(self._acc(a))
        v = self.engine.account_view(rt)
        v.pop("error", None)
        return v

    async def t_get_positions(self, a):
        rt = await self.engine.refresh(self._acc(a))
        return {"positions": [p.model_dump() for p in rt.positions], "pending": [o.model_dump() for o in rt.pendings]}

    async def t_get_quote(self, a):
        rt = self.engine.rt(self._acc(a))
        t = await self.engine._call(rt, "tick", rt.broker_symbol(a["symbol"]))
        return {"symbol": a["symbol"], "bid": t.bid, "ask": t.ask, "spread": round(t.ask - t.bid, 6), "time_ms": t.time_ms}

    async def _bars(self, a, default_limit=300):
        limit = max(20, min(int(a.get("limit") or default_limit), 1500))
        return await self.engine.bars(self._acc(a), a["symbol"], str(a.get("timeframe") or "60"), None, None, limit)

    async def t_get_bars(self, a):
        bars = await self._bars({**a, "limit": min(int(a.get("limit") or 200), 500)}, 200)
        return {"columns": ["time", "open", "high", "low", "close", "volume"],
                "rows": [[b["time"], b["open"], b["high"], b["low"], b["close"], b["volume"]] for b in bars]}

    async def t_analyze(self, a):
        bars = await self._bars(a, 500)
        kind = a["kind"]
        if kind == "structure":
            return analysis.market_structure(bars)
        if kind == "sr_levels":
            return {"levels": analysis.sr_levels(bars), "last_close": bars[-1]["close"] if bars else None}
        if kind == "fvg":
            return {"zones": analysis.fvg_zones(bars)}
        if kind == "sessions":
            return {"sessions": analysis.session_ranges(bars)}
        if kind == "liquidity":
            return {"pools": analysis.liquidity_pools(bars)}
        if kind == "atr":
            v = analysis.atr(bars)
            return {"atr": v[-1] if v else None, "last_close": bars[-1]["close"] if bars else None}
        return {"error": "unknown kind"}

    async def _ui(self, method: str, params: dict[str, Any], timeout: float = 20.0) -> Any:
        if self.ui_call is None:
            return {"error": "no chart window is connected"}
        return await self.ui_call(method, params, timeout)

    async def t_chart_set(self, a):
        self.chart.update({k: v for k, v in a.items() if v})
        return await self._ui("chart_set", a)

    async def t_chart_draw(self, a):
        return await self._ui("chart_draw", a)

    async def t_chart_clear_ai_layer(self, a):
        return await self._ui("chart_clear_ai_layer", {})

    async def t_chart_screenshot(self, a):
        return await self._ui("chart_screenshot", {}, 30.0)

    async def t_run_indicator(self, a):
        return await self._ui("run_indicator", a, 60.0)

    async def t_propose_trade(self, a):
        acc = self._acc(a)
        typ = OrderType(a.get("order_type", "market"))
        pid = f"prop-{uuid.uuid4().hex[:12]}"
        risk_pct = float(a.get("risk_pct") or self.engine.rt(acc).cfg.risk.risk_per_trade_pct)
        req = OrderRequest(client_order_id=f"preview-{pid}", account_id=acc, symbol=a["symbol"], side=Side(a["side"]),
                           type=typ, price=a.get("entry") if typ is not OrderType.MARKET else None, sl=a.get("sl"),
                           tp=a.get("tp"), risk_pct=risk_pct, source="manual")
        decision = await self.engine.preview(req)
        rt = self.engine.rt(acc)
        body = {"id": pid, "account_id": acc, "account_name": rt.cfg.name, "account_kind": rt.cfg.kind, "symbol": a["symbol"], "side": a["side"], "order_type": typ.value,
                "entry": a.get("entry"), "sl": a.get("sl"), "tp": a.get("tp"), "risk_pct": req.risk_pct,
                "rationale": a.get("rationale", ""), "decision": decision.model_dump()}
        self.engine.store.execute("INSERT INTO proposals(id,created_ms,account_id,body,status) VALUES(?,?,?,?,?)",
                                  (pid, now_ms(), acc, json.dumps(body), "shown"))
        self.engine.emit({"type": "proposal", "proposal": body})
        return {"proposal_id": pid, "allowed": decision.allowed, "volume": decision.volume,
                "risk_money": decision.risk_money, "reward_risk": decision.reward_risk, "blocked_because": decision.reasons,
                "note": "shown to the trader as a card; nothing was sent"}

    async def t_backtest_strategy(self, a):
        import time as _t

        from ..backtest import StrategySpec

        days = max(1, min(int(a.get("days") or 30), 365))
        spec = StrategySpec.model_validate(a["strategy"])
        now = int(_t.time() * 1000)
        res = await self.engine.backtest(self._acc(a), a["symbol"], a.get("timeframe") or "15", spec, now - days * 86_400_000, now)
        res["trades"] = res["trades"][-20:]  # the model needs the stats, not every trade
        res["equity"] = res["equity"][:: max(1, len(res["equity"]) // 40)]
        return res

    async def t_create_alert(self, a):
        from ..alerts import AlertRule

        rule = AlertRule(account_id=self._acc(a), symbol=a["symbol"], timeframe=a.get("timeframe") or "1",
                         name=a.get("name") or "", condition=a["condition"], trigger=a.get("trigger") or "tick", delivery=["app"])
        saved = self.engine.alerts.save(rule)
        return {"created": saved.id, "description": saved.text()}

    async def t_screen_symbols(self, a):
        return await self.engine.screen(self._acc(a), list(a["symbols"])[:50], a.get("timeframe") or "60", a.get("condition"))

    async def t_economic_calendar(self, a):
        cal = await self.engine.market.calendar()
        cur, imp = (a.get("currency") or "").upper(), (a.get("impact") or "").lower()
        return [e for e in cal if (not cur or e["currency"] == cur) and (not imp or e["impact"].lower() == imp)][:80]

    async def t_currency_strength(self, a):
        return await self.engine.strength(self._acc(a), a.get("timeframe") or "1D")

    async def t_query_journal(self, a):
        trades = journal.list_trades(self.engine.store, self.default_account, int(a.get("limit") or 30))
        return {"stats": journal.stats(trades), "trades": trades[:30]}
