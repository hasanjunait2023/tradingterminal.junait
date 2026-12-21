# Open-source survey: what to learn from, what to reuse, what to avoid

Date: 2026-12-21. Sources: each project's own GitHub page, README, LICENSE file, PyPI page or official docs,
read with web fetch. Star counts and last-push dates come from the GitHub API on 2026-12-21 and change daily.
Nothing was installed, cloned or run. Items marked **(unverified)** could not be confirmed from the project's
own pages in this pass.

Our stack, for the verdicts below: Electron + React + TypeScript UI on LuxAlgo Vela; Python 3.12 FastAPI
engine with numpy; one MetaTrader5 worker per account; Binance and Rithmic order flow; risk engine; journal;
JSON-rule backtester with a 1-minute bar magnifier; Pine through PineTS in a worker; AI agent; remote PWA.

## Licence rules for this app

| Licence | What it means here |
| --- | --- |
| MIT, Apache-2.0, BSD-2/3 | Code may be copied or used as a dependency. Keep the copyright and licence text (Apache-2.0: also the NOTICE file). Verdict can be "adopt code". |
| GPL-3.0 | **Do not copy code into the app.** Copying makes the whole app GPL. Ideas, file formats and algorithms described in docs may be re-implemented in our own words and code. |
| AGPL-3.0 | Same as GPL, plus the obligation also triggers when the software is offered to other people over a network. **Do not copy code.** |
| LGPL-3.0 | Library may be used unmodified as a separate, replaceable dependency; copying its source into our files is not allowed. For simplicity we treat it as "adopt idea". |
| Apache-2.0 + Commons Clause, CC BY-NC, "source-available", proprietary | Not open source. Personal use may be allowed, but **no code copying**; ideas only. |

Two components already in the app, for the record:
- **Vela** (LuxAlgo/Vela): **Apache-2.0**, 1,778 stars, pushed 2026-12-16. Permissive, fine to fork. Keep its LICENSE and NOTICE in the fork and in the packaged app's licence screen.
- **PineTS** (LuxAlgo/PineTS): **AGPL-3.0**, 1,082 stars, pushed 2026-11-13. It runs as a separate worker, unmodified, for the owner's personal use only. This is acceptable for personal use. If the app is ever given or sold to anyone, or the remote PWA is opened to anyone but the owner, the AGPL obligations apply (offer the PineTS source and any changes, and the combined-work question must be settled first). Do not copy PineTS code into app files, and keep it behind its worker boundary.

## Security note on look-alike repositories

Several search hits in this space are recent repositories with keyword-stuffed topics, an "HTML" language tag and
download links (for example `ajayprabhuraj/institutional-orderflow-mt5`, `Abhishek-Duke91/ctrader-indicators`,
`accbmt2025-ui/pytrader-mt4-mt5-api-connector`, all created in late 2026). This is a common pattern for malware
lures. None is recommended; do not download anything from them. `11charts/11charts-app` ships closed binary
installers under a proprietary licence (see below); do not run them on the trading PC.

---

## 1. Order flow, footprint, heatmap (Bookmap/ATAS-like)

### Flowsurface (flowsurface-rs/flowsurface)
- **What**: native desktop charting for crypto, Rust + iced. Panes: time & sales, DOM/ladder, heatmap (historical DOM) with price grouping and fixed/visible-range volume profile, candlesticks with footprint (bid/ask, volume, delta; imbalance highlighting, POC and **naked POC**, large-trade markers), visible-range and recurring volume profiles, daily/weekly/monthly **TPO** with value area, initial balance, single prints and interactive split/merge, scriptable indicators (`.ind` DSL, outputs can feed other indicators), pane linking, persistent layouts, theme editor, **trade-stream sound effects**. Exchanges: Binance, Bybit, Hyperliquid, OKX, MEXC. **Historical trade backfill** for footprints from Binance REST + data.binance.vision, or from a user server endpoint `GET /trades.arrow` (Arrow IPC). Multi-window disabled on Windows (winit redraw issue).
- **Licence**: mixed. App and data crate **GPL-3.0-or-later**; indicator engine and CLI **Apache-2.0**; indicator catalog Apache-2.0; exchange adapters (`flowsurface-exchange`) **MIT**.
- **Activity**: 1,906 stars, pushed 2026-12-21.
- **Better than us**: historical trade backfill so footprints have history on open; naked POC; TPO split/merge; more exchanges; sound.
- **Verdict**: **adopt idea**. The app crate is GPL. The MIT/Apache sub-crates are Rust, so porting is a re-implementation anyway. Take: backfill from data.binance.vision, naked POC, Arrow trade files, trade sounds.

### LiquidityMapperFast (Karlheinzniebuhr/LiquidityMapperFast)
- **What**: browser liquidity heatmap that **sums resting orders across up to 11 spot and perp markets** (about 150 coins), order book profile, footprint, bar stats, tape, per-exchange CVD with spot and perps in separate colours, delta/CVD candles, OI, funding, long/short, cross-exchange liquidations. Data read in a Web Worker. TypeScript, WebGL topic tag.
- **Licence**: **MIT** for code. The data its own servers record is not MIT and requires a "Data: liquiditymapper.com" credit if used.
- **Activity**: 193 stars, created 2026-10, pushed 2026-12-20.
- **Better than us**: multi-venue aggregation; spot-vs-perp CVD split.
- **Verdict**: **adopt code** (MIT, TypeScript, same UI stack) for the aggregation and worker parsing if it fits after review; never use their hosted data. Otherwise adopt idea.

### OpenAlgo Charts (marketcalls/openalgo-charts)
- **What**: data-agnostic TS chart library: Canvas2D default with optional WebGL2 tier, 13 chart types plus transforms, 105 indicators, 87 drawing tools, volume profile, TPO, footprint. Reports its own frame-time numbers and about 9.8k unit tests. Notes footprint needs a tick recorder because bid/ask trades are not stored by default.
- **Licence**: **Apache-2.0**. 259 stars, pushed 2026-12-15.
- **Better than us**: published per-frame benchmarks at 2k and 50k bars; WebGL2 fallback path.
- **Verdict**: **adopt idea** (we already have Vela; swapping chart cores is not worth it). Copy its habit of publishing p95 frame time per history size in our own bench.

### OrderFlowMap (Azhagesan-dev/OrderFlowMap)
- **What**: single-file Bookmap-style visualizer (heatmap, bubbles, DOM, volume profile, CVD, liquidity-wall detection) for Indian market data. **MIT**, 126 stars, last push 2026-04.
- **Verdict**: **adopt idea**: liquidity-wall detection (flag levels whose size stays above N times the median for M seconds).

### OrderflowChart (murtazayusuf/OrderflowChart), Orderflow (AndreaFerrante/Orderflow), stack-orderflow (tysonwu)
- Python footprint plotting (plotly, Apache-2.0, 274 stars), tick reshaping for order flow (MIT, 148 stars), finplot/pyqtgraph order flow GUI (no licence shown, 137 stars, last push 2023).
- **Verdict**: **skip**; our footprint is already further along. stack-orderflow has no licence, so no copying at all.

### 11charts (11charts/11charts-app), StrixCharts (strix-systems/StrixCharts)
- 11charts: "free order flow terminal" (footprints, delta clusters, CVD, TPO, DOM, tick replay). LICENSE file: **proprietary**, binary installers only, no reverse engineering. 1,014 stars on a repo created 2026-12-12.
- StrixCharts: "free orderflow platform", **Apache-2.0 + Commons Clause** (not open source). 123 stars.
- **Verdict**: **skip** code. Their feature lists (delta clusters, tick replay) confirm ideas already listed below.

### CSharp-NT8-OrderFlowKit (gbzenobi)
- NinjaTrader 8 order flow add-ons in C#. No licence shown on GitHub; last push 2022. **Skip** (no licence, other platform).

## 2. Engines and backtesters

### NautilusTrader (nautechsystems/nautilus_trader)
- **What**: Rust-core, Python-controlled, deterministic event-driven engine; same strategy code in backtest and live; nanosecond data; TIF IOC/FOK/GTC/GTD/DAY/AT_THE_OPEN/AT_THE_CLOSE; post-only, reduce-only, iceberg; **OCO/OUO/OTO contingency orders**; 128-bit or 64-bit precision. Adapters: Binance, Bybit, Coinbase, Deribit, Kraken, OKX, dYdX, Hyperliquid, Interactive Brokers, Betfair, Polymarket, Databento, Tardis and others. **No MT5 or Rithmic adapter** on the README.
- **Licence**: **LGPL-3.0**. 32,523 stars, pushed 2026-12-21.
- **Better than us**: contingency order graph (OCO/OTO), backtest/live parity through one engine, reconciliation model.
- **Verdict**: **adopt idea**: OTO/OCO brackets as first-class engine objects (MT5 has SL/TP only; pending entry + OCO exits must be managed by our engine). Not a dependency: heavy, no MT5.

### hftbacktest (nkaz001/hftbacktest)
- **What**: tick-level backtester that models **queue position** and **feed/order latency**, rebuilds L2/L3 books; Python (Numba) and Rust; live bot for Binance Futures and Bybit (Rust only).
- **Licence**: **MIT**. 5,261 stars, last push 2025-12-23.
- **Better than us**: limit-order fill realism (queue position, latency).
- **Verdict**: **adopt idea** for the latency model only (add a configurable order latency to our backtester and to the paper simulator). Queue position matters for futures limit orders, not for Exness CFDs. Code is permissive but Numba/Rust does not fit our engine.

### QuantConnect LEAN (QuantConnect/Lean)
- **What**: event-driven C#/Python engine with local CLI (`lean backtest/optimize/live/research` via Docker). Official docs list pluggable **reality models**: fill, slippage, fee, brokerage, buying power/margin, settlement, short availability, options, margin interest, dividend yield, plus margin calls.
- **Licence**: **Apache-2.0**. 23,124 stars, pushed 2026-12-21.
- **Better than us**: cost and margin realism as swappable models.
- **Verdict**: **adopt idea**: model swap (overnight financing, triple Wednesday), variable spread, slippage and margin as separate pluggable functions in `backtest.py`. C#/Docker does not fit the stack.

### freqtrade (freqtrade/freqtrade)
- **What**: crypto bot: backtesting, **hyperopt** parameter search, **FreqAI** adaptive ML, **`lookahead-analysis`** (look-ahead bias check) and **`recursive-analysis`** (indicator warm-up check), dry run, web UI, Telegram control. Docs list **protections**: StoplossGuard (pause after N stop-outs in a window), MaxDrawdown, LowProfitPairs, CooldownPeriod (per-pair lock after exit).
- **Licence**: **GPL-3.0** (LICENSE file). 58,166 stars, pushed 2026-12-21.
- **Better than us**: bias checks, protections, optimisation tooling.
- **Verdict**: **adopt idea** (GPL, no code). Look-ahead check and StoplossGuard/Cooldown are high value.

### Jesse (jesse-ai/jesse)
- **What**: Python crypto framework: multi-symbol, multi-timeframe backtests claimed without look-ahead; **Optuna** optimisation with Ray; **Monte Carlo** (trade-order shuffle and candle variations); dashboard, charts, code editor; paper and live trading (live pricing not stated in the README **(unverified)**).
- **Licence**: **MIT**. 8,931 stars, pushed 2026-12-18.
- **Better than us**: Monte Carlo robustness, optimiser.
- **Verdict**: **adopt idea** (Monte Carlo method is simple; re-implement in numpy). Code is MIT but tied to its own candle store.

### backtrader (mementum/backtrader)
- Classic Python event-driven backtester. **GPL-3.0**, 23,961 stars, **last push 2024-08** (no longer maintained).
- **Verdict**: **skip** (GPL, stale, nothing we lack).

### vectorbt (polakowo/vectorbt), open edition
- **What**: vectorised backtesting on pandas/NumPy/Numba (optional Rust engine), huge **parameter grids** (README example: 10,000 SMA pairs), signal tools, **return heatmaps across parameter pairs**, walk-forward, QuantStats integration. PRO edition is paid.
- **Licence**: **Apache-2.0 with Commons Clause** (LICENSE.md): may not be sold or offered as a paid service. Not OSI open source. 10,254 stars, pushed 2026-11-28.
- **Verdict**: **adopt idea**: vectorised parameter sweep + 2-D heatmap. No code copying (Commons Clause).

### backtesting.py (kernc/backtesting.py)
- Python backtester with SAMBO optimiser, interactive plots, stats incl. Sharpe, Sortino, SQN, Kelly. **AGPL-3.0**, 9,453 stars, pushed 2026-08-05.
- **Verdict**: **adopt idea** only (AGPL): add SQN and Kelly to our metrics.

### Others checked
| Project | Licence | Stars | Verdict |
| --- | --- | --- | --- |
| barter-rs (Rust event-driven engine) | MIT | 2,406 | skip: Rust, crypto only |
| bt (pmorissette/bt, portfolio backtests) | MIT | 3,061 | skip: allocation-style, not our use |
| Superalgos (visual bot builder, Node) | Apache-2.0 | 5,865 | skip: separate platform |
| OctoBot (crypto bot, TradingView signal bot) | GPL-3.0 | 7,065 | skip (GPL) |
| Hummingbot (market making) | Apache-2.0 | 21,821 | skip: market making, not discretionary FX |
| CCXT (unified crypto exchange API) | MIT | 45,296 | **adopt code as optional dependency** if more crypto venues are wanted (read-only market data first) |

## 3. Research / data platforms

### OpenBB (openbq-org/OpenBB, README links still point to OpenBB-finance/OpenBB)
- **What**: "Open Data Platform": Python toolkit that unifies data providers, exposed to Python, REST, Excel and **MCP servers for AI agents**; OpenBB Workspace is the commercial UI. Which providers are free for FX, crypto and the economic calendar is not stated on the README **(unverified)**.
- **Licence**: LICENSE file says **all files Apache-2.0** (GitHub shows "Other"; earlier versions were under other licences, so pin to a version whose LICENSE you have read). 76,715 stars, pushed 2026-11-29.
- **Better than us**: breadth of macro/fundamental data, MCP exposure.
- **Verdict**: **adopt idea**: expose our engine's read-only data (quotes, bars, journal stats, calendar) as an MCP server so any agent can use it. Optional later: OpenBB as a dependency for macro series if a free provider fits.

## 4. Chart libraries

| Library | Licence | Stars / activity | Notes | Verdict |
| --- | --- | --- | --- | --- |
| LuxAlgo Vela | Apache-2.0 | 1,778, pushed 2026-12-16 | our chart core | in use |
| TradingView Lightweight Charts | Apache-2.0 **with required attribution**: NOTICE text plus a link to tradingview.com visible to users (`attributionLogo` option satisfies the link) | 18,409, pushed 2026-12-18 | small, fast, plugin primitives and custom series | skip as core; adopt idea of its primitive/custom-series plugin API if Vela lacks one; attribution required if ever used |
| KLineChart | Apache-2.0 (LICENSE + NOTICE) | 4,403, pushed 2026-12-16 | zero deps, about 50 KB gzip, indicators and overlays | skip (Vela covers it) |
| OpenAlgo Charts | Apache-2.0 | 259 | see section 1 | adopt idea (benchmarks) |
| uPlot | MIT | 10,733, pushed 2026-12-21 | very fast time-series lines | **adopt code** for dense small charts (equity curves, CVD strip, latency graphs) where Vela is overkill |
| Apache ECharts | Apache-2.0 | 67,999 | general charts | **adopt code** for analytics (calendar heatmap, Monte Carlo fan, parameter heatmap) |
| Night Vision (project-nv) | MIT | 320, last push 2024-06 | scriptable trading chart | skip (stale) |
| react-financial-charts | MIT | 1,424, **archived** | | skip |
| finplot (Python) | MIT | 1,189 | Python desktop plotting | skip (wrong layer) |
| lightweight-charts-python | MIT | 2,186, last push 2024-09 | Python wrapper | skip |

Indicator libraries: TA-Lib Python wrapper (**BSD-2-Clause**, 12,559 stars; the C library's own licence was not re-checked here **(unverified)**), `ta` (bukosabino, **MIT**, 5,287), talipp (**MIT**, 547, incremental indicators updated per tick, last push 2025-09), indicatorts (**MIT**, TS, 486), Tulip Indicators (**LGPL-3.0**, 944). Verdict: **adopt code** from talipp or TA-Lib as cross-check references for our 39 native indicators in tests (golden values); skip Tulip (LGPL). The `pandas-ta` repository could not be found under its old path in this pass **(unverified)**.

## 5. Trade journals

### LuxAlgo Trade Journal (LuxAlgo/trade-journal)
- **What**: self-hosted journal, Next.js 15 + SQLite (Drizzle), charts on **Vela**. Read-only broker sync for 22 brokers (no MT5 sync); **statement import with auto-detect for 16 formats incl. MetaTrader 4 and 5 (HTML and CSV)**, TradeZella, Tradervue, TradingView, NinjaTrader, Tradovate; column mapper; preview and de-dup before commit. Round-trip engine (FIFO/LIFO/weighted average, partials, scale-ins, flips). Metrics: P&L, win rate, day win rate, PF, expectancy, R, streaks, drawdown and recovery, profit concentration, time-of-day and weekday, breakdowns by symbol/tag/**mistake**/**playbook**, two-way cross-analysis matrix, rolling trends, scatter explorer, documented "Edge Score". **P&L calendar** with weekly totals. **Playbooks with rule checklists scored per trade** and followed-vs-broken stats. Notebook, daily Markdown journal with templates and attachments, **pre/during/post-session routines**, missed-opportunity log. Trade replay with estimated MAE/MFE. AI reflection (session recaps, per-trade critique, "ask your journal"), keys AES-256-GCM. **Prop-firm cost ledger** (fees, resets, payouts, ROI, renewals). Per-account currency with fixed user rates. Privacy mode that masks money.
- **Licence**: **MIT** (LuxAlgo trademark policy separate). 708 stars, created 2026-08, pushed 2026-11-30, "early release".
- **Better than us**: almost every journal analytics feature, statement importers, playbooks, calendar, prop cost ledger.
- **Verdict**: **adopt code** selectively (MIT, TypeScript, Vela-based like us): the MT5 statement parser from `@luxalgo/journal-importers` and the round-trip logic are the best candidates; port or vendor them with the MIT notice. Do not use LuxAlgo names or marks in our UI.

### TradeNote (Eleven-Trading/TradeNote)
- Journal with dashboard, calendar, daily diary, screenshots. **GPL-3.0**, 1,003 stars, **last push 2025-04**.
- **Verdict**: **skip** code (GPL, stale); ideas are covered by the LuxAlgo journal.

### Others
| Project | Licence | Stars | Verdict |
| --- | --- | --- | --- |
| TradeTally (GeneBO98/tradetally, "Tradervue alternative") | Apache-2.0 | 378 | adopt idea; features not reviewed in detail **(unverified)** |
| Trading-Journal-AI (simonro, FastAPI + React + SQLite, Claude diary analysis, local-first) | MIT | 149 | adopt idea: diary-text analysis prompt patterns |
| ai-trading-journal (Bilovodskyi) | Apache-2.0 | 79 | skip (moved to a closed product) |
| Deltalytix | **CC BY-NC 4.0** (not a software licence; non-commercial) | 166 | skip code |
| Journalit (Obsidian plugin) | **source-available**, not open source | 281 | skip code; idea: trades as Markdown notes |
| Ghostfolio (wealth tracker) | AGPL-3.0 | 9,887 | skip |
| zeus-options-terminal | "Other" (not checked) | 754 | skip: US options, licence unclear |

## 6. Performance and risk analytics

| Project | Licence | Stars | What to take | Verdict |
| --- | --- | --- | --- | --- |
| QuantStats (ranaroussi) | Apache-2.0 | 8,091 | tearsheet: monthly returns table, underwater (drawdown) chart, rolling Sharpe/Sortino, many ratios | **adopt code** for metric formulas (pandas-based; port the math to numpy, keep notice) |
| Riskfolio-Lib | BSD-3-Clause | 4,684 | portfolio optimisation, risk parity | skip (not needed for a discretionary FX book) |
| alphalens (quantopian) | Apache-2.0 | 4,547, last push 2024-02 | factor analysis | skip |

## 7. MetaTrader 5 bridges and connectors

### MetaTrader5 (PyPI, by MetaQuotes Ltd.) — what we use
- Official Python link to a running MT5 terminal; **Windows wheels only**. PyPI page for 5.0.47 (2024-02-02) lists author MetaQuotes Ltd., classifier **MIT License**, Python 3.6 to 3.12, and notes a newer 5.0.6231. Source code is not published; it is a binary wheel. Official docs: mql5.com/en/docs/python_metatrader5.
- **Verdict**: keep. Pin the exact version in `requirements.txt` and re-run the fake-module tests against the real API after each upgrade on the PC.

| Project | Licence | Stars / activity | How it works | Verdict |
| --- | --- | --- | --- | --- |
| mt5linux (lucas-campagna) | MIT | 247, pushed 2026-12-18 | MT5 under Wine + `mt5server.exe` exposed over RPyC (port 18812), optional Docker | skip on Windows; **adopt idea** only if a Linux VPS mirror is ever wanted. Note it needs a separately downloaded `.exe`: do not run it without reviewing its source |
| mtapi (vdemydiuk) | MIT | 719, pushed 2026-12-21 | C# bridge through an EA in the terminal (MT4/MT5) | skip (C#, the Python link already does this) |
| dwx-zeromq-connector (darwinex) | BSD-3-Clause | 372, last push 2022 | ZeroMQ EA bridge, MT4 focus | **adopt idea**: optional MQL5 EA that *pushes* ticks and trade events over ZeroMQ to the engine instead of polling, for lower tick-to-paint latency |
| mql-zmq (dingmaotu) | Apache-2.0 | 703, last push 2023 | ZeroMQ binding for MQL4/5 | **adopt code** if the push EA above is built (Apache-2.0 MQL include files) |
| ejtraderMT | GPL-3.0 | 120 | ZeroMQ MT5 API | skip (GPL) |
| PyTrader (TheSnowGuru) | no licence shown | 1,086 | socket EA connector | skip (no licence) |
| pymt5 (devcartel) | MIT | 148, last push 2023 | for DevCartel's paid gateway | skip |
| MetaApi SDKs | "Other" (cloud service, paid tiers) | about 105 each | cloud MT4/MT5 API | skip (not free, account credentials leave the PC) |
| mt5-rest (mikha-dev) | no licence shown | 100, last push 2019 | REST EA | skip |
| Monn (Zsunflower) | GPL-3.0 | 103 | MT5 multi-strategy bot | skip |
| metatrader5-quant-server-python, Metatrader5-Docker | no licence shown | 225 / 170 | MT5 in Docker with VNC | skip |

### Rithmic
- **async_rithmic** (rundef/async_rithmic): **MIT**, 140 stars, pushed 2026-12-14; already the dependency for our Rithmic source. Keep pinned.

## 8. Other relevant platforms

| Project | Licence | Stars | Notes | Verdict |
| --- | --- | --- | --- | --- |
| OpenAlgo (marketcalls/openalgo) | AGPL-3.0 | 3,194 | self-hosted Indian-broker trading ecosystem, TradingView/Amibroker webhooks, risk tools | skip code; idea: TradingView webhook → engine alert intake (we already have alerts) |
| Hummingbot | Apache-2.0 | 21,821 | see section 2 | skip |
| CCXT | MIT | 45,296 | see section 2 | optional dependency |

---

## What this terminal already has that most of these lack

For balance: few open projects combine MT5 execution with a pre-trade risk engine (per-trade, daily, max DD, prop
rules, worst-case SL checks, kill switch), one-worker-per-account isolation, Pine via PineTS, a footprint/heatmap/DOM,
and an AI agent with no order tool. Nautilus and LEAN are stronger engines but have no MT5 adapter; Flowsurface and
LiquidityMapperFast are stronger order-flow viewers but do not trade; the LuxAlgo journal is a stronger journal but
does not sync MT5.

## Top 10 ideas to add, in priority order

1. **Tilt protections in the risk engine** (from freqtrade StoplossGuard, CooldownPeriod, MaxDrawdown). Engine: in `risk.py` add a rule "N stop-outs within T minutes → lock new orders until X" and a per-symbol cooldown after a close; settings can only tighten; UI shows the lock reason on the ticket like the other rules.
2. **Look-ahead and repaint checker for backtests and Pine strategies** (freqtrade `lookahead-analysis`/`recursive-analysis`). Engine: `backtest_checks.py` reruns the strategy on data cut at each signal bar and flags any signal or indicator value that changes; Quant panel shows "bias: none / N bars differ".
3. **Parameter sweep with 2-D heatmap plus walk-forward** (vectorbt, backtesting.py, Jesse/Optuna). Engine: `optimize.py` runs the JSON strategy over a numpy grid in a process pool, then rolling in-sample/out-of-sample windows; UI: ECharts heatmap of net R / PF per parameter pair in the Quant workspace, with the out-of-sample row highlighted.
4. **Monte Carlo robustness and risk of ruin** (Jesse). Engine: `montecarlo.py` shuffles and resamples trade R-multiples 1,000-5,000 times and reports percentile equity bands, probability of hitting the 5% daily and 20% max-DD limits; UI: fan chart beside the backtest and journal stats.
5. **Forex reality models in the backtester** (LEAN reality models). Engine: pluggable functions in `backtest.py` for swap per night from MT5 `swap_long/swap_short` (triple day from `swap_rollover3days`), variable spread from recorded MT5 ticks, slippage in points and margin check from `margin_initial`; tests compare against an MT5 tester report.
6. **Journal upgrade: playbooks, P&L calendar, cross-analysis, prop cost ledger** (LuxAlgo trade-journal, MIT). Engine: tables `playbooks(rules)`, `playbook_checks(position_id, rule, ok)`, `prop_costs`; stats by playbook/mistake/hour/weekday and a 2-way matrix; UI: calendar month view with daily net and weekly totals, playbook adherence card, prop ROI card.
7. **Statement import for MT5 HTML/CSV and other platforms** (LuxAlgo `journal-importers`, MIT, adopt code with notice). Engine or desktop: parse MT5 "Report History" HTML/CSV into deals, de-dup by ticket, preview before commit; lets old Exness and prop accounts fill the journal without a live terminal.
8. **Order-flow recorder, backfill and tick replay** (Flowsurface backfill and Arrow trade files, OpenAlgo Charts note on tick recorders, 11charts feature list). Engine: `orderflow/recorder.py` writes trades and book snapshots per symbol per day to Arrow/Parquet (pyarrow, Apache-2.0); backfill Binance trades from data.binance.vision on open; replay feeds the same `FootprintAggregator` at 1x-50x; UI: replay bar in the Order flow workspace.
9. **Footprint analytics: stacked imbalances, naked POC, unfinished auctions, liquidity walls, trade sounds** (Flowsurface, OrderFlowMap). Engine: extend `FootprintAggregator` to emit stacked-imbalance zones (3+ consecutive rows), untested POCs carried forward until touched, zero-print high/low flags, and walls that persist above N times median size; UI: toggles in the footprint and heatmap panels, optional sound per large print.
10. **Multi-venue aggregated heatmap and spot-vs-perp CVD** (LiquidityMapperFast, MIT; CCXT/Flowsurface adapters for venue coverage). Engine: add Bybit and OKX public WebSocket sources next to `BinanceSource`, merge books at the same price step into `HeatmapHistory`, keep CVD per venue; UI: venue checkboxes and a split CVD strip.

Close runners-up: OTO/OCO bracket orders managed by the engine (Nautilus), push-based MT5 tick bridge EA over ZeroMQ (dwx/mql-zmq), QuantStats-style tearsheet metrics (SQN, Kelly, rolling Sharpe, monthly table), read-only MCP server over engine data (OpenBB), order latency model in the backtester and paper simulator (hftbacktest).

## Licence warnings summary

- **Never copy code from**: Flowsurface app crate, freqtrade, backtrader, TradeNote, OctoBot, ejtraderMT, Monn (GPL-3.0); backtesting.py, OpenAlgo, Ghostfolio (AGPL-3.0); NautilusTrader, Tulip Indicators (LGPL-3.0, treat as ideas only); vectorbt and StrixCharts (Commons Clause); Deltalytix (CC BY-NC); Journalit (source-available); 11charts and MetaApi (proprietary); any repo with no licence (PyTrader, mt5-rest, stack-orderflow, NT8 OrderFlowKit).
- **PineTS is AGPL-3.0**: fine as an unmodified separate worker for the owner's personal use; revisit before sharing the app with anyone or exposing the remote PWA beyond the owner.
- **Permissive code that may be used with its notice kept**: Vela, Lightweight Charts (plus mandatory TradingView attribution if used), KLineChart, uPlot, ECharts, OpenAlgo Charts, LuxAlgo trade-journal, LiquidityMapperFast (code only, not its data), hftbacktest, Jesse, LEAN, QuantStats, CCXT, talipp, TA-Lib wrapper, mql-zmq, dwx-zeromq-connector, mt5linux, async_rithmic, OpenBB (Apache-2.0 per current LICENSE).
