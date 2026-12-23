# Coverage measurement and budget gate (A-4)

Coverage for both halves of the terminal, measured with tools already in the
repo — no new dependency was added for this:

| Half | Tool | Config |
| --- | --- | --- |
| Engine (Python) | `pytest-cov` / `coverage.py`, branch coverage on | `engine/pyproject.toml` `[tool.coverage.*]`; dev dep in `engine/requirements-dev.txt`, pinned in `engine/constraints.txt` |
| Desktop (TypeScript) | Node's built-in test coverage (`--experimental-test-coverage`, needs Node ≥ 22.5 for `--test-coverage-include`) | `npm run test:coverage` in `desktop/package.json` |

## Run it

```powershell
# one-time: engine dev deps (pytest-cov) into the venv
cd engine; .venv\Scripts\python -m pip install -r requirements-dev.txt -c constraints.txt; cd ..

python scripts\run_coverage.py                    # both suites + budget gate
python scripts\run_coverage.py --engine-shards 6  # parallel engine shards (see below)
python scripts\run_coverage.py --desktop-only --no-gate
python scripts\run_coverage.py --skip-run         # re-check reports already in coverage-out\
```

Reports land in `coverage-out/` (gitignored): `engine-coverage.json`
(coverage.py JSON), `desktop-lcov.info` (Node LCOV), `summary.json`, and
per-suite logs. `scripts/run_coverage.py` sets `TMPDIR` inside
`coverage-out/` because Node writes one V8 coverage JSON per test process
there — on a small tmpfs `/tmp` that fills up and the LCOV report comes out
empty (observed 2026-12-23).

The engine suite is sleep/wait-bound (fake-CLI timeouts, sim clocks): on a
loaded machine a single-process run exceeded 15 minutes at ~16% of tests
(2026-12-23, load average ~19). `--engine-shards N` splits the test files
round-robin across N parallel pytest processes and combines the coverage
data with `coverage combine` — same tests, same numbers, bounded wall time.
CI runs the suite single-process as before; sharding is a local convenience.

## The budget gate

`scripts/coverage-baseline.json` records the measured baseline.
`scripts/coverage_budget.py check` fails (exit 1) when any measured metric
falls below `baseline − tolerance_pp` (tolerance is 2 percentage points per
section), or when the number of covered source files drops below the
baseline count. The file-count floor matters on the desktop: Node only
reports files the tests actually loaded, so deleting the last test that
imports a module would otherwise *raise* the percentages while coverage
really fell.

CI runs the gate on the ubuntu job only (`.github/workflows/ci.yml`): the
baseline was measured on Linux, and Windows coverage legitimately differs
(win32-only paths such as the MT5 adapter). Windows stays report-only.

Ratchet rule: when coverage genuinely grows, raise the baseline in the same
change that grew it (re-measure, paste the new numbers, note the date).
Never lower the baseline silently to make a red run pass — that is the
change a reviewer should stop. Lowering is allowed only as a deliberate,
explained decision (e.g. a large untested module lands with a dated plan),
recorded next to the number in the baseline file's `note` field.

## Baseline — measured 2026-12-23 on `pc-fixes` @ `6feda25`

Environment: Linux, Python 3.12 (engine `.venv`), coverage.py 7.18.0 /
pytest-cov 7.1.0 (the `constraints.txt` pins), Node v24.22.1. CI uses
Node 22; V8 branch counting can differ slightly between Node majors, which
is part of what the 2pp tolerance absorbs.

### Desktop — full suite

`node --experimental-test-coverage --test-coverage-include='src/**/*.ts'`
over all 51 test files: **331 tests, 331 pass, 0 fail** (~90 s).

| Metric | Measured |
| --- | --- |
| Line | **94.76%** |
| Branch | **81.86%** |
| Function | **93.10%** |
| Files reported | **58** of 71 `src/**/*.ts` |

Honest scope: Node reports only files loaded by the tests. The 13
`src/**/*.ts` files no test imports are invisible in the percentages (not
counted as 0%): `lib/chartBridge.ts`, `lib/engineProvider.ts`,
`lib/journalReplay.ts`, `lib/journalShots.ts`, `lib/pineLibrary.ts`,
`lib/pineRepaint.ts`, `lib/pineStrategies.ts`, `lib/store.ts`,
`panels/ticketShare.ts`, `plugins/chartTypes/register.ts`,
`plugins/drawings/register.ts`, `plugins/index.ts`, and the type-only
`vite-env.d.ts`. The 48 `src/**/*.tsx` React components are also outside
this measurement (the node test runner loads `.ts` rule modules, not JSX);
they are covered by `tests-ui/` browser tests, which have no coverage
instrumentation. So read the desktop number as "the pure-logic layer the
unit tests touch is well covered", not "the UI is 95% covered". The
file-count floor (58) stops that scope from silently shrinking.

### Engine — full suite, sharded

`pytest --cov=tt_engine` over all 65 test files, 6 shards combined with
`coverage combine`: **819 passed, 20 failed, 1 error** (14–29 min per shard
under heavy machine load, load average 15–30).

| Metric | Measured |
| --- | --- |
| Line | **86.07%** (18,187 / 21,130 statements) |
| Branch | **75.97%** (5,107 / 6,722 branches) |
| Combined (coverage.py headline) | **83.63%** |
| Files reported | **100** |

Honest label: this baseline was measured on a red suite. The 20 failures +
1 error were timing/load-sensitive tests (orderflow replay, copier,
journal capture, SL-widening, exposure day-count), worktree git-ancestry
tests (`test_build_info`, `test_update_script` — this measurement ran in a
git worktree), and one pre-existing failure at `6feda25`
(`test_generated_ts_matches_models`: `contract.generated.ts` stale — not
touched by A-4). Every test file ran, so the percentages are a slight
*under*-measure (aborted asserts skip later lines): a green CI run should
meet or exceed this baseline, and the 2pp tolerance absorbs the rest.
Re-baseline from the first green full run and raise the numbers then.
Notable uncovered: `tt_engine/verify.py` at 0% (CLI-only, no test imports
it); `risk.py` 94% combined.

Honest scope: coverage.py's `source = ["tt_engine"]` counts every module
in the package, loaded or not, so untested modules do pull the number
down. Windows-only code (MT5 adapter paths) is largely uncovered on Linux
and vice versa; that is why the gate is Linux-only.

## What is not gated (yet)

- Per-file floors (e.g. `tt_engine/risk.py` specifically): the budget file
  supports sections, not files. Add when a risk-path regression shows the
  global number hiding it.
- `tests-ui/` browser tests and `desktop/electron/*.cjs`: no coverage
  instrumentation.
- `.tsx` components: would need a DOM test runner (new dependency) — a
  deliberate decision, not taken here.
