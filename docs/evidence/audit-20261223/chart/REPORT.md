# Chart-area audit — 2026-12-23 (tt/audit-chart)

Scope (Boss order): chart, pair tabs/layout, watchlist, drawing tools +
favourites, indicators incl. the 8 Pravex, order-flow footprint / heatmap /
smart tape / DOM (+ replay, backfill, mapping, multi-venue, analytics).
Method: exhaustive inventory (grep JSX buttons/inputs/selects/handlers +
catalogues), then `tests-ui/audit_chart_shots.mjs` — headless Chromium (CDP)
against a deterministic in-process **mock engine, paper account only, no
orders** — screenshots every surface and click-tests interaction paths,
asserting layout probes (overflow, clipped columns, off-screen menus, bar
heights) and recording pass/fail per check in `report.json` / `SHOTS.md`.
Design judged against `docs/DESIGN-SYSTEM.md`. Baseline (before fixes) was
run first: 18 screens, hard failures on watchlist clip (398px table in a
280px rail; 404px in 238px at 1366), context menu off-screen, top bar
wrapped to 65px at 1366, order-flow blanked by a mock-shape crash.

## Inventory vs tested

| Inventory | Count | Tested headless |
|---|---|---|
| JSX buttons (9 area files) | 61 | via checks below + screenshots |
| Inputs / selects | 26 / 13 | analytics, mapping, tape, replay, MV, watchlist |
| Event handlers (on*) | 135 | — |
| Drawing tools (7 groups) | 98 | every tool added via chart API; 4 anchored drawings screenshotted |
| tt.* indicators | 51 (Pravex 8) | every spec added; Pravex 4+4 screenshotted; picker searched |
| Custom chart types | 9 | every type switched |
| Layout presets | 21 | every preset applied; 4 link switches toggled |
| Interaction checks | — | see `SHOTS.md` (pass/fail per check) |

Untestable headless (honest list): watchlist expand/fullscreen, clipboard
copy permission prompt, HTML5 drag-reorder (tabs/favourites/rows — code
paths read, drop logic unit-covered by chartTabs/drawingTools tests),
Vela-internal flyout star toggles (rail hover screenshotted; favourites
seeded + arm/remove click-tested), real broker/venue data (mock shapes
only), canvas hover crosshair values (code read), Electron window controls.

## Feature table

| Feature | Checked | Screenshot | Design fix | Bug fix |
|---|---|---|---|---|
| Pair tabs (activate/add picker/close) | click-tested | chart-tabs-favourites | favourites moved into tabs bar (was covering Vela symbol/timeframe/Indicators) | — |
| Layout menu (21 presets, links) | all applied | chart-layout-menu, chart-grid4 | glyphs 30×22→36×26, menu 300px | menu now closes on preset pick (stayed open over grid); screenshot button z-index under menus |
| Drawing favourites | arm/remove click-tested | chart-tabs-favourites | short labels (Trend/Fib/H-Line…), in-flow bar; grid overlay moved bottom-left | favourites bar no longer blocks Indicators button (picker opened 0/1 → works) |
| Drawing tools (98) | all added | chart-drawings, drawing-rail-flyout | — | wave tools (triangle/Elliott) made undefined text shapes with extra anchors → anchors sliced to labels |
| Indicators picker + Pravex 8 | search + all 51 added | indicators-picker-pravex, pravex-a/b | — | HTF static panel printed raw float `2650.0347491150724` → formatted price |
| Chart types (9 custom) | all switched via Vela style menu | chart-type-pnf | — | — |
| Screenshot menu | select-portion + Esc | chart-screenshot-menu | emoji 📷/⬇/⧉/⌗ → Lucide camera icon + text | plain Esc never cancelled (handler required Alt) despite "Esc cancels" hint |
| Watchlist (280px + 1366 rail) | flags/groups/row/add/sort/ctx/new-list; row click now also updates active tab label in single layout (market:changed listener was multi-grid only) | watchlist 1600/1366, extra-cols, context-menu, market-grid, light | fixed-layout % columns, compact padding, 12px dense type, menu radius token | **column clip** (Last/Chg/Chg% off-edge); **`.locked` class collision** painted locked rows with the red kill-switch banner style + `inline-flex` rows → renamed `wl-locked`, muted "Locked" text (was 🔒); context menu clamped into viewport; empty-state colSpan 5→10 with extra columns |
| Top bar (shared, CSS only) | probe height 1600/1366 | watchlist-1366 | no shrink-and-wrap; broker-send kv yields <1500px (latency also in status bar), meters tighten | 65px wrapped bar at 1366 → single row |
| Vela credit | visual | chart-tabs-favourites | moved left of Vela clock chip (was under it) | attribution visible again |
| Order-flow heatmap + DOM + tape | modes/toggles/filters/pause | orderflow-heatmap-dom-tape | toolbar density (hint yields <1800px, narrower selects/inputs) | tape header speed/ratio text overlapped at tape width → own lines; ⚠/❚❚ glyphs → words |
| Footprint / TPO | cluster (keyboard) + template selects | orderflow-footprint, tpo 1600/1366 | toolbar density ≤1500px | analytics overlay crashed in a page-error loop when engine omitted `unfinished` → arrays guarded |
| Analytics menu | 5 checkboxes + 5 inputs + nPOC | orderflow-analytics-menu | — | — |
| Mapping table | add/save/reset | orderflow-mapping | — | — |
| Replay + backfill + record | transport/speed/seek/start/cancel | replay-sessions, backfill-menu, replay-mode | ▶/⏸/⏮ glyphs → Play/Pause/Start text | menus had no outside-click/Esc close → added (FlowTools parity) |
| Multi-venue | toggles + follow on/off | multivenue, multivenue-populated | — | — |

## Notes / not changed (evidence, for coordinator)

- Pravex add latency on mock bars: EMA+FX+MTF ≈3.5s to ready, HTF Candles
  ≈1.1s, C1-C4 ≈0.9s (baseline run) — heavy computes; alerts verified OFF
  by default in spec (`alertsInput` defval false) and pravex tests.
- Combined Pravex tables (FX strength + HTF) overlap the price axis when
  stacked; individually readable. Left as indicator design, not chrome.
- Order-flow canvas colours remain hardcoded mirrors of tokens (known debt
  already recorded in DESIGN-SYSTEM.md).
- Flow workspace blanked whole app when `/crypto/derivs` returned a
  non-array (mock shape; MarketPanels area) — same no-error-boundary class
  as the robustness audit; mock fixed here, product guard is theirs.
- Ticket BUY clip at 1600 is trade area (known), untouched.

## Verification

- `tests-ui/audit_chart_shots.mjs` final run: **PASS (pending non-builder
  review) — 28 screens, hard=0 warn=0 pageErrors=0, 24/24 interaction
  checks** (`SHOTS.md` / `report.json` in this folder).
- Desktop unit tests **364/364 pass**, typecheck clean. New guard tests:
  `desktop/test/auditChart.test.ts` (9).
