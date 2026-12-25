# tests-ui: headless browser tests (Playwright)

24 standalone scripts that drive the real UI in Chromium against a real engine
on the Paper (simulator) account. They all assume:

- Vite serving the UI on **http://localhost:5173** (the legacy scripts
  hard-code it; the engine's CORS allow-list expects that origin),
- an engine on some port with token **`dev`**, passed as `?port=<port>&token=dev`,
- `playwright` importable from this folder. It is a `desktop/` devDependency;
  the E2E harness links `tests-ui/node_modules -> ../desktop/node_modules`
  (git-ignored) so the import resolves. Historically these were run from a
  scratch folder (`/tmp/pw`) with its own Playwright install — that is no
  longer needed.

## Running them (the wired path)

From `desktop/` (once: `npm ci`, then `npm run test:e2e:install` for Chromium):

```powershell
npm run test:e2e          # smoke + curated legacy, stack auto-started
npm run test:e2e:smoke    # native smoke spec only (desktop/e2e/smoke.spec.ts)
npm run test:e2e:legacy   # curated legacy scripts only (desktop/e2e/legacy.spec.ts)
```

`desktop/playwright.config.ts` starts the stack via
`desktop/scripts/e2e-stack.mjs`: engine on :8765 (token `dev`, fresh
`.e2e-data/` folder, Paper simulator only — no real settings, keys or MT5)
plus Vite on :5173. Locally an already-running stack on :5173 is reused.
Tests run serially (one shared paper engine), with traces/screenshots on
failure in `desktop/test-results/` and an HTML report in
`desktop/playwright-report/`.

Environment knobs:

| Variable | Meaning |
|---|---|
| `TT_E2E_SERVER=preview` | Serve the production build (`vite preview`, needs `desktop/dist`) instead of the dev server. Smoke project only: legacy scripts use the dev-only `window.__ttWorkspace` hook, and `ui_manage`/`ui_reference` import `/src/...` modules. |
| `TT_E2E_SCRIPTS=ui_tester,ui_research` | Legacy project runs these scripts instead of the curated set (do their setup first, see catalogue). |
| `TT_E2E_DATA_DIR`, `TT_E2E_KEEP_DATA=1` | Engine data folder / do not wipe it before the run. |
| `TT_E2E_PYTHON` | Python for the engine (default: `engine/.venv`, else `python3`/`python`). |
| `CHROME_PATH` | Use a local Chrome instead of Playwright's Chromium (legacy scripts; on the PC this is how they were run before). |

CI (`.github/workflows/ci.yml`, job `e2e`) runs on Ubuntu: smoke against
`vite preview`, then the curated legacy set against the dev server, 2 retries,
report/traces/screenshots/engine log uploaded as artifacts.

## Catalogue

**Curated — run in CI** (need only the default Paper engine, exit non-zero on
failure):

| Script | Covers |
|---|---|
| `ui_smoke.mjs` | Load, chart, ticket preview sizing, paper order + toast, positions, pan FPS |
| `ui_indicators.mjs` | Every `tt.*` native indicator mounts and computes without errors |
| `ui_drawings.mjs` | Every `tt.*` drawing tool paints without errors |
| `ui_orderflow.mjs` | Order-flow workspace on the simulator source (heatmap, footprint) |
| `ui_seconds.mjs` | Seconds/tick charts on the simulator |
| `ui_mobile.mjs` | Phone viewport layout + Order tab |

**Default-engine, not yet in CI** (same setup as curated; promote after a
green run via `TT_E2E_SCRIPTS` — several are long or stateful, e.g. journal
imports and backtests):

`ui_ai_instructions_race`, `ui_hotkeys` (optional `DB=` for sqlite checks),
`ui_journal`, `ui_journal2`, `ui_manage`, `ui_orderflow2`, `ui_reference`,
`ui_research`, `ui_research2`, `ui_tester`.

**Special setup — not in CI** (setup is in each file's header comment):

| Script | Needs |
|---|---|
| `ui_ai.mjs`, `ui_ai2.mjs` | Engine `settings.json` with two mock AI providers; script starts its own mock model (`MOCK_PORT`) |
| `ui_ai_settings.mjs` | Engine on `ENGINE_PORT` (AI settings state) |
| `ui_ai_presets.mjs` | Fake `claude`/`agy` on the engine's PATH, test keyring backend, own mock |
| `ui_trade_side.mjs` | Engine data folder seeded with `fixtures/trade_side_settings.json` (two simulator accounts) |
| `ui_remote.mjs` | Remote gateway running (`REMOTE_URL`, TOTP login) |
| `bench_chart.mjs` | A real GPU on the PC — headless software-render numbers mean little; not a pass/fail gate |
| `bench_startup_tick.mjs` | Same GPU setup as `bench_chart.mjs`; startup first-paint + synthetic tick-to-paint; fail-closed paper preflight; not a pass/fail gate |
| `bench_soak.mjs` | Same GPU setup, headed + window visible; long-run soak (default 8h, `--duration`/`--sample-every`/`--tick-ms`/`--bars`), synthetic ticks, periodic heap/FPS/tick-to-paint + leak-slope summary, checkpointed JSON, graceful Ctrl+C; fail-closed paper preflight; not a pass/fail gate |
| `ui_dbg.mjs` | Debug dump only (console logs + HTML), no assertions, hard-coded port |

`mock_llm.py` is a scripted OpenAI-compatible model used by older AI runs;
the current `ui_ai*` scripts start their own mocks in-process.

## Notes for new scripts

- Exit non-zero on failure (`process.exit(errors.length ? 1 : 0)` at the end);
  printing `ERRORS` and exiting 0 makes CI green on a broken UI. Ten scripts
  were fixed for exactly this when the CI job was wired.
- Screenshots default to `/tmp/...` paths in most scripts — fine on Linux/CI;
  on Windows set `CHROME_PATH` and expect screenshot paths to need adjusting.
- Paper/simulator only. Never point these at a live or prop account
  (root `AGENTS.md` hard rules).

## Screenshot gate helper (shared, use this for rendered evidence)

`screenshot_helper.mjs` is the shared session behind `screenshot_gate.mjs`:
headless Chrome + Vite + a deterministic in-process **mock engine** (Paper
account, seeded bars/ticks; no secrets, no order can be placed). Any stream
can capture any surface with it — do not write a new CDP/mock harness.

```js
import { startGate } from './screenshot_helper.mjs';

const gate = await startGate({ out: 'docs/evidence/my-pack' }); // PNGs + report land here
await gate.goto('dark');                    // theme 'dark'|'light', workspace id optional
await gate.openPanel('journal', 'Journal'); // any dock panel id (chart, ticket, positions,
                                            // journal, watchlist, calendar, news, backtest,
                                            // alerts, screener, strength, orderflow, venues,
                                            // derivs, technicals, calculator, prop, copier, data)
await gate.shoot('journal-dark', { w: 1366, h: 768,
  expect: { text: ['Journal'], selector: ['.jr-trades'], canvas: false } });
await gate.inventory('journal');            // click-test safe controls (see below)
const report = await gate.finish();         // writes report.json + REPORT.md, cleans up
process.exit(report.hardTotal ? 1 : 0);
```

API (all async unless noted):

| Call | What it does |
|---|---|
| `startGate({ out, vitePort, enginePort, title })` | Start mock engine + Vite + Chrome. Ports default 5199/18765 (`TT_SHOT_PORT`/`TT_SHOT_ENGINE_PORT`); set distinct ports when running gates in parallel. `CHROME_PATH` overrides Chrome discovery; no Chrome = throw, never a silent skip. |
| `gate.goto(theme, workspace)` | Fresh load, onboarding/startup seeded away, waits for top bar + mock account. `TT_SHOT_TIMEOUT_MS` raises the wait on a loaded machine. |
| `gate.openPanel(id, title)` | Open/activate any dock panel via the app's own `tt:open-panel` route. |
| `gate.click(expr, label, waitExpr?)` | Click the element a JS expression returns; missing target = step error. |
| `gate.press(key, {ctrl, alt, shift, meta})` | Real key events (global shortcuts). |
| `gate.tap(x, y)` | Touch tap at CSS-pixel coordinates (phone surfaces). |
| `gate.shoot(name, {w, h, expect})` | Capture + probe. `expect`: `canvas`, `text[]`, `selector[]`, `mobile:true` (phone layout must be engaged: tab bar visible, dock gone, `.narrow`, viewport meta, touch on, PNG at deviceScaleFactor 2), `boundary:'Journal'` (error-boundary card naming it). |
| `gate.inventory(surface, {maxClicks})` | Enumerate every visible interactive element; click-test the safe ones; a click that page-errors, blanks the body or trips a boundary is a hard finding. |
| `gate.shortcut(name, keys, outcome)` | Record a shortcut test in the report. |
| `gate.mockOverride(path, bodyOrFn)` / `gate.clearMockOverrides()` | Replace a mock route — e.g. a malformed payload (`{}` with fields missing) to prove honest in-panel states. |
| `gate.sendWs(frame)` | Push a WS frame (object, or a malformed string) to the app. |
| `gate.blockRequests(pattern)` / `gate.unblockRequests()` | Fail matching requests (lazy-chunk failure → error-boundary proof). |
| `gate.evalJs(expr)` / `gate.waitFor(expr, label)` | Escape hatches; prefer the calls above. |
| `gate.finish({strict, notes})` | Write `report.json` + `REPORT.md`, kill children, return the report. |

**Hard defects** (counted in `hardTotal`): page error, step error, blank/
near-uniform surface, horizontal overflow, dialog off-screen,
engine-unreachable copy, expected text/selector/boundary missing, mobile
layout not engaged, inventory click failure. **Warnings** (reviewer eyes,
fail only with `--strict`/`{strict:true}`): contrast below the design
checklist — **4.5:1** normal text, **3:1** WCAG large text (≥24px, or
≥18.66px bold); disabled/faded controls exempt — top-bar overlap, controls
clipped at the right edge.

**Click-inventory safety:** `classifyInteractive` (pure, tested by
`node --test tests-ui/screenshot_helper.test.mjs`) never clicks trading or
state-changing controls (Buy/Sell/Kill/Close all/save/delete/restore/
confirm/record/…), form controls, external links, panel-close buttons or
top-bar workspace switches. Those are inventoried and reported as skipped
**with reasons** in `report.json` — untested is stated, never silent.

`screenshot_gate.mjs` is the exhaustive pack built on the helper: every
workspace, dock panel, menu/dialog, global shortcut, phone surface,
malformed-payload and error-boundary recovery, with inventory on each
surface. `--quick` is the original 8-surface pack. E2 still requires a
non-builder reviewer to open every PNG full-size (REVIEW-SYSTEM §2.3).
