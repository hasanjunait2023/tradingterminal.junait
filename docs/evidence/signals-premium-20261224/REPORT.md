# Signals premium icons — 20261224

- Commit: `a13ea17` · Chrome: `/tmp/chrome-obscura.sh` · Data: **mock engine** (deterministic, in-process; proves layout, never a trading figure)
- Verdict (script): **FAIL** — hard defects 6, warnings 53, page errors 0
- Click inventory: 0 interactive elements seen, 0 click-tested, 0 skipped with reasons (report.json), 0 failure(s)
- E2 requires a non-builder reviewer to open every PNG full-size (REVIEW-SYSTEM §2.3); this script alone is not the verdict.

| Screen | Size | KB | Colours | Hard | Warn |
|---|---|---|---|---|---|
| topbar-signals-strip-1600x900.png | 1600x900 | 42 | 203 | 0 | 4 |
| signals-popover-premium-1600x900.png | 1600x900 | 43 | 211 | 2 | 7 |
| topbar-signals-narrow-1100x768.png | 1100x768 | 36 | 186 | 2 | 12 |
| chart-tools-topbar-1600x900.png | 1600x900 | 42 | 203 | 1 | 4 |
| restore-add-panel-menu-1600x900.png | 1600x900 | 42 | 204 | 0 | 8 |
| right-panel-icon-rail-1600x900.png | 1600x900 | 43 | 209 | 0 | 9 |
| orderflow-atas-layout-1600x900.png | 1600x900 | 42 | 203 | 1 | 3 |
| chart-bars-stall-chip-1600x900.png | 1600x900 | 42 | 203 | 0 | 3 |
| chart-bars-lastgood-paint-1600x900.png | 1600x900 | 42 | 203 | 0 | 3 |

## Click inventory by surface

| Surface | Interactive | Click-tested | Skipped | Failures |
|---|---|---|---|---|

## Shortcuts tested

- none

## Findings

- WARN · topbar-signals-strip-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · topbar-signals-strip-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · topbar-signals-strip-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · topbar-signals-strip-1600x900.png · contrast 1.3:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(21,22,25), .pair-disc tone-gold)
- FAIL · signals-popover-premium-1600x900.png · dialog off-screen: Seating Time signals [546,911,1030,1631]
- FAIL · signals-popover-premium-1600x900.png · engine-unreachable copy on screen (mock engine not reached)
- WARN · signals-popover-premium-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · signals-popover-premium-1600x900.png · contrast 4.48:1 < 4.5:1 on "BUY" (10px/700, rgb(22, 165, 140) on rgb(27,48,48), .sig-side buy)
- WARN · signals-popover-premium-1600x900.png · contrast 4.39:1 < 4.5:1 on "SELL" (10px/700, rgb(244, 91, 104) on rgb(58,38,43), .sig-side sell)
- WARN · signals-popover-premium-1600x900.png · contrast 1.21:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(28,29,33), .pair-disc tone-gold)
- WARN · signals-popover-premium-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · signals-popover-premium-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · signals-popover-premium-1600x900.png · contrast 1.3:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(21,22,25), .pair-disc tone-gold)
- FAIL · topbar-signals-narrow-1100x768.png · horizontal overflow: scrollWidth 1600 > viewport 1100
- FAIL · topbar-signals-narrow-1100x768.png · engine-unreachable copy on screen (mock engine not reached)
- WARN · topbar-signals-narrow-1100x768.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · topbar-signals-narrow-1100x768.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · topbar-signals-narrow-1100x768.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · topbar-signals-narrow-1100x768.png · contrast 1.3:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(21,22,25), .pair-disc tone-gold)
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "Regular form" ends 1416px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "One-click" ends 1502px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "Hotkeys" ends 1588px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "SELL2649.20" ends 1458px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "BUY2649.45" ends 1591px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "Market" ends 1459px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "Pending" ends 1588px > viewport 1100px
- WARN · topbar-signals-narrow-1100x768.png · control clipped at right edge: "Size by risk %" ends 1459px > viewport 1100px
- FAIL · chart-tools-topbar-1600x900.png · engine-unreachable copy on screen (mock engine not reached)
- WARN · chart-tools-topbar-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · chart-tools-topbar-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · chart-tools-topbar-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · chart-tools-topbar-1600x900.png · contrast 1.3:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(21,22,25), .pair-disc tone-gold)
- WARN · restore-add-panel-menu-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · restore-add-panel-menu-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · restore-add-panel-menu-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · restore-add-panel-menu-1600x900.png · contrast 1.3:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(21,22,25), .pair-disc tone-gold)
- WARN · restore-add-panel-menu-1600x900.png · top-bar overlap: "Multi-venue" x "Restore default layo"
- WARN · restore-add-panel-menu-1600x900.png · top-bar overlap: "Crypto derivatives" x "Restore default layo"
- WARN · restore-add-panel-menu-1600x900.png · top-bar overlap: "Technicals" x "Export workspace…"
- WARN · restore-add-panel-menu-1600x900.png · top-bar overlap: "Calculator" x "Import workspace…"
- WARN · right-panel-icon-rail-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · right-panel-icon-rail-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · right-panel-icon-rail-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · right-panel-icon-rail-1600x900.png · contrast 1.3:1 < 4.5:1 on "Au" (15px/700, rgb(58, 42, 0) on rgb(21,22,25), .pair-disc tone-gold)
- WARN · right-panel-icon-rail-1600x900.png · control clipped at right edge: "Stop loss up" ends 1611px > viewport 1600px
- WARN · right-panel-icon-rail-1600x900.png · control clipped at right edge: "Take profit up" ends 1611px > viewport 1600px
- WARN · right-panel-icon-rail-1600x900.png · control clipped at right edge: "INPUT" ends 1609px > viewport 1600px
- WARN · right-panel-icon-rail-1600x900.png · control clipped at right edge: "▸ Advanced: expiry, deviation," ends 1706px > viewport 1600px
- WARN · right-panel-icon-rail-1600x900.png · control clipped at right edge: "Confirm Buy 0.01 lots" ends 1688px > viewport 1600px
- FAIL · orderflow-atas-layout-1600x900.png · expected text not on screen: "Profile: London"
- WARN · orderflow-atas-layout-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · orderflow-atas-layout-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · orderflow-atas-layout-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · chart-bars-stall-chip-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · chart-bars-stall-chip-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · chart-bars-stall-chip-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)
- WARN · chart-bars-lastgood-paint-1600x900.png · contrast 2.3:1 < 4.5:1 on "₿" (10px/700, rgb(255, 255, 255) on rgb(247,147,26), .pair-disc tone-btc)
- WARN · chart-bars-lastgood-paint-1600x900.png · contrast 1.08:1 < 4.5:1 on "Au" (10px/700, rgb(58, 42, 0) on rgb(37,39,44), .pair-disc tone-gold)
- WARN · chart-bars-lastgood-paint-1600x900.png · vendor chart legend contrast 3.9:1 < 4.5:1 on "XA" (10px/700, rgb(255, 255, 255) on rgb(242,54,69), .vela-sl-avatar)

## Page errors

- none

## Console errors (deduped, first 20)

- none

Mock routes hit: /alerts, /alerts/log, /bars, /copier, /copier/links, /copier/log, /disk, /health, /instrument/mock-paper/XAUUSD, /journal/playbooks, /journal/sources, /journal/tilt, /journal/trades, /manage, /mcp-guard, /orderflow/analytics, /orderflow/open, /orderflow/recordings, /orderflow/sources, /orders/preview, /orders/unknown, /prop/mock-paper/tracker, /reliability/startup_report, /screener, /signals/history, /signals/latest, /signals/status, /symbols/mock-paper
