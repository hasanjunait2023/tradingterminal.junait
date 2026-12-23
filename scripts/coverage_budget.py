#!/usr/bin/env python3
"""Coverage budget gate (A-4): fail when measured coverage drops below baseline.

Stdlib only. Two input formats, both produced by tools already in the repo:

* engine  -- coverage.py JSON report (``pytest --cov=tt_engine
  --cov-report=json:coverage.json``; config in engine/pyproject.toml,
  pytest-cov pinned in engine/requirements-dev.txt + constraints.txt).
* desktop -- Node test-runner LCOV (``node --experimental-test-coverage
  --test-coverage-include='src/**/*.ts' --test-reporter=lcov ...``;
  no new dependency, Node >= 22.5 for the include flag).

The recorded baseline lives in scripts/coverage-baseline.json (see
docs/COVERAGE.md for how it was measured and how to ratchet it). A metric
fails when ``measured < baseline - tolerance`` (tolerance in percentage
points, per section). ``files`` is a floor on how many source files the
report covered at all -- it catches the desktop blind spot where Node only
reports files the tests actually loaded, so deleting the last test that
imports a module would otherwise *raise* the percentages.

Usage:
    python scripts/coverage_budget.py check \
        --engine-json engine/coverage.json \
        --desktop-lcov desktop/coverage/lcov.info
    python scripts/coverage_budget.py summarize \
        --engine-json engine/coverage.json \
        --desktop-lcov desktop/coverage/lcov.info \
        --out coverage-out/summary.json

Exit codes: 0 = within budget, 1 = below budget, 2 = bad/missing input.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BASELINE = ROOT / "scripts" / "coverage-baseline.json"
METRICS = ("line_pct", "branch_pct", "function_pct")


def _pct(hit: int, found: int) -> float:
    """Percentage with the empty-denominator convention: nothing to cover = 100%."""
    return 100.0 if found == 0 else round(100.0 * hit / found, 2)


def parse_engine_json(path: Path) -> dict:
    """Totals from a coverage.py JSON report (branch coverage enabled)."""
    data = json.loads(path.read_text(encoding="utf-8"))
    totals = data["totals"]
    files = data.get("files", {})
    return {
        "line_pct": _pct(totals["covered_lines"], totals["num_statements"]),
        "branch_pct": _pct(totals["covered_branches"], totals["num_branches"]),
        # coverage.py has no function metric; combined line+branch is its headline.
        "combined_pct": round(float(totals["percent_covered"]), 2),
        "files": len(files),
        "covered_lines": totals["covered_lines"],
        "num_statements": totals["num_statements"],
        "covered_branches": totals["covered_branches"],
        "num_branches": totals["num_branches"],
    }


def parse_lcov(path: Path) -> dict:
    """Totals from an LCOV file (LF/LH lines, BRF/BRH branches, FNF/FNH functions)."""
    totals = {"LF": 0, "LH": 0, "BRF": 0, "BRH": 0, "FNF": 0, "FNH": 0}
    files = 0
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if line.startswith("SF:"):
            files += 1
            continue
        key, sep, value = line.partition(":")
        if sep and key in totals:
            try:
                totals[key] += int(value)
            except ValueError:
                continue
    if files == 0:
        raise ValueError(f"no SF: records in {path} (empty or not LCOV)")
    return {
        "line_pct": _pct(totals["LH"], totals["LF"]),
        "branch_pct": _pct(totals["BRH"], totals["BRF"]),
        "function_pct": _pct(totals["FNH"], totals["FNF"]),
        "files": files,
        "covered_lines": totals["LH"],
        "num_statements": totals["LF"],
        "covered_branches": totals["BRH"],
        "num_branches": totals["BRF"],
        "covered_functions": totals["FNH"],
        "num_functions": totals["FNF"],
    }


def build_summary(engine_json: Path | None, desktop_lcov: Path | None) -> dict:
    summary: dict = {}
    if engine_json is not None:
        summary["engine"] = parse_engine_json(engine_json)
    if desktop_lcov is not None:
        summary["desktop"] = parse_lcov(desktop_lcov)
    if not summary:
        raise ValueError("nothing to summarize: pass --engine-json and/or --desktop-lcov")
    return summary


def check_budget(summary: dict, baseline: dict, only: set[str] | None = None) -> list[str]:
    """Return failure strings; empty list means within budget.

    Sections present in the baseline but missing from the summary are a
    failure (a gate that silently skips a section is not a gate), unless the
    caller explicitly narrows with ``only`` (e.g. CI's engine-only step).
    """
    failures: list[str] = []
    for section, spec in baseline.get("sections", {}).items():
        if only is not None and section not in only:
            continue
        measured = summary.get(section)
        if measured is None:
            failures.append(f"{section}: no measurement supplied (baseline exists)")
            continue
        tolerance = float(spec.get("tolerance_pp", 0.0))
        for metric in METRICS:
            if metric not in spec or metric not in measured:
                continue
            floor = float(spec[metric]) - tolerance
            if measured[metric] < floor:
                failures.append(
                    f"{section} {metric}: {measured[metric]:.2f}% < floor {floor:.2f}% "
                    f"(baseline {float(spec[metric]):.2f}% - tolerance {tolerance:.2f}pp)"
                )
        if "files" in spec and measured.get("files", 0) < int(spec["files"]):
            failures.append(
                f"{section} files: {measured.get('files', 0)} covered < baseline "
                f"{int(spec['files'])} (a module lost its last importing test?)"
            )
    return failures


def format_summary(summary: dict) -> str:
    lines = []
    for section in sorted(summary):
        m = summary[section]
        parts = [f"{section}: line {m['line_pct']:.2f}%", f"branch {m['branch_pct']:.2f}%"]
        if "function_pct" in m:
            parts.append(f"function {m['function_pct']:.2f}%")
        if "combined_pct" in m:
            parts.append(f"combined {m['combined_pct']:.2f}%")
        parts.append(f"files {m['files']}")
        lines.append("  ".join(parts))
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("check", "summarize"):
        p = sub.add_parser(name)
        p.add_argument("--engine-json", type=Path, help="coverage.py JSON report")
        p.add_argument("--desktop-lcov", type=Path, help="Node LCOV report")
        p.add_argument("--summary", type=Path, help="pre-built summary JSON (check only)")
        p.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
        p.add_argument("--only", choices=("engine", "desktop"), action="append",
                       help="restrict the gate to these sections (repeatable)")
        p.add_argument("--out", type=Path, help="write the summary JSON here")
    args = parser.parse_args(argv)

    try:
        if args.summary is not None:
            summary = json.loads(args.summary.read_text(encoding="utf-8"))
        else:
            summary = build_summary(args.engine_json, args.desktop_lcov)
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as exc:
        print(f"coverage_budget: bad input: {exc}", file=sys.stderr)
        return 2

    print(format_summary(summary))
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
        print(f"summary written to {args.out}")
    if args.command == "summarize":
        return 0

    try:
        baseline = json.loads(args.baseline.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"coverage_budget: bad baseline: {exc}", file=sys.stderr)
        return 2
    failures = check_budget(summary, baseline, only=set(args.only) if args.only else None)
    if failures:
        print("COVERAGE BUDGET FAILED:")
        for failure in failures:
            print(f"  - {failure}")
        print("See docs/COVERAGE.md: add tests, or ratchet the baseline deliberately "
              "(never lower it silently to make a run pass).")
        return 1
    print("coverage budget: OK (all measured sections at or above baseline - tolerance)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
