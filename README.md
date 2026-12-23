# Trading Terminal: setup on your Windows PC

Everything runs on your PC. Passwords and API keys stay in Windows Credential Manager.

## What is in it
- Charts: Vela (LuxAlgo) with 70+ indicators, 79 drawing tools, replay, multi-chart, plus our own indicators,
  chart types and drawings. Seconds and tick charts from MT5 tick history. Full list: `PARITY.md`.
- Trader indicators from your TradingView chart: EMA stack, EMA 9/15 cross with 200 filter, UT Bot style ATR trail,
  MTF EMA200 trend panel (ADX, score, signal), MTF EMA alignment, FX strength ranking from 28 pairs.
- Pine Editor (PineTS) with 28 templates (26 strategies, 2 indicators) and a strategy tester.
- Order form (Exness-style), one-click strip on the chart, positions with bulk close, SL/TP lines you drag.
- Status bar (equity, free margin, balance, margin, margin level, leverage, total P/L), notification bell,
  light/dark theme, sounds, shortcuts sheet (Ctrl+/), export/import of your layouts.
- Technicals workspace (Pravex-style): rating gauges, ratings per timeframe, rating history, pivots; trade calculator.
- Risk engine on every order, journal with MT5 statement import, alerts, backtester with sweep, walk-forward and
  Monte Carlo, AI agent (no order tool), order flow (Binance, CME via Rithmic), phone access (Tailscale).
- Trade management after the order (break-even, trailing, up to 5 partial take-profits, OCO, named bracket
  templates picked on the order form), live prop-firm
  equity guard, Telegram alerts when you are away, nightly backups and restart safety.
- AI with your own knowledge base, skills, memory, a scored track record, Deep analysis and evals.
- Brokers: MT5 (Exness, prop firms, Vantage) and the Exness Trader API.
- Exposure guard (risk per currency, asset class and correlated group, trades per day), prop-firm presets with a rule
  tracker and cost ledger, trade copier (off by default).
- Armed trading hotkeys and click-to-place limit/stop orders on the chart, both with the engine's risk checks.
- Alert lines on the chart (Alt+A, drag to move, × to remove) and orders from the Long/Short Position drawing.
- Research: local market-data store, variable spread and real-tick fills in backtests, look-ahead/repaint checker,
  paper forward tests.
- Order flow recorder, replay and Binance backfill, footprint analytics, multi-venue heatmap (Binance, Bybit, OKX).
- Journal screenshots, tilt meter, missed trades, weekly review; an update script with backup and rollback.

## 1. Install the tools (once, all free)
1. Python 3.12 from python.org. In the installer tick "Add python.exe to PATH".
2. Node.js 22 LTS from nodejs.org.
3. MetaTrader 5 from your broker (Exness) or prop firm.

## 2. Engine
Open PowerShell in the `app\engine` folder:
```powershell
py -3.12 -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python -m pytest -q
```
All tests must pass (`scripts\setup.ps1` does this for you).

## 3. One portable MT5 terminal per account
MT5's Python link talks to one terminal per account, so each account gets its own copy:
1. Copy the installed MetaTrader 5 folder to `C:\MT5\exness-demo-1` (and `C:\MT5\prop-ftmo-1`, and so on).
2. Start it once with `C:\MT5\exness-demo-1\terminal64.exe /portable`, log in to that account, and turn on Algo Trading (Ctrl+E).
3. Close it. The app starts and watches it from now on.
Start with an Exness **demo** account.

## 3b. Exness Trader API and Vantage (optional)
Exness accounts can also trade through the official Exness Trader API instead of an MT5 terminal: in Exness
Personal Area > API Management create a key (Trading, for a demo/trial account first, with your PC's IP as
allowed IP), then Settings > Accounts > Connection "Exness Trader API" with the account number, the Gateway host
from DNS Hostnames, the API key id and the private key (kept in Windows Credential Manager). Live trading needs
Type live, Environment live and "Allow live trading". Vantage has no retail API: use it through MT5 (section 3).
Details and checks: `docs/BROKER_APIS.md`.
The adapter needs two engine packages added on 2026-12-21 (`cryptography`, `websockets`): after pulling, run
`.venv\Scripts\pip install -r requirements.txt` again in `app\engine`.

## 4. Desktop app
PowerShell in the `app\desktop` folder:
```powershell
npm install
npm run build
npm start
```
The app opens with the Paper (simulator) account. Click ⚙ (top right):
- Add an MT5 account: name, demo/live/prop, server, login, password, terminal path
  (`C:\MT5\exness-demo-1\terminal64.exe`), and a symbol map if your account uses suffixes
  (`XAUUSD=XAUUSDm, EURUSD=EURUSDm`). Save and connect: it connects right away and the list shows its status
  (Connected, Connecting…, or Error with the reason). Edit, Reconnect, Disable and Remove work while the app runs;
  if something is open on that account the app lists it and asks first (nothing is closed).
- Closing the window keeps the engine running in the tray (equity guard, trade manager, alerts, Telegram, morning
  brief). Quit from the tray icon or ⚙ > Window; it lists what is open and asks first.
- AI: open the AI panel > AI settings > **Providers** (section 14b). Pick a subscription, an API or a local model,
  paste a key if it needs one, press Test connection.

## 5. Daily use
- **Setup checklist** (opens at the first start; later ☰ > Setup checklist or Ctrl+K "checklist"): read-only checks of
  the data folder, MT5 terminal path, a connected MT5 demo account, risk ceilings and your rules, MT5's own AI/MCP off,
  Telegram (with Send test), an AI provider that passed Test connection, backups, disk encryption and the update
  channel. Each item says OK / needs you / info / not on this OS in English and Bangla, and its button opens the place
  to fix it; nothing changes by itself. **Help**: the ? in each panel's header opens that panel's page.
- Ctrl+K: command bar (`XAUUSD M5`, `eurusd h1`, `market`, `quant`, `close all`).
- Order ticket: type the stop loss; the lot is sized to your risk %. The button stays off with the reason
  when a rule blocks it. SL/TP lines on the chart can be dragged.
  - Regular form: size by risk % or fixed lots. SL/TP in price or pips; with fixed lots also money or % of equity;
    TP also in R. +/- buttons step each field. The form shows the spread in pips, the margin and the pip value.
  - One-click: turn it on per account in the ticket's One-click tab (lots, SL pips, TP pips). Sell/Buy buttons then
    sit on the chart and send a market order without asking. A live or prop account needs one more switch, where
    you type LIVE (or PROP), and a max lots per click. Both switches stay on only in that window until the app
    reloads; a new window or an imported workspace starts with one-click off, and turning it off in one window turns
    it off in all. Your risk rules still check every click, so set the SL pips.
- Positions: Open / Pending / Closed tabs. ▾ beside Close all: close profitable, losing, buys, sells, this symbol, or
  cancel pendings (buys, sells and this symbol close positions only; pendings stay until you cancel them). ✎ edits
  SL/TP in the row, BE moves SL to entry, Part closes part (lots above 0 and below the position's size), Manage sets
  the rules in section 11.
- Technicals (top bar or Alt+5): buy/sell gauges, ratings across timeframes, pivots, and the Calculator. The Calculator
  works out lot, risk, margin, break-even and stop-out for up to 4 targets; "Send to order form" fills the ticket,
  you still press Buy/Sell. 1 pip = 10 points on 3/5-digit quotes and on 2-digit gold (XAUUSD $1 = 10 pips).
- Kill (top right): blocks new orders and closes everything on that account.
- ⧉ opens another window; drag it to your second monitor.
- Risk ceilings (1% / 5% / 20%) live in `settings.json` under `risk_ceiling`; the app can only lower them.
- **Hotkeys** (order ticket > Hotkeys tab): buy, sell, flatten the symbol, break-even, cancel the symbol's pendings, reverse. Every
  key is unbound until you bind it. Keys work only while armed, per account, in that window until it reloads; a live
  or prop account needs the typed word, as for one-click. Orders use the one-click lots and SL/TP pips.
- **Click-to-place**: chart ⊕ Place order (or Alt+click) opens a confirm for a limit or stop at that price with the
  risk preview; nothing is sent until you press Place.
- **Move a pending order**: drag its dotted entry line on the chart. A confirm shows the new SL/TP (they move with
  the entry unless you pick "SL / TP stay") and the new risk; nothing moves until you press Confirm (LIVE/PROP also
  need the tick), Escape puts the line back. The engine checks the move like a new order and refuses a price that
  would fill or trigger at once. Offered on the simulator, MT5 and the Exness Trader API; SL/TP lines of a pending
  order drag like a position's.
- **Alert lines**: Alt+A on the chart (or right-click > Add alert here) sets a price alert at the cursor (at the
  market when the cursor is off the price pane): crossing either way, once, app toast and sound. It shows as a dashed
  amber line with a bell label and its price on the axis. Drag the line to move the alert; its × (or select it and press
  Delete) removes it. Every active price alert of the chart's account and symbol is drawn, also ones made in the Alerts
  panel; a fired "once" alert leaves the chart. Alerts only notify, never trade.
- **Position tool to order**: draw a Long/Short Position (Measurements group), click it and press the send icon on its
  toolbar (or right-click it > Place order from this plan). The confirm takes side, entry, SL and TP from the drawing:
  a limit or a stop from where the entry sits against the market, or "Market now" with the same SL/TP; size by the
  order ticket's risk % (else the account's risk per trade); the engine's risk preview is shown. Nothing is sent until
  you press Place (LIVE/PROP, or an account whose kind is not known yet, also need the tick); Escape cancels.
- **Unknown orders**: when a send broke off mid-way the account is blocked and a banner lists the order. Look in MT5,
  then mark it executed or not executed (PC only; "not executed" is refused while the engine sees it at the broker).
- After this update, a layout you saved earlier does not show the new panels (Prop firm, Copier, Data manager):
  Ctrl+K > reset layout, or open the panel from Ctrl+K.

## 6. Order flow (free)
Top bar → **Order flow**. Pick Binance futures or spot, type a symbol (`BTCUSDT`, `ETHUSDT`),
a bar length and a row size (`auto` picks about 1/1000 of price).
- **Heatmap**: resting liquidity over time (bright = big orders), bubbles = trades (green bought, red sold,
  white ring = unusually large).
- **Footprint**: per bar, volume sold at the bid x bought at the ask for each price row. Bold numbers are
  3:1 diagonal imbalances, the yellow box is the bar's point of control. Delta and volume sit under each bar.
- **DOM**: bids, asks and volume traded at each price this session. Bottom strip: cumulative delta.
- Wheel zooms price, Shift+wheel zooms time, drag pans, double-click goes back to following price.
- **Record / Replay… / Backfill…**: record a symbol's trades and book to disk, replay a session at 0.25x-60x through
  the same footprint, DOM and heatmap, or download Binance trades for a range (footprint and delta only).
- **Analytics** menu: stacked imbalances, naked POCs, unfinished auctions, liquidity walls, absorption hints (hints, not
  signals); sounds for big prints, off by default.
- **Multi-venue**: Binance, Bybit and OKX (spot and perps) on one heatmap with spot vs perp delta. Details:
  `docs/ORDERFLOW.md`.
Forex and gold CFDs have no central order book, so they have no real footprint. For gold order flow
use CME gold futures (GC/MGC) through Rithmic (coming next, `docs/RITHMIC.md`).

## 7. Phone and other computers
See `docs/REMOTE.md`: Tailscale (free, private), authenticator code, each new device approved on the PC.
Remote devices cannot change settings, and can only trade if you allow it on the PC.

## 8. Risk rules
Every order (ticket, one-click, chart drag, AI proposal you accept) goes through the engine: stop loss required,
1% per trade, 5% daily, 20% max drawdown, prop rules, news lock, kill switch. In ⚙ Settings > Risk rules you can
tighten an account live: lower the limits, pause new orders after N losing trades in a row, and block a symbol for
some minutes after a loss on it. Both protections are off by default. The app can never go looser than `risk_ceiling`.

## 9. Backtesting
Quant > Strategy tester runs Pine strategies on the chart and JSON rule strategies in the engine. Add costs to a rule
strategy: spread, commission, slippage, swap per lot per night (`swap_long`, `swap_short`; triple swap on Wednesday by
default). Under every result a Monte Carlo panel reshuffles or resamples the trades and shows the chance of hitting
your drawdown limit, and of reaching a prop target first. The optimiser sweeps up to 2 parameters (heatmap, 400 runs
max) or runs a walk-forward test.
- **Data manager** (Quant workspace, or Ctrl+K): keeps M1 bars and ticks per broker in `marketdata.db`, backfills from MT5 and
  reports gaps and spikes (it never repairs them). Backtests use it when it covers the range. MT5's "Max bars in
  chart" (Tools > Options > Charts) limits how far back the first backfill goes.
- **Realism**: variable spread from stored quotes and stop/target fills tick by tick. Optimise, walk-forward and
  forward tests still use the fixed spread.
- **Repaint check** (Strategy tester): reruns the strategy on cut histories and lists bars that repaint or read future
  bars, for rule and Pine strategies.
- **Forward tests**: a saved rule strategy runs on live bars as they close, shadow (no orders) or paper (simulator
  account only), and compares itself with the backtest of the same period.

## 10. Journal
Trades sync from MT5 by themselves. Journal tabs: Trades, Calendar (P&L per day), Breakdown (by setup, symbol,
weekday, hour, side, plan followed) and Playbooks (rule checklist ticked per trade). Import statement reads an MT5
History report saved as HTML or CSV into its own source, so old or prop accounts can be studied without a terminal.

Journal upgrade:
- **Screenshots**: the app takes a chart picture when a position opens and when it closes (the chart on screen if it
  shows that symbol, otherwise a hidden chart of the symbol; if neither works the trade shows why). The editor shows
  entry and exit thumbnails; *Add screenshot* and *Upload picture* add more. Files live in
  `<data folder>\journal_media` (4 MB per picture, 1 GB in all by default, oldest first; `PUT /journal/media-limits`
  with `max_total_mb` / `keep_days`). Turn automatic pictures off with `localStorage["tt.journal.autoShots"]="off"`.
- **Tilt meter** (Trades tab and status bar): 0-100 from quick re-entries after a loss, a bigger size after a loss,
  rule breaks (plan not followed, mistake tags, revenge/greed mood, orders the risk engine blocked), more trades than
  the usual day, and the loss streak. It only informs; the risk rules' pause and cooldown are what stop orders.
- **Kept / exit efficiency**: the share of the best open profit (MFE) the exit kept, what was left on the table, and
  MAE as a share of the planned risk. *Replay on chart* opens the trade's symbol framed on the trade with entry,
  exit, SL and TP drawn; *Step through* starts bar replay just before the entry.
- **Missed** tab: setups you saw and did not take (symbol, time, playbook, entry/SL/TP, reason). The outcome is read
  from M1 bars after that time (which of SL and TP came first, in R; both in one bar counts as the stop).
- **Weekly review** tab: one review per ISO week in your time zone: stats, best and weakest setup, mistakes and what
  they cost, plan adherence and checklist score, exits, tilt by day, missed setups. Plain arithmetic (no AI), kept
  once the week ends, *Rebuild* recomputes it.
- **Execution** tab: how fast your orders reach the broker and what the fills cost, from the orders this terminal
  sent. Round trip p50/p95 (your click to the broker's answer, split into click to engine and engine to broker),
  slippage against the price the order was decided at in pips and money (negative = worse for you), rejects by MT5
  code and broker message, by session (UTC: Asia 21-07, London 07-12, New York 12-21), symbol and hour of your day,
  and the latest orders. Simulator orders never mix into the real figures (switch Real / Simulator).
- **What-if** tab: your closed trades replayed on one-minute bars with other exit rules, beside what you did. Presets
  BE at 1R, TP 2R fixed, Trail 1.5 ATR, Time stop 4h, or your own set (SL yours / in R / in pips, TP yours / none / R /
  pips, break-even, trailing, time stop; ends at your own exit or only by the rules). Same entry and size, 1R = your
  first stop; a bar that touches both the stop and the target counts as the stop; a sell's exits pay the spread
  (stored ticks, else the fixed spread you type). Trades without bars or without a known stop are counted and left out
  (a fallback 1R in pips brings trades placed in MT5 back in). Net R, win rate, expectancy, max drawdown, by setup and
  session, and an equity line each. It waits its turn while an optimisation or import runs.
- **Price alerts never miss a wick**: an alert on a price level or drawn line (above, below, crosses) fires when the
  price touched the level at any time since the last check (every 2 s), from live ticks of open charts and M1 bars,
  not only from the last close. A spike through the level and back fires once. Alerts on indicators still use the close.

## 11. Trade management
Positions > **Manage** on a row opens the rules for that position; the engine runs them while the app is open.
- **Auto break-even**: once profit reaches N R (or N pips), the SL moves to entry, plus an optional offset.
- **Trailing stop**: Fixed pips, ATR multiple or Swing low / high of the last N closed bars; it can start only after
  some R or pips of profit.
- **Take-profit ladder**: up to 5 levels by price or R, each closing a % of the position; optionally SL to
  break-even after the first one.
- **OCO**: Positions > Pending, tick two pending orders (for example a buy stop and a sell stop around news) and
  press **Link as OCO**; when one fills or leaves the book the engine cancels the other.
- **Save as default**: the same rules go on every new position of that account; Clear default stops that.
- **Bracket templates** (like NinjaTrader ATM): Order form > Bracket > + makes a named template: stop loss in pips or
  an ATR multiple (required), up to 5 targets in pips or R adding up to 100%, break-even, trailing, and whether the
  last target goes to the broker as the TP. Pick it on the order form, in One-click or in Hotkeys (None = as before):
  the stop loss and TP fill from it, the order is still sized by your risk and checked by every rule, and once it
  fills the trade manager runs the template's rules on the position. Templates are edited on the PC only.
- Rules only ever tighten the stop and never remove the broker-side SL, so the position stays protected when the PC
  is off. They are saved, so a restart picks them up. A broker that keeps rejecting a change gets a pause, then
  that rule is switched off for the position with a notification.

## 12. Prop guard
For a **prop** account the engine watches floating equity against the firm's daily and max-loss limits, counted from
the firm's own day reset (time zone, summer time, hour in the account's prop settings). At 60% of a limit you get one
warning; at the buffer (80% by default) it cancels pendings, closes all positions and locks the account until the
firm's day rolls. It tries the closes 3 times, 10 seconds apart, then tells you to close the rest by hand.
**This is on by default for every prop account (`live_guard`).** For your own accounts the same guard closes
positions at your daily limit only if `close_positions_on_daily_limit` is on (off by default). The guard bar shows
how close equity is to each limit. A day start taken on a weekend start is marked provisional and corrected when
the broker clock is confirmed.

## 12b. Exposure, prop firms and copier
- **Exposure guard** (⚙ Settings > Risk rules > Exposure guard; 0 = off, all off by default): caps on risk if every
  stop is hit, as % of equity: net per currency, per asset class, one direction of a correlated group (built-in or your
  own), new trades per broker day and per symbol. An order that reduces an exposure is always allowed.
- **Prop firm** panel: presets for FTMO, FundedNext, The5ers, FundingPips and E8 fill the prop rules form (nothing
  changes until you Save; each preset names its source page and the date it was read, 2026-12-22: open that page
  first, firms change rules). The tracker shows target progress, trading and profitable days, best-day share, largest
  lot, weekend holds and the live loss levels. The ledger keeps fees, resets and payouts with ROI (changes on the PC only).
- **Copier** panel: one master, followers by their own risk % or a lot multiplier, a symbol map per follower. Off by
  default; only positions opened after you turn it on are copied; each copy goes through the follower's own risk
  rules; a prop account copies only with `allow_copy_trading`. Settings change on the PC only.
- News lock for your own accounts (⚙ Settings > Risk rules, off by default): no new orders on the affected currencies around high-impact news; tightening a stop and closing always work. The optional pre-news flatten (also off) closes those positions and cancels their pending orders a few minutes before the release. If the news calendar can't be read, the lock is off and the top bar says so.

## 13. Notifications when you are away
⚙ Settings > Notifications: alerts in the app and on Telegram for margin level (below 150% by default), drawdown and
daily-loss warnings, locks, the broker connection down (after 60 s) and back, a position without a stop loss, guard
actions and trade-manager failures. Each one is sent once per cooldown (30 minutes). Telegram uses the same bot token
as price alerts (type it in ⚙ yourself) and your chat id.

## 14. AI assistant
- **Knowledge base**: your rules, strategies, methods and notes, searched by keyword (works offline); with an Ollama
  embedding model (`nomic-embed-text`) it also searches by meaning. Six starter documents; import your own files.
- **Skills**: 8 step-by-step playbooks (market analysis, risk check, prop-firm guard, trade review, journal review,
  strategy research, indicator builder, morning brief). Edit them; every version is kept and can be restored.
- **Memory**: the AI keeps a preference or lesson only when you said it yourself, and never stores anything that
  looks like a password, key or account number. You see, pin, edit and delete everything.
- **Analyses**: each view the AI records is scored after its horizon from the broker's bars (hit rate, Brier score).
- **Checks**: every number in an answer must come from a tool, your knowledge base or your own message; if not, the
  AI revises once and any number still unchecked is marked. Alerts, notes and memories it wants without your words
  wait for your Confirm. It still has no order tool.
- **Cost**: cost per answer, a daily and a monthly budget, and a fallback list of providers that ends at Ollama.
- **Deep**: the Deep button runs bull, bear and risk passes and a judge (about 4x the cost; the estimate shows first).
- **Morning brief on a schedule** (AI settings, PC only): time, weekdays, watchlist and provider; read-only tools,
  budget-checked, kept in history, shown in the bell and sent to Telegram if your notifications have a chat id. It runs
  inside the engine, so only while the app is running (a run missed by up to 3 hours happens at the next start).
- **Long chats** are compacted (older turns summarised, exact tool values kept); Anthropic prompt caching cuts cost.
- **News** reaches the AI only as fixed fields (currency, event, direction, impact); the headline text is shown to you.
- **Track record**: Brier score by model and skill; proposals you accepted are linked to the real trade, the ones you
  passed on are scored as shadow trades.
- **Audit**: every number in an answer is marked with the tool call it came from; the audit log is hash-chained and
  AI settings has a Verify button. A remote embeddings server is allowed only with its own checkbox.
- From the phone the AI cannot store a memory, note or alert directly: it becomes a Confirm card for the PC.
- Search understands English, Bangla and Banglish (gold, গোল্ড, সোনা, XAUUSD).
- **AI settings** (button in the AI panel): Providers (section 14b), Knowledge, Skills, Memory, Analyses, Instructions (your custom
  instructions, default and analysis provider, routing and budget, MT5 safety), Evals (offline and live test cases
  with history, so you can compare models on your own questions).

## 14b. AI providers: any AI, ready-made (AI settings > Providers)
Every option has a ready card with setup steps in Bangla (English with one tick), what was found on this PC, and a
Test connection button that sends one tiny prompt and says in Bangla and English what to do if it fails (not
installed, not logged in, bad key, wrong model, server not running, rate limit).
- **Subscriptions** (no per-token cost; you log in once yourself in a terminal, the app never sees a password):
  Claude Pro/Max via Claude Code (`claude`), ChatGPT Plus/Pro via the OpenAI Codex CLI (`codex login`), Google Gemini
  via the Gemini CLI (`gemini`, free with a Google login), GitHub Copilot via the Copilot CLI (`copilot`, then
  `/login`), and Google's Antigravity CLI (`agy`, Google sign-in: `agy login`; the same Google account works with the
  Gemini CLI card too). The app runs them with no tools (they cannot edit files or run commands), in an empty folder,
  with no API key of any provider in their environment, and reads their JSON output. Antigravity's card carries a
  "Read Google's terms" note: Google's terms allow headless use but forbid using it as a raw model proxy for another
  agent loop, and Google may keep and review what you send.
- **API keys**: Anthropic, OpenAI, Google Gemini (AI Studio key), OpenRouter, Groq, DeepSeek, Mistral, xAI Grok, Azure
  OpenAI (endpoint + deployment + API version), Together, Fireworks, or any OpenAI-compatible endpoint / your own
  proxy. The key goes to Windows Credential Manager and is never shown again, written to settings.json or sent to the
  phone. Prices are filled where the provider publishes them (checked 2026-12-22; they change). A paid API with no
  price is not counted by the budget cap: type its price.
- **Local**: Ollama (port 11434), LM Studio (1234), llama.cpp server (9931); no key, this PC only.
- **Free router**: FreeLLMAPI (MIT, github.com/tashfeenahmed/freellmapi), an OpenAI-compatible router on this PC
  (desktop app from the Microsoft Store on port 31415, or Docker on 3001) that spreads requests over the free tiers of
  providers whose keys you add in its dashboard. Model `auto` (or `auto:fast`, `auto:smart`), its one unified key
  (`freellmapi-…`) goes to Credential Manager, price 0, and each answer says which model really wrote it (its
  `X-Routed-Via` header). Its card warns before you add it: every prompt (chart data, account figures, journal notes)
  goes to those third-party companies, its README says "personal experimentation only", free tiers can change or
  stop, and it is not recommended for deep analysis or the morning brief (those routes get a note when they only use
  it as "same as chat").
- **Fallback order**: if a provider fails, the next one answers and the reply says which and why. Works with the model
  per kind of work (that route's provider first, then this order).
- Adding, editing, removing, keys, tests and the order are PC-only (refused through remote access).

## Pine worker
If Pine scripts do not run and a toast says the Pine engine file is missing, run `npm run pine-worker` in
`app\desktop` and reload.

## Data folder
`%LOCALAPPDATA%\TradingTerminal`: settings.json, terminal.db (orders, deals, journal), engine.log (rotates at
10 MB, 5 old parts kept), backups\. Only one engine runs per data folder (`engine.lock`), and only one app window
set per PC: starting the app again brings the open window to the front.

## Backups
The engine backs up `terminal.db` (SQLite online backup, checked with `PRAGMA integrity_check`) and `settings.json`
(no secrets: those stay in Credential Manager) once a night after 03:00, or at the next start if the PC was off, into
`backups\YYYY-MM-DD_HHMM\`, and keeps the newest 14. It also saves a copy before a database schema change after an
update and before any restore.
```powershell
cd app\engine
.venv\Scripts\python -m tt_engine.backup list
.venv\Scripts\python -m tt_engine.backup now --reason pre-update      # before you pull an update
.venv\Scripts\python -m tt_engine.backup restore 2026-12-21_0305 --confirm RESTORE   # app closed
```
Add `--settings` to restore settings.json too. The running engine has the same: `GET /backups`, `POST /backups`,
`POST /backups/{name}/restore` with `{"confirm": "RESTORE"}` (PC only, never through phone access); restart the app
after a restore.
In the app: ⚙ Settings > Backups lists them, backs up now and restores (type RESTORE).

## Updating (with backup and rollback)
```powershell
powershell -ExecutionPolicy Bypass -File scripts\update.ps1                 # to origin/main
powershell -ExecutionPolicy Bypass -File scripts\update.ps1 -Ref origin/main -Restore
```
(`scripts/update.sh` does the same in Git Bash or Linux: `--ref`, `--force`, `--restore`, `--skip-tests`, `--no-deps`.)
It refuses when tracked files have local changes, and while positions or pending orders are open (the last state the
engine wrote to `<data folder>\runtime\exposure.json`), because the update stops the app and with it trailing,
break-even, OCO and the live equity guard; broker SL/TP stay. `-Force` overrides that. Then it closes the app, makes a
`pre-update` backup, fetches and fast-forwards (the previous commit is written to `runtime\update-last.json`),
reinstalls packages, rebuilds the desktop app and runs the engine and desktop tests plus an import check (doctor runs
last; its FAIL lines are shown, not rolled back). Any failure puts the code and packages back on the previous commit;
the database backup goes back only with `-Restore`, otherwise the restore command is printed.

## Performance bench
`tests-ui/bench_chart.mjs` loads 10k and 100k synthetic M1 bars into the real chart with 12 native indicators, pans
frame by frame and prints FPS, p50/p95/worst frame time, load time and JS heap (also saved as
`bench-chart-<date>.json`). Run it on the PC with the real GPU (headless software rendering gives meaningless numbers):
start the engine and `npm run dev`, then
`$env:CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"; $env:HEADED="1"; $env:TT_PORT="<port>"; node tests-ui\bench_chart.mjs`
(Playwright installed: `npm i -D playwright` in a scratch folder, or run the file from there).
Targets: p95 frame at most 16.7 ms at 10k bars and 33 ms at 100k. `BARS`, `INDICATORS`, `SECONDS` change the load.

## Restart safety
At every start the engine compares what each broker holds with its database and logs a report
(`GET /reliability/startup_report`): positions and pending orders without a stop loss, positions not opened from this
app, trades closed while the app was off, orders whose result is unknown, locks. Every position without a stop loss
raises a Risk alert (toast and bell), at start and whenever one appears later (after a 60-second grace). While any
position is open the engine keeps Windows from sleeping by itself; it cannot stop a manual sleep or an update restart,
so set Windows Update active hours to your trading hours. A crashed chart window reloads by itself (3 times in
5 minutes, then it asks); window positions are remembered. The start-up report is shown in the app after each start.

## MT5's own AI Assistant: keep its trading off
New MT5 builds have an AI Assistant and an internal MCP server that can place and close orders around this app's risk
engine. In every MT5 terminal: Tools > Options > MCP: untick "Enable internal server"; AI Assistant tab: Trading = no
trading. `doctor` fails if an MCP server is listening and reminds you until you confirm with
`python -m tt_engine.doctor --ack-mt5-ai` (again every 30 days and after adding a terminal).

## CI
`.github/workflows/ci.yml` runs on every push and pull request, on Windows and Linux: engine tests, desktop type
check, unit tests, production build, plus `pip-audit` and `npm audit` as reports. To block merges that fail it, turn
on branch protection for `main` in GitHub (Settings > Branches > require the `test` checks).

## Design and credits
Colours, spacing and type come from one token set at the top of `desktop/src/styles.css`; the rules are in
`docs/DESIGN.md`. The interface clean-up followed the unslop method by Damir Sokolovsky (@heydamir,
github.com/heydamir/unslop, CC BY 4.0). Icons use Lucide paths (ISC). Charts are Vela by LuxAlgo.
