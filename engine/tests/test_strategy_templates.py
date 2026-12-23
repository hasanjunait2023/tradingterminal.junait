"""Backtest-compat for the desktop rule templates: every template shipped in
desktop/src/lib/pineLibrary.ts (RULE_TEMPLATES) must parse as an engine StrategySpec and run
through the real backtester on synthetic bars without a condition error. This catches a template
using an indicator/op the engine does not have before Junait clicks it in the Strategy Tester."""
import json
import math
import re
from pathlib import Path

from tt_engine import backtest as bt
from tt_engine.models import Instrument

PINE_LIBRARY = Path(__file__).resolve().parents[2] / "desktop" / "src" / "lib" / "pineLibrary.ts"
INST = Instrument(broker_symbol="X", canonical="X", digits=2, tick_size=0.01, tick_value=1.0,
                  contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)
H = 3_600_000


def rule_templates() -> dict:
    """RULE_TEMPLATES out of the TypeScript literal. The literal is plain data (unquoted keys,
    single-quoted strings); anything fancier fails here loudly instead of passing silently."""
    text = PINE_LIBRARY.read_text(encoding="utf-8")
    start = text.index("export const RULE_TEMPLATES")
    body = text[text.index("{", start):]
    depth = 0
    for i, ch in enumerate(body):
        depth += {"{": 1, "}": -1}.get(ch, 0)
        if depth == 0:
            body = body[:i + 1]
            break
    body = re.sub(r"//[^\n]*", "", body)                       # line comments
    body = body.replace("'", '"')                              # strings
    body = re.sub(r"([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:", r'\1"\2":', body)  # keys
    body = re.sub(r",\s*([}\]])", r"\1", body)                 # trailing commas
    return json.loads(body)


def synthetic_bars(n: int = 1200) -> list[dict]:
    """Two cycles + day boundaries, so EMA/SMA-200, RSI(2), CCI, MACD, Donchian, VWAP and
    session filters all have something to read, in both directions."""
    bars, prev = [], None
    t0 = 1_767_225_600_000  # 2026-01-01 00:00 UTC
    for i in range(n):
        close = 100 + 16 * math.sin(i / 57) + 5 * math.sin(i / 13 + 1) + ((i * 37) % 11 - 5) * 0.08
        open_ = prev if prev is not None else close
        prev = close
        bars.append({"time": t0 + i * H, "open": open_, "high": max(open_, close) * 1.002,
                     "low": min(open_, close) * 0.998, "close": close, "volume": 1000 + (i * 53) % 500})
    return bars


def test_every_rule_template_parses_and_backtests():
    templates = rule_templates()
    assert len(templates) == 9
    bars = synthetic_bars()
    for name, spec in templates.items():
        parsed = bt.StrategySpec(**spec)          # shape, stop kinds, risk bounds
        result = bt.run(parsed, bars, INST)       # condition language, exits, sizing
        metrics = result.metrics()
        closed = [t for t in result.trades if t.exit_time]  # metrics count closed trades only
        assert metrics["trades"] == len(closed), name
        assert all(t.volume > 0 and t.sl != t.entry for t in result.trades), name
        # the synthetic series really exercises every template, not just its parser
        assert len(result.trades) >= 1, f"{name} never traded on the synthetic series"
