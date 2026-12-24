"""On-chain basic stats: pure summarize() over recorded mempool.space shapes."""
from tt_engine.onchain import summarize

HEIGHT = 929123
MEMPOOL = {"count": 84210, "vsize": 142500000, "total_fee": 123456789, "fee_histogram": [[12, 1000]]}
FEES = {"fastestFee": 12, "halfHourFee": 9, "hourFee": 7, "economyFee": 4, "minimumFee": 2}
MINING = {"currentHashrate": 8.42e20, "currentDifficulty": 1.495e14}
ADJ = {"progressPercent": 62.5, "difficultyChange": -2.31, "remainingBlocks": 756,
       "estimatedRetargetDate": 1767400000000}


def test_summarize_full_payload():
    out = summarize(HEIGHT, MEMPOOL, FEES, MINING, ADJ, 1767000000000)
    assert out["source"] == "mempool.space"
    assert out["block_height"] == 929123
    assert out["mempool_count"] == 84210
    assert out["mempool_vsize"] == 142500000
    assert out["fees_sat_vb"] == {"fastest": 12, "half_hour": 9, "hour": 7, "economy": 4, "minimum": 2}
    assert out["hashrate_hs"] == 8.42e20
    assert out["difficulty_adjustment"]["remaining_blocks"] == 756
    assert out["errors"] == []


def test_summarize_partial_and_junk_stay_none_never_invented():
    out = summarize(None, None, {"fastestFee": 5}, "junk", {}, 1, ["mempool", "hashrate"])
    assert out["block_height"] is None
    assert out["mempool_count"] is None
    assert out["fees_sat_vb"]["fastest"] == 5
    assert out["fees_sat_vb"]["hour"] is None
    assert out["hashrate_hs"] is None
    assert out["errors"] == ["mempool", "hashrate"]
    assert summarize("not-a-height", {}, {}, {}, {}, 1)["block_height"] is None
    assert summarize(0, {}, {}, {}, {}, 1)["block_height"] is None
