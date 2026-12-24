# Architecture & Quality Roadmap — top-notch, super fast, reliable, trusted

Boss's order, 2026-12-24 ~7:24 PM BD: *"top-notch language/system structure,
super fast, reliable, trusted — no low-quality, best quality."*
Baseline measured at `pc-fixes @aefc1fd`, 2026-12-24. This document is the
honest current state plus a phased, incremental (strangler) roadmap with an
acceptance metric per phase. **No rewrite.** A rewrite of a working trading
terminal is how quality goes *down* for months; every phase below ships on
the running system and is gated by a number that only ratchets up.

Companion docs: `PERF-BUDGET.md` (bundle gate), `COVERAGE.md` (coverage
gate), `PACKAGING.md` (installer), `REVIEW-SYSTEM.md` (review gates),
`SARA-BRIDGE.md` (relay). Where this doc and those disagree, the measured
gate doc wins and this doc gets corrected.

---

## 1. Honest current state (measured, not claimed)

### Stack

| Layer | What we run | Size / note |
|---|---|---|
| Shell | Electron 45.8.2, `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false` (`desktop/electron/main.cjs`, 360 lines) | Good defaults already; main process is small |
| UI | React 19.3 + TypeScript 5.9 (`strict: true`, `noUnusedLocals`), Vite 7, Vela chart engine, dockview, CodeMirror | ~28.7k LOC in `desktop/src` |
| Engine | Python 3.12 sidecar (FastAPI-style server, 985-line `server.py`, 1,398-line `engine.py`), embeddable CPython bundled in the installer | ~48.5k LOC in `engine/` tree incl. tests |
| Storage | SQLite (terminal DB `synchronous=FULL` kept deliberately; market-data DB `NORMAL`), per-user app-data folder, secrets in Windows Credential Manager | Right choice for single-user desktop; see §3 |
| Packaging | electron-builder NSIS per-user installer + win-unpacked, engine bundled, build-info git stamp + stale-build warning | **Unsigned** — no code-signing config in `desktop/package.json` |
| Tests | 78 desktop test files (Node test runner), 70 engine test files (pytest), Playwright smoke + curated legacy E2E, headless screenshot gate (`tests-ui/screenshot_gate.mjs`) | Coverage baseline: desktop line 95.02 / branch 82.94 (2026-12-24, local green, 435/435 at measure time); engine line 86.07 / branch 75.97 (2026-12-23, red-under-load measure, re-baseline still owed) |
| CI | GitHub Actions: engine + desktop suites, E2E (paper-only, fail-closed preflight), dependency audit (report-only), quality gates (case-collision, ruff, mypy report-only on risk path) | Several gates are report-only — they inform, they do not yet block |
| Perf gate | Bundle budgets enforced: entry ≤400 KiB, largest vendor ≤1,600 KiB, total JS ≤7,000 KiB (measured 372.8 / 1,450.6 / ~6,425 KiB) | Startup + tick-to-paint bench exists (`tests-ui/bench_startup_tick.mjs`) but has no enforced budget yet |
| Health | Engine `/health` with build identity, `doctor.py`, `diskguard.py`, `latency.py`, `reliability.py`, supervisor restart in Electron main, start-up reconciliation | Real, but point solutions — no unified metrics/tracing/error taxonomy |

### The honest weaknesses (the gap to "top-notch")

1. **Type safety leaks.** TS is `strict`, yet `desktop/src` carries **483
   `any` grep hits** (`: any` / `as any`), concentrated exactly where it
   hurts: `ChartPanel.tsx` (40), `plugins/drawings/register.ts` (37),
   `lib/chartBridge.ts` (31), `AISettings.tsx` (29), `Settings.tsx` (27).
   Python carries **~998 `Any` hits** and 39 `# type: ignore` in
   `tt_engine`; mypy runs report-only on 3 risk-path files with
   `allow_untyped_defs = true`, `check_untyped_defs = false`. Ruff hard-gates
   only syntax + undefined names (E9/F82x). No ESLint/Prettier/Biome gate on
   the desktop at all. The contract between UI and engine is generated
   (`contract.py` + generated TS types) — good — but `any` at the seams
   silently voids it.
2. **Observability is anecdotal.** No metrics endpoint, no tracing, no
   structured-log schema, no Sentry/crash reporting (grep: zero hits for
   prometheus/opentelemetry/structlog/sentry). When Boss sees lag or a
   stall, diagnosis is log archaeology. `latency.py` measures pieces; there
   is no end-to-end tick→engine→WS→render→paint histogram.
3. **Perf budgets cover bytes, not time.** Bundle size is gated; startup
   time, tick-to-paint, click-to-ack, memory ceiling, and long-session
   leak behaviour are benched ad hoc, not budgeted. Electron's floor
   (Chromium + Node + Python sidecar) means idle RAM and cold start will
   never match a native app — that must be measured and minimised, not
   denied.
4. **Reliability is layered but not systematised.** Watchdogs exist
   (live-edge stall, supervisor restart, heatmap STALE badge, close-app
   guard), but there is no single error taxonomy (what is retryable, what
   is fatal, what must surface to Boss vs log silently), and silent-catch
   debt was still being ratcheted down in December cycles. Renderer crash
   + reload was observed live on 2026-12-24 — the app survived, which is
   good; that it was noticed by eye, not by telemetry, is the gap.
5. **Testing depth is uneven.** Unit coverage percentages are strong, but
   the engine baseline was measured on a red-under-load suite and CI has
   not yet produced the green re-baseline; E2E is smoke + curated legacy,
   not the money paths (order prep → risk check → ack) under fault
   injection; the screenshot gate exists but visual regression diffing is
   warn-level, and Boss-screen (E4) verification is still owed per cycle.
6. **Trust surface.** Unsigned installer (SmartScreen warnings, no
   tamper evidence), dependency audit report-only, no SBOM, no signed
   update channel (updates are manual reinstall), secrets handling is
   correct (Credential Manager) but not yet covered by an automated
   secret-scan gate in CI.

None of this says the stack is wrong. It says the *discipline layer* —
types, telemetry, budgets, taxonomy, signing — is where "best quality"
will be won, phase by phase.

## 2. Honest comparison with the role models

| | TradingView (cloud) | ATAS (native) | Bookmap (native) | Us (Electron + Python) |
|---|---|---|---|---|
| Delivery | Browser + their servers; data/indicators computed cloud-side | Installed Windows app, .NET-class native stack | Installed app, JVM/native rendering, GPU heatmap | Installed Windows app; everything local |
| Strength we cannot copy | Server-side data farm, multi-device sync, Pine cloud execution | Native tick processing, low GC pause, direct broker feeds | Purpose-built order-book rendering pipeline, CME MBO data | — |
| Strength we have that they don't | — | — | — | Local risk authority, our strategies/journal/AI/Sara bridge, MT5 + Binance + Exness in one book, no subscription gate, data stays on Boss's PC |
| Structural cost | Needs internet + subscription; latency to their cloud | Windows-only, paid data feeds | Paid, data-feed dependent | Electron RAM/startup floor; Python GIL on hot paths; single-machine (no cloud sync) |
| What "equal-or-better" honestly means | Match charting UX + speed of interaction, not their server farm | Match order-flow *decisions*, with honest proxy labels where CME data is absent | Match heatmap readability/recovery, proxy-labelled | Win on integration + trust + Boss-specific workflow |

**Language verdict (Boss asked for top-notch language/structure):**
TypeScript + Python is a defensible top-tier choice *for this product* —
TS/React is what TradingView-class charting is built in, Python is where
MT5, data, and AI tooling live, and both are already proven in the running
app. The quality gap is not the languages; it is `any`/`Any` leakage,
report-only gates, and missing telemetry. If profiling later proves a hot
kernel (footprint aggregation, heatmap raster, tick fan-out) cannot meet
its budget in Python/TS, that kernel — and only that kernel — moves behind
its existing interface to Rust/WASM (UI) or a Rust extension (engine),
strangler-style, with the old implementation kept as the test oracle.
Tauri, Go, or a full native rewrite are explicitly **not** on the roadmap:
they would trade a working, tested terminal for a year of re-proving, and
the Python/MT5 sidecar would still be there at the end.

## 3. Architecture principles (the target shape)

1. **One authority per concern.** Engine owns risk, orders, journal,
   accounts; UI owns presentation; Electron main owns process lifecycle.
   No business rule duplicated in TS "for speed" without a contract test
   pinning both sides.
2. **Contracts are generated, never hand-copied.** Engine models →
   generated TS types + runtime payload guards at every IPC/WS boundary.
   `any` at a boundary is a defect, not a shortcut.
3. **No React state per tick** (Boss rule, already standing). Ticks flow
   through refs/canvas/workers; React renders panels, not prices.
4. **Every failure has a class.** Error taxonomy (§5, Phase 3): retryable /
   degraded-but-honest / fatal-surface-to-Boss. Silent catch is banned by
   ratchet, not by exhortation.
5. **Budgets are gates.** Bytes, milliseconds, megabytes, coverage,
   `any`-count: measured in CI, ratchet-only, raised only with a dated
   reason in the same commit (the `PERF-BUDGET.md` rule, generalised).
6. **Local-first trust.** Secrets in Credential Manager, signed installer,
   SBOM, audit gates blocking on high severity, AI propose-only, alerts
   default OFF, demo/live lock — unchanged by every phase.
7. **Strangler, never big-bang.** Each phase lands in slices behind
   existing interfaces, old path kept until the new path's metric proves
   out on Boss's PC.

## 4. Phased roadmap

Phases are ordered by trust-per-effort. Each phase: scope, then the
**acceptance metric** that must be green before the phase is called done.
Phases overlap in calendar time (one slice per dev cycle alongside feature
work); a phase is never "done" by declaration, only by its metric.

### Phase 0 — Baseline lock (immediate, 1 cycle)
Freeze today's numbers into CI-visible baselines so every later claim is
comparable: `any`-count, `Any`/`type: ignore` count, coverage, bundle,
startup + tick-to-paint bench output, idle/working RAM, installer size.
- **Accept:** `scripts/quality-baseline.json` (or per-gate equivalents)
  committed with dated measured values; a CI job prints the delta table on
  every run; no metric can regress silently from this point.
- **Status 2026-12-25 (Q0 slice landed):** `scripts/quality_baseline.py`
  + committed `scripts/quality-baseline.json` freeze desktop `any` 547
  (`: any`/`as any` subset 447; per-file caps on the top-5), silent-catch 4,
  engine `Any` 1145, `type: ignore` 39, bundle budgets (entry 409600 /
  vendor 1638400 / total 7168000 bytes, from `perf-budget.mjs`), coverage
  floors (from `coverage-baseline.json`) and test-file floors (desktop 83 /
  engine 73 — the 73rd is this slice's own gate test; base tree had 72). Ratchet: counts/budgets only down, floors only up; `write`
  refuses a regression without `--reason`. Gate wired into the engine suite
  (`engine/tests/test_quality_baseline.py`, so CI runs it; delta table via
  `python scripts/quality_baseline.py check`). Not yet captured (needs
  Boss's PC / bench, not faked here): startup + tick-to-paint, idle/working
  RAM, installer size — still owed for full Phase 0 accept.

### Phase 1 — Type safety ratchet
- Desktop: `any`-count gate (starts at 483, only decreases; per-file caps
  for the top-5 files first: ChartPanel, drawings/register, chartBridge,
  AISettings, Settings). Enable `noUncheckedIndexedAccess` +
  `exactOptionalPropertyTypes` file-by-file via a second tsconfig until
  global. Add ESLint (typescript-eslint strict-type-checked on `src/lib`
  first) or Biome — one tool, chosen once, blocking on new violations.
- Engine: mypy from report-only to blocking on the risk path
  (`risk.py`, `models.py`, `brokers/base.py`), then widen module by module;
  `disallow_untyped_defs` per-module as each reaches zero; ruff ratchet
  F401/F841 next (25 hits measured 2026-12-22), then bugbear (B) on
  `tt_engine`. `Any`/`type: ignore` counts gated like `any`.
- Contract: runtime guards on every WS/IPC payload (already started with
  payload guards + ErrorBoundary); generated types regenerated in CI and
  diff-checked so a stale contract fails the build.
- **Accept:** `any` ≤ 100 and zero in `src/lib` + order/risk UI paths;
  mypy blocking-green on risk path + brokers + journal; ruff B-rules green
  on `tt_engine`; contract diff-check in CI. Stretch (Phase 1b): `any` ≤ 25
  with each survivor carrying a dated justification comment.

### Phase 2 — Observability (metrics, tracing, health)
- Engine: structured JSON logs (one schema: ts, level, component,
  correlation id, event, fields — secrets never logged), `/metrics`
  (Prometheus text or plain JSON; local-only, token-gated like other
  routes) covering: tick ingest rate/lag per source, WS fan-out lag,
  order round-trip, DB write latency, reconnects, watchdog firings,
  memory/CPU. Correlation id minted at signal/order entry and carried
  engine → WS → UI → ack.
- UI: performance marks for startup phases (shell paint, first candle,
  engine connected, interactive), tick-to-paint histogram (sampled, off
  the hot path), renderer crash/error reporting into the engine log
  (local only — no third-party telemetry leaves Boss's PC without his
  word). A local "Health" panel: engine uptime, feed lag, last watchdog
  event, error counts by class — Boss sees what we see.
- **Accept:** from the Health panel + logs alone, a stall/lag/crash can be
  diagnosed to component + cause without reproducing it; tick-to-paint
  p50/p95 visible live; every order path carries a correlation id in logs;
  zero secrets in a log-scan test.

### Phase 3 — Reliability: watchdog system + error taxonomy
- One taxonomy, documented and coded: `retryable` (backoff, bounded),
  `degraded` (honest STALE/partial UI, never fake-live), `fatal` (surface
  to Boss loudly, safe-state: no new orders), `bug` (log + count +
  ErrorBoundary, never silent). Map every existing catch/watchdog into it;
  silent-catch count to zero (ratchet already running).
- Supervisor hardening: engine start timeout + migration path that bit on
  2026-12-24 (3 restarts during DB migration) gets a pre-migration backup
  + progress signal so a slow start is never mistaken for a dead engine;
  renderer crash auto-reload with state restore + event logged; feed
  stall → STALE within a bounded time on every panel, not just heatmap.
- Fault-injection tests: engine kill mid-order-prep, WS drop/reconnect,
  DB locked, disk full (diskguard), clock skew, malformed payloads.
- **Accept:** fault-injection suite green in CI; silent-catch = 0;
  every watchdog firing is a metric + log event with taxonomy class;
  simulated engine kill during order prep ends in a known safe state with
  a Boss-visible message, proven by test.

### Phase 4 — Performance budgets in time and memory
- Budgets (measured on Boss's PC class hardware, then gated in CI with
  generous-but-real ceilings): cold start → interactive, warm start,
  first-candle paint, tick-to-paint p95 under a recorded tick replay,
  click-to-ack on order prep (paper), idle RAM, 8-hour soak RAM growth,
  CPU at 4 charts + heatmap. Candles-first progressive paint (Vela
  2026-12-22 lesson) verified in our shell.
- Hot-kernel rule: any kernel missing its budget after TS/Python
  optimisation is a Rust/WASM strangler candidate with the old code as
  oracle (§2) — decided by profile, never by fashion.
- **Accept:** budget table in `PERF-BUDGET.md` extended from bytes to
  ms/MB with CI gates; tick replay p95 within budget; 8h soak shows no
  unbounded growth (all buffers capped — orderflow caps already landed
  2026-12-24, engine-side included).

### Phase 5 — Testing depth
- Engine coverage re-baseline from a green full run (owed since
  2026-12-23), then ratchet; per-file floor for `risk.py` specifically.
- E2E money-path suite (paper/sim, fail-closed preflight as today):
  prep → risk reject/accept → ack → position → close → journal row,
  plus demo/live lock and close-app guard. Screenshot gate upgraded from
  warn to diff-with-threshold on the core screens; flaky-test quarantine
  policy (a flake is a bug with an owner and a date, not a shrug —
  `test_order_resolve` / replay-seek flakes get root-caused).
- Property/fuzz tests on parsers (Pine, payload guards, broker message
  parsing) and on risk maths invariants.
- **Accept:** green-CI coverage baseline committed and ratcheting; E2E
  money path green in CI; screenshot diff gate blocking on core screens;
  zero quarantined flakes older than 14 days.

### Phase 6 — Security & trusted packaging
- Code-signing certificate (Boss purchase decision — prepared item with
  cost/options when this phase starts; until then the unsigned state is
  stated plainly in every install report). Signed NSIS installer +
  signed auto-update channel (electron-updater) with rollback, or a
  deliberate manual-update decision recorded with reasons.
- Dependency audit from report-only to blocking on high/critical (with a
  dated-exception list), SBOM generated per release, secret-scan gate in
  CI, Electron security checklist re-verified per Electron major bump
  (contextIsolation/sandbox already correct; CSP + navigation guards
  pinned by tests).
- **Accept:** installer signed + SmartScreen-clean on a fresh Windows
  profile; update path proven end-to-end once (install old → update →
  data intact); audit gate blocking; SBOM attached to the release.

## 5. What we will NOT do

- No rewrite, no framework migration, no language swap without a profiled
  budget failure (§2/Phase 4 rule).
- No cloud dependency for core trading; no telemetry leaving the PC
  without Boss's explicit word.
- No gate loosened to make CI green; exceptions are dated, named, and
  carry a removal plan (existing `pyproject.toml` / `COVERAGE.md` rule,
  generalised to every gate in this doc).
- No quality phase weakens risk ceilings, demo/live lock, alerts-OFF, or
  AI propose-only. Quality work is software structure, never strategy.

## 6. How this runs inside the existing workflow

One roadmap slice per 2-hour dev cycle alongside feature work (the cycle
already mandates one polish/perf item — these slices are that item,
chosen from the phase order above), independent review per
`REVIEW-SYSTEM.md`, ledger entry per slice in `FEATURE-BACKLOG.md` with
the metric before/after. Boss sees the delta table, not adjectives:
"`any` 483 → 431, tick-to-paint p95 38 ms, silent-catch 22 → 0" is a
report; "quality improved" is not.
