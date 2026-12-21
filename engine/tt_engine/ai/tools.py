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

    async def t_query_journal(self, a):
        trades = journal.list_trades(self.engine.store, self.default_account, int(a.get("limit") or 30))
        return {"stats": journal.stats(trades), "trades": trades[:30]}
