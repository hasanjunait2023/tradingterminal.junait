# Screenshot gate pack — 20261223

- Commit: `df53b0c` · Chrome: `/home/hatch/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell` · Data: **mock engine** (deterministic, in-process; proves layout, never a trading figure)
- Verdict (script): **FAIL** — hard defects 32, warnings 5, page errors 1
- E2 requires a non-builder reviewer to open every PNG full-size (REVIEW-SYSTEM §2.3); this script alone is not the verdict.

| Screen | Size | KB | Colours | Hard | Warn |
|---|---|---|---|---|---|
| ticket-positions-1920x1080.png | 1920x1080 | 162 | 931 | 0 | 1 |
| accounts-menu-1920x1080.png | 1920x1080 | 242 | 1334 | 1 | 1 |
| screenshot-menu-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| positions-pending-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| positions-close-menu-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| positions-closed-1920x1080.png | 1920x1080 | 8 | 1 | 1 | 0 |
| calculator-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| oneclick-settings-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| oneclick-strip-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| click-place-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| bottom-minimized-1920x1080.png | 1920x1080 | 8 | 1 | 2 | 0 |
| ticket-1366-1366x768.png | 1366x768 | 5 | 1 | 3 | 0 |
| ticket-light-1366x768.png | 1366x768 | 140 | 794 | 1 | 3 |

## Findings

- FAIL · step · click target not found: Screenshot menu
- FAIL · step · click target not found: Pending tab
- FAIL · step · click target not found: Close menu
- FAIL · step · click target not found: Closed tab
- FAIL · step · click target not found: Open tab
- FAIL · step · click target not found: Calculator tab
- FAIL · step · click target not found: Order tab
- FAIL · step · click target not found: One-click settings
- FAIL · step · click target not found: Enable one-click (mock)
- WARN · ticket-positions-1920x1080.png · control clipped at right edge: "BUY2651.5511350739857" ends 2172px > viewport 1920px
- FAIL · accounts-menu-1920x1080.png · expected element missing: .acct-pop
- WARN · accounts-menu-1920x1080.png · control clipped at right edge: "BUY2649.45" ends 1978px > viewport 1920px
- FAIL · screenshot-menu-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · screenshot-menu-1920x1080.png · expected element missing: .tt-shot-menu
- FAIL · positions-pending-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · positions-pending-1920x1080.png · expected text not on screen: "GBPUSD"
- FAIL · positions-close-menu-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · positions-close-menu-1920x1080.png · expected element missing: .split .menu
- FAIL · positions-closed-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · calculator-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · calculator-1920x1080.png · expected element missing: .calc
- FAIL · oneclick-settings-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · oneclick-settings-1920x1080.png · expected element missing: .oc-settings
- FAIL · oneclick-strip-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · oneclick-strip-1920x1080.png · expected element missing: .oneclick
- FAIL · click-place-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · click-place-1920x1080.png · expected element missing: .click-place-pop
- FAIL · bottom-minimized-1920x1080.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · bottom-minimized-1920x1080.png · expected element missing: .bottom-slim
- FAIL · ticket-1366-1366x768.png · no chart-sized canvas rendered (blank chart?)
- FAIL · ticket-1366-1366x768.png · near-uniform screenshot (1 sampled colours) — blank surface?
- FAIL · ticket-1366-1366x768.png · expected element missing: .ticket
- FAIL · ticket-light-1366x768.png · horizontal overflow: scrollWidth 1418 > viewport 1366
- WARN · ticket-light-1366x768.png · control clipped at right edge: "Menu" ends 1374px > viewport 1366px
- WARN · ticket-light-1366x768.png · control clipped at right edge: "Kill" ends 1418px > viewport 1366px
- WARN · ticket-light-1366x768.png · control clipped at right edge: "BUY2651.56" ends 1424px > viewport 1366px

## Page errors

- TypeError: Failed to fetch dynamically imported module: http://127.0.0.1:5211/src/panels/StrategyTester.tsx

## Console errors (deduped, first 20)

- none

Mock routes hit: /bars, /copier, /disk, /health, /instrument/mock-paper/EURUSD, /instrument/mock-paper/XAUUSD, /journal/playbooks, /journal/tilt, /manage, /mcp-guard, /orders/preview, /orders/unknown, /plan, /reliability/startup_report, /screener, /signals/latest, /signals/status, /symbols/mock-paper
