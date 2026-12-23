# Screenshot gate pack — 20261223

- Commit: `51e8778` · Chrome: `/home/hatch/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell` · Data: **mock engine** (deterministic, in-process; proves layout, never a trading figure)
- Verdict (script): **PASS WITH FINDINGS (warnings need reviewer eyes)** — hard defects 0, warnings 6, page errors 0
- E2 requires a non-builder reviewer to open every PNG full-size (REVIEW-SYSTEM §2.3); this script alone is not the verdict.

| Screen | Size | KB | Colours | Hard | Warn |
|---|---|---|---|---|---|
| workspace-dark-1920x1080.png | 1920x1080 | 169 | 937 | 0 | 1 |
| workspace-dark-1366x768.png | 1366x768 | 159 | 946 | 0 | 4 |
| watchlist-dark-1366x768.png | 1366x768 | 148 | 886 | 0 | 0 |
| ai-panel-dark-1366x768.png | 1366x768 | 188 | 1100 | 0 | 0 |
| warnings-dark-1366x768.png | 1366x768 | 159 | 965 | 0 | 0 |
| settings-dark-1366x768.png | 1366x768 | 144 | 823 | 0 | 0 |
| workspace-light-1366x768.png | 1366x768 | 167 | 922 | 0 | 1 |
| mobile-chart-dark-390x844.png | 390x844 | 16 | 83 | 0 | 0 |

## Findings

- WARN · workspace-dark-1920x1080.png · control clipped at right edge: "BUY2650.30" ends 1978px > viewport 1920px
- WARN · workspace-dark-1366x768.png · control clipped at right edge: "Hotkeys" ends 1401px > viewport 1366px
- WARN · workspace-dark-1366x768.png · control clipped at right edge: "BUY2649.59" ends 1506px > viewport 1366px
- WARN · workspace-dark-1366x768.png · control clipped at right edge: "Stop loss up" ends 1380px > viewport 1366px
- WARN · workspace-dark-1366x768.png · control clipped at right edge: "Take profit up" ends 1380px > viewport 1366px
- WARN · workspace-light-1366x768.png · control clipped at right edge: "BUY2649.59" ends 1424px > viewport 1366px

## Page errors

- none

## Console errors (deduped, first 20)

- none

Mock routes hit: /ai/instructions, /alerts, /alerts/log, /backups, /bars, /copier, /copier/links, /copier/log, /disk, /health, /instrument/mock-paper/XAUUSD, /journal/playbooks, /journal/sources, /journal/tilt, /journal/trades, /manage, /mcp-guard, /orders/preview, /orders/unknown, /prop/mock-paper/tracker, /reliability/startup_report, /remote/status, /screener, /secrets/telegram:bot, /settings, /settings/notify, /signals/latest, /signals/status, /symbols/mock-paper

## Builder notes (visual read, not the E2 verdict)

- P2 · Order ticket in the default 280px right rail: content is wider than the rail, so the
  BUY quote button is clipped at the right edge even at 1920x1080 (ends 1978px), and at
  1366x768 Hotkeys / SL-TP steppers clip too (script warnings above). The ticket scrolls
  horizontally (`overflow:auto`), so nothing is unreachable, but Buy/Sell must be findable
  in <1s (REVIEW-SYSTEM §3) — proposed fix: `min-width:0` on ticket flex children / smaller
  quote-button min-width, or a wider default rail. Owner: ticket/UI stream.
- P3 · Top bar at 1366x768 wraps "Broker send - / - ms" and Equity onto 3 lines.
- P3 · Settings modal: "Save account" button sits below the modal fold (scrollable).
- P2 (robustness, found while building the mock) · A malformed engine payload blanks the
  whole app (no error boundary): UnknownOrders (`r.orders`), TiltMeter (`drivers`),
  Copier (`config.followers`), PropTracker (`checks`), AIChat (`ai.providers`),
  BackupSettings (`backups`) all throw on a missing field. Real engine shapes are correct;
  proposed fix: `Array.isArray(...) ? ... : []` guards + a panel error boundary.
- Watchlist price column is clipped in the 280px rail (symbols visible, prices off-edge).
