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
- Trade management after the order (break-even, trailing, up to 5 partial take-profits, OCO), live prop-firm
  equity guard, Telegram alerts when you are away, nightly backups and restart safety.
- AI with your own knowledge base, skills, memory, a scored track record, Deep analysis and evals.
- Brokers: MT5 (Exness, prop firms, Vantage) and the Exness Trader API.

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
  (`XAUUSD=XAUUSDm, EURUSD=EURUSDm`). Restart the app to connect it.
- AI keys: pick a provider and paste its key. For Ollama nothing is needed. Base URL and model of
  every provider (your own proxy too) are in `%LOCALAPPDATA%\TradingTerminal\settings.json`.

## 5. Daily use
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

## 6. Order flow (free)
Top bar → **Order flow**. Pick Binance futures or spot, type a symbol (`BTCUSDT`, `ETHUSDT`),
a bar length and a row size (`auto` picks about 1/1000 of price).
- **Heatmap**: resting liquidity over time (bright = big orders), bubbles = trades (green bought, red sold,
  white ring = unusually large).
- **Footprint**: per bar, volume sold at the bid x bought at the ask for each price row. Bold numbers are
  3:1 diagonal imbalances, the yellow box is the bar's point of control. Delta and volume sit under each bar.
- **DOM**: bids, asks and volume traded at each price this session. Bottom strip: cumulative delta.
- Wheel zooms price, Shift+wheel zooms time, drag pans, double-click goes back to following price.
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

## 10. Journal
Trades sync from MT5 by themselves. Journal tabs: Trades, Calendar (P&L per day), Breakdown (by setup, symbol,
weekday, hour, side, plan followed) and Playbooks (rule checklist ticked per trade). Import statement reads an MT5
History report saved as HTML or CSV into its own source, so old or prop accounts can be studied without a terminal.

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
- **AI settings** (button in the AI panel): Knowledge, Skills, Memory, Analyses, Instructions (your custom
  instructions, default and analysis provider, routing and budget, MT5 safety), Evals (offline and live test cases
  with history, so you can compare models on your own questions).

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
