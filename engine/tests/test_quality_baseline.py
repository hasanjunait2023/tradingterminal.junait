"""Q0 baseline lock gate (docs/ARCHITECTURE-QUALITY.md Phase 0).

Runs scripts/quality_baseline.py check against the real tree so any
regression in any/Any/type-ignore/silent-catch counts, bundle budgets,
coverage floors or test-file counts fails the engine suite (and CI)
instead of creeping back silently. Stdlib only, no build, no network.
"""
import copy
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "quality_baseline", ROOT / "scripts" / "quality_baseline.py")
qb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(qb)


def _measured_and_baseline():
    measured = qb.measure(ROOT)
    baseline = json.loads(
        (ROOT / "scripts" / "quality-baseline.json").read_text(encoding="utf-8"))
    return measured, baseline


def test_real_tree_within_frozen_baseline():
    measured, baseline = _measured_and_baseline()
    failures = qb.check(measured, baseline)
    assert failures == [], (
        "quality baseline regression (fix it, or re-baseline deliberately "
        "with --reason + dated note in docs/ARCHITECTURE-QUALITY.md): "
        + "; ".join(failures))


def test_regression_is_flagged_and_improvement_passes():
    measured, baseline = _measured_and_baseline()
    regressed = copy.deepcopy(measured)
    regressed["desktop_any"]["total"] += 1
    regressed["bundle_budgets_bytes"]["entryBytes"] += 1
    regressed["test_files"]["engine"] -= 1
    failures = qb.check(regressed, baseline)
    assert any(f.startswith("desktop_any:") for f in failures)
    assert any("bundle budget entryBytes" in f for f in failures)
    assert any("test_files engine" in f for f in failures)

    improved = copy.deepcopy(measured)
    improved["desktop_any"]["total"] = max(0, improved["desktop_any"]["total"] - 1)
    improved["engine_any"]["total"] = max(0, improved["engine_any"]["total"] - 1)
    assert qb.check(improved, baseline) == []


def test_measure_is_deterministic():
    assert qb.measure(ROOT) == qb.measure(ROOT)
