#!/usr/bin/env python3
"""Run both coverage suites, summarize, and check the budget (A-4).

Cross-platform (Windows PC and Linux), stdlib only, no new dependencies:
engine uses pytest-cov (already in engine/requirements-dev.txt, pinned in
engine/constraints.txt); desktop uses Node's built-in test coverage.

    python scripts/run_coverage.py              # both suites + budget gate
    python scripts/run_coverage.py --engine-only
    python scripts/run_coverage.py --desktop-only --no-gate
    python scripts/run_coverage.py --skip-run   # re-check existing reports
    python scripts/run_coverage.py --engine-shards 4   # parallel engine shards

The engine suite is sleep/wait-bound (fake-CLI timeouts, sim clocks), so on a
loaded machine a single run can take very long; --engine-shards splits the
test files round-robin across parallel pytest processes and combines the
coverage data (same tests, same numbers, bounded wall time).

Reports land in coverage-out/ (gitignored): engine-coverage.json,
desktop-lcov.info, summary.json, plus per-suite logs. Exit code is the
budget gate's (0/1/2), or the failing suite's if a suite itself fails --
coverage numbers from a red suite are not a baseline.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import coverage_budget  # noqa: E402


def engine_python(explicit: str | None) -> str:
    if explicit:
        return explicit
    venv = ROOT / "engine" / ".venv"
    for candidate in (venv / "Scripts" / "python.exe", venv / "bin" / "python"):
        if candidate.exists():
            return str(candidate)
    return sys.executable


def run(cmd: list[str], cwd: Path, env: dict, timeout: int, log: Path) -> int:
    print(f"$ {' '.join(cmd)}  (cwd={cwd.relative_to(ROOT)}, timeout={timeout}s)")
    try:
        proc = subprocess.run(cmd, cwd=cwd, env=env, timeout=timeout,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        output, code = proc.stdout, proc.returncode
    except subprocess.TimeoutExpired as exc:
        output = (exc.stdout or b"").decode(errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        code = 124
        output += f"\nrun_coverage: TIMEOUT after {timeout}s\n"
    log.write_text(output, encoding="utf-8")
    tail = output.strip().splitlines()[-15:]
    print("\n".join(tail))
    print(f"  -> exit {code}, full log: {log.relative_to(ROOT)}")
    return code


def shard_files(files: list[str], shards: int) -> list[list[str]]:
    """Round-robin split so slow files spread across shards, not cluster."""
    if shards < 1:
        raise ValueError("shards must be >= 1")
    return [files[i::shards] for i in range(shards)]


def run_engine_sharded(python: str, env: dict, timeout: int, out: Path,
                       shards: int, engine_json: Path,
                       allow_failures: bool = False) -> int:
    test_files = sorted(
        str(p.relative_to(ROOT / "engine"))
        for p in (ROOT / "engine" / "tests").glob("test_*.py"))
    groups = [g for g in shard_files(test_files, shards) if g]
    procs = []
    for i, group in enumerate(groups):
        # Per-shard data/tmp dirs: shards sharing TT_DATA_DIR interfere
        # (observed 2026-12-23: diskguard/order-resolve false failures).
        (out / f"tt-data-shard{i}").mkdir(parents=True, exist_ok=True)
        (out / f"tmp-shard{i}").mkdir(parents=True, exist_ok=True)
        shard_env = dict(env, COVERAGE_FILE=str(out / f".coverage.shard{i}"),
                         TT_DATA_DIR=str(out / f"tt-data-shard{i}"),
                         TMPDIR=str(out / f"tmp-shard{i}"))
        # --basetemp per shard too: the shared engine/.pytest_tmp races
        # (FileExistsError / git-clone errors, observed 2026-12-23).
        cmd = [python, "-m", "pytest", "-q", "-p", "no:cacheprovider",
               f"--basetemp={out / f'pytest-tmp-shard{i}'}",
               "--cov=tt_engine", "--cov-report=term", *group]
        print(f"$ shard {i}: {len(group)} files (timeout={timeout}s)")
        log = open(out / f"engine-shard{i}.log", "w", encoding="utf-8")
        procs.append((i, log, subprocess.Popen(
            cmd, cwd=ROOT / "engine", env=shard_env,
            stdout=log, stderr=subprocess.STDOUT, text=True)))
    code = 0
    for i, log, proc in procs:
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            print(f"  shard {i}: TIMEOUT after {timeout}s", file=sys.stderr)
            code = code or 124
        log.close()
        tail = (out / f"engine-shard{i}.log").read_text(
            encoding="utf-8", errors="replace").strip().splitlines()[-3:]
        print(f"  shard {i}: exit {proc.returncode} | " + " | ".join(tail))
        code = code or proc.returncode
    if code != 0 and not allow_failures:
        return code
    if code != 0:
        print("WARNING: combining coverage from a red suite "
              "(--allow-suite-failures); numbers are a measurement, "
              "not a green baseline", file=sys.stderr)
    combined = out / ".coverage.combined"
    data_files = [str(out / f".coverage.shard{i}") for i in range(len(groups))]
    for cmd in ([python, "-m", "coverage", "combine", f"--data-file={combined}",
                 *data_files],
                [python, "-m", "coverage", "json", f"--data-file={combined}",
                 "-o", str(engine_json)],
                [python, "-m", "coverage", "report", f"--data-file={combined}"]):
        result = run(cmd, ROOT / "engine", env, 300, out / "engine-combine.log")
        if result != 0:
            return result
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--engine-only", action="store_true")
    parser.add_argument("--desktop-only", action="store_true")
    parser.add_argument("--no-gate", action="store_true", help="measure only, skip budget check")
    parser.add_argument("--allow-suite-failures", action="store_true",
                        help="still combine/summarize when a suite is red (measurement only)")
    parser.add_argument("--skip-run", action="store_true", help="reuse reports already in coverage-out/")
    parser.add_argument("--python", help="engine interpreter (default: engine/.venv if present)")
    parser.add_argument("--node", default="node")
    parser.add_argument("--engine-timeout", type=int, default=900)
    parser.add_argument("--engine-shards", type=int, default=1,
                        help="parallel pytest shards for the engine suite")
    parser.add_argument("--desktop-timeout", type=int, default=600)
    parser.add_argument("--out-dir", type=Path, default=ROOT / "coverage-out")
    args = parser.parse_args(argv)

    out: Path = args.out_dir
    (out / "tmp").mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    # Node writes one V8 coverage JSON per test process to TMPDIR; a small
    # tmpfs /tmp fills up and silently empties the report (seen 2026-12-23).
    env["TMPDIR"] = str(out / "tmp")
    env.setdefault("TT_DATA_DIR", str(out / "tt-data"))

    do_engine = not args.desktop_only
    do_desktop = not args.engine_only
    engine_json = out / "engine-coverage.json"
    desktop_lcov = out / "desktop-lcov.info"

    if not args.skip_run:
        if do_engine:
            if args.engine_shards > 1:
                code = run_engine_sharded(engine_python(args.python), env,
                                          args.engine_timeout, out,
                                          args.engine_shards, engine_json,
                                          allow_failures=args.allow_suite_failures)
                if code != 0 and args.allow_suite_failures:
                    code = 0  # measurement continues; warning already printed
            else:
                code = run(
                    [engine_python(args.python), "-m", "pytest", "-q", "-p", "no:cacheprovider",
                     "--cov=tt_engine", "--cov-report=term",
                     f"--cov-report=json:{engine_json}"],
                    ROOT / "engine", env, args.engine_timeout, out / "engine.log")
            if code != 0 and not args.allow_suite_failures:
                print("engine suite failed; if pytest-cov is missing install dev deps:\n"
                      "  cd engine && .venv/Scripts/python -m pip install "
                      "-r requirements-dev.txt -c constraints.txt", file=sys.stderr)
                return code
        if do_desktop:
            code = run(
                [args.node, "--experimental-strip-types", "--no-warnings",
                 "--experimental-test-coverage",
                 "--test-coverage-include=src/**/*.ts",
                 "--test-reporter=spec", "--test-reporter-destination=stdout",
                 "--test-reporter=lcov", f"--test-reporter-destination={desktop_lcov}",
                 "--test", "test/**/*.test.ts"],
                ROOT / "desktop", env, args.desktop_timeout, out / "desktop.log")
            if code != 0 and not args.allow_suite_failures:
                print("desktop suite failed; coverage from a red suite is not a baseline",
                      file=sys.stderr)
                return code

    only = {"engine"} if args.engine_only else {"desktop"} if args.desktop_only else None
    budget_args = ["summarize" if args.no_gate else "check",
                   "--out", str(out / "summary.json")]
    if do_engine:
        budget_args += ["--engine-json", str(engine_json)]
    if do_desktop:
        budget_args += ["--desktop-lcov", str(desktop_lcov)]
    for section in sorted(only or []):
        budget_args += ["--only", section]
    return coverage_budget.main(budget_args)


if __name__ == "__main__":
    raise SystemExit(main())
