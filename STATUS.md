# STATUS: Trading Terminal

Updated 2026-12-26 (first written 2026-12-21 14:15 UTC). Repo: github.com/hasanjunait2023/tradingterminal.junait (private). PRD: Claude Doc "Trading Terminal PRD". Parity tracker: `PARITY.md` (TradingView: 281 of 296 items present, 9 partial, 6 impossible without paid/closed data; with the reference-terminal, survey, trade-management, broker, AI, operations and journal sections: 387 of 406 present, 13 partial, 0 still to build, 6 not possible free). Improvement backlog: `docs/ROADMAP.md`.

## 2026-12-26: order form, settings and phone layout

- **Order ticket.** A saved chart layout left the ticket about 270px wide, so the buy price was clipped and the right-hand tabs collapsed to "Al" and "Watchlis". The default ticket is 360px, a narrower saved ticket is widened once, and the quote buttons and stop fields shrink inside the panel instead of overflowing.
- **Settings.** The dialog is a long scroll and Close sat at the bottom. Close stays in a sticky header, Escape closes it, and section buttons jump to Accounts, Risk, AI keys, Telegram, Notifications, Backups, Rithmic and Remote. On a phone the account row stacks and the action buttons wrap.
- **Chart workspace.** The empty positions strip is shorter so the chart keeps more height. The account menu is wide enough for "Paper (simulator) · demo".
- Tests: `desktop/test/layoutRules.test.ts`.

## 2026-12-25: bug hunt

- **Pending orders settle.** A filled limit or stop stayed `placed` with no position ticket, so the daily trade cap counted the fill twice and the journal had no planned risk (R stayed empty). A cancel from this terminal marks the row `cancelled` at once; a pending that disappeared at the broker is marked cancelled after 5 s if no fill shows up. A fill that appears later still moves a cancelled row to `filled`.
- **MT5 reads.** `history_deals_get` returning None is an error, not an empty day. Close, modify and pending-move do the same for a failed positions/orders read. A market fill whose deal lookup fails stays a successful send with no invented position ticket.
- **Daily figures.** A failed deal-history read no longer counts as zero realized P/L, so a day roll cannot clear a daily lock.
- **Pending modify.** Tightening a pending stop is allowed while the account is locked, same as a position. A stop or target on the wrong side of the pending entry is refused.
- **TP ladder.** A slice below the minimum lot is skipped. It is not rounded up to the minimum.
- **Reconnect.** A failed account start backs off (2 s up to 30 s) instead of spawning a worker on every poll.
- **Desktop.** The chart follows the live account and rebuilds when the account changes; a chart tool no longer throws if the previous chart was just destroyed. The order ticket parses comma decimals, confirms LIVE and PROP, and waits for the instrument of the account on screen. One-click re-checks arming after the stop lookup and says when the outcome is unknown. Click-to-place asks for the real-money tick unless the account is known to be demo. A picked bracket blocks the send until the template list has loaded.
- Tests: `engine/tests/test_pending_settle.py`. Engine 830 passed, desktop 197 passed, typecheck and production build clean. MT5 None-reads stay VERIFY-ON-PC.

## 2026-12-22 evening: improvement round 2

- **Alert lines on the chart** (ROADMAP 7; `lib/chartTools.ts`, `panels/ChartTools.tsx`, `plugins/alertLine.ts`): Alt+A or right-click > "Add alert here" makes a price alert at the cursor (crossing, once); every active price-level alert of the chart's account and symbol is a dashed line with a bell; drag moves it, × or Delete removes it; lines are rebuilt from the engine. Alerts only notify.
- **Position tool to order** (ROADMAP 9; `panels/PositionOrder.tsx`): "Place order from this plan" on Vela's Long/Short Position drawing opens a confirm with side, entry, SL and TP from the drawing (limit or stop from where the entry sits, or market), sized by the ticket's risk %, the engine's risk preview always shown; nothing is sent before Place; LIVE/PROP need the real-money box.
- **Alert placeholders and watchlist alerts** (ROADMAP 10; `alert_text.py`, `alert_multi.py`, `alert_routes.py`, `panels/AlertFormExtras.tsx`): `{{symbol}}`, `{{close}}`, `{{time}}`… from a fixed whitelist (unknown ones left as written, one pass, nothing evaluated), live preview in the form; one condition over a whole watchlist, each symbol armed on its own, a per-pass symbol budget.
- **Multi-timeframe conditions** (ROADMAP 11; `mtf.py`): any series may name its own timeframe (e.g. H1 EMA(50) rising and M5 EMA cross), computed on that timeframe's closed bars only (no look-ahead), in alerts and the screener.
- **Windows notifications** (ROADMAP 8; `electron/notifyRules.cjs`, `lib/desktopNotify.ts`, `panels/DesktopNotifySettings.tsx`): alerts, fills, risk locks and guard actions show a native notification only while the window is hidden or minimised; per-kind switches, quiet hours, duplicate throttle; click opens the panel. No token crosses to the page.
- Security pass (`test_security_review5.py`): watchlist alerts capped at 64 symbol checks per pass, what-if capped at 60,000 M1 bars per trade and 1,000,000 per run, checklist re-check throttled, chart lines never change a watchlist alert, desktop notifications hard-capped at 20 a minute.
- Round 2 was cut off by a usage limit on 2026-12-22 and finished on 2026-12-23: engine 821 passed, desktop 196, browser ui_chart_tools, ui_alerts2, ui_whatif_help, and the Electron notify and tray smoke runs pass.
- **What-if on past trades** (ROADMAP 13; `engine/tt_engine/whatif.py`, Journal > What-if `desktop/src/panels/WhatIf.tsx`,
  `whatIf.ts`, `whatif.css`). `POST /journal/whatif {rules | [up to 4], since, until, filters (account, symbol, setup,
  session, side), spread_pips, fallback_risk_pips}` and `GET /journal/whatif/presets` (BE at 1R, TP 2R fixed, Trail 1.5
  ATR on M15, Time stop 4h). Each closed trade is replayed on M1 bars from `engine.history` (local store, else the
  broker; another connected account's prices when the trade's own account is offline, as the Missed tab does) with
  the same entry, size and direction; 1R = his first stop from the orders table (trades placed outside the terminal
  are "no stop" unless a fallback 1R in pips is given). Order per bar: his own exit (exit "actual"), the time stop (at
  the bar's open), then stop and target; both in one bar = the stop, flagged; a gap through the stop fills at the open;
  break-even (bar high/low trigger) and trailing (from the close; ATR/swing on closed bars of their timeframe built from
  M1, the `trade_manager` models reused) move the stop for the next bar, only tighter, never at or beyond the price.
  The entry minute is skipped. Bars are bid; a sell's exits pay the median stored-tick spread, else the fixed one.
  Commission in R on both sides, swap left out. No bars, a hole over 30 minutes (FX weekend hours not counted) at the
  start or the end = "no data", left out and counted. Result: per trade, totals (net R, win rate, expectancy, max DD
  in R, profit factor, money via each trade's 1R), by setup and by session, an equity line per rule set. Runs in the
  one-at-a-time heavy slot (429 while an optimisation, Monte Carlo or import runs); newest 500 trades. `/journal/whatif`
  is allowed from the phone (read-only, reviewed in `test_security_review3.py`).
- **First-run checklist and in-app help** (ROADMAP 12; `engine/tt_engine/checklist.py`, `desktop/src/panels/HelpCenter.tsx`,
  `checklistRules.ts`, `help.css`, `lib/helpMarkdown.ts`, pages in `desktop/src/help/*.md`). `GET /setup/checklist`
  (read-only; `?fresh=true` skips the 60 s cache of the doctor checks) lists 10 items with ok / needs you / info / not on
  this OS, an English and a Bangla hint and the place that fixes it: data folder, MT5 terminal path (Windows), an MT5
  or Exness API demo account connected, ceilings 1/5/20 and every account's rules within them, MT5 AI Assistant trading
  and MCP server (`doctor.mt5_ai_checks`), Telegram token + chat id with **Send test** (`POST /setup/telegram-test`, his
  click, one message to his own chat; PC only in `remote.py` and by `X-TT-Remote`), an AI provider whose last Test
  connection passed (read from the AI audit log; the checklist never runs a test), backups (last good one within 2
  days), BitLocker (`doctor.bitlocker_check`), update channel (git branch and `runtime/update-last.json`). The panel
  opens at start until "Done, don't show at start" (`localStorage tt.checklist.dismissed`), then from ☰ > Setup checklist
  or Ctrl+K. Buttons open ⚙ Settings at the section (TopBar listens for `tt:open-settings`), AI settings > Providers
  (AIChat listens for `tt:open-ai-settings`) or a help page. Help: a **?** in every Dockview panel header
  (`rightHeaderActionsComponent`) opens that panel's page (chart, order form/one-click/hotkeys, positions, alerts,
  journal incl. what-if, strategy tester, order flow, AI, prop, copier, data manager, settings/risk, index), each with a
  Bangla summary first, written from the README and code. Pages are bundled (`import.meta.glob ?raw`), so they work in
  Electron, dev and the phone; the renderer builds React elements only (no `dangerouslySetInnerHTML`, raw tags shown as
  text, links only `help:topic` or plain https).
- Tests: `engine/tests/test_whatif.py` (21), `engine/tests/test_checklist.py` (8, doctor mocked), `desktop/test/whatIfHelp.test.ts`
  (6, incl. Markdown escaping through react-dom/server), `tests-ui/ui_whatif_help.mjs` (43 checks: 3 paper trades held
  70 s, what-if with 3 presets + a custom set, 5 summary rows and 5 lines, ? on the Journal and Chart headers, help
  links, no HTML from pages, checklist at first start with 10 items, button to Settings > Accounts, Ctrl+K and menu,
  dismissal kept over a reload; zero page errors). Screens: `/tmp/ref-whatif-dark.png`, `/tmp/ref-help-dark.png`,
  `/tmp/ref-checklist-dark.png` (not in the repo). Engine suite at the end: 814 passed, 1 failed:
  `test_every_real_write_route_is_reviewed` on `POST /alerts/preview`, a route of the parallel alerts agent that its
  own work still has to review. Desktop: typecheck clean, 190 unit tests passed.
- Added to VERIFY-ON-PC as 57-58.

## 2026-12-22 night: tray keep-alive and accounts without restart (ROADMAP 1 and 6)

- **Engine keeps running when the window closes** (`desktop/electron/trayRules.cjs` pure rules, `tray.cjs`,
  `main.cjs`, `preload.cjs`; `panels/AppWindowSettings.tsx`). Closing the last window hides it to a tray icon (menu:
  Open, Quit; left click opens); a second window just closes; no tray: minimise (macOS: hide, dock reopens). A
  one-time notice says it is still running (`desktop-prefs.json` in the Electron user data folder). Quit from the
  tray, from ⚙ > Window, or a close with "Quit when the window closes" ticked (off by default) asks first, listing open
  positions, pending orders, active trade-management rules, the copier and active alerts from
  `GET /engine/open-summary`; nothing open = no question; engine unreadable = asks and says so. Then the engine is
  stopped gracefully: `POST /engine/shutdown` (PC only; it also needs the control token `X-TT-Control` that `__main__.py` prints for
  Electron's main process only, never handed to a window, so a page can't skip the confirm; `__main__.py` sets `app.state.tt_shutdown`, every uvicorn
  server exits, the lifespan runs `engine.stop()`), SIGTERM if the request fails, kill only after 15 s. `before-quit`
  no longer kills first (this also closes the "Electron stops the engine with kill()" note from the bug hunt);
  Windows session end stops it too. Single instance: a second launch shows the hidden window or opens one. A window
  closed to the tray before it loaded stays hidden; a crashed window closed from its dialog is destroyed (Open makes
  a fresh one). If the engine dies while the window is hidden, a notice says protections are off and the window
  comes back. Tests: `desktop/test/trayRules.test.ts` (13); `tests-ui/electron_tray_smoke.mjs` ran Electron 45 under
  Xvfb here: close hides and the engine answers, the notice is recorded, second launch shows, a second window closes,
  Quit with a demo position asks ("Quit with 1 open position?"), Cancel keeps all, quit-on-close asks the same,
  confirmed Quit ends the app and `desktop.log` says "engine stopped (graceful)", `engine.log` "shutdown requested".
- **Accounts without restart** (`engine/tt_engine/account_runtime.py`; `server.py` PUT `/settings/accounts` now calls
  it; routes `GET /settings/accounts/status`, `GET /settings/accounts/{id}/open`, `DELETE /settings/accounts/{id}`,
  `POST /settings/accounts/{id}/enabled`, `POST /settings/accounts/{id}/reconnect`, all writes PC only in
  `remote.py` ALWAYS_BLOCKED and by `X-TT-Remote`). Save = start (new/enabled; background connect, the running poll
  loop takes it), restart only that account (connection fields, or a new password/key with `reconnect=true`), live
  update (name, colour, symbol map, day reset), stop (disabled). Stop/remove/reconnect with open positions, pendings,
  managed rules or a copier role answer 409 with the list unless `confirm=true`; nothing is closed. An order in flight
  and a refresh in flight (it may be flattening) are let finish before the worker stops. Risk: new accounts get the
  defaults cut to the ceiling; looser is refused as before; an edit that sends no risk/prop/enabled keeps the saved
  ones; the risk state is saved on stop and loaded on start (remove + add of the same id can't reset today's loss).
  Settings > Accounts (`panels/AccountsLive.tsx`, `accountRules.ts`, `accounts.css`): live status per account
  (Connected, Connecting…, Reconnecting…, Stopping…, Disabled, Error: reason), Edit (fills the form, never secrets),
  Reconnect, Disable/Enable, Remove; an inline confirm lists what is open; the old "Restart the app to connect it"
  is gone. `store.ts` drops a disabled/removed account from the top bar (`account_removed` event). Tests:
  `engine/tests/test_account_runtime.py` (17), `desktop/test/accountRules.test.ts` (6), `tests-ui/ui_accounts_live.mjs`
  (paper engine on 8811: MT5 account added from the form shows "Error: BrokerError: MetaTrader5 package is not
  installed…", removed; a simulator account added through the API appears and connects without a reload; Disable
  with a position lists it, then stops only it; Enable reconnects; Edit fills the form; Remove with a position asks
  first; zero page errors).
- Seen, not changed: an MT5 account that fails to start is retried by the poll watchdog every pass (0.5 s), which
  starts a worker process each time; that was already so for accounts at start-up.
- Engine suite 748 passed at the end of this round (with the other agents' work in the tree); desktop unit 161 passed (typecheck clean).

## 2026-12-22 night: bracket templates and moving a pending order by its line (ROADMAP 3 and 5)

- **Named bracket templates** (NinjaTrader ATM-style; `engine/tt_engine/brackets.py`, `desktop/src/panels/Brackets.tsx`,
  `bracketRules.ts`). A template: SL in pips or an ATR multiple (required), up to 5 targets in pips or R adding up to
  100%, break-even, trailing, optional broker TP at the last target; global or for one account; stored in SQLite.
  Picked on the order ticket (fills SL in pips and TP as the last target), the one-click settings and the hotkeys
  (each remembers its own pick per account; default None = unchanged behaviour). Sizing is unchanged (risk % on the
  ticket, lots on one-click/hotkeys) and every order goes through `risk.check_order`; `OrderRequest.bracket` names the
  template, preview refuses a missing, foreign-account or broken template (e.g. a stored one without SL) and an order
  without its own SL. The template is copied into a `bracket_links` row before the send (unknown outcomes settle from
  the orders table, never guessed); the trade manager's pass attaches the rules on fill (market: the result's
  position; pending: the deal history, MT5 ticket match), partial closes keep the stable idempotency keys and run once
  across a restart, stops only tighten; account defaults never take a bracket position. CRUD routes are PC only
  (remote `ALWAYS_BLOCKED` + `X-TT-Remote` refusal). Tests: `engine/tests/test_brackets.py` (23),
  `desktop/test/bracketRules.test.ts` (7), `tests-ui/ui_brackets.mjs` (create, refuse no-SL and not-100%, pick, buy on
  paper, rules attached, Managed badge).
- **Drag a pending order's entry line** (`engine/tt_engine/pending_move.py`, `lib/chartBridge.ts`, `panels/PendingMove.tsx`).
  Pending orders now have chart lines (entry dotted; SL/TP draggable through the existing modify). Where the broker can
  change a pending price (`/accounts/{id}/caps`: simulator, MT5 `TRADE_ACTION_MODIFY` with `price` keeping SL/TP and
  the order's own time type and expiry, Exness Trader API `PATCH` order `price`, documented in `docs/BROKER_APIS.md`),
  the entry line is unlocked; dropping it opens a confirm with the engine's preview (new SL/TP, new vs old risk, every
  refusal reason); LIVE/PROP also need the real-money tick; Escape or Cancel snaps the line back. The engine re-runs the
  full new-order check at the new price under the order lock (risk %, open risk, daily/DD room, news locks, exposure,
  per-day caps, unknown-order block), refuses a limit or stop that would fill or trigger at once, needs `confirm: true`,
  never re-sends an unknown outcome, audits each attempt (`pending_moves`). SL/TP move with the entry by default (same
  money at risk) or stay. Stop-limit orders are not moved. Remote: `POST /orders/{a}/{t}/move` is a trading route.
  Tests: `engine/tests/test_pending_move.py` (12, incl. fake MT5 request fields and the Exness fake server),
  `tests-ui/ui_brackets.mjs` (a real Playwright mouse drag on the chart canvas, Escape snap-back, marketable refused,
  Confirm moves it and the line follows).
- Engine suite 748 passed after this round (with the other agents' work in the tree); desktop unit tests 161 passed.

## 2026-12-22 night: wick-safe alerts and execution quality (ROADMAP 2 and 4)

- **Alerts never miss a wick** (`engine/tt_engine/wick.py`, `alerts.py`; one line in `engine._alert_loop` feeds the
  tick tape). Level-type rules on `trigger: tick` (close vs a value or a drawn line; `>` `<` `>=` `<=` crosses, either
  side, or an `any` of them) fire when the path since the last pass reached across the level: polled ticks of open
  charts, M1 bars for rules on a higher timeframe, and the rule's own bars (a bar already forming at the last pass
  counts only with a new high/low). Frequencies unchanged, no double fire; the first pass after start/save, or after a
  gap over 30 min, only arms. The message says "@ 2655 (wick, now 2641)" when only the wick crossed. Indicator, `all`
  and session rules keep the close check. Tests: `engine/tests/test_alert_wick.py` (15).
- **Execution quality** (`engine/tt_engine/exec_quality.py`, route registered from `journal_routes.py`):
  `GET /journal/exec-quality?account&since&tz_min`. Round trip p50/p95 (nearest rank) in three legs from
  `t_ui`/`t_engine`/`t_broker_ack` (legs below 0 or over 2 min dropped: a phone's own clock); slippage = fill vs the
  decision price (`orders.price`; pending orders take the first "in" deal of their position), negative = worse, in
  pips (`planner.pip_size`) and money (`tick_value`/`tick_size` × lots); rejects by retcode + message; by account,
  symbol, session (UTC, no overlaps: Asia 21-07, London 07-12, New York 12-21), hour of his day, order type.
  Simulator accounts go to `sim`, never `real`. Journal > Execution tab (`desktop/src/panels/ExecQuality.tsx`,
  `execQuality.ts`, `execQuality.css`). Tests: `engine/tests/test_exec_quality.py` (7), `desktop/test/execQuality.test.ts`
  (7), `tests-ui/ui_exec_quality.mjs` (18 checks). Not covered: closes and modifies (not in the orders table).
- Engine suite 748 passed at the end of this round (with the other agents' work in the tree).

## 2026-12-22 evening: AI provider presets (any AI without getting stuck)

AI settings > Providers (`desktop/src/panels/AIProviders.tsx`, `aiProviders.ts`): ready cards grouped Subscriptions /
API key / Local, each with Bangla setup steps, what was found on the PC (CLI on PATH, local server answering, key
saved), model picker with prices, key field (password, straight to the credential store), Test connection with a
Bangla + English reason, fallback order (up/down/save), remove.
- Engine: `ai/presets.py` (19 presets: Claude Code, Codex CLI, Gemini CLI, Copilot CLI; Anthropic, OpenAI, Gemini,
  OpenRouter, Groq, DeepSeek, Mistral, xAI, Azure OpenAI, Together, Fireworks, custom endpoint; Ollama, LM Studio,
  llama.cpp; error codes and explanations), `ai/cli_support.py` (each CLI's no-tools / read-only flags, minimal
  environment without keys, Windows PATH + npm `.cmd` shim resolution to node + script, JSON output parsing),
  `ai/provider_routes.py` (`GET /ai/presets`, `GET/POST /ai/providers`, `PUT/DELETE /ai/providers/{id}`,
  `POST/DELETE /ai/providers/{id}/key`, `POST /ai/providers/{id}/test`, `PUT /ai/providers-fallback`; all changes
  PC-only and in `remote.py` ALWAYS_BLOCKED). Azure OpenAI uses the deployments URL, `api-version` and the `api-key`
  header. Every flag, URL, model name and price was read from the official docs on 2026-12-22 (sources in
  `docs/AI_RESEARCH.md` section 8); prices not published in a usable form are 0 and the UI says so.
- Text tool protocol (CLIs, small local models): strict parse of every ```tool block; a block that can't be read is
  never run or shown, the model gets one correction note, then a clear error. The fallback chain now records which
  provider failed and why (`fallbacks` in the usage event, `code` on each fallback event).
- Tests: `engine/tests/test_ai_presets.py` (37, fake CLI scripts incl. not logged in, timeout, missing program, bad
  tool blocks, Windows paths and shims as pure functions); `desktop/test/aiProviders.test.ts` (5);
  `tests-ui/ui_ai_presets.mjs` (21 checks, mock OpenAI-compatible server + fake `claude`, zero page errors).
  Engine 643 passed, desktop 122 passed, `ui_ai_presets`, `ui_ai_settings`, `ui_ai` pass.
- Not verified here (needs his PC and accounts): the real CLIs' logins and outputs, Windows `.cmd` shims on disk,
  real API keys. VERIFY-ON-PC 44-49.
- Added later the same day: two more presets (21 in all), each checked in its official docs on 2026-12-22.
  - FreeLLMAPI, a new group "Free router" (OpenAI-compatible router on this PC over the free tiers of providers he adds
    in it; MIT). Default `http://127.0.0.1:31415/v1` (the Microsoft Store desktop app's port; Docker uses 3001, the
    port is editable, loopback only), model `auto` / `auto:fast` / `auto:smart`, its unified key `freellmapi-…` in the
    credential store (a soft hint if a pasted key has another prefix), price 0 and not counted as an unpriced API.
    Detection probes 31415 and 3001 (and each entry's URL) with `GET /v1/models` in 1 s, with the saved key only to a
    loopback host (no proxy, no redirect): "Running on port N · key accepted/refused"; a 401 still means running. The
    model that really answered (`X-Routed-Via`, cleaned to `<platform>/<model>`) is in the Test result, the usage event
    (`served_by`, also per route), the audit row and a chat note. A warning badge and note on the card, in the Add form
    and on the provider row (Bangla + English): prompts go to third-party companies, "personal experimentation only",
    free tiers can change or stop, not recommended for deep analysis or the morning brief; those two routes get a
    Model routing note when they only reach it as "same as chat" (the provider is still used; his own pick gets no
    note). 429 and 5xx move the fallback chain on (tested).
  - Antigravity CLI (Google sign-in, `agy`, Google's successor to Gemini CLI for personal accounts) in Subscriptions.
    Runs as `agy --input-format stream-json --output-format stream-json --settings <file> --sandbox
    --disable-slash-commands [--model M]`: the prompt is one stream-json user event on stdin (no command-line limit),
    and the session-only settings file (written in its own temp folder; the working folder stays empty) pins default
    mode, `toolPermission strict`, sandbox, no outside access and deny rules for every tool type, because a headless run
    otherwise starts in `auto` mode since v1.5.7. Minimal environment without `GEMINI_API_KEY`, `AGY_ADC_AUTH` or a
    custom base URL. Detection: PATH and `%LOCALAPPDATA%\agy\bin` (never run). Error codes: not installed, not logged
    in (`agy login`; `agy login --status`), unknown model, quota, WAITING. Its card has a "Read Google's terms" note:
    section 6 allows headless use but forbids a raw model proxy for another agent loop (suspension of Antigravity
    access), and Google keeps and may review what is sent. The Gemini CLI and Antigravity cards each say the same
    Google account works with the other.
  - Tests: `engine/tests/test_ai_presets_router_agy.py` (31: mock router with X-Routed-Via, 401/429/5xx, fallback,
    usage/audit, detection on both ports with and without the key, routes; argv, settings, stdin, env, Windows dir,
    stream-json parsing and failures, fake `agy` checking stdin, settings outside the cwd and no keys);
    `desktop/test/aiProviders.test.ts` (+6); `tests-ui/ui_ai_presets.mjs` (now 45 checks incl. both cards, the warning
    badge and the served model). Engine 674 passed, desktop 128 passed, browser test passes (engine on 8801).

## 2026-12-22 afternoon: bug hunt and UI unslop

Bug hunt (root cause first, a failing test before each fix; tests in `engine/tests/test_bughunt.py`, `desktop/test/apiErrors.test.ts`, `tests-ui/ui_ai_instructions_race.mjs`):
- The engine's poll loop could stop for good after one error (account refresh, equity guard, trade manager); now each pass is guarded and logged. Same for forward tests, the quote recorder and the order-flow pumps (one bad stream no longer freezes the others).
- Unknown account or a broker refusal gave a bare 500 the app showed as "Failed to fetch"; now 404/502 with a reason, and unexpected errors are written to engine.log as JSON 500 without the exception text.
- The app showed a JSON parse error in place of the real error; AI settings > Instructions could lose typed text when the saved values loaded late; Pine editor function colouring and its console warning; a temp folder per in-memory app; Ctrl+C printed a traceback.
- Flaky tests fixed at the root (sim clock at import in `test_engine.py`, fixed sleeps in `test_orderflow_extras.py`); browser tests read the engine port from env; `ui_seconds` now really checks bars.
- Toasts no longer block clicks under them; all 9 phone tabs fit at 390 px; the Vela credit no longer covers Vela's phone toolbar.
- Fixed later the same day: the Settings risk form no longer resets unsaved edits when an account connects or disconnects (`panels/riskForm.ts`, test `riskForm.test.ts`).
- Not fixed (low): huge integer query values give a JSON 500 not 400; Electron stops the engine with kill() (WAL keeps the data safe).

UI unslop (method from the unslop skill by Damir Sokolovsky, github.com/heydamir/unslop, CC BY 4.0; text only, none of its scripts run): one graphite token set for dark and light matched to the Vela chart, one accent, red/green only for P/L and direction, amber for prop and warnings, line icons (Lucide, ISC) in place of emoji, sentence-case labels, tabular figures, one radius scale, no gradients or glows. Rules in `docs/DESIGN.md`; screenshots in `docs/screens/before/` and `docs/screens/after/` (40 each, dark and light, desktop and phone).

Tests after this round: engine 606 passed; desktop unit 117 passed; all 21 browser scripts pass on fresh engines with no page or console errors.

## 2026-12-22: trade side, hotkeys, research, order flow, AI, journal and updates
Six build agents in parallel. All of it is tested here on the simulator, fake brokers and mocked feeds; the live
checks are VERIFY-ON-PC 27-38.
| Area | What works | Verified how |
| --- | --- | --- |
| Exposure guard | `exposure.py` inside `risk.check_order`; every figure is risk if every stop is hit (% of equity, never notional): net risk per currency (an order that reduces an exposure is always allowed), gross risk per asset class, risk in one direction of a correlated group (built-in table or his own groups; `-USDCHF` counts against), new entries per broker day per account and per symbol, prop `max_lots` per order, Friday-evening warning when the firm forbids weekend holds. Caps 0 = off, off by default, only tighter than the ceiling; ⚙ Settings > Risk rules > Exposure guard; `GET /exposure/{account}` | pytest `test_exposure.py` |
| Prop presets, tracker, ledger | `prop_presets.py`: FTMO, FundedNext, The5ers, FundingPips, E8, each with its rules page (`source_url`) and `checked_on` 2026-12-22; a field the page did not state stays None. A preset only fills the form; nothing changes until Save. Rule tracker (target, trading and profitable days, best-day share, largest lot, weekend holds, news rule, live loss levels) `GET /prop/{account}/tracker`; cost ledger (fees, resets, payouts, refunds, ROI) `/prop/ledger`, writes PC only. Prop firm panel (`PropTracker.tsx`) | pytest `test_prop_presets.py`; browser `ui_trade_side.mjs` |
| Trade copier | `copier.py`, off by default: only master positions opened after it is turned on are copied (never late past `max_delay_s`); every copy is a normal `Engine.place` through the follower's own risk rules; sizing by follower risk % or a lot multiplier; idempotent client ids (comment tag `cp-…`) with the link row written before the send; a refused copy is never retried; proportional partial closes; stops tightened with the master and widened only when the master widened and the follower's rules allow, never removed; prop accounts need `allow_copy_trading`; per-follower symbol map. Copier panel (`Copier.tsx`); config PC only | pytest `test_copier.py`; browser `ui_trade_side.mjs` |
| Settings fix | re-saving an account in ⚙ Settings no longer resets its risk rules and prop rules | browser `ui_trade_side.mjs` |
| Hotkeys and chart orders | `TradeHotkeys.tsx` + `hotkeyRules.ts` (order ticket > Hotkeys tab): buy, sell, flatten, BE, cancel pendings, reverse; unbound until he binds them, clashes refused, armed per account per window for the session only, LIVE/PROP need the typed word and the one-click lot cap, ignored while typing. `ClickPlace.tsx`: ⊕ Place order or Alt+click puts a limit or stop at the clicked price with the engine's risk preview and a confirm. Dragging a pending line to change its entry is not offered (the adapters modify SL/TP only; cancel-and-replace is not atomic) | unit `hotkeyRules.test.ts`; browser `ui_hotkeys.mjs` |
| Unknown orders | `order_resolve.py`: `GET /orders/unknown`, `POST /orders/{account}/{cid}/resolve` (executed / not executed; "not executed" refused while the engine sees the order's tag; kept as a risk event; PC only); `UnknownOrders.tsx` banner | pytest `test_order_resolve.py` |
| Small UI | Pine editor light theme; AI settings checkbox for a remote embeddings server (off by default; it warns that documents then leave the PC) | browser tests |
| Market-data store | `datastore.py`: `marketdata.db` (SQLite WAL), M1 bars and ticks per broker source and broker symbol, paged backfill, coverage, gaps/spikes/invalid bars reported and never repaired, retention, live quote recorder; backtests use it when it covers the range. Data manager panel. Limits: MT5's "Max bars in chart" still caps the first backfill; the Exness API adapter gives bid-only ticks | pytest `test_research2.py`; browser `ui_research2.mjs` |
| Backtest realism | `realism.py`: variable spread per entry from stored quotes or an hour-of-day profile, real-tick stop/target fills, costs listed. Optimise, walk-forward and forward tests still use the fixed spread; broker-vs-broker compare is open | pytest `test_research2.py` |
| Repaint check | `repaint.py` (rule strategies: full history vs growing prefixes, repaint vs future data, warm-up), `POST /backtest/repaint`; Pine: `lib/pineRepaint.ts` runs the script on truncated copies in its own worker; Strategy tester buttons | pytest `test_research2.py`; unit `repaintCheck.test.ts`; browser `ui_research2.mjs` |
| Forward tests | `forward.py`: shadow (no orders) or paper (sends only to a simulator account, checked on every send), resumes after a restart, compare with the backtest of the same period; `/forward/*` | pytest `test_research2.py` |
| Order flow | `orderflow/recorder.py` (sessions on disk, size caps, retention), `backfill.py` (Binance aggTrades), `replay.py` (0.25x-60x, seek), `analytics.py` (stacked imbalances, naked POCs, unfinished auctions, walls, absorption hints), `venues.py` (Bybit and OKX public streams, multi-venue heatmap, spot vs perp CVD); ReplayBar, FlowTools, MultiVenue; `docs/ORDERFLOW.md`. Not run against the live feeds: Binance, Bybit and OKX are blocked in this sandbox | pytest `test_orderflow_extras.py`; unit `orderflow2.test.ts`; browser `ui_orderflow2.mjs` |
| AI | prompt caching (Anthropic `cache_control`, cached tokens priced at the cache rate); context compaction (`ai/compaction.py`); quarantined news reader (`ai/newsreader.py`, closed-list fields only); Brier score by model and by skill; proposal outcomes with shadow trades for rejected ones (`ai/outcomes.py`); scheduled morning brief (`ai/brief.py`: read-only tools, budget-checked, history, bell, Telegram; settings and "run now" PC only; runs inside the engine process that the app starts; a missed run catches up within 3 hours of the next start); per-figure source marks and a hash-chained audit log with Verify (`ai/audit.py`); phone chats can't store memory, notes or alerts directly (they become Confirm cards, confirmed on the PC); Bangla/Banglish search (`ai/translit.py`, trigram index). Per-route models and sqlite-vec added later the same day (see below) | pytest `test_ai_build2.py`; browser `ui_ai2.mjs` |
| Journal | `journal_media.py` (entry/exit chart pictures under `<data folder>\journal_media`), `tilt.py` (tilt meter, informs only), `missed.py` (missed trades, outcome from M1 bars), `journal_review.py` (exit efficiency, weekly review per ISO week), `journal_routes.py`; `Journal2.tsx`, own-trade replay on the chart. The AI's `query_journal` reads the weekly reviews (added later the same day) | pytest `test_journal_upgrade.py`; unit `journalMetrics.test.ts`; browser `ui_journal2.mjs` |
| Updates | `scripts/update.ps1`, `scripts/update.sh`, `tt_engine/updater.py`: refuse on local changes and while positions or pendings are open (unless `-Force`), stop the app, pre-update backup, fast-forward, packages, rebuild, tests, rollback to the previous commit on failure (database only with `-Restore`). The .sh is tested on temp git repos; the .ps1 was not run (no PowerShell here) | pytest `test_update_script.py` |
| Chart bench | `tests-ui/bench_chart.mjs`: 10k and 100k M1 bars, 12 indicators, FPS, p50/p95/worst frame, heap; the numbers only mean something on his GPU. Still open: 8-hour soak, startup and tick-to-paint (BitLocker check added later the same day) | run on the PC |
| Test fix | two older test files (`test_reliability.py`, `test_review_fixes.py`) now set the simulator clock (T0) per engine, so the full suite passes in one run | pytest |

Added later the same day (2026-12-22, second round):
- News lock for own accounts (`news_lock.py`, risk rules, off by default): refuses new orders on affected currencies inside the window; tightening and closes always pass; optional pre-news flatten (off by default) also cancels pendings on those symbols, at most 3 tries, survives restarts. Calendar down = lock off with a visible warning (also for prop accounts; fail-closed for prop is his decision). Tests `test_news_lock.py`.
- BitLocker check in doctor (read-only `Get-BitLockerVolume`, then `manage-bde`; WARN if the data drive isn't encrypted, INFO if it can't be checked). Tests `test_doctor_bitlocker.py`.
- AI model per kind of work (chat, deep, news, summaries, brief, evals) with per-route spend and daily caps (`ai/model_routes.py`); a live (paid) eval run now needs an explicit choice. sqlite-vec index for knowledge search (same results as the scan, falls back to the scan if it can't load; status in AI settings). `query_journal` reads weekly reviews. Tests `test_ai_route_models.py`, `test_ai_vec_index.py`, `test_ai_weekly_review_tool.py`.
- Totals after this round: engine 597 passed, desktop unit 110 passed; browser ui_reference, ui_manage, ui_hotkeys, ui_journal2, ui_ai_settings, ui_trade_side, ui_ai, ui_ai2 pass. PARITY: 404 items, 385 ✅, 13 🟡, 0 🔧, 6 ❌.

New tests: engine `test_exposure`, `test_prop_presets`, `test_copier`, `test_order_resolve`, `test_research2`,
`test_orderflow_extras`, `test_ai_build2`, `test_journal_upgrade`, `test_update_script`; desktop unit `hotkeyRules`,
`orderflow2`, `repaintCheck`, `journalMetrics`; browser `ui_trade_side`, `ui_hotkeys`, `ui_research2`, `ui_orderflow2`,
`ui_ai2`, `ui_journal2`; bench `bench_chart.mjs` (PC only).

Engine tests: 524 passed · Desktop unit: 102 passed · Browser: ui_reference, ui_tester, ui_journal, ui_manage, ui_trade_side, ui_hotkeys, ui_research2, ui_orderflow2, ui_journal2, ui_ai_settings all pass with no page errors (ui_ai2 passed in its own run)

Security review (same day, 11 fixes, tests in engine/tests/test_security_review3.py and desktop/test/copierRules.test.ts): MT5 failed position/order reads now raise instead of reading as flat; copier switch-on, master change and new follower now ask (live/prop named as real money); copier waits when the master clock can't be read; a send that fails before the broker is final (no retry loop); four more pruning/spending routes PC-only; the phone gateway now sets X-TT-Remote itself and drops the client's copy; route matching ignores method case and trailing slash; audit chain catches forged unhashed rows and a removed head; journal PUT can't rewrite screenshot lists; media served with nosniff + sandbox CSP; Telegram token scrubbed from error logs; update script refuses option-like refs. Left by design: prop rules have no ceiling (PC-only), approved phones can approve new devices.

Added to VERIFY-ON-PC below as 27-38.

## Phase 1: done in this container
| Area | What works | Verified how |
| --- | --- | --- |
| Risk engine | 1%/trade, 5% daily, 20% max DD, 3% total open risk, SL required, worst-case checks (every SL hit), prop daily/max loss (static/trailing, buffer), news lock, kill switch, locks, day roll, day-start rebuilt from deal history, stale-price guard (30 s) | 49 pytest tests |
| Orders | market/limit/stop/stop-limit, SL/TP, modify (any added risk re-checked like a new order), partial close, close all, break-even, group orders per-account sizing, idempotent `client_order_id`, unknown outcome reconciled by broker comment and blocks new orders until resolved | pytest + browser test |
| Accounts | one worker process per account (MT5 needs it), watchdog restart, simulator paper account | child-process test |
| MT5 adapter | initialize (portable, login), symbols, ticks, positions, orders, deals, bars, filling-mode fallback, server-time offset | fake MetaTrader5 module tests |
| Journal | deals -> trades, net, R multiple, MAE/MFE from M1 bars, notes/setup/rating, stats (win rate, PF, avg R, max DD) | pytest + UI |
| AI | providers: OpenAI-compatible (OpenAI, OpenRouter, Ollama, Gemini, own proxy), Anthropic, CLI subscription (`claude -p`, sandboxed); tools: account, quotes, bars, analysis (structure/BOS/CHoCH, S/R, FVG, sessions, liquidity, ATR), chart draw/set/clear/screenshot, Pine indicator run, propose_trade, journal; audit log, monthly budget cap; no order tool; chat bound to one account | pytest + browser test with mock LLM |
| UI | Vela workspace chart (70+ indicators, 79 drawing tools, replay, multi-chart), engine data provider with live candles, order ticket with live risk preview, positions (close/part/BE/cancel), SL/TP lines on chart (drag to move), journal, AI chat + proposal cards, watchlist, settings (MT5 accounts, AI keys -> Windows Credential Manager), 3 workspaces (Chart/Market/Quant) with saved layouts, Ctrl+K command bar, kill switch, new window per monitor, phone layout + PWA manifest | headless Chrome tests (`tests-ui/`) |

## Phase 2: research, parity and order flow (done here)
| Area | What works | Verified how |
| --- | --- | --- |
| Parity | 39 native indicators, 9 chart types (Renko, Kagi, P&F, line break, range, hollow, volume candles, HLC area, high-low), 19 drawing tools added on top of Vela | 23 unit tests + headless Chrome, no errors |
| Alerts | price/indicator/drawing/custom JSON conditions, on tick or bar close, once/once per bar/every time, expiry; in-app toast + sound, Telegram (token in Credential Manager), https webhook | pytest + browser test |
| Backtester | JSON rule strategies, next-bar-open fills, 1-minute bar magnifier for SL/TP order, 1% risk sizing like the live ticket, spread and commission, metrics + equity + trades; Pine v5/v6 strategies run on the chart (PineTS in a worker) | pytest + browser test |
| Market | screener with technical rating, ForexFactory calendar feeding the news lock, RSS news, currency strength + pair heatmap | parser tests; live feeds VERIFY-ON-PC |
| Order flow | Binance spot/USD-M futures public streams (free), documented diff-depth sync with gap resync, footprint bid x ask with diagonal imbalances and POC, depth heatmap with trade bubbles, DOM ladder with traded volume, delta, CVD, simulator source; "Order flow" workspace | 7 pytest + 3 unit tests + browser test (worst frame 17 ms) |
| Workspaces | Chart, Market (Bloomberg-style), Quant, Order flow | browser tests |
| Rithmic | CME futures order flow through async_rithmic (market data only), settings + Credential Manager password | parsing tests; live login VERIFY-ON-PC |
| Remote + PWA | gateway on 127.0.0.1 for Tailscale Serve: TOTP sign-in with replay and rate limits, new devices approved on the PC, HttpOnly/SameSite cookies, origin checks, settings/secrets never writable remotely, trading off unless allowed, kill switch always; service worker app shell | 5 pytest + phone-size browser test (login, approve, app loads, order refused) |
| More parity | seconds (5S) and tick (100T) charts from MT5 tick history, indicator on indicator, crypto derivatives panel (funding, OI, long/short, taker ratio, basis), liquidations on the heatmap, TPO market profile | 85 pytest + 28 unit tests + browser tests |
| PC tools | `tt_engine.verify` (read-only checks), `tt_engine.bench` (demo-only latency), agent runbook for any coding agent (AGENTS.md, docs/PC_SETUP_AGENT.md) | pytest + simulator runs |

## 2026-12-21 evening: reference terminals, risk protections, backtest analytics, journal import
Built after studying the Pravex chart, the Exness Web Terminal and Junait's TradingView chart (look only), and
the open-source survey (`docs/OPEN_SOURCE_SURVEY.md`).
| Area | What works | Verified how |
| --- | --- | --- |
| Order form (Exness-style) | Regular form / One-click modes; size by risk % or fixed lots; SL/TP in price, pips, money, % equity or R (money and % equity with fixed lots, R for TP); +/- steppers; spread in pips; margin and pip value preview from `POST /plan`; "Send to order form" from the Calculator fills it, Buy/Sell still pressed by hand; live accounts still ask before sending | browser test `ui_reference.mjs` |
| One-click | Sell / lots / Buy strip on the chart; per-account switch, lots, SL/TP pips; off by default; a live account needs its own extra switch; every click still passes the engine's risk checks (SL required, 1% / 5% / 20%) | browser test |
| Positions | Open / Pending / Closed tabs; Close all split button: close profitable, losing, buys, sells, this symbol, cancel pendings (`POST /accounts/{id}/close_all` with a filter); inline SL/TP edit, BE, partial close, pips column | pytest + browser test |
| App chrome | Status bar: equity, free margin, balance, margin, margin level, leverage, total P/L, loss-streak pause and symbol cooldown notices, Vela credit link. Bell with filters (fills, closed, risk, alerts). App menu: light/dark theme, sounds, shortcuts sheet (Ctrl+/), export/import workspace (keys that look like secrets left out) | browser test |
| Technicals (Pravex-style) | Technicals workspace (Alt+5): summary, oscillator and MA gauges, timeframe tabs, ratings across timeframes, rating history, pivots (Classic, Fibonacci, Camarilla, Woodie, DM); engine `technicals.py` from the broker's own bars | pytest + browser test |
| Calculator | long/short, risk % or money, ATR and % SL presets, up to 4 targets, leverage, commission, stop-out level, break-even, "if price goes to" table, draw the plan on the chart; engine `planner.py`. Pip rule: 1 pip = 10 points on 3/5-digit quotes and on 2-digit gold (XAUUSD $1 = 10 pips), else 1 point | pytest + browser test |
| Trader indicators | from Junait's TradingView chart, our own code: EMA stack, EMA 9/15 cross with 200 filter, UT Bot style ATR trail, MTF EMA200 trend panel (ADX, score, signal), MTF EMA alignment, FX strength ranking from 28 pairs | unit tests + browser test |
| Pine library | 18 classic strategy templates added: 28 templates (26 strategies, 2 indicators), all compile and run in the browser test. If `public/pine-worker.js` is missing the app shows a toast: run `npm run pine-worker` in `desktop/` | browser test |
| Risk protections | optional pause after N losing trades in a row (`max_losses_in_row`, `pause_minutes`) and same-symbol cooldown after a loss (`symbol_cooldown_minutes`); off by default; edited live per account in ⚙ Settings > Risk rules (`PUT /settings/accounts/{id}/risk`), never looser than `risk_ceiling` in settings.json | pytest |
| Backtester | slippage, `swap_long`/`swap_short` per lot per night, `triple_swap_weekday` (Wednesday default), costs listed in the tester. `optimize.py`: sweep heatmap (up to 2 params, 400 runs) and walk-forward (folds, in-sample %, efficiency), `POST /backtest/optimize`. `montecarlo.py`: bootstrap or shuffle, R-based compounding, percentiles, chance of hitting the DD limit and of reaching a prop target first, `POST /backtest/montecarlo`; Monte Carlo panel under every backtest result (Pine and rule) | pytest + browser test `ui_tester.mjs` |
| Journal | MT5 History report import (HTML UTF-16 or CSV) into a separate source `import:<label>`, P&L calendar, breakdown by setup/symbol/weekday/hour/side/plan, playbooks with a rule checklist per trade; routes under `/journal/*`. UI: Trades / Calendar / Breakdown / Playbooks tabs with an Import statement button (UI landing now; browser test `ui_journal.mjs` to follow) | pytest (`test_statement.py`) |
| Licences | survey in `docs/OPEN_SOURCE_SURVEY.md`. Rule kept: no GPL/AGPL code copied into the app; PineTS (AGPL) runs unmodified as a separate worker for personal use only; Vela credit shown in the status bar | review |

Tests now: engine 119 pytest (`cd engine && python3 -m pytest -q`), desktop 34 unit tests (`npm test`), browser tests
`tests-ui/ui_reference.mjs` and `tests-ui/ui_tester.mjs` (plus the earlier ones; `ui_journal.mjs` coming).

Only verifiable on Junait's Windows PC (added to the list below as 13-16): MT5 Exness demo connection for the new
panels (Technicals and Calculator on real broker bars, tick_value for margin and pip value), statement import with a
real MT5 History report, Rithmic, and one-click on a live account (only if Junait wants it; the agent never tests it).

## 2026-12-21 night: review fixes, AI, Exness API, money protection, reliability
| Area | What works | Verified how |
| --- | --- | --- |
| Review fixes | NaN and infinity refused in every request model and JSON body; the risk check fails closed on any non-finite number. Monte Carlo has a total size cap. Symbol cooldown is keyed by the broker symbol too (either name blocks). A loss counts toward the loss streak at once, before the journal loop runs. Each account's broker calls run on its own executor; backtest sweeps, Monte Carlo and imports run in a separate research pool and a second heavy job gets HTTP 429 while one runs. Walk-forward efficiency is per bar, with 500 warm-up bars before each test window. Hostile statement rows (NaN, huge numbers, oversized CSV fields) are skipped. Bulk close: "buys", "sells" and "this symbol" close positions only and leave pendings alone. Partial close input is validated (above 0, below the position's volume). The order ticket waits until the SL/TP unit conversion is fresh before sending; pip size comes from the engine. Light theme fixes | pytest `test_review_fixes.py`; unit tests `desktop/test/tradeRules.test.ts` |
| One-click hardened | the "armed" switch lives only in this window's memory: off after a reload, in a new window and after a workspace import (an import never arms it); turning it off in one window turns it off in all; LIVE and PROP accounts need a second switch with the word LIVE or PROP typed, also session-only, and a max lots per click | unit tests `tradeRules.test.ts` (the browser test `ui_reference.mjs` covers one-click on Paper only) |
| AI: knowledge base | SQLite FTS5 BM25 search over ~800-character chunks (title words weigh more; LIKE fallback without FTS5); optional Ollama embeddings (`nomic-embed-text` by default) make it hybrid with rank fusion; 6 seeded docs (his risk rules, pip convention, Exness costs, top-down method, prop rule types, his TradingView setup); import, pin, edit, restore | pytest `test_ai_knowledge.py` |
| AI: skills, memory, instructions | 8 versioned skills in `ai/skills/` (market analysis, risk check, prop-firm guard, trade review, journal review, strategy research, indicator builder, morning brief) with edit, version history, revert and reset; long-term memory stored only with his own words as evidence and never anything that looks like a password, key or account number; custom instructions with a default and an analysis provider | pytest `test_ai_skills_memory.py` |
| AI: grounding and tools | system prompt assembled from instructions, memory, skills and knowledge, with every tool/news/KB text wrapped in `<<<DATA … <<<END DATA>>>` blocks; numeric grounding check after each answer (numbers must come from tool results, the prompt's knowledge or his messages), one automatic revise round, remaining numbers marked unverified; new tools `get_news`, `market_clock`, `get_risk_rules`, `walk_forward`, `monte_carlo`, `save_analysis`, `analysis_track_record`; analysis cards; analyses scored after their horizon from broker bars with a Brier score | pytest `test_ai_p0.py`, `test_server_ai.py` |
| AI: safety and cost | capability rule: an alert, memory or note runs at once only when the model quotes his words from this turn, otherwise it waits as a Confirm card (`/ai/pending`, expires after a day); cost per answer; daily budget cap beside the monthly one; provider fallback chain ending at a local Ollama provider; MT5 safety box in AI settings (`/ai/mt5-safety`); still no order tool | pytest `test_ai_p0.py`, `test_server_ai.py` |
| AI: deep analysis and evals | Deep analysis (on demand): bull, bear and risk passes with read-only tools, then a judge that writes the plan and an analysis card; a cost estimate is shown first (`GET /ai/deep/estimate`). Evals: offline cases (scripted model, real loop and tools) and live cases on a real provider (grounding, right tools, refuses orders, Bangla, SL within 1%, injected text inert), dry-run toolbox, run history (`/ai/evals/history`). AI settings screen for all of it | pytest `test_ai_evals_routes.py`; browser tests `tests-ui/ui_ai.mjs`, `tests-ui/ui_ai_settings.mjs` |
| Brokers: Exness Trader API | `brokers/exness_api.py`, platform `exness_api`: Ed25519-signed REST and two WebSocket streams, Gateway → Access Point discovery, idempotency keys, local rate limits, timed-out orders checked before any resend. Demo is the default; live needs three switches (environment live, account type live, "Allow live trading") and the account's own demo flag must match. API key and private key only in Windows Credential Manager (`exness_api:<account id>`). Details: `docs/BROKER_APIS.md`. Vantage has no retail API and runs through MT5 | pytest `test_exness_api.py`, `test_exness_api_fake.py` (fake server); real API VERIFY-ON-PC |
| New engine packages | `cryptography` (request signing) and `websockets` (streams) in `requirements.txt`: run `pip install -r requirements.txt` again after pulling | install |
| Prop-firm live equity guard | every refresh compares floating equity with the firm's daily and max-loss floors, using the firm's own reset time (zone offset, EU/US daylight saving, hour). At `warn_at_fraction` (0.6) one warning; at `buffer_fraction` (0.8) pendings are cancelled, positions closed and the account locked, once; at most 3 close attempts 10 s apart, then a "close the rest by hand" alarm. **Behaviour change: `live_guard` is on by default for every prop account**, so a prop account now flattens itself at the buffer. The lock lasts until the firm's day rolls | pytest `test_guard_prop.py` |
| Own daily-loss guard | with `close_positions_on_daily_limit` on, the same live guard flattens and locks at the own daily limit (off by default, as before) | pytest `test_guard_prop.py` |
| Day start and tick value (review finding 11) | a day start taken on a weekend start (stale tick, broker offset not confirmed) is marked provisional and corrected once the broker clock is confirmed; trades are re-timed; `tick_value` of symbols in use is re-read every 5 minutes | pytest `test_guard_prop.py`, `test_mt5_adapter.py` |
| Away alerts | `/settings/notify`: app and Telegram (same bot token as price alerts, only the chat id stored here) for margin level (below 150% default), drawdown/daily warnings, locks, broker disconnect (after 60 s) and back online, position without SL (after 30 s), guard actions, trade-manager failures; each condition once per cooldown (30 min), survives a restart | pytest `test_guard_notify.py` |
| Trade manager | `trade_manager.py`: auto break-even (trigger in R or pips, offset), trailing by pips, ATR or swing high/low (start in R or pips, minimum step), up to 5 partial take-profits by price or R with SL to BE after TP1, OCO pairs of pending orders (`POST /orders/oco`), per-account default rules for new positions (`/manage/defaults/{account}`). Only ever tightens the SL, never removes the broker-side SL, respects the broker's stops level, goes through the same risk checks, saved in SQLite so a restart resumes it and never closes the same partial twice, backs off and switches an action off after repeated rejections | pytest `test_trade_manager.py` |
| Trade manager and guard UI | Manage button and modal on each row of Positions (break-even, trailing, TP ladder); guard bar showing how close equity is to each limit; ⚙ Settings > Notifications (Telegram chat id, thresholds, kinds) and > Backups (list, back up now, restore with RESTORE typed); the start-up report shown after start | browser test `tests-ui/ui_manage.mjs` |
| Remote gateway | phone access can never make or restore backups, change AI instructions, routing, embeddings, MT5 safety or skills; trade-management and OCO routes count as trading (refused unless trading is allowed on the PC) | pytest `test_remote.py` |
| Backups | nightly after 03:00 (or at the next start), 14 kept, SQLite online backup checked with `PRAGMA integrity_check`, settings.json without secrets, a copy before a schema change and before every restore; restore needs `RESTORE` typed; CLI `python -m tt_engine.backup list/now/restore` | pytest `test_backup.py` |
| Restart safety | engine.log rotates (10 MB, 5 parts); `engine.lock` allows one engine per data folder; start-up reconciliation report (`GET /reliability/startup_report`: positions/pendings without SL, opened outside the app, closed while off, unknown orders, locks); no-SL Risk alarm at start and later after a grace; Windows kept awake while any position is open (SetThreadExecutionState) | pytest `test_reliability.py` |
| Electron | single instance (a second start focuses the open window), renderer crash reload (3 times in 5 minutes, then it asks), hang dialog, window position and size remembered, `desktop.log` | no automated test here; VERIFY-ON-PC 25 |
| doctor | `mt5-mcp-server` check (FAIL while MT5's internal MCP server listens) and `mt5-ai-trading` reminder until `--ack-mt5-ai` (every 30 days and after a new terminal) | pytest `test_reliability.py` |
| CI | `.github/workflows/ci.yml`: Windows and Linux, engine tests, doctor (report), desktop type check, unit tests, Pine worker, production build, Electron main syntax, `pip-audit` and `npm audit` as reports. Not run on GitHub yet; branch protection for `main` is Junait's own GitHub setting | not run yet (VERIFY-ON-PC 26) |

Tests now: engine 288 pytest (`cd engine && python3 -m pytest -q`), desktop 45 unit tests (`npm test`: chart types 6,
indicators 18, order flow 4, trading-panel rules 11, trader indicators 6), browser tests `tests-ui/ui_ai.mjs`,
`ui_ai_settings.mjs`, `ui_manage.mjs` (trade manager, guard bar, Notifications, Backups, start-up report) plus the
earlier ones.

Added to VERIFY-ON-PC below as 17-26.

## Measured here (simulator, headless Chrome with software GL)
- Order API round trip (risk check + send + refresh): 3-5 ms. Chart first paint after load: 0.7-0.9 s. Idle frame rate 55-58 fps on software rendering (a real GPU will be higher).
- Not yet measured: 100k-bar pan/zoom fps on his GPU, tick-to-paint on MT5, click-to-terminal on MT5.

## VERIFY-ON-PC (needs Windows, MT5 or Junait's accounts)
1. MT5 connect with portable terminal, login, and the server-time offset (Exness UTC+0; prop firms often UTC+2/+3).
2. Order send/modify/close on an Exness demo: filling modes, deviation, retcodes, comment = client id.
3. 100 demo orders to measure real latency (UI -> engine -> terminal -> broker).
4. Windows Credential Manager storing MT5 passwords and AI keys (keyring).
5. Electron packaging (`npm run dist`) and the engine start from the app.
6. `claude -p --tools ""` flag on his installed Claude Code version (CLI provider).
7. Day-start rebuild from deals at the broker's day boundary.
8. Live Binance order flow (blocked from this build container): `python -m tt_engine.verify orderflow`.
9. Calendar and news feeds (also blocked here): `python -m tt_engine.verify feeds`.
10. Packaged exe on Windows (`npm run dist`). The app:// loading, engine start and Pine worker were checked here in Electron on Linux.
11. Rithmic live data with his login (docs/RITHMIC.md).
12. Remote access through Tailscale from his phone (docs/REMOTE.md).
13. Technicals, Calculator and the order form's margin / pip value on an Exness demo (real tick_value, gold 2-digit pips).
14. Statement import with a real MT5 History report (HTML, UTF-16) from one of his accounts.
15. Loss-streak pause and symbol cooldown on the Exness demo (set small values in ⚙ > Risk rules, then set them back).
16. One-click on a live account: Junait's own choice and test only; agents never turn it on or click it.
17. Exness Trader API on a demo/trial key: Junait creates the key in Personal Area > API Management and types the key
    id and private key into ⚙ himself; then balance, symbols, ticks, one 0.01 order with SL, modify, partial close,
    close, journal row, all matching the Exness web terminal (`docs/BROKER_APIS.md` "Verify on the PC").
18. Prop equity guard against the firm's own dashboard at the firm's day change: day-start balance/equity, daily
    floor and max-loss floor match; the reset happens at the firm's hour, not the broker's.
19. Trade manager on the MT5 demo: break-even, trailing (pips/ATR/swing) respect the broker's stops level (no
    "invalid stops" retcode loops); a partial take-profit keeps the same position ticket; a restart resumes rules.
20. OCO around a news event on the demo: two pending orders paired, one fills, the other is cancelled.
21. Weekend start: start the app on a Saturday or Sunday; the day start is marked provisional and corrected after
    the market opens (compare with MT5 History).
22. Telegram away alerts with his bot token and chat id (he types both): margin, disconnect, no-SL messages arrive once.
23. Backups and restore on his PC: nightly folder appears, `backup list`, restore test only with his yes.
24. Keep-awake: `powercfg /requests` lists the engine while a demo position is open, not after it closes.
25. Electron: single instance, renderer crash reload, window state (packaged exe and dev).
26. CI on GitHub: first push runs `ci.yml` green on Windows and Linux; branch protection is his choice.
27. Trade copier with two MT5 demo accounts (his yes): master open, partial close, SL tighten and widen, close, and an
    app restart in between; each follower copy appears once, with comment tag `cp-…`, and the follower's risk rules decide.
28. Trades-per-day caps near the broker's midnight: the count resets on the MT5 server day, not the PC's day.
29. Broker symbol suffixes (`XAUUSDm` and the like) in the exposure caps and the copier's symbol map: the right
    currency and asset class are counted and the follower gets its own symbol.
30. Prop presets: open each firm's source page and compare it with the preset before relying on it (checked 2026-12-22).
31. Layouts saved before this update don't show the new panels (Prop firm, Copier, Data manager): Reset layout or
    Ctrl+K opens them.
32. Order flow live feeds: Binance record/backfill/replay, Bybit and OKX in the multi-venue panel (blocked here).
33. Hotkeys and click-to-place on the Exness demo (his yes): bind, arm, buy/sell/flatten/BE/cancel/reverse, one limit and
    one stop by click with the risk preview; disarmed after a reload.
34. Journal screenshots with real MT5 fills: entry and exit pictures on the trade; exit efficiency and replay match
    MT5 History.
35. `scripts\update.ps1` once on his PC (his yes), first on a clean checkout with nothing open (there is no dry-run
    switch): refuses while positions are open, makes the backup, runs the tests, rolls back on a failure.
36. `bench_chart.mjs` on his GPU: p95 frame at most 16.7 ms at 10k bars and 33 ms at 100k.
37. Morning brief: schedule set in AI settings on the PC; it runs at that time while the app is open and arrives on
    Telegram (bot token and chat id typed by him).
38. MT5 "Max bars in chart" (Tools > Options > Charts) raised for a deeper first backfill of the market-data store.
39. MT5 empty reads: with no positions and no pendings, the terminal must answer an empty list (not a failure), or the engine now reports a broker error. Also check `history_deals_get` with no deals returns an empty tuple.
40. Copier switch-on on the PC shows the confirm naming any live/prop follower as REAL MONEY.
41. BitLocker check in `python -m tt_engine.doctor` on Windows: OK, WARN or INFO matches what Windows shows for the data drive.
42. AI settings > Knowledge > Semantic search shows the sqlite-vec index as loaded after `pip install -r requirements.txt`.
43. News lock with the live ForexFactory calendar: the top bar shows the next lock; on a demo, an order inside the window is refused; the pre-news flatten only if he switches it on.
44. AI settings > Providers > Claude Code: after Junait installs Claude Code and logs in himself with his Pro/Max account (`claude` once), the card says "CLI found on this PC", Add and test says Connected, and a chat on it answers (and can call a tool through the text protocol). Check that `claude` used the subscription, not an API key.
45. Codex CLI with ChatGPT login (he runs `codex login` himself): Add and test says Connected with the model empty; a model from his plan also works.
46. Gemini CLI with Google login (he runs `gemini` himself): Add and test says Connected; check that `-e none` and `--allowed-mcp-server-names tt-none` are accepted by his version (if not, the test shows the CLI's error).
47. One API key test (he types the key himself, for example OpenAI, Anthropic or Gemini): Connected; the key is not in settings.json; a wrong key shows "API key গ্রহণ হয়নি".
48. Ollama: with Ollama running and a model pulled, the card says "Server is running" and Add and test says Connected; with Ollama stopped the test says the server is not reachable.
49. Fallback order: stop Ollama (or use a wrong key) on the first provider: the chat answers from the next one and the reply names who answered and why.
50. FreeLLMAPI Test connection: after Junait installs the FreeLLMAPI app himself (Microsoft Store) and adds his own free provider keys in its dashboard, the card says "Running on port 31415" (3001 for Docker); he pastes the unified key; Test says Connected and names the model that answered; a chat answer shows the "answered with" note.
51. Antigravity CLI Test connection: after Junait installs `agy` and signs in himself (`agy login`), the card says "CLI found on this PC" and Test says Connected; check that his `agy` version accepts `--settings <file>`, `--sandbox`, `--disable-slash-commands` and stream-json input (if not, the test shows the CLI's error), and that a run in the empty folder does not stop at a trust question (WAITING).
52. Execution quality with real Exness demo fills (his yes for each order): send a few market orders on gold from the
    order form, then Journal > Execution shows them under Real with round trips in tens to hundreds of ms, slippage
    in pips that matches fill minus the quote at the click in MT5 History, and any order the broker refused
    (requote, market closed) listed under its MT5 code. A wick alert on a demo chart: a level just above the price fires on a spike even if the close
    is back below by the next check.
53. Tray keep-alive on Windows with the packaged exe and in dev: closing the window leaves the tray icon and the
    balloon "Trading Terminal is still running" once; the engine's python process stays (Task Manager) and the equity
    guard keeps refreshing (`engine.log`); tray Open and a second start bring the window back; tray Quit with a demo
    position lists it and Cancel keeps everything; Quit confirmed ends `python.exe` within 15 s with "engine stopped
    (graceful)" in `desktop.log` (not "killing it"); ⚙ > Window "Quit when the window closes" makes Alt+F4 ask the same.
54. Accounts without restart with a real MT5 demo terminal: add the account in ⚙ (Save and connect) while the app runs:
    Connecting…, then Connected within the terminal's start time, and it trades from the order form; a wrong terminal
    path shows "Error: …" with MT5's reason; change the server or terminal path: only that account reconnects (the
    other accounts' status stays Connected); a new password with Save reconnects it; Disable with a demo position
    lists the position and, confirmed, leaves the position at the broker with its SL (MT5 shows it) while the app
    stops showing the account; Enable brings it back with the position.
55. Pending order drag on an Exness demo (his yes for each step): place a buy limit with SL/TP on gold below the
    market, drag its dotted entry line on the chart a little lower, check the confirm (new risk, SL/TP moved with it),
    Confirm; MT5 Trade tab shows the same ticket at the new price with SL/TP moved and its expiry unchanged. Escape on a
    second drag leaves it in place. Also with the Exness Trader API account if he uses it.
56. Bracket template on an Exness demo (his yes for the order): pick a template (e.g. SL 30 pips, 50% at 1R, 50% at
    2R, break-even at 1R) on the order form, buy 0.01 on gold; Positions shows the Managed badge with the template's
    rules; when price reaches 1R, half closes once (MT5 History) and the stop moves to break-even.
57. Setup checklist on Windows: ☰ > Setup checklist (or Ctrl+K "checklist"). MT5 terminal found = OK for each MT5
    account; the demo account item says Connected while MT5 runs; "MT5 AI Assistant trading and MCP server off" says
    what `python -m tt_engine.doctor` says (needs you until `--ack-mt5-ai`; FAIL if MCP port 22346 answers); BitLocker
    shows the real state or "needs an administrator prompt"; Telegram **Send test** (his click) reaches his phone;
    the AI item turns OK after a Test connection in AI settings > Providers. Nothing in Settings changes by opening it.
58. What-if on his real Exness demo history (after a few closed trades): Journal > What-if, Last 90 days, presets BE at
    1R and TP 2R fixed, Run. Trades placed from this terminal replay ("no stop" only for trades placed in MT5 itself;
    try a fallback 1R in pips); spot-check one trade's alternative exit on the M1 chart (stop or target hit first);
    "no data" only where the broker has no M1 bars (Data manager > Backfill fills them).
59. Windows notification on his PC: hide the app to the tray, let a demo price alert fire; a Windows notification shows and clicking it opens the Alerts panel; quiet hours hold it back.
60. Chart alert line and position tool on a demo chart: Alt+A on gold makes the alert, drag moves it; a Long Position drawing > Place order from this plan shows the preview (his yes before Place).
The agent runbook with exact commands and PASS checks for all of these: `docs/PC_SETUP_AGENT.md`.

## Review pass (fresh-context subagent, 15 findings)
Fixed: pending-order SL widening bypassed risk (1); SL widening ignored daily/DD/prop/lock (2); unknown send result could duplicate (3, comment + reconcile + block); AI could pick another account and the card hid it (4); 1%-exact market orders refused after one tick (5, `max_volume`); ticket could send a stale lot (6); stale tick sizing (7); group order abort (8); CLI provider unrestricted (9); MT5 pending filling fallback and stop-limit modify, "keep" semantics for SL/TP (10); day start mid-day (12); double accept marked failed (13); chart lines after account switch + duplicate AI drawings across windows (14); orders without SL never allowed (15).
Open: (11) server-offset re-detection after a weekend start and instrument `tick_value` refresh for crosses and non-USD accounts (do in the MT5 phase).
Fixed 2026-12-21 night: (11) a weekend-start day start is provisional and corrected once the broker clock is confirmed, and `tick_value` of symbols in use is re-read every 5 minutes (VERIFY-ON-PC 21).
Known: the simulator resets its balance on restart while the stored peak equity stays, so the DD meter can show a little used on the paper account.

## Review pass 2 (fresh-context subagent, 8 findings, all fixed)
Binance spot sync dropped u == lastUpdateId too late and resynced without backoff (1); the latency bench could trade a prop challenge on a demo server: now needs the exact configured login and server, re-checked before every order (2); a remote device could release the kill switch (3); the Rithmic settings route could send another stored secret to any host: password ref fixed, rithmic.com only, MT5 refs fixed (4); device approval now expires after 10 minutes and uses a non-blocking banner (5); with remote.host set only that name and origin are accepted (6); static path check uses is_relative_to (7); a signed-out phone goes to the login page instead of reconnecting (8).

## Next
1. Phase 2 (MT5 on his PC): run the setup guide, connect an Exness demo, run the VERIFY-ON-PC list (1-51). Finding 11 is fixed in code; check it with item 21.
5. Still to build (see `docs/PRODUCT_GAP_RESEARCH.md` and `docs/AI_RESEARCH.md`): nothing from the lists that can be built here;
   8-hour soak; footprint display modes and filters; broker-vs-broker data compare. (Built 2026-12-22: exposure guard,
   prop presets and tracker, copier, hotkeys, market-data store, update script and the AI items in that section.)
2. Done: Rithmic connector (market data only), settings, `verify`/`bench` tools, packaging config, agent runbook.
3. Done: remote access + PWA (docs/REMOTE.md).
4. Seconds/tick timeframes on the main chart, packaging config, final review pass.
