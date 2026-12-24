# Design system

The terminal is looked at for hours next to a live chart, so the chart and the
numbers carry the screen and the chrome stays quiet: one graphite ramp, one
accent, red/green only for money and direction, amber only for caution.
Reference level is TradingView / Vela / Exness: dense, flat, hairline borders,
no decoration competing with price.

`docs/DESIGN.md` records the original clean-up direction. This file is the
working system: tokens, component rules, and the audit that produced them.
Tokens live at the top of `desktop/src/styles.css`; the component layer is at
the bottom of the same file, clearly fenced. Panel CSS
(`desktop/src/panels/*.css`, `desktop/src/orderflow/*.css`) may refine layout
but never re-invents colour, type size, radius or control height — a test
(`desktop/test/designSystem.test.ts`) enforces the colour and motion rules.

## Audit, 2026-12-23 (before this pass)

Screens reviewed: `docs/screens/after/dark-chart.png`, `dark-ticket.png`,
`dark-positions-bell.png`, `dark-settings.png`, plus every CSS file.

What was wrong, worst first:

1. **Flat hierarchy.** Top bar, tab strips, panel bars, table headers and body
   text all sat at nearly the same weight and size; equity was repeated in the
   top bar and status bar at the same emphasis, and nothing told the eye where
   to land except the chart itself.
2. **Drift in newer panels.** Warnings centre, watchlist flags, screenshot
   menu and favourite-tools bar hardcoded colours (`#111`, `#e5534b`, `#f7b731`,
   14px type, 12px radius) outside the token set — 17 hardcoded hex values in
   panel/orderflow CSS.
3. **Type sprawl.** 15 distinct font sizes (8–32px, including 11.5px) with no
   scale; labels, secondary text and body text were indistinguishable.
4. **Off-grid spacing.** Gaps of 1, 2, 3, 5, 6, 7, 10 and 14px mixed freely;
   control heights varied per panel (22/26/28/30/32px).
5. **Weak component chrome.** Segmented controls were joined bordered boxes
   with no container; inputs sat on the same surface as their panel, so fields
   did not read as fields; focus was a border colour change only; table
   headers were 12px regular weight; empty states were left-aligned muted text
   at four different paddings.
6. **Warnings on the front line.** The order ticket's blocked reason and the
   signals strip pulse competed with price. Two CSS animations existed
   (signals pulse, recording blink) against the no-blinking rule.
7. **Muted text contrast** was 4.76:1 on the panel — legal, but tired at 11px
   for hours.

## Tokens

### Colour (dark; light theme redefines the same names)

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#0f1012` | chrome: bars, tab strips, gaps |
| `--panel` | `#151619` | panels; matches the Vela chart canvas |
| `--raised` | `#1c1d21` | cards, menus, buttons |
| `--hover` | `#25272c` | hover, selected row/tab |
| `--inset` | `#101114` | input wells, segmented containers (darker than panel) |
| `--line` / `--line-soft` / `--line-strong` | `#27292e` / `#1d1f23` / `#3a3d44` | hairlines, row separators, hovered borders |
| `--text` / `--text-2` / `--muted` | `#e6e8ec` / `#b2b6bf` / `#8b9099` | primary, secondary, labels |
| `--accent` / `--accent-text` | `#2f6feb` / `#6e9fff` | primary action, Buy, selection |
| `--good` / `--bad` / `--warn` | `#16a58c` / `#f23645` / `#e2a03a` | P/L and direction / loss and error / caution |
| `--sell-fill` | `#d93040` | Sell button fill |
| `--accent-soft` `--good-soft` `--bad-soft` `--warn-soft` | 14–16% tints | notice and chip backgrounds only |
| `--flag-*` | six hues | watchlist flag dots only, never text |

Contrast on `--panel` (WCAG, enforced by test): text 14.8:1, text-2 8.9:1,
muted 5.6:1, accent-text 7.0:1, good 5.9:1, bad 4.6:1, warn 8.0:1. White on
accent 4.6:1, white on sell-fill 4.7:1. Everything a user reads is ≥ 4.5:1.

### Spacing, type, density, radius, shadow

- Spacing `--s-1..--s-8`: 4, 8, 12, 16, 20, 24, 32px. Nothing else in new
  code. 2px is allowed only inside a segmented container; 1px only hairlines.
- Type: `--fs-label` 11, `--fs-small` 12, `--fs-body` 13, `--fs-strong` 14,
  `--fs-title` 16, `--fs-display` 20px. Weights 400/500/600 only. Sentence
  case. Tabular figures everywhere numbers appear. Micro sizes (8–10px) are
  reserved for badges and currency dots, never sentences.
- Density: `--ctl-sm` 24 (chips, row actions), `--ctl` 28 (default control),
  `--ctl-lg` 32 (top bar, forms, ticket fields), `--row` 28 (table rows),
  `--tab-h` 32, `--bar-top` 40, `--bar-status` 24, `--panel-bar-h` 40,
  `--panel-pad` 12. One height per surface; a panel never invents its own.
- Radius: `--r-xs` 2, `--r-sm` 4 (tags), `--r` 6 (controls), `--r-lg` 8
  (cards, segmented), `--r-xl` 12 (menus, dialogs), `--r-pill` (chips, badges).
- Shadow: borders first. `--shadow-sm` for the active segment/primary button,
  `--shadow-pop` for menus and toasts, `--shadow-dialog` for modals. No blur
  backdrops over the chart (repaint cost), no glows, no gradients.

## Component rules

- **Buttons** 28px, 12px medium, 0 8px padding, icon+label gap 6. Primary is
  the only accent fill on a surface. Danger is an outline until armed.
  Disabled is 50% opacity with the reason stated next to it, never a tooltip
  alone. Press feedback is a 0.98 scale; hover is background only, 120ms.
- **Inputs** sit in `--inset` wells so a field reads as a field on any panel.
  Ticket and form fields are 32px with 14px medium figures, right-aligned for
  numbers, steppers 32px square. Focus is accent border plus a soft ring —
  visible at a glance, never an outline that shifts layout.
- **Segmented controls** (order type, sizing mode, workspace switch) are one
  inset container with 2px padding; the active segment is raised with a small
  shadow and semibold text. Buy/Sell segments fill accent/red only when on.
- **Tabs**: dock tabs 32px, muted until active, then full text with the accent
  underline from the group theme. Chart tabs are 28px pills on the chart bar,
  active raised with a 2px accent underline. In-panel tabs match segmented
  sizing without the container.
- **Tables**: header 11px semibold muted, sticky under the panel bar; rows
  28px, hairline separators, numbers right, first column left; hover and
  selected share `--hover`; row actions 24px. No zebra striping.
- **Panel chrome**: panel bar 40px, title 13px semibold, actions right.
  Chrome surfaces are `--bg`; content is `--panel`; cards inside are
  `--raised` with a hairline. The chart keeps every pixel the bars do not need:
  top bar 40 + status 24 is the whole fixed tax.
- **Order ticket**: symbol 16px semibold, Sell/Buy quotes 20px semibold with
  the spread centred between them, preview in a raised card, one 40px send
  button. A blocked order states its reason once in amber; red is reserved
  for money actually at risk (live frame, kill switch, realised loss).
- **Menus/dialogs**: 12px radius, 4px menu padding, 28px items; dialogs 20px
  padding, 32px actions right-aligned, primary last.
- **Chips/badges**: pill, 11px semibold, soft tint backgrounds. Counts are
  accent or warn fills with dark text, never red unless money is at risk.
- **Notices/toasts**: 2px left rule, soft tint, 12px text. Info notices are
  neutral; warnings live in the warnings centre and bell, not as banners over
  the chart. The one exception is a banner that blocks trading (MCP guard,
  unknown orders) — those stay, calmly styled.
- **Empty states**: centred, muted, 12px, 24px padding, one sentence saying
  what will appear and how. **Loading** is the same quiet text or a static
  `--raised` block. No spinners, no shimmer, no pulsing dots — nothing in the
  interface blinks, ever. Freshness is shown by a static accent border or a
  timestamp, not motion.
- **Icons**: one line set (`panels/Icon.tsx`, Lucide paths), 16px, stroke 1.6,
  currentColor. No emoji in chrome.
- **Motion**: colour/background 120ms on hover and selection only. Nothing
  loops, nothing animates on a tick, and no React state is driven per tick —
  quote updates write to canvas/DOM refs as before. The design layer is pure
  CSS and adds no per-frame work.

## What changed in this pass

- Tokens extended (spacing, type, density, radius, shadow, soft tints, inset,
  flag hues); muted/text-2 lifted for contrast.
- Component layer added at the end of `styles.css` implementing the rules
  above for controls, bars, tabs, segmented controls, tables, ticket, cards,
  forms, menus, dialogs, chips, notices, toasts, empty/loading states and
  scrollbars.
- Mechanical migration across all CSS: 149 font sizes, 88 gaps and 38 radii
  mapped onto the token scales.
- Drift removed: warnings centre, watchlist flags, accounts strip, MCP guard,
  screenshot menu and favourite-tools bar now use tokens (17 hardcoded hex in
  panel/orderflow CSS → 0).
- Both CSS animations deleted (signals pulse → static accent border;
  recording dot → static red).
- Guard test `desktop/test/designSystem.test.ts`: token scale, AA contrast,
  zero hardcoded panel colours, zero CSS animation.

Known remaining debt, deliberately not churned here: legacy padding values in
panel CSS that the component layer already overrides for core surfaces, and
canvas-drawn surfaces (order flow, Pine editor) whose literal colours mirror
the tokens by hand — if a token value changes, grep those files too.

## For the next panel you build

Start from tokens and the component layer; if a surface needs a size or colour
that does not exist, add a token here first and say why. Screenshot it beside
the chart at 1600×950 in dark and light before calling it done, and check:
hierarchy in one glance, alignment on the 4px grid, muted text readable,
empty and loading states present, no warning competing with price.

## Follow-through, 2026-12-23 (tt/uiux-follow)

Two review P1s closed on top of this system:

- **Silent catch → empty render.** Audit count at `6feda25`: 50
  `.catch(() => {})` in `desktop/src` (review said 48; the exact grep is 50).
  Top user-facing panels (Positions, Alerts, Copier, UnknownOrders,
  Watchlist, Strength, Technicals, Journal, Settings sections, OrderTicket
  instrument details, Signals, AI providers, PropTracker presets, Calculator
  digits, ChartTabs/CommandBar symbols, order-flow sources/venues/recordings,
  ManagePosition poll, top-bar copier chip) now show an honest in-panel state
  via `panels/PanelState.tsx`: centred muted placeholder when there is nothing
  to show ("could not be loaded — an empty list does not mean none"), a
  one-line muted stale note under last-good data, Retry where a reload exists.
  No banners, toasts or warning colours added. Remaining silent catches: 22,
  all background/secondary (keepalive, fullscreen, service worker,
  chart-ready, reconnect reopens with a status line, sibling-covered loads);
  a ratchet test (`desktop/test/uiuxFollow.test.ts`) holds the ceiling.
- **Modal focus.** One shared hook, `panels/dialogFocus.ts`
  (`useDialogFocus`): initial focus inside, Tab trapped with wrap, Escape
  closes (an inner field that stops propagation, e.g. Settings search
  clearing its query, still wins), focus returned to the opener. Wired into
  every `aria-modal` dialog (Settings, AI settings, Alerts editor, Manage,
  Start-up report, Shortcuts, Onboarding, Journal modal, CommandBar) plus
  the screenshot lightbox and Signals popover. Before: most had Escape only,
  Tab walked out behind the backdrop and focus landed on `<body>`.

## Follow-through, 2026-12-23 (tt/audit-robust)

Robustness audit on top of this system:

- **Error boundary.** A malformed engine payload (or a failed lazy chunk)
  used to throw during render and blank the whole app. Every dock panel,
  the mobile tabs and the AI column now sit behind
  `panels/ErrorBoundary.tsx`: the failing surface stops with a calm card
  (raised surface, hairline, `--r-xl`, muted body text, one Retry that
  truly remounts) and the rest of the terminal keeps working. The app root
  has the same card at full screen with Reload, stating plainly that the
  engine and open positions are untouched by a display failure. No warning
  colour, no toast, no banner over the chart, nothing blinks; the error
  detail is collapsed. Payload guards (`lib/payload.ts`: `asArray` /
  `asRecord` / `asNumber` / `parseEngineEvent`) are the first line at the
  known spots (UnknownOrders, Tilt, Copier, PropTracker, AI providers,
  Backups, store account/tick events, WS/NDJSON frames): unreadable reads
  as "could not be read — this does not mean there are none", never as
  empty, and last-good state is kept.
- **Silent catches 22 → 4.** The remaining user-facing ones (alert log,
  copier log/status, tilt, order-flow analytics/reopen/keepalive, replay
  clock, disk/build checks, pip-size guess, playbook suggestions, chart
  symbol switch, candle seed, Pine worker check, position lines, plus
  catch-to-null spots in Manage defaults, ticket ATR/plan figures, Pine
  repaint secondary series and indicator series) now show an honest
  in-panel state, a labelled stale/guess figure, or a warnings-centre
  entry — never a frontline warning. The 4 left are service-worker
  registration and fullscreen toggles, commented; no UI state depends on
  them. The ratchet ceiling is 4.
- **Contrast probe vs the 4.5:1 checklist.** The screenshot probe used a
  3:1 threshold; it now checks 4.5:1 (3:1 only for WCAG large text),
  skips disabled/faded controls, and tags Vela chart-legend DOM as vendor
  colours. First run found real failures the token test missed because it
  only checked dark-on-panel: `--bad` text 4.32:1 on `--raised`, light
  `--muted` ~4.49:1 on `--bg`, light `--bad`/`--warn` fills under 4.5:1
  with white text. Tokens adjusted (`--bad` dark `#f45b68`; light
  `--muted #5f646e`, `--bad`/`--sell-fill #c81e30`, `--warn #975a00`,
  `--good #056a58`; white-on-red fills use `--sell-fill`), and the guard
  test now checks both themes on bg/panel/raised/hover.
- **Phone proof.** The mobile screenshot could pass with a shrunk desktop
  layout. The gate now proves the phone layout is engaged (tab bar
  visible, dock gone, `.narrow`, viewport meta, touch on, PNG at
  deviceScaleFactor 2, innerWidth == 390) and reloads once if mobile
  emulation left a stale innerWidth.
- **Screenshot gate helper.** `tests-ui/screenshot_helper.mjs` is the
  shared session (mock engine + CDP + probe + click inventory) any stream
  can capture any surface with; documented in `tests-ui/README.md`. The
  gate itself is exhaustive: every workspace/panel/menu/dialog, global
  shortcuts pressed for real, every visible interactive element
  inventoried and the safe ones click-tested (trading/state-changing
  controls skipped with reasons, never clicked).
