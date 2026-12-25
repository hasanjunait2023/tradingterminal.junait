#!/usr/bin/env python3
"""Quality baseline lock (ARCHITECTURE-QUALITY Phase 0): measure + ratchet.

Freezes today's type-safety / silent-catch / bundle-budget / coverage-floor
numbers into ``scripts/quality-baseline.json`` so no metric can regress
silently. Stdlib only, no build, no network: every number is a deterministic
count over the source tree or a value read from an existing gate config.

Measured here (definitions pinned below; changing a definition means
re-baselining with a dated reason, never quietly):

* ``desktop_any`` -- TypeScript ``any`` in a type position in
  ``desktop/src/**/*.{ts,tsx}`` (``: any``, ``as any``, ``<any``,
  ``, any>``/``, any]``, ``any[]``, ``| any``, ``(any,``...). Wider than the
  ``: any`` / ``as any`` grep quoted in ARCHITECTURE-QUALITY.md (that subset
  is reported in the baseline note); prose ``any`` in comments/strings is
  not counted. Generated files are included (``contract.generated.ts``
  currently contributes 0 -- an ``any`` appearing there is a real seam leak).
  The top-5 files carry per-file caps as well as the total.
* ``desktop_silent_catch`` -- the exact ``.catch(() => {})`` pattern the
  existing ratchet in ``desktop/test/uiuxFollow.test.ts`` already gates
  per-file. Reused, not redefined: that test stays authoritative for which
  files may hold one; this baseline only freezes the total alongside the
  other quality numbers.
* ``engine_any`` -- Python ``Any`` in a type position in
  ``engine/tt_engine/**/*.py`` (``: Any``, ``-> Any``, ``[Any``, ``, Any]``,
  ``| Any``, quoted ``"Any"``...). ``from typing import Any`` lines and
  prose are not counted.
* ``engine_type_ignore`` -- ``# type: ignore`` comments in ``tt_engine``.
* ``bundle_budgets_bytes`` -- read from ``BUDGETS`` in
  ``desktop/scripts/perf-budget.mjs`` (the perf:budget gate). Raising a
  budget above the baseline fails here as well as needing the
  docs/PERF-BUDGET.md reason; lowering it passes (ratchet down).
* ``test_files`` -- desktop ``test/*.test.*`` + engine ``tests/test_*.py``
  file counts; floors only (deleting a test file flags, adding passes).
* ``coverage_floors`` -- read from ``scripts/coverage-baseline.json`` (the
  coverage_budget.py gate). Lowering a floor, or widening its tolerance,
  below/above the frozen snapshot fails; raising a floor passes.

Ratchet rule (docs/ARCHITECTURE-QUALITY.md Phase 0/1): counts only go down,
budgets only go down, floors only go up. ``write`` refuses to raise a count
or budget / lower a floor unless ``--reason`` is given, and records it.

Usage:
    python scripts/quality_baseline.py check    # fail on any regression
    python scripts/quality_baseline.py measure  # print measured numbers
    python scripts/quality_baseline.py write [--reason "..."]

Exit codes: 0 = within baseline, 1 = regression, 2 = bad/missing input.
The engine test suite runs ``check`` against the real tree
(engine/tests/test_quality_baseline.py), so the gate is wired without a
CI workflow change.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BASELINE = ROOT / "scripts" / "quality-baseline.json"
BD = timezone(timedelta(hours=6))  # Boss's business timezone (Asia/Dhaka)

# Type-position patterns. Alternatives are ordered so one occurrence is
# counted once: ": any[]" matches the colon alternative and consumes "any",
# leaving "[]" which no alternative re-matches.
TS_ANY = re.compile(
    r"(?::\s*any\b|\bas\s+any\b|<\s*any\b|,\s*any\s*[,>\]]|\bany\[\]"
    r"|\|\s*any\b|\(\s*any\s*[,):])"
)
TS_ANY_COLON_AS = re.compile(r"(?::\s*any\b|\bas\s+any\b)")
PY_ANY = re.compile(
    r"(?::\s*Any\b|->\s*Any\b|\[\s*Any\b|,\s*Any\s*[,>\]]|\|\s*Any\b"
    r"|\(\s*Any\s*[,):]|[\"']Any[\"'])"
)
PY_TYPE_IGNORE = re.compile(r"#\s*type:\s*ignore\b")
# Same pattern as desktop/test/uiuxFollow.test.ts (the existing ratchet).
SILENT_CATCH = re.compile(r"\.catch\(\(\) => \{\}\)")

COUNT_METRICS = ("desktop_any", "desktop_silent_catch", "engine_any",
                 "engine_type_ignore")


def _count_files(files: list[Path], pattern: re.Pattern, root: Path) -> dict:
    per_file: dict[str, int] = {}
    for path in files:
        n = len(pattern.findall(path.read_text(encoding="utf-8", errors="replace")))
        if n:
            per_file[path.relative_to(root).as_posix()] = n
    return {"total": sum(per_file.values()), "files_scanned": len(files),
            "per_file": dict(sorted(per_file.items()))}


def _top(per_file: dict[str, int], n: int = 5) -> dict[str, int]:
    return dict(sorted(per_file.items(), key=lambda kv: (-kv[1], kv[0]))[:n])


def parse_bundle_budgets(text: str) -> dict[str, int]:
    """BUDGETS values from perf-budget.mjs; only ``int`` / ``int * int``."""
    block = re.search(r"BUDGETS\s*=\s*\{(.*?)\}", text, re.S)
    if not block:
        raise ValueError("BUDGETS block not found in perf-budget.mjs")
    budgets: dict[str, int] = {}
    for key, expr in re.findall(r"(\w+)\s*:\s*([\d_]+(?:\s*\*\s*[\d_]+)?)", block.group(1)):
        parts = [int(p.replace("_", "")) for p in expr.split("*")]
        value = 1
        for part in parts:
            value *= part
        budgets[key] = value
    if not budgets:
        raise ValueError("no numeric budgets parsed from perf-budget.mjs BUDGETS")
    return budgets


def measure(root: Path) -> dict:
    """All baseline metrics for the tree at ``root``. Raises on missing inputs
    (a gate that silently skips a metric is not a gate)."""
    ts_files = sorted(p for p in (root / "desktop" / "src").rglob("*")
                      if p.suffix in (".ts", ".tsx") and p.is_file())
    py_files = sorted((root / "engine" / "tt_engine").rglob("*.py"))
    if not ts_files or not py_files:
        raise ValueError(f"source tree not found under {root} "
                         f"(desktop/src: {len(ts_files)} files, "
                         f"engine/tt_engine: {len(py_files)} files)")
    desktop_any = _count_files(ts_files, TS_ANY, root)
    desktop_any["colon_as_subset"] = _count_files(ts_files, TS_ANY_COLON_AS, root)["total"]
    desktop_any["top_files"] = _top(desktop_any["per_file"])
    perf = root / "desktop" / "scripts" / "perf-budget.mjs"
    coverage = root / "scripts" / "coverage-baseline.json"
    for needed in (perf, coverage):
        if not needed.is_file():
            raise ValueError(f"missing gate config: {needed}")
    coverage_data = json.loads(coverage.read_text(encoding="utf-8"))
    return {
        "desktop_any": desktop_any,
        "desktop_silent_catch": _count_files(ts_files, SILENT_CATCH, root),
        "engine_any": _count_files(py_files, PY_ANY, root),
        "engine_type_ignore": _count_files(py_files, PY_TYPE_IGNORE, root),
        "bundle_budgets_bytes": parse_bundle_budgets(perf.read_text(encoding="utf-8")),
        "coverage_floors": coverage_data.get("sections", {}),
        "test_files": {
            "desktop": len([f for f in (root / "desktop" / "test").glob("*.test.*")
                            if f.is_file()]),
            "engine": len(list((root / "engine" / "tests").glob("test_*.py"))),
        },
    }


def check(measured: dict, baseline: dict) -> list[str]:
    """Regression failures; empty means within baseline. Improvements pass
    (and show in the delta table as a prompt to lower the baseline)."""
    failures: list[str] = []
    base_metrics = baseline.get("metrics", {})
    for name in COUNT_METRICS:
        if name not in base_metrics:
            failures.append(f"{name}: no baseline recorded (gate cannot pass blind)")
            continue
        cap = int(base_metrics[name]["total"])
        now = int(measured[name]["total"])
        if now > cap:
            failures.append(f"{name}: {now} > baseline {cap} (+{now - cap})")
    # Per-file caps for the baseline top-5 desktop_any files (Phase 1 order).
    for path, cap in base_metrics.get("desktop_any", {}).get("top_files", {}).items():
        now = int(measured["desktop_any"]["per_file"].get(path, 0))
        if now > int(cap):
            failures.append(f"desktop_any {path}: {now} > per-file cap {cap} (+{now - int(cap)})")
    for key, cap in baseline.get("bundle_budgets_bytes", {}).items():
        now = measured["bundle_budgets_bytes"].get(key)
        if now is None:
            failures.append(f"bundle budget {key}: missing from perf-budget.mjs")
        elif now > int(cap):
            failures.append(f"bundle budget {key}: {now} bytes > baseline {cap} bytes "
                            f"(raised budget needs docs/PERF-BUDGET.md reason + re-baseline)")
    for key, floor in baseline.get("test_files", {}).items():
        now = measured["test_files"].get(key)
        if now is None or now < int(floor):
            failures.append(f"test_files {key}: {now} < baseline floor {floor} "
                            f"(deleted test files need a dated reason)")
    for section, spec in baseline.get("coverage_floors", {}).items():
        now_spec = measured["coverage_floors"].get(section)
        if now_spec is None:
            failures.append(f"coverage {section}: section missing from coverage-baseline.json")
            continue
        for key, floor in spec.items():
            if key not in now_spec:
                failures.append(f"coverage {section} {key}: missing from coverage-baseline.json")
            elif key == "tolerance_pp" and float(now_spec[key]) > float(floor):
                failures.append(f"coverage {section} tolerance_pp: {now_spec[key]} > "
                                f"baseline {floor} (widened tolerance weakens the gate)")
            elif key != "tolerance_pp" and float(now_spec[key]) < float(floor):
                failures.append(f"coverage {section} {key}: floor {now_spec[key]} < "
                                f"baseline {floor} (lowered floor needs a dated reason)")
    return failures


def format_delta(measured: dict, baseline: dict) -> str:
    lines = [f"{'metric':<28} {'baseline':>10} {'measured':>10} {'delta':>8}"]
    base_metrics = baseline.get("metrics", {})
    for name in COUNT_METRICS:
        cap = base_metrics.get(name, {}).get("total")
        now = measured[name]["total"]
        delta = "?" if cap is None else f"{now - int(cap):+d}"
        lines.append(f"{name:<28} {cap if cap is not None else '?':>10} {now:>10} {delta:>8}")
    for key, cap in sorted(baseline.get("bundle_budgets_bytes", {}).items()):
        now = measured["bundle_budgets_bytes"].get(key)
        delta = "?" if now is None else f"{now - int(cap):+d}"
        lines.append(f"{'bundle ' + key:<28} {int(cap):>10} "
                     f"{now if now is not None else '?':>10} {delta:>8}")
    for key, floor in sorted(baseline.get("test_files", {}).items()):
        now = measured["test_files"].get(key)
        delta = "?" if now is None else f"{now - int(floor):+d}"
        lines.append(f"{'test_files ' + key:<28} {int(floor):>10} "
                     f"{now if now is not None else '?':>10} {delta:>8}")
    for section, spec in sorted(baseline.get("coverage_floors", {}).items()):
        now_spec = measured["coverage_floors"].get(section, {})
        for key, floor in sorted(spec.items()):
            now = now_spec.get(key)
            lines.append(f"{'coverage ' + section + ' ' + key:<28} {floor:>10} "
                         f"{now if now is not None else '?':>10} {'':>8}")
    return "\n".join(lines)


def build_baseline(root: Path, measured: dict, reason: str | None = None) -> dict:
    try:
        commit = subprocess.run(["git", "-C", str(root), "rev-parse", "--short", "HEAD"],
                                capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        commit = ""
    metrics = {}
    for name in COUNT_METRICS:
        entry = {"total": measured[name]["total"],
                 "files_scanned": measured[name]["files_scanned"]}
        if name == "desktop_any":
            entry["colon_as_subset"] = measured[name]["colon_as_subset"]
            entry["top_files"] = measured[name]["top_files"]
        if name == "desktop_silent_catch":
            entry["per_file"] = measured[name]["per_file"]
        metrics[name] = entry
    baseline = {
        "note": ("Phase 0 baseline lock (docs/ARCHITECTURE-QUALITY.md). Counts only "
                 "ratchet down, bundle budgets only down, coverage floors only up. "
                 "Definitions pinned in scripts/quality_baseline.py. Silent-catch "
                 "pattern reused from desktop/test/uiuxFollow.test.ts (authoritative "
                 "per-file allowlist there). Bundle budgets read from "
                 "desktop/scripts/perf-budget.mjs, coverage floors from "
                 "scripts/coverage-baseline.json -- this file freezes them, those "
                 "gates still enforce them."),
        "measured_at": {"commit": commit or "unknown",
                        "date_bd": datetime.now(BD).strftime("%Y-%m-%d")},
        "metrics": metrics,
        "bundle_budgets_bytes": measured["bundle_budgets_bytes"],
        "coverage_floors": measured["coverage_floors"],
        "test_files": measured["test_files"],
    }
    if reason:
        baseline["rebaseline_reason"] = reason
    return baseline


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("command", choices=("check", "measure", "write"))
    ap.add_argument("--root", type=Path, default=ROOT)
    ap.add_argument("--baseline", type=Path, default=None,
                    help="default: <root>/scripts/quality-baseline.json")
    ap.add_argument("--reason", default=None,
                    help="required by write when any number would regress")
    args = ap.parse_args(argv)
    baseline_path = args.baseline or (args.root / "scripts" / "quality-baseline.json")
    try:
        measured = measure(args.root)
        if args.command == "measure":
            print(json.dumps(measured, indent=2, sort_keys=True))
            return 0
        if args.command == "write":
            new = build_baseline(args.root, measured, args.reason)
            if baseline_path.is_file():
                old = json.loads(baseline_path.read_text(encoding="utf-8"))
                regressions = check(measured, old)
                if regressions and not args.reason:
                    print("REFUSING to write a regressed baseline without --reason:",
                          file=sys.stderr)
                    for failure in regressions:
                        print(f"  - {failure}", file=sys.stderr)
                    return 1
            baseline_path.write_text(json.dumps(new, indent=2, sort_keys=True) + "\n",
                                     encoding="utf-8")
            print(f"wrote {baseline_path}")
            print(format_delta(measured, new))
            return 0
        baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"QUALITY BASELINE: bad/missing input: {exc}", file=sys.stderr)
        return 2
    print(format_delta(measured, baseline))
    failures = check(measured, baseline)
    if failures:
        print("\nQUALITY BASELINE FAILED (regression vs frozen baseline):", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        print("Fix the regression, or re-baseline deliberately: "
              "python scripts/quality_baseline.py write --reason \"...\" "
              "with the reason in docs/ARCHITECTURE-QUALITY.md.", file=sys.stderr)
        return 1
    print("QUALITY BASELINE: within baseline (no metric regressed).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
