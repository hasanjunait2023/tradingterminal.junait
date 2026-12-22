"""Trading Terminal's own MCP server (LuxAlgo-MCP-style, clean-room).

Boss's own Claude / ChatGPT / Codex connects here (stdio bridge or localhost
Streamable-HTTP-style JSON-RPC) and drives the terminal: read the chart, mark
it up, switch symbol/timeframe, add indicators, write/validate scripts,
backtest, journal, watchlists, layouts, library, alerts, prop simulation —
and propose trades. There is deliberately NO tool that places, modifies or
closes an order; propose_trade only creates a card Boss confirms in the UI.

Auth: a dedicated MCP token Boss generates in the AI panel; it lives in the
OS credential store (ref "mcp:token"), never in settings.json or logs.
This is separate from MT5's internal MCP server (warning-only per Boss).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import random
import secrets as pysecrets
import threading
import uuid
from typing import Any, Optional

from . import journal as journal_mod
from . import secrets as secret_store
from .db import now_ms

TOKEN_REF = "mcp:token"
PROTOCOL = "2025-03-26"

SCHEMA = """
CREATE TABLE IF NOT EXISTS mcp_watchlists (name TEXT PRIMARY KEY, symbols TEXT NOT NULL, updated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_layouts (name TEXT PRIMARY KEY, layout TEXT NOT NULL, updated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_loops (id TEXT PRIMARY KEY, created_ms INTEGER NOT NULL, status TEXT NOT NULL,
    plan TEXT NOT NULL, result TEXT);
CREATE TABLE IF NOT EXISTS mcp_clients (name TEXT PRIMARY KEY, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, calls INTEGER NOT NULL DEFAULT 0);
"""


def _obj(props: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {"type": "object", "properties": props, "required": required, "additionalProperties": True}


S, N, I, B = {"type": "string"}, {"type": "number"}, {"type": "integer"}, {"type": "boolean"}
ARR_S = {"type": "array", "items": S}

# name -> (description, schema). ToolBox-backed tools reuse ai/tools.py specs.
EXTRA_TOOLS: dict[str, tuple[str, dict[str, Any]]] = {
    "read_chart": ("Active chart: symbol, timeframe, visible range, drawings, indicators.", _obj({}, [])),
    "mark_up_chart": ("Draw support/resistance, structure and key levels on the active chart "
                      "(computed from bars, or pass levels:[{price,label}]).", _obj(
        {"symbol": S, "timeframe": S, "levels": {"type": "array", "items": _obj({"price": N, "label": S}, ["price"])}}, [])),
    "set_chart": ("Switch active chart symbol/timeframe.", _obj({"symbol": S, "timeframe": S}, ["symbol"])),
    "add_indicator": ("Add a built-in indicator by name (ema, rsi, macd, ...) or Pine source to the chart.",
                      _obj({"name": S, "source": S, "settings": {"type": "object"}}, ["name"])),
    "set_indicator_settings": ("Change settings of an indicator on the chart.", _obj(
        {"name": S, "settings": {"type": "object"}}, ["name", "settings"])),
    "remove_indicator": ("Remove an indicator from the chart.", _obj({"name": S}, ["name"])),
    "list_drawings": ("List drawings on the active chart.", _obj({}, [])),
    "remove_drawings": ("Remove drawings by id, or all AI drawings when ids omitted.",
                        _obj({"ids": ARR_S}, [])),
    "generate_script": ("Generate a Pine Script v6 indicator/strategy skeleton for this terminal "
                        "(import note: Pine from TradingView/LuxAlgo pastes in as-is).", _obj(
        {"kind": {"type": "string", "enum": ["indicator", "strategy"]}, "name": S, "description": S,
         "fast": I, "slow": I}, ["name"])),
    "validate_script": ("Validate Pine source by compiling/running it on the chart without attaching.",
                        _obj({"name": S, "source": S}, ["source"])),
    "backtest_script": ("Backtest a rule strategy spec (same spec as backtest_strategy). Pine strategies: "
                        "validate first, then express rules as a spec.", _obj(
        {"symbol": S, "timeframe": S, "days": I, "strategy": {"type": "object"}}, ["symbol", "timeframe", "strategy"])),
    "plan_backtest_loop": ("Plan an IS + held-out parameter search loop; returns the plan for Boss/agent approval.",
                           _obj({"symbol": S, "timeframe": S, "days": I, "strategy": {"type": "object"},
                                 "params": {"type": "array", "items": _obj({"path": S, "values": {"type": "array", "items": N}}, ["path", "values"])},
                                 "target": S}, ["symbol", "timeframe", "strategy", "params"])),
    "start_backtest_loop": ("Start a planned loop in the background (in-sample search, held-out check).",
                            _obj({"plan_id": S}, ["plan_id"])),
    "backtest_loop_status": ("Status/result of a backtest loop.", _obj({"plan_id": S}, ["plan_id"])),
    "journal_log": ("Log/tag a journal entry on a closed trade (setup, tags, note).", _obj(
        {"account_id": S, "position_id": I, "setup": S, "tags": ARR_S, "note": S}, ["position_id"])),
    "journal_review": ("Journal review: recent trades + stats, or weekly review.", _obj(
        {"mode": S, "week": S, "limit": I}, [])),
    "watchlist_list": ("List saved watchlists.", _obj({}, [])),
    "watchlist_save": ("Create/edit a watchlist and apply it in the UI.", _obj(
        {"name": S, "symbols": ARR_S}, ["name", "symbols"])),
    "watchlist_delete": ("Delete a watchlist.", _obj({"name": S}, ["name"])),
    "layout_list": ("List saved chart layouts.", _obj({}, [])),
    "layout_open": ("Open a layout (1, 2h, 2v, 4, 8, 16 or a saved name).", _obj({"name": S}, ["name"])),
    "layout_save": ("Save a named layout preset.", _obj({"name": S, "layout": S}, ["name", "layout"])),
    "library_search": ("Search indicator/strategy library + knowledge base.", _obj({"query": S}, ["query"])),
    "alerts_list": ("List alerts.", _obj({}, [])),
    "alerts_create": ("Create an alert INACTIVE (alerts OFF default; Boss enables in UI).", _obj(
        {"symbol": S, "timeframe": S, "name": S, "condition": {"type": "object"}}, ["symbol", "condition"])),
    "alerts_set_active": ("Enable/disable an alert (Boss's agent acts on his instruction).", _obj(
        {"alert_id": S, "active": B}, ["alert_id", "active"])),
    "alerts_delete": ("Delete an alert.", _obj({"alert_id": S}, ["alert_id"])),
    "prop_simulation": ("Prop-firm pass simulation: balance, daily/max DD limits, target, win rate, RR.",
                        _obj({"balance": N, "daily_dd_pct": N, "max_dd_pct": N, "target_pct": N,
                              "win_rate": N, "rr": N, "risk_pct": N, "trades_per_day": I, "days": I, "runs": I}, [])),
    "signals_latest": ("Latest Seating Time signal (GO/WAIT/SKIP).", _obj({}, [])),
    "risk_status": ("Risk rules + today's room left for the account.", _obj({}, [])),
}

# ToolBox tools exposed over MCP (propose-only; no order tool exists there either)
BOX_TOOLS = ["get_account_state", "get_positions", "get_quote", "get_bars", "analyze",
             "chart_screenshot", "propose_trade", "screen_symbols", "economic_calendar",
             "currency_strength", "get_news", "market_clock", "search_knowledge", "read_knowledge"]


def tool_specs() -> list[dict[str, Any]]:
    from .ai.tools import TOOL_SPECS
    by_name = {t["name"]: t for t in TOOL_SPECS}
    out = [{"name": n, "description": by_name[n]["description"], "inputSchema": by_name[n]["parameters"]}
           for n in BOX_TOOLS if n in by_name]
    out += [{"name": n, "description": d, "inputSchema": s} for n, (d, s) in EXTRA_TOOLS.items()]
    return out


class McpService:
    def __init__(self, engine: Any, ui_call: Any):
        self.engine = engine
        self.ui_call = ui_call
        engine.store.executescript(SCHEMA)
        self._loops: dict[str, threading.Thread] = {}

    # ---- token / status -------------------------------------------------
    def status(self) -> dict[str, Any]:
        rows = self.engine.store.query("SELECT * FROM mcp_clients ORDER BY last_ms DESC")
        return {"has_token": secret_store.has_secret(TOKEN_REF), "protocol": PROTOCOL,
                "tools": len(tool_specs()), "clients": rows,
                "connected": any(now_ms() - r["last_ms"] < 10 * 60_000 for r in rows)}

    def generate_token(self) -> str:
        tok = "ttmcp_" + pysecrets.token_urlsafe(32)
        secret_store.set_secret(TOKEN_REF, tok)
        return tok  # returned once to the panel for Boss to copy; never stored elsewhere

    def revoke_token(self) -> None:
        secret_store.delete_secret(TOKEN_REF)

    def check_token(self, given: str) -> bool:
        want = secret_store.get_secret(TOKEN_REF) or ""
        return bool(want) and pysecrets.compare_digest(given or "", want)

    def _seen(self, client: str) -> None:
        name = (client or "unknown")[:60]
        self.engine.store.execute(
            "INSERT INTO mcp_clients(name,first_ms,last_ms,calls) VALUES(?,?,?,1) "
            "ON CONFLICT(name) DO UPDATE SET last_ms=excluded.last_ms, calls=calls+1",
            (name, now_ms(), now_ms()))

    # ---- JSON-RPC --------------------------------------------------------
    async def handle(self, msg: dict[str, Any], client: str = "") -> Optional[dict[str, Any]]:
        method, mid, params = msg.get("method", ""), msg.get("id"), msg.get("params") or {}
        if method.startswith("notifications/"):
            return None
        self._seen(client or str((params.get("clientInfo") or {}).get("name", "")))
        try:
            if method == "initialize":
                result = {"protocolVersion": PROTOCOL, "capabilities": {"tools": {}},
                          "serverInfo": {"name": "trading-terminal", "version": "1.0"},
                          "instructions": "Boss's Trading Terminal. Propose-only: no order execution tool exists. "
                                          "Alerts are created inactive; Boss enables them."}
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {"tools": tool_specs()}
            elif method == "tools/call":
                result = await self.call_tool(params.get("name", ""), params.get("arguments") or {})
            else:
                return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"unknown method {method}"}}
        except Exception as e:  # noqa: BLE001
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": f"{type(e).__name__}: {e}"[:300]}}
        return {"jsonrpc": "2.0", "id": mid, "result": result}

    async def call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        try:
            out = await self._dispatch(name, args)
            is_err = isinstance(out, dict) and bool(out.get("error"))
        except Exception as e:  # noqa: BLE001
            out, is_err = {"error": f"{type(e).__name__}: {e}"[:300]}, True
        return {"content": [{"type": "text", "text": json.dumps(out, default=str)[:60_000]}],
                "structuredContent": out if isinstance(out, dict) else {"result": out},
                "isError": is_err}

    def _box(self):
        from .ai.tools import ToolBox
        acc = next(iter(self.engine.accounts), "")
        return ToolBox(self.engine, self.ui_call, acc, {}, session_id="mcp")

    async def _dispatch(self, name: str, a: dict[str, Any]) -> Any:
        if name in BOX_TOOLS:
            return await self._box().run(name, a)
        fn = getattr(self, f"t_{name}", None)
        if fn is None:
            return {"error": f"unknown tool {name}. No order execution tool exists; use propose_trade."}
        out = fn(a)
        return await out if asyncio.iscoroutine(out) else out

    # ---- chart -----------------------------------------------------------
    async def t_read_chart(self, a): return await self.ui_call("chart_read", {}, 15.0)
    async def t_set_chart(self, a): return await self._box().run("chart_set", a)
    async def t_list_drawings(self, a): return await self.ui_call("drawings_list", {}, 15.0)
    async def t_remove_drawings(self, a):
        if a.get("ids"):
            return await self.ui_call("drawings_remove", {"ids": a["ids"]}, 15.0)
        return await self._box().run("chart_clear_ai_layer", a)
    async def t_add_indicator(self, a): return await self.ui_call("indicator_add", a, 30.0)
    async def t_set_indicator_settings(self, a): return await self.ui_call("indicator_settings", a, 15.0)
    async def t_remove_indicator(self, a): return await self.ui_call("indicator_remove", a, 15.0)
    async def t_layout_open(self, a): return await self.ui_call("layout_open", a, 15.0)

    async def t_mark_up_chart(self, a):
        levels = a.get("levels") or []
        if not levels:
            box = self._box()
            sym, tf = a.get("symbol") or "", a.get("timeframe") or "60"
            if not sym:
                chart = await self.t_read_chart({})
                sym, tf = chart.get("symbol", ""), str(chart.get("timeframe") or tf)
            sr = await box.run("analyze", {"symbol": sym, "timeframe": tf, "kind": "sr_levels"})
            for lv in (sr.get("levels") or sr.get("support", []) + sr.get("resistance", []))[:12]:
                price = lv.get("price") if isinstance(lv, dict) else lv
                if price:
                    levels.append({"price": price, "label": (lv.get("label") or lv.get("kind") or "S/R") if isinstance(lv, dict) else "S/R"})
        drawn = []
        for lv in levels[:20]:
            drawn.append(await self._box().run("chart_draw", {
                "kind": "hline", "points": [{"price": lv["price"]}],
                "text": str(lv.get("label") or "level"), "color": "#f5c542"}))
        return {"ok": True, "levels": levels, "drawn": drawn}

    # ---- scripts / backtest ---------------------------------------------
    def t_generate_script(self, a):
        kind, name = a.get("kind") or "indicator", str(a.get("name") or "My Script")[:60]
        fast, slow = int(a.get("fast") or 9), int(a.get("slow") or 21)
        head = (f'//@version=6\n{kind}("{name}", overlay=true)\n'
                f'// {str(a.get("description") or "")[:200]}\n'
                f'fastLen = input.int({fast}, "Fast EMA")\nslowLen = input.int({slow}, "Slow EMA")\n'
                'fast = ta.ema(close, fastLen)\nslow = ta.ema(close, slowLen)\n'
                'plot(fast, "Fast", color.aqua)\nplot(slow, "Slow", color.orange)\n')
        body = ('longCond = ta.crossover(fast, slow)\nshortCond = ta.crossunder(fast, slow)\n'
                'if longCond\n    strategy.entry("Long", strategy.long)\n'
                'if shortCond\n    strategy.entry("Short", strategy.short)\n') if kind == "strategy" else \
               'plotshape(ta.crossover(fast, slow), style=shape.triangleup, location=location.belowbar, color=color.lime)\n'
        return {"name": name, "kind": kind, "source": head + body,
                "note": "Pine v6 for this terminal's runtime; TradingView/LuxAlgo Pine pastes in the same way. "
                        "Validate with validate_script, attach with add_indicator."}

    async def t_validate_script(self, a):
        return await self._box().run("run_indicator", {"name": a.get("name") or "validate",
                                                        "source": a["source"], "attach": False})

    async def t_backtest_script(self, a):
        return await self._box().run("backtest_strategy", a)

    def t_plan_backtest_loop(self, a):
        combos = 1
        for p in a["params"]:
            combos *= max(1, len(p.get("values") or []))
        plan = {**a, "combos": combos, "split": "70% in-sample search / 30% held-out check",
                "target": a.get("target") or "best held-out net R with drawdown reported"}
        pid = "loop-" + uuid.uuid4().hex[:10]
        self.engine.store.execute("INSERT INTO mcp_loops(id,created_ms,status,plan) VALUES(?,?,?,?)",
                                  (pid, now_ms(), "planned", json.dumps(plan, default=str)))
        return {"plan_id": pid, "plan": plan, "next": "start_backtest_loop after approval"}

    def t_start_backtest_loop(self, a):
        row = self.engine.store.one("SELECT * FROM mcp_loops WHERE id=?", (a["plan_id"],))
        if not row:
            return {"error": "unknown plan_id"}
        if row["status"] == "running":
            return {"ok": True, "status": "running"}
        self.engine.store.execute("UPDATE mcp_loops SET status='running' WHERE id=?", (a["plan_id"],))
        th = threading.Thread(target=self._run_loop, args=(a["plan_id"], json.loads(row["plan"])), daemon=True)
        self._loops[a["plan_id"]] = th
        th.start()
        return {"ok": True, "status": "running", "plan_id": a["plan_id"]}

    def _run_loop(self, pid: str, plan: dict[str, Any]) -> None:
        try:
            box = self._box()
            params = plan["params"]
            grids = [[]]
            for p in params:
                grids = [g + [(p["path"], v)] for g in grids for v in (p.get("values") or [None])]
            results = []
            for combo in grids[:64]:  # bounded search
                strat = json.loads(json.dumps(plan["strategy"]))
                for path, val in combo:
                    cur = strat
                    keys = path.split(".")
                    for k in keys[:-1]:
                        cur = cur.setdefault(k, {})
                    cur[keys[-1]] = val
                wf = asyncio.run(box.run("walk_forward", {
                    "symbol": plan["symbol"], "timeframe": plan["timeframe"],
                    "days": plan.get("days") or 180, "strategy": strat,
                    "params": [{"path": combo[0][0], "values": [combo[0][1]]}] if combo else [],
                    "in_sample_pct": 70}))
                results.append({"combo": dict(combo), "walk_forward": wf})
            def score(r):
                w = r["walk_forward"] if isinstance(r["walk_forward"], dict) else {}
                return float(w.get("oos_net_r") or w.get("net_r") or w.get("efficiency") or 0)
            results.sort(key=score, reverse=True)
            self.engine.store.execute("UPDATE mcp_loops SET status='done', result=? WHERE id=?",
                                      (json.dumps({"best": results[:5], "tested": len(results)}, default=str), pid))
        except Exception as e:  # noqa: BLE001
            self.engine.store.execute("UPDATE mcp_loops SET status='failed', result=? WHERE id=?",
                                      (json.dumps({"error": str(e)[:300]}), pid))

    def t_backtest_loop_status(self, a):
        row = self.engine.store.one("SELECT * FROM mcp_loops WHERE id=?", (a["plan_id"],))
        if not row:
            return {"error": "unknown plan_id"}
        return {"plan_id": row["id"], "status": row["status"],
                "result": json.loads(row["result"]) if row["result"] else None}

    # ---- journal / watchlist / layout / library --------------------------
    def t_journal_log(self, a):
        acc = a.get("account_id") or next(iter(self.engine.accounts), "")
        fields = {k: a[k] for k in ("setup", "tags", "note") if a.get(k) is not None}
        journal_mod.upsert_entry(self.engine.store, acc, int(a["position_id"]), fields)
        return {"ok": True, "logged": fields}

    async def t_journal_review(self, a):
        return await self._box().run("query_journal", a)

    def t_watchlist_list(self, a):
        return {"watchlists": [{"name": r["name"], "symbols": json.loads(r["symbols"])}
                                for r in self.engine.store.query("SELECT * FROM mcp_watchlists ORDER BY name")]}

    async def t_watchlist_save(self, a):
        syms = [str(s).upper()[:20] for s in a["symbols"]][:200]
        self.engine.store.execute(
            "INSERT INTO mcp_watchlists(name,symbols,updated_ms) VALUES(?,?,?) "
            "ON CONFLICT(name) DO UPDATE SET symbols=excluded.symbols, updated_ms=excluded.updated_ms",
            (str(a["name"])[:60], json.dumps(syms), now_ms()))
        ui = await self.ui_call("watchlist_apply", {"name": a["name"], "symbols": syms}, 10.0)
        return {"ok": True, "name": a["name"], "symbols": syms, "ui": ui}

    def t_watchlist_delete(self, a):
        self.engine.store.execute("DELETE FROM mcp_watchlists WHERE name=?", (a["name"],))
        return {"ok": True}

    def t_layout_list(self, a):
        return {"builtin": ["1", "2h", "2v", "4", "8", "16"],
                "saved": [dict(r) for r in self.engine.store.query("SELECT name,layout FROM mcp_layouts ORDER BY name")]}

    def t_layout_save(self, a):
        self.engine.store.execute(
            "INSERT INTO mcp_layouts(name,layout,updated_ms) VALUES(?,?,?) "
            "ON CONFLICT(name) DO UPDATE SET layout=excluded.layout, updated_ms=excluded.updated_ms",
            (str(a["name"])[:60], str(a["layout"])[:40], now_ms()))
        return {"ok": True}

    async def t_library_search(self, a):
        q = str(a["query"]).lower()
        pine = ["EMA Cross", "RSI", "MACD", "Supertrend", "VWAP", "Bollinger Bands", "Ichimoku",
                "Fibonacci", "Order Blocks", "Fair Value Gap", "Liquidity Sweep", "Sessions"]
        hits = [p for p in pine if q in p.lower()]
        kb = await self._box().run("search_knowledge", {"query": a["query"], "limit": 5})
        return {"indicators": hits, "knowledge": kb}

    # ---- alerts / prop / signals / risk ----------------------------------
    def t_alerts_list(self, a): return {"alerts": self.engine.alerts.list()}

    def t_alerts_create(self, a):
        from .alerts import AlertRule
        rule = AlertRule(account_id=a.get("account_id") or next(iter(self.engine.accounts), ""),
                         symbol=a["symbol"], timeframe=str(a.get("timeframe") or "60"),
                         name=str(a.get("name") or "")[:80], condition=a["condition"], delivery=["app"])
        saved = self.engine.alerts.save(rule)
        self.engine.alerts.set_active(saved.id, False)  # OFF default; Boss enables
        return {"created": saved.id, "active": False, "note": "created inactive; Boss enables in UI"}

    def t_alerts_set_active(self, a):
        self.engine.alerts.set_active(a["alert_id"], bool(a["active"]))
        return {"ok": True, "active": bool(a["active"])}

    def t_alerts_delete(self, a):
        self.engine.alerts.delete(a["alert_id"])
        return {"ok": True}

    def t_prop_simulation(self, a):
        bal = float(a.get("balance") or 10_000)
        daily, maxdd = float(a.get("daily_dd_pct") or 5), float(a.get("max_dd_pct") or 10)
        target = float(a.get("target_pct") or 8)
        wr, rr = float(a.get("win_rate") or 0.45), float(a.get("rr") or 1.5)
        risk = float(a.get("risk_pct") or 0.5) / 100
        tpd, days, runs = int(a.get("trades_per_day") or 3), int(a.get("days") or 30), min(int(a.get("runs") or 2000), 20000)
        rng = random.Random(42)
        passed = failed = 0
        for _ in range(runs):
            eq, peak, ok = bal, bal, None
            for _d in range(days):
                day_start = eq
                for _t in range(tpd):
                    eq += eq * risk * (rr if rng.random() < wr else -1)
                    peak = max(peak, eq)
                    if eq <= day_start * (1 - daily / 100) or eq <= bal * (1 - maxdd / 100):
                        ok = False
                        break
                if ok is False or eq >= bal * (1 + target / 100):
                    ok = ok is not False
                    break
            passed += bool(ok)
            failed += ok is False
        return {"pass_pct": round(100 * passed / runs, 1), "fail_pct": round(100 * failed / runs, 1),
                "undecided_pct": round(100 * (runs - passed - failed) / runs, 1), "runs": runs,
                "inputs": {"balance": bal, "daily_dd_pct": daily, "max_dd_pct": maxdd, "target_pct": target,
                           "win_rate": wr, "rr": rr, "risk_pct": risk * 100}}

    def t_signals_latest(self, a):
        svc = getattr(self.engine, "signals", None)
        return {"signal": svc.latest() if svc else None}

    async def t_risk_status(self, a):
        return await self._box().run("get_risk_rules", a)


def register(app: Any, engine: Any, A: list, ui_call: Any) -> McpService:
    from fastapi import Body, Header, HTTPException
    svc = McpService(engine, ui_call)
    engine.mcp = svc

    @app.post("/mcp")
    async def mcp_http(body: Any = Body(...), authorization: str = Header(""),
                       x_mcp_token: str = Header(""), x_mcp_client: str = Header("")):
        given = x_mcp_token or (authorization[7:] if authorization.lower().startswith("bearer ") else "")
        if not svc.check_token(given):
            raise HTTPException(401, "bad or missing MCP token (generate one in the AI panel)")
        msgs = body if isinstance(body, list) else [body]
        out = [r for r in [await svc.handle(m, x_mcp_client) for m in msgs] if r is not None]
        return out[0] if len(out) == 1 and not isinstance(body, list) else out

    @app.get("/mcp/status", dependencies=A)
    async def mcp_status():
        return svc.status()

    @app.post("/mcp/token", dependencies=A)
    async def mcp_token():
        return {"token": svc.generate_token(), "note": "copy now; shown once, stored in Credential Manager"}

    @app.delete("/mcp/token", dependencies=A)
    async def mcp_revoke():
        svc.revoke_token()
        return {"ok": True}

    return svc
