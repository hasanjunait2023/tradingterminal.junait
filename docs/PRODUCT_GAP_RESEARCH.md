# Product gap research: what this terminal still needs to be best-in-class

Date: 2026-12-21. Owner: Junait (forex/gold trader, Exness Pro + prop-firm MT5 accounts, CME order flow via
Rithmic, personal use, zero cost, Windows PC with remote PWA). Read with `STATUS.md`, `PARITY.md`,
`docs/OPEN_SOURCE_SURVEY.md` and `docs/AI_RESEARCH.md`; this file does not repeat them.

Method: "What we have" was checked in the code (`engine/tt_engine/*`, `desktop/src/panels`, `desktop/src/plugins`,
`desktop/electron/main.cjs`, `engine/tests`, `tests-ui`), not only in the docs. Claims about other products come from
their official help pages, numbered [n] in the source list at the end. Items marked **(secondary)** come from a
non-official page; **(not re-fetched)** means the URL is known but was not read in this pass.

In progress elsewhere (not counted as gaps here): an **Exness Trader API adapter** (second execution path beside
MT5) and **AI improvements** (knowledge base, skills, memory, evals; see `AI_RESEARCH.md`).

Effort: S = under a day, M = 1-3 days, L = a week or more. Licence rule kept: no GPL/AGPL code copied into the app.

## 1. Bottom line

Charting is at near TradingView parity (281 of 296 items, `PARITY.md`) and the pre-trade risk engine is stronger
than most retail terminals. The gaps are now in three places:

1. **What happens after the order is sent.** Best-in-class platforms manage the trade: auto break-even, trailing
   stops, partial take-profit ladders and OCO brackets (NinjaTrader ATM [1][2], cTrader server-side protections with up
   to five TP levels [6], Sierra Chart attached orders [13]). We have a manual BE button, partial close and dragged
   SL/TP lines, but no automation and no OCO (`grep` finds no trailing/OCO logic in the engine).
2. **Protection while nobody is watching.** Our daily/drawdown monitor locks the account, but flattening is only
   for our own daily limit and is off by default (`risk.breach_actions`). Prop-firm limits are checked before an
   order, not watched live against floating equity, although FTMO measures equity including open P/L [26].
3. **Operations.** No CI workflow (`.github/` holds only `copilot-instructions.md`), no database backup, no log
   rotation (`logging.basicConfig` to `engine.log`), no single-instance lock or renderer-crash handling in
   `main.cjs`, portable build only with no update path, and one open review finding (server-time offset and
   `tick_value` refresh) that affects daily-loss maths.

## 2. Area by area

### 2.1 Charting and drawing tools

| Best-in-class | We have (verified) | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| TradingView: full indicator/drawing set, alerts on drawings [23] | Vela + 39 native indicators, 9 extra chart types, 19 extra drawings, replay, multi-chart, sync groups; alerts on drawings (`conditions.py`) | Parity done. Remaining: own executions plotted on the chart from the journal (entries, exits, MAE/MFE box) like Tradervue charts [30]. **Build.** | S | Vela overlays | None |
| Quantower: one-click order placement on the chart [21]; TradeLocker: set SL before entry and see the risk [25] | Drag SL/TP lines of existing orders; one-click strip sends market orders | Click on a price to place limit/stop with the risk preview first. **Build** (part of 2.2). | M | own code | Mis-click: needs arming switch and preview |

### 2.2 Order entry and trade management

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| NinjaTrader ATM: preset stop + targets placed on fill; auto breakeven with offset; auto trail with trigger, frequency and step; BE + trail combined [1][2] | Manual BE, partial close, SL/TP edit; risk-sized ticket | **Trade-management engine**: presets per account/setup (BE at +x R with offset, trail by pips/ATR/swing, TP ladder of up to 5 legs with % each). Engine loop modifies the broker SL only in the tightening direction; risk re-check on every modify (already exists for widening). **Build.** | L | own code; MT5 `order_send` modify | MT5's own trailing stop runs in the terminal, not on the server, and stops when the terminal is off [8]. Ours will also stop when the PC is off, so the broker-side hard SL must always stay. |
| cTrader: server-side trailing, break-even and up to five TP levels [6][7] | none | Same as above; with the Exness Trader API adapter, check whether Exness offers anything server-side before building client-side. | — | — | Exness API scope unknown until the adapter lands |
| OCO and bracket entries (Sierra Chart OCO buy-stop/sell-stop with attached orders [13]; NinjaTrader OCO [1]) | Pending orders with SL/TP; no OCO | **Engine OCO groups**: two pendings, fill of one cancels the other; persisted in the DB so a restart resumes them. **Build** (idea from Nautilus, survey). | M | own code | Gap between fill and cancel can double-fill on fast news; cap by total open risk (already 3%) |
| Hotkeys for trading actions (Quantower chart and DOM hotkeys [21][22]) | Ctrl+K command bar (`close all`), Alt+1..5 workspaces, no buy/sell keys | **Trading hotkeys**: buy/sell market at preset, flatten symbol, BE, cancel pendings, reverse off. Off by default, armed per account, live accounts need a second switch like one-click. **Build.** | S-M | own code | Wrong-window keypress; show armed state in the status bar |
| DOM trading (Quantower DOM Trader [22], ATAS, Sierra) | DOM ladder is view-only; Rithmic is market data only | CME DOM trading through the Rithmic order plant: `async_rithmic` supports market/limit/stop orders, brackets via `stop_ticks`/`target_ticks`, trailing ticks, modify and cancel [33]. **Later (P2).** | L | async_rithmic (MIT) | A recent release silently dropped bracket children (fixed in 1.6.3) [34]: pin versions and test on Rithmic Paper. Rithmic may require app approval for order routing **(unverified)**. Needs a futures risk model (ticks, contracts) in `risk.py`. |

### 2.3 Risk

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Equity protector that flattens before a hard limit (prop-firm tools; FTMO's daily and max loss are equity-based and include open P/L [26]) | Pre-trade checks for own 1%/5%/20%/3% open risk and prop daily/max loss with buffer; live lock on own daily/DD; flatten only on own daily limit, off by default | **Live prop guard**: every refresh, compare floating equity with the firm's daily and max-loss floors (firm's own reset time, e.g. FTMO 00:00 CE(S)T [26]); at the buffer, cancel pendings and flatten, then lock. Same for own limits, with flatten on by default for prop accounts. **Build, P0.** | M | own code | Only works while engine and PC run; say so on screen |
| Per-currency exposure and correlation caps (common in prop tooling; no single official reference found) | Total open risk cap 3% | **Exposure guard**: net exposure per currency (EURUSD long = EUR long + USD short) and per asset class; block when correlated risk in one currency exceeds a cap; show a currency exposure bar. **Build.** | M | numpy, own code | False blocks on hedges: count risk, not notional |
| News lockout | News lock for prop accounts only (`PropRules.news_lock_minutes`), fed by ForexFactory | Optional news lock for own accounts too, and "flatten N minutes before a high-impact event" option. **Build.** | S | existing calendar | Feed outage: fail closed for prop, open for own |
| Tilt protections | Loss-streak pause, symbol cooldown (done) | Add max trades per day and max loss per session. **Build.** | S | own code | — |

### 2.4 Prop-firm support

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Firm rule sets: FTMO 1-step has 3% daily, 10% max loss and a 50% Best Day rule [27]; FTMO also has static and trailing max-loss variants [26]; FundedNext futures uses a 40% consistency rule **(secondary)** [36] | `PropRules`: daily/max loss (static/trailing), basis, target, min trading days field, news lock, group-order flag, buffer | **Presets + rule tracker**: best-day/consistency share, min trading days progress, max lots, weekend/overnight holding flag, firm day-reset time zone; "target hit / days left" card. Presets ship as data files with a "last checked" date; Junait confirms against the firm's page because rules change often. **Build.** | M | own code | Stale preset = wrong limit; show the date and source |
| Copy trading between accounts: Quantower duplicates all trading activity parent → child [20] | Group orders: one entry sized per account by risk %, prop accounts must allow it | **Trade copier**: mirror modifies, partial closes and closes from a master to followers, per-account multiplier or risk %, symbol map (exists), each follower re-checked by its own risk rules. **Build.** | M | own code | Some firms forbid copying or identical trades across accounts; keep the per-firm allow flag |
| Prop cost ledger (fees, resets, payouts) | Survey idea 6, not built | **Build** (small table + ROI card). | S | own code | — |

### 2.5 Journal and analytics

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Edgewonk: Tiltmeter (how often rules are broken), automatic weekly Edge Finder scan, missed-trades tracking, portfolio view of all journals [28] | MT5 sync, R, MAE/MFE, P&L calendar, breakdowns, playbooks with checklists, MT5 statement import | **Mistake tags + tilt meter** (from playbook checks), **missed-trade log**, **all-accounts portfolio view**, **weekly auto review** (AI writes it from tool numbers only). **Build.** | M | own code, ECharts (Apache-2.0) | — |
| TraderSync: replay of your own trades and AI insights [29]; Tradervue: charts with entries/exits on several timeframes, MFE/MAE and exit analysis [30] | MAE/MFE computed; no screenshots, no trade replay | **Auto screenshot at entry and exit** (Vela screenshot exists), **own-trade replay** using Vela replay from the entry bar, **exit efficiency** (captured vs MFE). **Build.** | M | own code | Screenshot storage size: compress, prune |

### 2.6 Backtest and research

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| MT5 tester: "every tick based on real ticks" from broker history; genetic optimisation; forward period [9][10] | Rule backtester with 1-minute magnifier, spread/commission/slippage/swap, sweep (2 params), walk-forward, Monte Carlo; Pine strategies in PineTS | **Real-tick mode** using MT5 `copy_ticks_range` [11] with variable spread from the ticks; **look-ahead/repaint checker** (survey idea 2, still to build). **Build.** | M | MT5 Python API, numpy | Tick volume is large; needs the data store in 2.8 |
| NinjaTrader Playback: recorded or downloaded Level I/II replayed to charts and DOM at chosen speeds, sim trading against it [3][4]; Tick Replay rebuilds bars from the exact event sequence [5] | Vela bar replay; paper simulator on a random walk | **Paper forward test on live data**: run a saved strategy (rule or Pine signal) against live MT5 prices on the Paper account with the latency model; plus **tick replay** for MT5 ticks. **Build.** | M | own code | Paper fills are optimistic; add latency and spread from ticks |

### 2.7 Order flow

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| ATAS: footprint content Volume, Trades, Bid×Ask, Delta, centered and profile modes, heatmap colour schemes, imbalance with rate/volume filters [15]; "600+ footprint variations" and Cluster Search [16]; Adaptive Big Trades [17] | Footprint bid×ask with 3:1 diagonal imbalance and POC, delta/volume rows, heatmap with trade bubbles, DOM, CVD, TPO, big-trade ring | **More footprint modes** (delta, volume, profile per bar), imbalance rate and volume filter settings, **stacked imbalances, naked POC, unfinished auctions** (survey idea 9), **big-trades filter by size**. **Build.** | M | own code | Render cost per mode: keep canvas, measure frame time |
| Bookmap: liquidity heatmap, volume bubbles, absorption/exhaustion, Stops & Icebergs detection with alerts [18][19] | Heatmap + bubbles | **Absorption detector** (large traded volume at a level with no price progress) and **liquidity wall** flag; alerts on both. Iceberg detection needs market-by-order data; skip on aggregated feeds. **Build/skip.** | M | own code | False signals; label as heuristic |
| Sierra Chart: depth recorded permanently to files, historical depth graph [14]; NinjaTrader Market Replay recorder [4] | Live only; nothing recorded | **Order-flow recorder + replay** (survey idea 8): trades and book snapshots to Parquet per symbol/day; Binance backfill; replay at 1x-50x into the same aggregator. **Build.** | M-L | pyarrow (Apache-2.0) | Disk growth: retention setting |

### 2.8 Data

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Local history stores (Sierra depth files [14], NinjaTrader historical data manager [3]) | Bars fetched from MT5 on demand; no bar/tick table in `db.py`; MT5 returns only as many bars as "Max bars in chart" allows [12] | **Local market-data store**: Parquet (or DuckDB) of M1 bars and ticks per broker/symbol, incremental download, gap and spike checks, broker-vs-broker compare. Feeds real-tick backtests, replay and data-quality reports. **Build.** | M | pyarrow / DuckDB (MIT) | Broker history differs; store per broker |
| Time zones | Server offset detection; `day_reset_utc_hour` per account; times shown in local time | Fix **open finding 11** (offset re-detect after weekend start, `tick_value` refresh for crosses and non-USD accounts); show server, UTC and Dhaka clocks; firm day-reset zone per preset. MT5 data is UTC without shift and Python adds the local offset if misused [11]. **Build, P0.** | S-M | own code | Wrong offset = wrong daily-loss window |

### 2.9 Alerts

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| TradingView: app push, pop-up, email, webhook, sound, timer expiry, message placeholders [23] | App toast + sound, Telegram, https webhook; price/indicator/drawing/custom conditions; once/once per bar/every time; expiry | **Account alerts** (margin level, DD warning, lock, broker disconnect, position without SL) to Telegram; **PWA web push** to the phone; **email** via his own SMTP; **Windows toast** when minimised; message placeholders. **Build.** | S-M | Telegram (exists), Web Push (VAPID, free), SMTP | Push needs the gateway; Telegram works without it |

### 2.10 Workspaces and UX

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Multi-monitor, linked panels, templates, keyboard-first | 5 workspaces, saved layouts, sync groups, new window per monitor, Ctrl+K, shortcuts sheet, theme, export/import | **Window placement restore** per monitor on start; **link colours** between order ticket, chart and DOM; **Bangla UI** (i18n strings, Bangla digits optional) since he works in Bangla; accessibility pass (focus, contrast, font size). **Build.** | M | i18next (MIT) | Translation drift: keep English fallback |

### 2.11 Performance

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Native platforms (Sierra, ATAS) are known for low latency; OpenAlgo Charts publishes frame times per history size (survey) | Order round trip 3-5 ms on the simulator, first paint 0.7-0.9 s, 55-58 fps on software GL; 100k-bar pan, tick-to-paint and click-to-broker not yet measured | **Bench on his GPU**: p95 frame time at 10k/100k bars, 8-hour memory soak with order flow open, startup time, tick-to-paint; publish in `STATUS.md`; fail CI on regressions where measurable. **Build.** | S | existing `bench.py`, headless Chrome | Software GL numbers mislead; measure on the PC |

### 2.12 Reliability and recovery

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Platforms resume managed orders after restart (Sierra notes trailing/chase orders need the chart open [13], which is the failure we must avoid) | Worker watchdog restarts the terminal process; unknown send results reconciled by comment and new orders blocked until resolved; WebSocket reconnect in `api.ts`; SQLite WAL | **Start-up reconciliation report** (positions, pendings, managed rules vs DB; any position without SL is flagged and alerted); **single-instance lock** (`app.requestSingleInstanceLock`, absent in `main.cjs`); renderer-crash reload; **keep PC awake while exposed** (Electron `powerSaveBlocker`); **log rotation** (`RotatingFileHandler`); Windows Update active-hours note in the runbook. **Build, P0.** | M | Electron and Python stdlib | Two instances could both run engines against one account |

### 2.13 Security

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Electron hardening (Electron security checklist [35] **(not re-fetched)**) | `contextIsolation`, `sandbox`, no `nodeIntegration`; CSP in `index.html`; secrets in Windows Credential Manager; engine on 127.0.0.1 with token; remote gateway with TOTP, device approval, no settings or secrets remotely | **Block the MT5 built-in AI/MCP trading path**: MT5's own assistant and MCP server can send orders around our risk engine (`AI_RESEARCH.md` finding 1); `doctor` should check it is off. **Dependency audit** (`pip-audit`, `npm audit`) in CI. **Encryption at rest**: `terminal.db` (journal, AI audit) is plain SQLite; check BitLocker in `doctor` instead of adding SQLCipher. **Build.** | S | pip-audit (Apache-2.0), npm | AI tokens with trade rights are the real hole |

### 2.14 Install, update, backups

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| electron-updater verifies Authenticode signatures and fails closed without a publisher name [31][32] | Portable exe (`electron-builder --win portable`); setup scripts; additive DB migrations in `db.py` | **Skip auto-update and paid signing** (personal use; a code-signing certificate costs money). Instead: `scripts/update.ps1` = backup → `git pull` → tests → build → migrate → keep previous build for rollback. **Nightly backup** of `terminal.db` (SQLite online backup) and `settings.json`, keep 14, plus a restore test. Optional: bundle the engine's Python so no system Python is needed. **Build.** | S (M for bundling) | PowerShell, sqlite3 backup API | Unsigned exe triggers SmartScreen; acceptable for his own PC |

### 2.15 Docs, help, onboarding

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Vendor help centres per panel (all products above) | README, agent runbook, VERIFY log, shortcuts sheet | **In-app help** (? on each panel opens a local Markdown page), **first-run checklist** (MT5 path, demo login, risk ceilings, Telegram test). **Build.** | S-M | own code | — |

### 2.16 Testing and CI

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| Automated tests on every change | 119 engine tests, 34 UI unit tests, 15 headless browser tests; run by hand | **GitHub Actions on a Windows runner**: pytest, vitest, typecheck, build, headless UI tests, audits; branch protection on `main`. Private repos get a free monthly minute allowance and Windows minutes count double **(not re-fetched)** [37]. **Build, P0.** | S | GitHub Actions | Real MT5 cannot run in CI; keep the fake-module tests |

### 2.17 Mobile

| Best-in-class | We have | Gap and recommendation | Effort | Free path | Risk |
| --- | --- | --- | --- | --- | --- |
| TradingView app push [23]; Exness Terminal shows balance, equity, margin, free margin, margin level and SL/TP by price, pips, money or equity % [24] | PWA via Tailscale, phone layout, TOTP, trading off unless allowed on the PC, kill switch always | **Web push** (2.9), **positions-first mobile screen** (P/L, close, BE, kill), offline banner. **Build.** | M | Web Push, service worker (exists) | Phone trading widens the attack surface; keep the PC-side allow switch |

## 3. Prioritised build list

P0 = protects money or data, or blocks daily use. P1 = makes it best-in-class for his trading. P2 = later.
Status checked in the code on 2026-12-21 night and updated 2026-12-22 (Done / Partly / Open). All seven P0 items are built; their PC checks
are in `STATUS.md` VERIFY-ON-PC 17-26.

### P0
| # | Item | Effort | Why now | Status (2026-12-21 night) |
| --- | --- | --- | --- | --- |
| 1 | Live prop-firm equity guard: floating equity vs firm daily/max-loss floors in the firm's reset time zone; at the buffer cancel pendings, flatten, lock | M | One bad floating move fails a challenge; today the firm limits are only pre-trade | Done: `risk.live_guard`, firm reset time zone, warn at 60%, flatten and lock once at the buffer, bounded retries; on by default for prop accounts |
| 2 | Fix open finding 11: server-offset re-detection after weekend start, `tick_value` refresh for crosses and non-USD accounts | S | Wrong offset or tick value means wrong daily loss and wrong lot size | Done: provisional day start after a weekend start, corrected once the broker clock is confirmed; `tick_value` re-read every 5 min (VERIFY-ON-PC 21) |
| 3 | Block trading through MT5's own AI Assistant/MCP; `doctor` check and runbook step | S | Any local agent with that token could trade around our risk engine | Done: doctor `mt5-mcp-server` and `mt5-ai-trading`, runbook step 10b, AI settings MT5 safety box |
| 4 | Restart and crash safety: start-up reconciliation report, "position without SL" alarm, single-instance lock, renderer-crash reload, keep-awake while exposed, log rotation | M | Engine-managed features are only safe if a restart resumes them | Done: start-up report, no-SL alarm, Electron single instance, crash reload, hang dialog, window state, keep-awake, log rotation, `engine.lock` |
| 5 | Backups: nightly SQLite online backup + settings, 14 kept, restore test, snapshot before every update | S | Journal, playbooks and risk state live in one file | Done: `backup.py` nightly, 14 kept, integrity check, restore with RESTORE typed, pre-schema-change and pre-restore copies, CLI; restore test on his PC open |
| 6 | CI on a Windows runner (tests, typecheck, build, UI tests, dependency audits), protected `main` | S | Risk-engine changes otherwise ship untested | Partly: `.github/workflows/ci.yml` (Windows + Linux, tests, type check, build, audits as reports); not run on GitHub yet; browser tests not in CI; branch protection is his setting |
| 7 | Away-from-desk account alerts to Telegram: margin level, DD/daily warning, lock, disconnect, position without SL | S | He is not always at the PC | Done: `/settings/notify` (margin, drawdown, lock, disconnect, no SL, guard, trade manager), app + Telegram, once per cooldown |

### P1
| # | Item | Effort | Status (2026-12-21 night) |
| --- | --- | --- | --- |
| 8 | Trade-management engine: auto-BE with offset, trailing (pips/ATR/swing), TP ladder up to 5 legs, OCO pending pairs; persisted, tighten-only, broker hard SL always kept | L | Done: `trade_manager.py` (BE with offset, trailing pips/ATR/swing, up to 5 TPs, OCO, defaults, tighten-only, restart-safe); Manage modal and OCO link in Positions |
| 9 | Exposure and correlation guard (per currency and asset class) plus optional news lock and pre-news flatten for own accounts; max trades per day | M | Done: exposure guard (currency, asset class, correlated groups), trades per day/symbol (exposure.py); 2026-12-22 own news lock and optional pre-news flatten (news_lock.py, RiskProfile.news_lock_*, off by default; calendar outage fails open for own accounts with a warning flag, as row "News lockout" says; the prop lock also fails open, now with a warning) |
| 10 | Prop-firm presets and rule tracker (best day/consistency, min days, max lots, weekend holding, reset zone) plus cost ledger | M | Done (prop_presets.py, Prop firm panel); presets checked 2026-12-22, recheck the firms' pages before use |
| 11 | Trade copier: mirror modify/partial/close master → followers, per-account risk, per-firm allow flag | M | Done (copier.py, Copier panel; off by default) |
| 12 | Local market-data store (Parquet/DuckDB ticks and M1 bars per broker) with gap and spike checks | M | Done (2026-12-22): `datastore.py`, SQLite `marketdata.db` (WAL) instead of Parquet/DuckDB (no new dependency); paged backfill, coverage, gap/spike/invalid report, retention, live bid/ask recorder; backtests read it when it covers the range; Data manager panel. Broker-vs-broker compare open |
| 13 | Keyboard and chart trading: armed hotkeys (buy, sell, flatten, BE, cancel) and click-to-place limit/stop with risk preview | M | Done (Order → Hotkeys, chart ⊕ Place order / Alt+click; dragging a pending line to change its entry price is not offered: the broker adapters can modify SL/TP only) |
| 14 | Backtest realism: real-tick and variable-spread mode, look-ahead/repaint checker, paper forward test on live prices | M | Done (2026-12-22): `realism.py` (variable spread, real-tick stop/target fills, costs), `repaint.py` + Pine truncation check, `forward.py` (shadow / simulator paper, compare with backtest) |
| 15 | Journal upgrade: auto screenshots at entry/exit, mistake tags and tilt meter, missed trades, own-trade replay, exit efficiency, weekly auto review | M | Done (2026-12-22): `journal_media.py` (pictures under the data folder, 4 MB each, 1 GB cap, retention), `tilt.py` (Trades tab card + status bar), `missed.py` (outcome from M1 bars), `journal_review.py` (exit efficiency, weekly review per ISO week), `journal_routes.py`; desktop `lib/journalShots.ts`, `lib/journalReplay.ts`, `panels/Journal2.tsx`. AI's `query_journal` does not read the weekly review yet (needs a line in `ai/tools.py`) |
| 16 | Performance bench on his GPU (10k/100k bars p95, 8-hour soak, startup, tick-to-paint) | S | Partly: `tests-ui/bench_chart.mjs` (10k/100k bars, 12 indicators, FPS, p50/p95/worst frame, heap); to run on his PC; 8-hour soak, startup and tick-to-paint open |
| 17 | Update script with backup and rollback; BitLocker check in `doctor` | S | Partly: `scripts/update.ps1` and `update.sh` (refuse on open positions unless forced, stop the app, pre-update backup, fast-forward, packages, tests, rollback; DB restore only with `-Restore`), `tt_engine/updater.py`; the .sh is tested on temp git repos, the .ps1 not yet run on Windows; BitLocker check done 2026-12-22 (doctor `bitlocker`: read-only, WARN only when not encrypted, INFO when it can't check, SKIP off Windows; to run on the PC) |

### P2
| # | Item | Effort | Status (2026-12-21 night) |
| --- | --- | --- | --- |
| 18 | Order-flow recorder, Binance backfill and tick replay | M-L | Done (2026-12-22): `orderflow/recorder.py`, `backfill.py`, `replay.py`, Order flow > Record / Replay… / Backfill… (`docs/ORDERFLOW.md`); not yet run against the live Binance feed |
| 19 | Footprint modes and analytics (delta/volume/profile modes, filters, stacked imbalance, naked POC, absorption, liquidity walls) | M | Partly (2026-12-22): `orderflow/analytics.py` (stacked imbalances, naked POCs, unfinished auctions, walls, absorption hints) and big-print sounds; footprint delta/volume/profile display modes and filters open |
| 20 | CME DOM trading via the Rithmic order plant with a futures risk model (after Rithmic Paper tests) | L | Open |
| 21 | Bangla UI, accessibility pass, window placement restore | M | Partly: window placement restore done; Bangla UI and accessibility pass open |
| 22 | PWA web push, email alerts, positions-first mobile screen | M | Open |
| 23 | In-app help and first-run checklist; journal executions drawn on charts | S-M | Open |
| 24 | Bundled Python for the engine | M | Open |

Skip: paid code signing and auto-update (personal use), iceberg detection (needs market-by-order data), SQLCipher
(BitLocker covers the disk). The multi-venue crypto heatmap (survey idea 10) was built anyway on 2026-12-22
(`orderflow/venues.py`: Binance, Bybit, OKX; not yet checked against the live feeds).

## 4. Risk notes that apply to several items

- **Client-side management dies with the PC.** Trailing, BE, OCO, copier and the live equity guard all stop when
  the PC sleeps, reboots or loses internet, exactly like MT5's own trailing stop [8]. Rule: every position keeps a
  broker-side hard SL, engine changes only tighten it, and the UI shows "management active" per position.
- **Prop rules change.** Presets are data with a "checked on" date and a link Junait opens himself; the engine never
  loosens a rule he typed.
- **Copying and hedging rules differ by firm.** The copier and group orders keep the per-firm allow flag.
- **Rithmic order routing** adds real futures risk and a dependency whose bracket logic once failed silently [34]:
  pin versions, test every release on Rithmic Paper, and route orders through `risk.check_order` like MT5.
- **Two execution paths for Exness** (MT5 and the Trader API in progress) must share one risk engine and one order
  idempotency key, or a retry could open a duplicate.

## 5. Sources

Official pages unless marked. Read 2026-12-21.

1. NinjaTrader, ATM Strategies (Desktop): https://support.ninjatrader.com/s/article/ATM-Strategies-Overview-NinjaTrader-Desktop
2. NinjaTrader, ATM Strategies / Take Profit & Stop Loss (Web), stop types: https://support.ninjatrader.com/eu/s/article/How-Do-I-Set-Up-Bracket-Orders
3. NinjaTrader 8, Playback Connection: https://ninjatrader.com/support/helpguides/nt8/playback_connection.htm
4. NinjaTrader 8, Market Replay data and recorder: https://ninjatrader.com/support/helpGuides/nt8/set_up12.htm
5. NinjaTrader 8, Tick Replay: https://ninjatrader.com/support/helpguides/nt8/tick_replay.htm
6. cTrader Windows, Trade protections (server-side trailing, break-even, up to 5 TP levels): https://help.ctrader.com/ctrader/trading/protections/
7. cTrader Algo, RelativeTakeProfitProtections: https://help.ctrader.com/ctrader-algo/references/Trading/RelativeTakeProfitProtections/
8. MetaTrader 5 Help, Basic Principles (trailing stop runs in the terminal): https://www.metatrader5.com/en/terminal/help/trading/general_concept
9. MetaTrader 5 Help, Real and Generated Ticks: https://www.metatrader5.com/en/terminal/help/algotrading/tick_generation
10. MetaTrader 5 Help, Strategy Optimization: https://www.metatrader5.com/en/terminal/help/algotrading/strategy_optimization
11. MQL5 Python Integration, copy_ticks_range (UTC note): https://www.mql5.com/en/docs/python_metatrader5/mt5copyticksrange_py
12. MQL5 Python Integration, copy_rates_from_pos (Max bars in chart): https://www.mql5.com/en/docs/python_metatrader5/mt5copyratesfrompos_py
13. Sierra Chart, Order Types (OCO, attached orders, trailing stop management): https://www.sierrachart.com/index.php?page=doc/OrderTypes.html
14. Sierra Chart, Market Depth Historical Graph (depth recorded to files): https://www.sierrachart.com/index.php?page=doc/StudiesReference.php&ID=375
15. ATAS Help, Footprint settings: https://help.atas.net/en/support/solutions/articles/72000606631-footprint-settings
16. ATAS, Footprint charts: https://atas.net/volume-analysis/footprint-charts/
17. ATAS Help, Adaptive Big Trades: https://help.atas.net/en/support/solutions/articles/72000606745-adaptive-big-trades
18. Bookmap, Features: https://bookmap.com/en/features
19. Bookmap Knowledge Base, Stops & Icebergs: https://bookmap.com/knowledgebase/docs/Addons-Stops-And-Icebergs-On-Chart-Indicator
20. Quantower Help, Copy Trading: https://help.quantower.com/quantower/trading-panels/copy-trading
21. Quantower Help, Chart Trading (keyboard and mouse trading): https://help.quantower.com/quantower/trading-panels/chart-trading
22. Quantower Help, DOM Trader hotkeys: https://help.quantower.com/quantower/trading-panels/dom-trader/dom-trader-settings/hotkeys
23. TradingView Help, How to set up alerts: https://www.tradingview.com/support/solutions/43000595315-how-to-set-up-alerts/
24. Exness, Exness Terminal: https://www.exness.com/exness-terminal/
25. TradeLocker, home page (risk calculator, SL before entry): https://tradelocker.com/
26. FTMO, Trading Objectives (equity-based daily and max loss, reset 00:00 CE(S)T, Best Day): https://ftmo.com/en/trading-objectives/
27. FTMO, 1-Step Challenge (3% daily, 10% max, 50% Best Day): https://ftmo.com/en/1-step-challenge/
28. Edgewonk, Pricing and features (Tiltmeter, Edge Finder, missed trades, portfolio): https://edgewonk.com/pricing
29. TraderSync, home page (market replay, AI insights): https://tradersync.com/
30. Tradervue, Best trading journals (own product section: charts with entries/exits, MFE/MAE, exit analysis): https://www.tradervue.com/blog/best-trading-journal
31. electron-builder, Code Signing for Windows: https://www.electron.build/docs/features/code-signing/code-signing-win
32. electron-builder, Security & Hardening (update signature verification): https://www.electron.build/docs/features/security
33. async_rithmic docs, Order API (orders, brackets, trailing, modify, cancel): https://async-rithmic.readthedocs.io/en/stable/orders.html
34. async_rithmic issue 64 (bracket children not sent, fixed in 1.6.3): https://github.com/rundef/async_rithmic/issues/64
35. Electron, Security checklist **(not re-fetched)**: https://www.electronjs.org/docs/latest/tutorial/security
36. Propvator blog, FundedNext futures consistency rule **(secondary)**: https://propvator.com/blog/fundednext-futures-consistency-rule/
37. GitHub Docs, About billing for GitHub Actions **(not re-fetched)**: https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions

Internal: `STATUS.md`, `PARITY.md`, `docs/OPEN_SOURCE_SURVEY.md` (Nautilus OCO idea, Flowsurface recorder, freqtrade
protections, licences), `docs/AI_RESEARCH.md` (MT5 AI Assistant/MCP finding). Pravex was studied in Junait's Chrome
earlier (see `STATUS.md`); no official Pravex documentation was read in this pass.
