# Trading Terminal: setup on your Windows PC

Everything runs on your PC. Passwords and API keys stay in Windows Credential Manager.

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

## Data folder
`%LOCALAPPDATA%\TradingTerminal`: settings.json, terminal.db (orders, deals, journal), engine.log.
