import pytest

from tt_engine.montecarlo import MonteCarloRequest, simulate


def test_shuffle_keeps_the_net_and_varies_drawdown():
    pnls = [100.0, -50.0] * 20
    out = simulate(MonteCarloRequest(pnls=pnls, method="shuffle", runs=500, seed=1, paths=0))
    fr = out["final_return_pct"]
    assert fr["5"] == pytest.approx(10.0) and fr["95"] == pytest.approx(10.0)  # 20*100-20*50 = +1000 on 10k
    assert out["max_dd_pct"]["95"] > out["max_dd_pct"]["5"]
    assert out["prob_loss"] == 0.0


def test_bootstrap_r_multiples_compound_at_risk_pct():
    r = [2.0, -1.0, -1.0, 2.0, -1.0, 2.0, -1.0, -1.0, 2.0, -1.0]  # 40% win at 2R: small edge
    out = simulate(MonteCarloRequest(r=r, risk_pct=1.0, runs=2000, seed=7, target_pct=8, dd_limit_pct=10))
    assert out["basis"] == "r"
    assert out["final_return_pct"]["5"] < out["final_return_pct"]["50"] < out["final_return_pct"]["95"]
    assert 0 <= out["prob_dd_limit"] <= 100 and 0 <= out["prob_target_first"] <= 100
    assert len(out["paths"]) == 30 and len(out["median_path"]) >= 2


def test_all_losers_always_lose_and_streak_is_full_length():
    out = simulate(MonteCarloRequest(pnls=[-10.0] * 8, method="bootstrap", runs=200, seed=2, paths=0))
    assert out["prob_loss"] == 100.0
    assert out["losing_streak"]["50"] == 8


def test_too_few_trades_is_refused():
    with pytest.raises(ValueError):
        MonteCarloRequest(pnls=[1.0, 2.0])
