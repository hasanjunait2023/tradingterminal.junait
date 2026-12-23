"""Tests for scripts/coverage_budget.py (A-4 gate logic).

The script is stdlib-only and lives outside the engine package; load it by
path so the gate is tested by the same suite it gates.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "coverage_budget.py"
spec = importlib.util.spec_from_file_location("coverage_budget", SCRIPT)
coverage_budget = importlib.util.module_from_spec(spec)
spec.loader.exec_module(coverage_budget)

BASELINE = {
    "sections": {
        "engine": {"line_pct": 70.0, "branch_pct": 55.0, "files": 90, "tolerance_pp": 2.0},
        "desktop": {"line_pct": 85.0, "branch_pct": 70.0, "function_pct": 80.0,
                    "files": 40, "tolerance_pp": 2.0},
    }
}
GOOD = {
    "engine": {"line_pct": 70.0, "branch_pct": 55.0, "files": 95},
    "desktop": {"line_pct": 86.0, "branch_pct": 71.0, "function_pct": 81.0, "files": 41},
}


def test_within_tolerance_passes():
    summary = json.loads(json.dumps(GOOD))
    summary["engine"]["line_pct"] = 68.0  # exactly baseline - tolerance
    assert coverage_budget.check_budget(summary, BASELINE) == []


def test_below_tolerance_fails_with_named_metric():
    summary = json.loads(json.dumps(GOOD))
    summary["desktop"]["branch_pct"] = 67.99
    failures = coverage_budget.check_budget(summary, BASELINE)
    assert len(failures) == 1
    assert "desktop branch_pct" in failures[0] and "floor 68.00%" in failures[0]


def test_missing_section_fails_unless_narrowed():
    summary = {"engine": GOOD["engine"]}
    assert any("desktop: no measurement" in f
               for f in coverage_budget.check_budget(summary, BASELINE))
    assert coverage_budget.check_budget(summary, BASELINE, only={"engine"}) == []


def test_file_floor_catches_lost_module():
    summary = json.loads(json.dumps(GOOD))
    summary["desktop"]["files"] = 39
    summary["desktop"]["line_pct"] = 99.0  # percentages can rise when a file drops out
    failures = coverage_budget.check_budget(summary, BASELINE)
    assert len(failures) == 1 and "desktop files" in failures[0]


def test_parse_engine_json(tmp_path):
    report = {
        "totals": {"covered_lines": 80, "num_statements": 100,
                   "covered_branches": 30, "num_branches": 60,
                   "percent_covered": 73.33},
        "files": {"tt_engine/risk.py": {}, "tt_engine/models.py": {}},
    }
    path = tmp_path / "coverage.json"
    path.write_text(json.dumps(report), encoding="utf-8")
    parsed = coverage_budget.parse_engine_json(path)
    assert parsed["line_pct"] == 80.0
    assert parsed["branch_pct"] == 50.0
    assert parsed["combined_pct"] == 73.33
    assert parsed["files"] == 2


def test_parse_lcov_sums_across_files(tmp_path):
    path = tmp_path / "lcov.info"
    path.write_text(
        "TN:\nSF:src/lib/a.ts\nFNF:4\nFNH:3\nBRF:10\nBRH:5\nLF:20\nLH:18\nend_of_record\n"
        "TN:\nSF:src/lib/b.ts\nFNF:2\nFNH:2\nBRF:6\nBRH:6\nLF:10\nLH:10\nend_of_record\n",
        encoding="utf-8")
    parsed = coverage_budget.parse_lcov(path)
    assert parsed["line_pct"] == pytest.approx(93.33)
    assert parsed["branch_pct"] == 68.75
    assert parsed["function_pct"] == pytest.approx(83.33)
    assert parsed["files"] == 2


def test_parse_lcov_empty_is_an_error(tmp_path):
    path = tmp_path / "empty.info"
    path.write_text("", encoding="utf-8")
    with pytest.raises(ValueError):
        coverage_budget.parse_lcov(path)


def test_cli_check_exit_codes(tmp_path):
    baseline = tmp_path / "baseline.json"
    baseline.write_text(json.dumps(BASELINE), encoding="utf-8")
    summary = tmp_path / "summary.json"
    summary.write_text(json.dumps(GOOD), encoding="utf-8")
    assert coverage_budget.main(
        ["check", "--summary", str(summary), "--baseline", str(baseline)]) == 0
    bad = json.loads(json.dumps(GOOD))
    bad["engine"]["line_pct"] = 10.0
    summary.write_text(json.dumps(bad), encoding="utf-8")
    assert coverage_budget.main(
        ["check", "--summary", str(summary), "--baseline", str(baseline)]) == 1
    assert coverage_budget.main(
        ["check", "--summary", str(tmp_path / "nope.json"),
         "--baseline", str(baseline)]) == 2


def test_shard_files_round_robin():
    run_spec = importlib.util.spec_from_file_location(
        "run_coverage", SCRIPT.parent / "run_coverage.py")
    run_coverage = importlib.util.module_from_spec(run_spec)
    run_spec.loader.exec_module(run_coverage)
    files = [f"test_{i}.py" for i in range(7)]
    groups = run_coverage.shard_files(files, 3)
    assert groups == [["test_0.py", "test_3.py", "test_6.py"],
                      ["test_1.py", "test_4.py"],
                      ["test_2.py", "test_5.py"]]
    assert sorted(sum(groups, [])) == files  # every file exactly once
    with pytest.raises(ValueError):
        run_coverage.shard_files(files, 0)
