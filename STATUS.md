# STATUS: Trading Terminal

Updated 2026-12-21 night (first written 14:15 UTC). Repo: github.com/hasanjunait2023/tradingterminal.junait (private). PRD: Claude Doc "Trading Terminal PRD". Parity tracker: `PARITY.md` (TradingView: 281 of 296 items present, 9 partial, 6 impossible without paid/closed data; with the reference-terminal, survey, trade-management, broker, AI and operations sections: 356 of 389 present, 12 partial, 15 still to build).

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
The agent runbook with exact commands and PASS checks for all of these: `docs/PC_SETUP_AGENT.md`.

## Review pass (fresh-context subagent, 15 findings)
Fixed: pending-order SL widening bypassed risk (1); SL widening ignored daily/DD/prop/lock (2); unknown send result could duplicate (3, comment + reconcile + block); AI could pick another account and the card hid it (4); 1%-exact market orders refused after one tick (5, `max_volume`); ticket could send a stale lot (6); stale tick sizing (7); group order abort (8); CLI provider unrestricted (9); MT5 pending filling fallback and stop-limit modify, "keep" semantics for SL/TP (10); day start mid-day (12); double accept marked failed (13); chart lines after account switch + duplicate AI drawings across windows (14); orders without SL never allowed (15).
Open: (11) server-offset re-detection after a weekend start and instrument `tick_value` refresh for crosses and non-USD accounts (do in the MT5 phase).
Fixed 2026-12-21 night: (11) a weekend-start day start is provisional and corrected once the broker clock is confirmed, and `tick_value` of symbols in use is re-read every 5 minutes (VERIFY-ON-PC 21).
Known: the simulator resets its balance on restart while the stored peak equity stays, so the DD meter can show a little used on the paper account.

## Review pass 2 (fresh-context subagent, 8 findings, all fixed)
Binance spot sync dropped u == lastUpdateId too late and resynced without backoff (1); the latency bench could trade a prop challenge on a demo server: now needs the exact configured login and server, re-checked before every order (2); a remote device could release the kill switch (3); the Rithmic settings route could send another stored secret to any host: password ref fixed, rithmic.com only, MT5 refs fixed (4); device approval now expires after 10 minutes and uses a non-blocking banner (5); with remote.host set only that name and origin are accepted (6); static path check uses is_relative_to (7); a signed-out phone goes to the login page instead of reconnecting (8).

## Next
1. Phase 2 (MT5 on his PC): run the setup guide, connect an Exness demo, run the VERIFY-ON-PC list (1-26). Finding 11 is fixed in code; check it with item 21.
5. Still to build (see `docs/PRODUCT_GAP_RESEARCH.md` and `docs/AI_RESEARCH.md`): exposure/correlation guard, prop-firm
   presets and rule tracker, trade copier, armed hotkeys, local market-data store, update script with rollback;
   AI prompt caching, context compaction, quarantined news reader, hash-chained audit log, proposal-to-trade tracking.
2. Done: Rithmic connector (market data only), settings, `verify`/`bench` tools, packaging config, agent runbook.
3. Done: remote access + PWA (docs/REMOTE.md).
4. Seconds/tick timeframes on the main chart, packaging config, final review pass.
