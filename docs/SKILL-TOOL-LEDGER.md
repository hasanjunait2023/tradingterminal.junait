# Skill / Tool Usage Ledger

Boss order 2026-12-23 (P1-3): every stream records which skills, tools,
connectors and specialist agents it actually used, so "all skills/tools
used" is evidence, not a claim. A stream may not merge without a ledger
entry (see docs/REVIEW-SYSTEM.md). "not recorded" is honest backfill —
never invent usage after the fact.

## Template (copy per stream)

```
### YYYY-MM-DD tt/<stream> (<merge sha>)
- Skills loaded: <skill names, or none>
- Tools/connectors: <e.g. code-intel Serena/ast-grep/Context7, chrome-devtools, fleet, obscura, REA, or none>
- Specialist agents: <builder/reviewer roles>
- Evidence: <tests, screenshots, reports>
```

## Backfill Dec 22-23, 2026 (partial, from git log + FEATURE-BACKLOG.md; qa-fix/ticket-lock/chart-fix omitted)

| Date | Stream | Skills | Tools/connectors | Agents | Evidence |
|---|---|---|---|---|---|
| 12-22 | chart-hang | not recorded | not recorded | builder+reviewer | priority lanes, load test |
| 12-22 | warnings-centre | not recorded | not recorded | builder+reviewer | 269 desktop tests |
| 12-22 | space-layout | not recorded | not recorded | builder+reviewer | accounts menu |
| 12-22 | screenshot-menu | not recorded | not recorded | builder+reviewer | 270 desktop tests |
| 12-22 | drawing-tools | not recorded | web research (TradingView, clean-room) | builder+reviewer | 98 tools catalogue |
| 12-22 | ai-quant-ui | not recorded | not recorded | builder+reviewer | 273 desktop tests |
| 12-22 | mcp-integration | not recorded | LuxAlgo MCP public docs (clean-room) | builder+reviewer | engine mcp tests 6/6 |
| 12-22 | pravex-indicators | not recorded | local Pravex sources | builder+reviewer | 293 desktop tests |
| 12-22 | atas-footprint | not recorded | ATAS role-model research | builder+reviewer | orderflow tests |
| 12-22 | bookmap-heatmap | not recorded | Bookmap role-model research | builder+reviewer | raster perf numbers |
| 12-22 | smart-tape | not recorded | ATAS role-model research | builder+reviewer | tape tests |
| 12-22 | watchlist-onboarding | not recorded | not recorded | builder+reviewer | tour + double-click tab |
| 12-22 | chunk-split | not recorded | vite build analysis | builder+reviewer | entry 5.27MB->363kB |
| 12-22 | uiux-system | design-system practice | not recorded | builder+reviewer | tokens + guard test, 328 tests |
| 12-23 | review-system | code-review practice | static audit | builder+reviewer | REVIEW-SYSTEM.md E0-E5 |
| 12-23 | engine-split | not recorded | AST comparison | builder+reviewer | AST-identical proof |
| 12-23 | sqlite-perf | not recorded | sqlite profiling | builder+reviewer | ~41x batched sync |
| 12-23 | parity-linreg | not recorded | not recorded | builder+reviewer | PARITY 388/404 |
| 12-23 | coverage-a4 | not recorded | pytest-cov, c8/coverage | builder+reviewer | engine 86.07%, desktop 94.76% |
| 12-23 | parity-news | not recorded | RSS feeds | builder+reviewer | dedupe 11.9s->0.20s repair |
| 12-23 | orderflow-templates | not recorded | ATAS/Bookmap role models | builder+reviewer | smoothing lag cap |
| 12-23 | uiux-follow | design-system practice | static audit | builder+reviewer | silent-catch 50->22 |

## 2026-12-23 P1 streams

### 2026-12-23 tt/e2e-ci
- Skills loaded: none recorded
- Tools/connectors: Playwright (@playwright/test 1.66.1), Chromium headless
- Specialist agents: builder (interrupted), coordinator finished + verified
- Evidence: smoke spec pass locally (chart paints, live paper quote), CI e2e job

### 2026-12-23 tt/skill-ledger
- Skills loaded: none
- Tools/connectors: git log, FEATURE-BACKLOG.md
- Specialist agents: coordinator
- Evidence: this file + REVIEW-SYSTEM enforcement note

### 2026-12-23 tt/screenshot-gate
- Skills loaded: none recorded
- Tools/connectors: headless Chromium screenshot script
- Specialist agents: builder+reviewer
- Evidence: docs/evidence/screenshots-20261223/ (8 PNG + REPORT.md, hard=0 warn=6); review PASS WITH FINDINGS, phone shot unproven

### 2026-12-23 tt/audit-chart
- Skills loaded: design-system practice (docs/DESIGN-SYSTEM.md)
- Tools/connectors: headless Chromium via CDP (tests-ui/audit_chart_shots.mjs, extends screenshot_gate pattern), in-process mock engine (paper only), grep inventory
- Specialist agents: chart-area audit builder (subagent)
- Evidence: docs/evidence/audit-20261223/chart/ (28 PNG + REPORT.md + SHOTS.md + report.json, hard=0 warn=0, 24/24 checks); exhaustive inventory 61 buttons/26 inputs/13 selects/135 handlers + 98 drawing tools/51 indicators/9 chart types/21 layouts click-tested headless; desktop tests 364/364, typecheck clean

### 2026-12-23 tt/audit-trade
- Skills loaded: none
- Tools/connectors: headless Chromium + Vite (one each, sequential), in-process mock engine harness tests-ui/audit_trade.mjs
- Specialist agents: builder (audit stream)
- Evidence: docs/evidence/audit-20261223/trade/ (119/119 interactions, 14 PNG hard=0 warn=0), desktop/test/auditTrade.test.ts

### 2026-12-23 tt/audit-ai
- Skills loaded: none recorded
- Tools/connectors: headless Chromium (Playwright cache) + one Vite server, sequential/load-controlled; in-process mock engine
- Specialist agents: builder (fixes) + coordinator finished exhaustive click/screenshot pass
- Evidence: docs/evidence/audit-20261223/ai/ (REPORT.md, report.json, report-ai-settings.json, 45 PNG);
  full run 38 screens/254 elements/164 click-tested, targeted AI-settings PASS hard=0; desktop tests 365/365, typecheck clean

### 2026-12-23 tt/audit-panels
- Skills loaded: none
- Tools/connectors: headless Chromium + mock engine (tests-ui/audit_panels.mjs, screenshot-gate pattern), git worktree
- Specialist agents: builder (this stream); reviewer pending
- Evidence: docs/evidence/audit-20261223/panels/ (REPORT.md + report.json + 20 PNG); baseline 17 screens reviewed; post-fix 20 screens hard=0 warn=0, inventory 19 surfaces/332 elements, interactions 130/130; desktop tests 364/364, typecheck + build clean; reviewer pending

## 2026-12-24 cycle (Boss go-ahead 1:12 PM BD, pc-fixes 9684b99 -> 8335b18)

### 2026-12-24 tt/engine-orderflow-caps (d10eaa2, merge 7273034)
- Skills loaded: none recorded
- Tools/connectors: git, engine pytest (.venv)
- Specialist agents: builder (prior cycle) + independent spot reviewer/merger (this cycle)
- Evidence: profile/bar/book/heat/queue/recorder/replay caps, within-cap identical, drops counted+labelled; engine targeted orderflow suite 53/53

### 2026-12-24 tt/parity-partials2 (2b65f42, merge 3baa80c)
- Skills loaded: none recorded
- Tools/connectors: git, parity_counts --check
- Specialist agents: builder (prior cycle) + independent spot reviewer/merger
- Evidence: CVI + Pine Tiles tile.* syntax + built-in strategies; PARITY 392/406 present, 8 partial, --check OK

### 2026-12-24 tt/vela-drawing-guard2 (b0c11d5, merge ea96d1b)
- Skills loaded: none recorded
- Tools/connectors: git (union conflict resolution in desktop/test/pineTiles.test.ts — both suites kept)
- Specialist agents: builder (prior cycle) + independent spot reviewer/merger
- Evidence: multi-window drawing persist guard + options/tiles review lows; desktop 486/486

### 2026-12-24 tt/polish-perf2 (c39de56, merge 8335b18)
- Skills loaded: none recorded
- Tools/connectors: git, vite build, perf:budget
- Specialist agents: builder (prior cycle) + independent spot reviewer/merger
- Evidence: heatmap overload recovery (bounded max-merged raster 400k cells, gap runs, thinned depth); perf:budget within (378.5/400, 1450.6/1600, 6422.8/7000 KiB); typecheck+build clean (index 387.55 kB)

## 2026-12-24 2:13 PM BD cycle (standing permission, pc-fixes a13ea17 -> 706584d)
### tt/atas-close-guard (c4ae438) / tt/tv-cursors (3fff3c1) / tt/perf-candles (1a5ee1e) / tt/parity-audit2 (35ee736)
- Skills loaded: none recorded; clean-room from ATAS Beta + TradingView Advanced Charts 34.0 candidate notes
- Tools/connectors: git worktrees, node test runner, vite build, perf:budget, scripts/parity_counts.py
- Specialist agents: 4 builders + 1 independent reviewer (all PASS WITH FINDINGS / PASS), coordinator merge+proof
- Evidence: desktop 500/500 pass, typecheck via build clean (index 369.31 kB, was 387.55), perf:budget within (360.7/400, 1450.6/1600, 6425.0/7000 KiB), PARITY --check OK 407 items 393 present 7 partial 1 to-build; engine diff zero this cycle. Review repairs 858e242 + robustness test path 706584d.

## 2026-12-24 2:23-3:05 PM BD Boss orders (tt/signals-premium-icons, rebased onto pc-fixes 653a6a6)
### signals premium/icons + chart tools + panel restore + ATAS orderflow + blank-chart guard
- Skills loaded: none recorded; clean-room ATAS layout research via web search (cluster chart, session/previous profile POC/VAH/VAL, CVD pane, Smart DOM) — no ATAS assets/code copied
- Tools/connectors: git worktree, node test runner, tsc, vite build, Obscura headless CDP screenshot gate (one browser at a time; WS-shim evidence mode because Obscura drops server WS frames)
- Specialist agents: 1 builder (this stream); independent review pending
- Evidence: docs/evidence/signals-premium-20261224/ (top-bar GO/WAIT chips 34px, narrow mode, right icon rail; popover/orderflow canvas capture limited by Obscura layout rendering — DOM probes recorded in report.json); desktop tests + typecheck + build in stream report

## 2026-12-24 4:13 PM BD cycle (standing permission, pc-fixes c208be1 -> fd1b0a3; 3c08494 stale-guard landed mid-cycle, zero overlap)
### tt/onchain-stats (8f4cbaa) / tt/tv-indicators2 (28b1d7d) / tt/heatmap-overload (5d91538) / tt/perf-polish3 (9a879e2)
- Skills loaded: none recorded; clean-room from backlog queue (PARITY on-chain to-build, TV Advanced Charts 34.0 indicators, Bookmap 8.0 build-14 overload fix, PARITY bench partial)
- Tools/connectors: git worktrees, node test runner, engine venv pytest, vite build, perf:budget, scripts/parity_counts.py; mempool.space public API (engine-side fetch, CSP untouched)
- Specialist agents: 4 builders + 1 independent reviewer (A/D PASS WITH FINDINGS, B/C PASS, no P1), coordinator merge+proof
- Evidence: desktop 551/551 pass, build clean (index 398.62 kB), perf:budget within (389.3/400, 1450.6/1600, 6467.7/7000 KiB), PARITY --check OK 407 items 393 present 8 partial 0 to-build, engine targeted 19/19 (onchain+orderflow). Review repairs fd1b0a3 (PARITY prose line, bench kind check, NaN heat guard). E2/Boss-screen pending PC install.

## 2026-12-25 12:13 AM BD cycle (standing permission, pc-fixes aa07b5c -> b13d700)
### tt/perf-polish4 (553bcac) / tt/review-p3s (394cae3) queued-retry + proof repairs
- Skills loaded: none; clean-room research via web search (ATAS changelog divergence/volume-profile-heatmap/crypto depth preload; Bookmap v8 hover/dimming-sync already queued, CME-data-bound proxy only)
- Tools/connectors: git worktrees/merge, node test runner, tsc, vite build, perf:budget, heavy-guard.sh --defer (load1 22-25 post-reboot, proof queued until headroom)
- Specialist agents: 2 independent reviewers (both PASS WITH FINDINGS, zero overlap), coordinator merge+repair+proof
- Evidence: desktop 592/592 pass, typecheck clean, build clean (index 407.14 kB), perf:budget within (entry 397.6/400 after OnboardingTour split, vendor 1450.6/1600, total 6532.9/7000 KiB); engine diff zero. Repairs b13d700 (Manage fallback dialog contract). E2/Boss-screen pending PC install.

## 2026-12-25 4:13 AM BD cycle (standing permission, pc-fixes 257cc65 -> a94fde5)
### tt/q0-baseline (bea4419+b3b500d) / tt/bookmap-hover (e66db49+7729647) / tt/atas-divergence (f8272c0) / tt/review-follow2 (ca4cbb9+d10d820) — cancelled 2:13 AM streams retried FIRST (queue-not-skip)
- Skills loaded: none; clean-room research via web search (no new TradingView/Bookmap/ATAS release beyond 23 Dec; Bookmap 8.1 two-click drawings + order-size shortcuts queued as candidates)
- Tools/connectors: git worktrees/merge, node test runner, tsc, vite build, perf:budget, scripts/parity_counts.py, scripts/quality_baseline.py, engine venv pytest, heavy-guard.sh --defer (load1 ~22-38)
- Specialist agents: 4 builders finishing cancelled partial work + 2 independent reviewers (all PASS WITH FINDINGS; P2s repaired on-branch: legend p97/saturates label, Manage boundary message), coordinator merge+proof
- Evidence: desktop 609/609 pass, typecheck clean, build clean, perf:budget within after CommandBar lazy-split repair a94fde5 (entry 401.9->399.0/400, vendor 1450.6/1600, total 6539.8/7000 KiB; budget NOT raised), PARITY --check OK 407 items 393 present 8 partial, quality_baseline check exit 0 (any 547, silent-catch 4, engine Any 1145/type:ignore 39), engine gate test 3/3. E2/Boss-screen pending PC install.

### tt/q1-types (47bdcc5) / tt/bookmap81 (8247e25) / tt/atas-vpheat (3e71878) / tt/parity-p3 (fe2ca92) — dev cycle 2026-12-25 10:13 AM BD, cancelled 8:13 AM streams retried FIRST (queue-not-skip)
- Skills loaded: none; clean-room research via web search (no new role-model release beyond TradingView Advanced Charts 34.0.1 23 Dec + Bookmap 8.1 alpha build 2 14 Dec; new candidates: ATAS heatmap/footprint/DOM price-scale sync, Bookmap language-restart confirmation)
- Tools/connectors: git worktrees/merge, node test runner, tsc, vite build, perf:budget, scripts/parity_counts.py, scripts/quality_baseline.py, engine venv pytest
- Specialist agents: 4 builders (targeted tests, load1 ~7-10) + 2 independent reviewers (all PASS WITH FINDINGS, no P1; cross-branch fmtExactQty import trap caught by reviewer), coordinator merge+repairs+sequential proof
- Evidence: desktop 636/636 pass, typecheck clean, vite build clean, perf:budget within after ShortcutsSheet lazy-split repair 6ca3ef5 (entry 400.7->398.3/400, vendor 1450.6/1600, total 6547.3/7000 KiB; budget NOT raised), PARITY --check OK 407 items 393 present 8 partial (all 8 Boss/paid/licence-pending, none closable by code), quality baseline any 547->518 ratcheted down (49c0bfd), engine gate test 3/3. E2/Boss-screen pending PC install.

### tt/q1-types2 (b96566c) / tt/atas-scale-sync (3fef522+87796e6) / tt/heat-preload (9abffc9+4b14268) / tt/bookmap81-minors (3655904) — dev cycle 2026-12-25 12:13 PM BD, queue top items
- Skills loaded: none; research from backlog queue (no new role-model release checked this cycle beyond 10:13 AM notes)
- Tools/connectors: git worktrees/merge, node test runner, tsc, vite build, perf:budget, scripts/parity_counts.py, scripts/quality_baseline.py, engine venv pytest
- Specialist agents: 4 builders (targeted tests, load1 ~9-14) + 1 independent reviewer (q1 PASS, others PASS WITH FINDINGS; P2s repaired on-branch: symbol-switch double-sync guard, heatprime SQL-bounded fetch) + 2 repair agents, coordinator merge+repairs+sequential proof
- Evidence: desktop 652/652 pass, typecheck clean after MultiVenue scale-name repair, vite build clean, perf:budget within after hotkey-notice lazy-split repair 167868b (entry 400.0/400 KiB exactly, vendor 1450.6/1600, total 6552.7/7000; budget NOT raised), PARITY --check OK 408 items 394 present 8 partial, quality any 518->469, engine targeted pytest 35/35 (heatprime+orderflow+caps). Language-restart item honestly skipped (no language setting exists). E2/Boss-screen pending PC install.

### tt/q1-types3 (5792293) / tt/heat-preload-fx (53884c3) / tt/preload-badge (6555dce) / tt/chunk-split2 (3dccea5) — dev cycle 2026-12-25 2:13 PM BD, queue top items
- Skills loaded: none; research from backlog queue (no new role-model release beyond 10:13 AM notes)
- Tools/connectors: git worktrees/merge, node test runner, tsc, vite build, perf:budget, scripts/parity_counts.py, scripts/quality_baseline.py, engine venv pytest, heavy-guard --defer sequential proof
- Specialist agents: 4 builders (targeted tests, load1 ~7-19) + 1 independent reviewer (B/C PASS, A/D PASS WITH FINDINGS, no P1), coordinator semantic B+C conflict resolution (proxy wording + ageing badge count both kept, +1 pinning test) + sequential proof
- Evidence: desktop 657/657 pass, vite build clean (tsc via build), perf:budget within (entry 400.0->392.1/400 KiB headroom restored, vendor 1450.6/1600, total 6556.5/7000; budget NOT raised), PARITY --check OK 408/394/8, quality desktop any 469->432 (drawings/register 37->0), engine targeted pytest 29/29 (heatprime+orderflow). Quality check FAILS on engine_any 1148>1145 — verified pre-existing at base 5a256c5, baseline NOT raised, queued fix. E2/Boss-screen pending PC install.
