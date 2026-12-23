# TRADE stream exhaustive audit — 2026-12-23 (tt/audit-trade)

Boss order: every button/function in ticket / positions / accounts / bottom /
calculator / screenshot menu / one-click (+ click-place, same trade surface),
click-tested on a **mock engine only** — no real account, no real order can
leave this harness (`tests-ui/audit_trade.mjs`, in-process mock, deterministic
bars/ticks; every figure on screen is mock and proves layout/behaviour only).
One Vite + one headless Chromium, sequential (load control).

## Result

- **Interactions: 119/119 passed** (`interactions.json`)
- **Screenshots: 14 screens, hard=0, warn=0, pageErrors=0** (`REPORT.md`, `report.json`)
  — 1920×1080 dark + 1366×768 dark/light; verdict PASS pending non-builder
  review (REVIEW-SYSTEM §2.3)
- BUY clip fixed and measured: `buyRight 1907 ≤ ticketRight 1920` (ticket 280px)
- 1366×768: `scrollWidth 1366 = viewport`, ticket right edge 1366 (was 1418)
- Mock order routes hit (proof sends reached the mock, nothing else):
  `/orders` ×4, `/positions/mock-paper/101/close` ×2, `…/modify` ×2,
  `/orders/mock-paper/201/cancel` ×2, `/orders/oco` ×2,
  `/accounts/mock-paper/close_all` ×9, `/positions/mock-paper/101/manage` ×10

## Inventory click-tested (119)

| Area | Checks | Covered |
|---|---|---|
| Order ticket | 34 + BUY-rect + order-tab | SELL/BUY quotes, Market/Pending, limit/stop/stop-limit, price + limit-price inputs/steppers, risk %/USD unit, fixed lots, SL/TP inputs/steppers/clear/units (price/pips/R), auto SL-pips/RR, Advanced toggle, expiry (disabled on market), deviation, SL/TP preset chips, preset save/apply/delete, setup + plan note, SL-clear disabled reason, Confirm disabled w/o SL, Cancel preparation, Confirm Buy → mock, Hotkeys mode viewed (never armed), Regular restore |
| Positions (+Manage) | 25 + 2 | Open/Pending/Closed tabs, OCO pick ×2 + Link, Cancel pending, edit SL/TP Save/Cancel, BE, Part open/cancel/close, Manage dialog + BE/trailing toggles/selects + Save rules, symbol link, close one, close menu open/Esc, bulk profitable/losing/buys/sells/symbol/pendings, Close all |
| Calculator | 27 | tab (real mouse), Long/Short, balance, risk unit ×2, SL→plan, chips 1/1.5/2 ATR + 0.5/1/2% + 1/2/3R, TP input, add/remove target, share input, details, leverage/commission/stop-out, Live toggle, Draw, Copy, Send to order form, Reset |
| Screenshot menu | 8 | open, Esc, Download, Copy, Select portion + drag, Alt+C, Alt+Shift+S + Esc, Alt+S |
| Accounts | 6 | menu open, chip → prop (mock), menu stays, chip → paper, Esc, strip chip switch |
| One-click | 6 | mode, enable (mock paper) → strip, lots/SL/TP inputs, strip lots, SELL → mock, BUY → mock, disable, Regular restore (counted in ticket) |
| Click-place | 6 | toggle on/off, popover (DEV hook, mock preview), Sell/Buy seg, Esc, Place → mock, Cancel |
| Bottom panel | 3 | chevron minimize, slim-bar expand, Alt+B ×2 |

Not clicked by design (hard rules): live/prop one-click allow switch, hotkey
arming, real-money confirm checkboxes — mock account is demo-kind, those
controls do not render; Hotkeys settings viewed unarmed only.

## Bugs found → fixed

1. **BUY clipped** at ticket right edge even at 1920 (quotes grid min-content,
   `min-width:9ch`): shrinkable grid `minmax(0,1fr) auto minmax(0,1fr)`,
   container-query quote size at ≤320px ticket.
2. **1366px overflow 1418**: topbar min-content pushed Kill/Menu + ticket
   off-screen → meters yield ≤1500/1420px (Kill never), ticket compact
   container query ≤262px (seg/steppers/select/spread).
3. **Prep-line echo converted pips/R levels to price**: drawing-change echo of
   the ticket's own sync wrote back (`onDrawingEdited` ignored `prepSyncing`,
   no echo-price check) — preset chip 50 pips became a price level. Echo
   guard in `chartBridge.ts`; preset chips/apply also clear auto-fill tracking.
4. Fallback quote digits uncapped before instrument load (raw-float prices in
   ticket/one-click/click-place): capped 2–5.
5. Disabled Confirm reason tooltip-only → stated in panel (`.send-reason`).
6. Positions BE failure silent (no `.catch`) → toast; close menu not
   keyboard-dismissable / no aria → Esc + `aria-haspopup/expanded`, role menu;
   row actions scroll off → sticky right column; Closed tab raw floats →
   formatted price/R/net.
7. Calculator: fixed 260px+360px grid overflowed the 280px panel →
   auto-fit minmax; live entry re-rendered per tick + spammed `/plan` →
   1s throttle; cards auto-fit.
8. Screenshot menu: plain Escape dead (required Alt+Escape, `k==='escape'`
   unreachable), emoji chrome → SVG icon + aria-label, shortcut hints in menu,
   accent-token selection rect, hint clamps to surface.
9. Overlays overflow narrow surfaces: one-click strip, click-place popover
   (hotkeys.css), accounts popover clamp to viewport/surface; bottom slim bar
   truncates label instead of overflowing; prep-defaults wrap; setup/plan
   inputs left-aligned text.

## Evidence

- `trade/` — after pack: 14 PNG + `REPORT.md` + `report.json` + `interactions.json`
- `../trade-before/` — before pack at base `df53b0c` (BUY clip warn
  `BUY2651.55… ends 2172px`, 1366 overflow 1418; later screens blank because
  that harness run's click steps failed — kept as-is, not dressed up)
- Regression guards: `desktop/test/auditTrade.test.ts` (10 tests)
- Harness: `tests-ui/audit_trade.mjs` — rerun:
  `TT_SHOT_PORT=5211 TT_SHOT_ENGINE_PORT=18771 node tests-ui/audit_trade.mjs --out docs/evidence/audit-20261223/trade`
