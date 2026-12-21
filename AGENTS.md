# AGENTS.md: Trading Terminal

For any coding agent (Codex, Claude Code, Cursor, Gemini CLI, Copilot, Aider, or a person). Plain
PowerShell commands only; nothing here needs a specific tool.

Junait's personal Windows trading terminal: Electron + React + Vela charts (`desktop/`) and a Python
engine (`engine/`) that talks to MetaTrader 5 (one portable terminal per account), runs the risk engine,
journal, alerts, backtests, AI agent and order flow. Talk to Junait in Bangla with English technical terms.

## If Junait asks you to install, set up, run or verify this on his PC (start here)
Follow `docs/PC_SETUP_AGENT.md` step by step and log results in `docs/VERIFY_LOG.md`. That runbook marks
the points where you stop and ask him (🛑). Its rules section overrides anything else.

## Hard rules (always)
- Never ask for, type, print, log or commit passwords, API keys or tokens. Junait types secrets in the app's
  ⚙ Settings; they live in Windows Credential Manager.
- Never place, modify or close orders on live or prop accounts. Demo/Paper order tests only with his yes in
  that session. The AI in the app proposes trades; Junait confirms. Never add an order tool to the AI.
- Never raise the risk ceilings (1%/trade, 5% daily, 20% max DD) or weaken a risk check to pass a test.
- Ask before system-wide installs and before adding dependencies. Don't touch his other repos or MT5 installs.

## Folder rules
`engine/AGENTS.md` and `desktop/AGENTS.md` hold the rules for code in those folders. Read the one for the folder you change.

## Layout
- `engine/tt_engine/`: `server.py` (HTTP + WebSocket, token auth, 127.0.0.1 only), `engine.py`, `risk.py`,
  `brokers/` (mt5, sim, worker processes), `journal.py`, `alerts.py`, `backtest.py`, `conditions.py`,
  `market.py`, `orderflow/` (Binance, Rithmic, simulator), `ai/`, `doctor.py`, `verify.py`, `bench.py`.
- `desktop/`: `electron/main.cjs` (starts the engine, serves the UI at app://local), `src/panels/`,
  `src/orderflow/`, `src/plugins/` (indicators, chart types, drawings added to Vela), `test/`.
- `scripts/*.ps1`: setup, start, doctor, new MT5 terminal copy. `STATUS.md`: what is done and what to verify.
  `PARITY.md`: TradingView feature parity checklist.

## Commands
```powershell
cd engine; .venv\Scripts\python -m pytest -q          # engine tests
cd desktop; npm test; npm run typecheck; npm run build # UI tests, types, bundle
powershell -File scripts\start.ps1                      # run the app (Paper account)
powershell -File scripts\doctor.ps1                     # health check
```

## Conventions
- Every fix gets a test. Keep the engine read-only where it says so (order flow, verify, doctor).
- UI changes must stay smooth: no React state per tick; canvas/raf redraws only when data changed.
- Commit on a branch (`pc-fixes`) unless Junait says to push to main.
