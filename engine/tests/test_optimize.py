import math

import pytest

from tt_engine import optimize as opt
from tt_engine.models import Instrument

INST = Instrument(broker_symbol="X", canonical="X", digits=2, tick_size=0.01, tick_value=1.0, contract_size=100,
                  min_lot=0.01, lot_step=0.01, max_lot=100)


def wave(n=1200, t0=1_700_000_000_000, step=3_600_000):
    out = []
    for i in range(n):
        c = 100 + 5 * math.sin(i / 15) + i * 0.01
        o = 100 + 5 * math.sin((i - 1) / 15) + (i - 1) * 0.01
        out.append({"time": t0 + i * step, "open": o, "high": max(o, c) + 0.3, "low": min(o, c) - 0.3, "close": c, "volume": 1})
    return out


BASE = {"long": {"left": {"src": "close"}, "op": "crosses_above", "right": {"ind": "ema", "len": 20}},
        "short": {"left": {"src": "close"}, "op": "crosses_below", "right": {"ind": "ema", "len": 20}},
        "stop": {"atr": 1.5}, "target": {"r": 2}, "magnifier": False}


def test_sweep_grid_and_best():
    o = opt.OptimizeSpec(params=[{"path": "stop.atr", "values": [1, 2]}, {"path": "target.r", "values": [1, 2, 3]}], min_trades=1)
    out = opt.sweep(BASE, o, wave(), INST)
    assert len(out["rows"]) == 6 and out["best"] is not None
    best = max((r for r in out["rows"] if r["score"] is not None), key=lambda r: r["score"])
    assert out["best"] == best["params"]
    assert BASE["stop"]["atr"] == 1.5  # the base strategy is not changed


def test_walk_forward_scores_only_out_of_sample():
    o = opt.OptimizeSpec(params=[{"path": "target.r", "values": [1, 2, 3]}], mode="walk_forward", folds=3, min_trades=1)
    out = opt.walk_forward(BASE, o, wave(), INST)
    assert len(out["folds"]) == 3
    for f in out["folds"]:
        if f.get("params"):
            assert f["test"][0] > f["train"][1]  # tested strictly after the window it was tuned on
    assert out["out_of_sample"]["trades"] == len(out["trades"])


def test_bad_inputs_are_refused():
    with pytest.raises(ValueError):
        opt.Param(path="stop.__class__", values=[1])
    with pytest.raises(ValueError):
        opt.combos([opt.Param(path="a", values=list(range(40))), opt.Param(path="b", values=list(range(40)))])
    with pytest.raises(ValueError):
        opt.walk_forward(BASE, opt.OptimizeSpec(params=[{"path": "target.r", "values": [1]}], mode="walk_forward", folds=12), wave(300), INST)
