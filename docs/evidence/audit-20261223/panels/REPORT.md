# Panels audit — journal, alerts, screener, news, strategy tester, research

Boss order 2026-12-23, branch `tt/audit-panels` from `pc-fixes` @ `df53b0c`.
Method: `tests-ui/audit_panels.mjs` (screenshot-gate pattern) — headless Chrome
against a deterministic in-process **mock** engine. No real account, no order
placed, every number on screen is mock layout evidence only. Viewport
1600×950 (design-system size), dark + one light spot check.

Exhaustive pass (Boss clarification 16:38): the script inventories every
visible interactive element per surface (button / link / input / select /
textarea / tab / radio / option / clickable row) and click-tests each distinct
control headless against the mock — tabs, selects, filters, sort headers,
editors, save/delete (confirm stubbed, mock data only), run buttons,
optimizer/Monte Carlo/repaint/forward actions. Counts and per-step results
are in `report.json` (`inventory`, `steps`).

## Feature table

| Surface | Screenshot(s) | Defects found → fixed |
|---|---|---|
| Journal — Trades + tilt | journal-trades, journal-trades-light | Load failure showed toast + misleading empty list → in-panel error + Retry, stale note over last-good data. Tilt failure silently vanished → honest "meter unavailable" line. MAE/MFE units now titled (money). |
| Journal — Calendar | journal-calendar | Load failure left zeroed cards → error state + Retry, last-good month kept. |
| Journal — Breakdown | journal-breakdown | Load failure rendered "No closed trades" → error state + Retry. |
| Journal — Weekly review | journal-review | Load failure spun "Loading…" forever → error state + Retry. |
| Journal — Missed | journal-missed | Load failure spun forever → error state. "Top reason" showed first-inserted, not most frequent → now the true maximum. Outcome basis (bars, both-in-bar = SL) already labelled, kept. |
| Journal — Playbooks + trade editor + import | journal-playbooks, journal-trade-editor | No layout defect at 1600×950; editor/modal focus, checklist, rating, screenshots strip verified by click sweep. |
| Alerts panel | alerts, market-alerts-news | **Narrow dock (280px): Pause/Delete pushed off-screen, log clipped** → symbol + condition/meta-line + wrapped actions fit any width; explicit Paused chip; short expiry/log times; sound state shown (`sound off` default, creating an alert never enables it); delete now confirms. |
| Alerts editor | alerts-editor | **Empty price became an alert at 0**; RSI/EMA shortcuts unvalidated; no-delivery and missing Telegram/webhook address accepted → pure validators in `alertBuilder.ts` (`shortcutCondition`, `validateDelivery`) with unit tests. Kind labels sentence-case; `aria-pressed` on type segments. Validation error was toast-only and toasts render **under** the modal backdrop (z 50 < 60) — invisible in the editor → inline `role=alert` error. |
| Screener | market-screener-news, quant-tester-screener | Blank table while scanning / on error / no match → loading, error+Retry, stale and no-match states. Error row spanned wrong column count. Sort headers were mouse-only → real buttons + `aria-sort`. Null change rendered as loss → `—`. Rating now labelled: indicator vote on last bar, not advice. |
| News | market-screener-news, market-calendar | **Filter bar wrapped and painted over the first headline** (root cause below). Tags used `--accent` fill colour as text (below AA) → `--accent-text`. Refresh busy state; stale banner no longer stacks on the error placeholder. Importance heuristic label kept. Duplicate headline links broke React keys → key includes link+time+index. |
| Economic calendar | market-calendar | Same wrap-bar overlap; filter-empty had no message; blank actual/forecast → `—`; Refresh busy; aria labels. ForexFactory source label kept. |
| Currency strength (research) | market-calendar (left), market-derivs | Heat cells: saturated fill + near-white text collapsed contrast → soft token tint (capped 28%) + value mixed toward `--text` (probe warn 2.79:1 → 0 warnings). Pairs now sorted; source/basis note added ("broker pair moves, a gauge not a signal"); no-account state. |
| Crypto derivatives (research) | market-derivs | **Typing a symbol fired a request + error toast per keystroke** → 600ms debounce; feed failure is now an in-panel error/stale state, not a toast every 15s. Wide table keeps readable columns with sideways scroll. Binance public-data label kept. |
| Strategy tester — rule backtest | tester-rules, tester-result | Result stayed unlabelled after settings changed → "previous run" stale note until re-run. Clearing Days produced NaN range → clamped 1–365. Equity/Monte Carlo canvas colours were hardcoded hex → design tokens read live (light theme follows); equity redraws on panel resize. Aria labels on all controls. |
| Strategy tester — Pine | tester-pine | Library select labelled; add/remove/repaint click-tested on mock bars. |
| Research: optimizer / Monte Carlo / repaint / forward / costs / data source | tester-result, tester-research-repaint | Optimizer heat cells were mouse-only `<td onClick>` → real buttons. Forward-tests load failure claimed "none yet" → error + Retry (a running test must never look absent). Data-source failure silently vanished → honest unavailable line. Forward **Compare on an already-expanded row collapsed the detail and hid its own result** → Compare no longer toggles. Shadow = no orders / paper = simulator-only labels kept; realism line (spread/fills/data source) kept. |
| Technicals (research) | technicals | Gauge strong/plain zones were the same colour → opacity tiers so five bands read as five. `rows!` crash if engine omits rows → guarded. Loading/no-account states; timeframe `aria-pressed`. "A rating, not advice" kept. |
| Shared chrome | all | **Root cause of the news/calendar overlap:** `.panel-bar` is a flex item in a column panel and shrank below its wrapped content, painting row two over the list. Bars now `flex: 0 0 auto`, wrap bars get vertical padding, and a wrapping bar over a table scrolls away while the header sticks at top (a fixed 40px sticky offset cannot match a wrapping bar). |

## Rules held

- Alerts sound **default OFF** (verified in store + unit test; panel shows
  `sound off`; no code path in Alerts enables it — Boss enables in app menu).
- No orders: mock engine only; order ticket never touched by the sweep.
- No lag/blinking: no animation added (design-system guard test), derivs
  typing debounced, no per-tick React state added.
- Honest proxy labels: news importance = keyword heuristic, screener/
  technicals/strength ratings = indicator votes/gauges not advice, calendar
  = ForexFactory feed, derivs = Binance public data, backtest realism line,
  forward shadow vs paper, missed outcome from bars with cautious both-in-bar
  reading.

## Untestable / honest limits

- Headline links point outside the app: presence + href checked, click not
  taken (would leave the mock).
- File inputs (statement import, picture upload): modal/controls inventoried
  and opened; no real file was fed headless.
- Drawing alert needs a chart drawing: kind tab opened; line-pick validation
  unit-tested, live drawing pick not exercised.
- Telegram/webhook delivery: reveal + validation tested; no message sent.
- Paper forward orders: mode gating verified in UI; no simulator order sent
  from the sweep beyond the mock start call.
- Phone layout: not in this pass (1600×950 desktop + light spot check).

## Evidence

- Baseline (pre-fix) screenshots were captured and reviewed full-size for
  journal (all tabs + editor), alerts (+ editor), screener/news/calendar/
  strength/derivs, tester (rules/result/repaint/Pine): 17 screens. The
  defects above come from those plus code audit.
- Post-fix run (2026-12-23, resumed under load control, one Vite/Chromium
  sequential): **20 screens, hard=0 warn=0 pageErrors=0, console errors 0 —
  PASS (pending non-builder review)** in `report.json`. All 20 PNGs viewed
  (contact sheet + full-size journal-review, alerts-editor, tester-rules,
  market-screener-news).
- Exhaustive sweep: **19 inventory surfaces, 332 interactive elements**
  (journal-trades 19, import-modal 6, calendar 43, review 12, missed 16,
  missed-editor 13, playbooks 25, trade-editor 31, alerts 10,
  alerts-editor-edit 21, tester-rules 28, tester-result 31, tester-pine 7,
  market-news 10, screener 24, calendar 3, strength 13, derivs 2,
  technicals 18); **130/130 interaction steps passed**.
- Full desktop: `npm test` **364/364 pass**, `npm run typecheck` clean,
  `npm run build` clean (built in 1m 5s). New guards in
  `desktop/test/auditPanels.test.ts` (9 tests: alert validation, layout,
  sound-off, heat/news-key, inline error + forward Compare).
- Sweep-found script defects fixed in the harness itself (not product):
  first-`[role=dialog]` scope picked a hidden dialog, mock GET shadowed
  POST /journal/missed, sell-side missed levels, screener tab inactive in
  market shot, review shot before detail loaded.
