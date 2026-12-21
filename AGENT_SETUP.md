# AGENT_SETUP: install and run this terminal on Junait's Windows PC

For a coding agent (Claude Code) running in a terminal on Junait's PC. Follow the steps in order,
stop at the first FAIL and fix it before going on. Talk to Junait in Bangla with English technical terms.

## Rules for the agent (read first)
- Never type, read, store or log a password, MT5 login password, Rithmic password or API key. Junait enters
  every secret himself in the app's ⚙ Settings; the app keeps them in Windows Credential Manager.
- Never place, modify or close a live order. Order tests run on the **Paper** account or an **Exness demo** only,
  and only after Junait says yes in that session.
- Never raise the risk ceilings (1% per trade, 5% daily, 20% max drawdown) in `settings.json`.
- Ask Junait before installing anything system-wide (Python, Node.js, MetaTrader 5, Tailscale). Packages inside
  this repo (engine\.venv, desktop\node_modules) are installed by `scripts\setup.ps1` without asking.
- Do not touch Junait's other repos, EAs or MT5 terminals. New MT5 copies go under `C:\MT5\`.
- If a step fails, read the output, fix the cause in this repo, rerun the step. Report what you changed.

## 1. Prerequisites (ask Junait before installing any of these)
| Tool | Version | Check |
| --- | --- | --- |
| Python | 3.12, 64-bit, "Add to PATH" ticked | `py -3.12 --version` |
| Node.js | 22 LTS | `node --version` |
| Git | any | `git --version` |
| MetaTrader 5 | from Exness or the prop firm | `C:\Program Files\MetaTrader 5\terminal64.exe` exists |

`winget install Python.Python.3.12`, `winget install OpenJS.NodeJS.LTS` work if winget is present.

## 2. Install (no secrets needed)
```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```
It makes `engine\.venv`, installs pinned packages, runs the engine tests and the desktop unit tests,
builds the desktop app and runs the health check. Expected: all tests pass, health check has no FAIL.

## 3. First start (Paper account)
```powershell
powershell -File scripts\start.ps1
```
The app opens on the Paper (simulator) account with a live XAUUSD chart. Check with Junait:
chart moves, order ticket shows a lot size, a paper order opens and closes, the journal shows the trade.

## 4. Health check any time
```powershell
powershell -File scripts\doctor.ps1          # human-readable
powershell -File scripts\doctor.ps1 --json   # for the agent
```

## 5. MT5 accounts (one portable terminal per account)
MetaTrader5's Python link drives one terminal per process, so each account needs its own terminal copy.
For each account Junait wants (start with an Exness **demo**):
```powershell
powershell -File scripts\new-mt5-terminal.ps1 -Source "C:\Program Files\MetaTrader 5" -Name exness-demo-1
```
Then **Junait** does: start `C:\MT5\exness-demo-1\terminal64.exe /portable`, logs in, presses Ctrl+E
(Algo Trading on), closes it. In the app: ⚙ > Add MT5 account (name, demo/live/prop, server, login,
terminal path, symbol map such as `XAUUSD=XAUUSDm`), and he types the password there. Restart the app.
Run `scripts\doctor.ps1`: the account line must say "password stored".

## 6. Verify on the Exness demo (only with Junait's yes)
Work through `STATUS.md` > VERIFY-ON-PC. For each item write the result (numbers, retcodes) into STATUS.md.
The latency test: `.venv\Scripts\python -m tt_engine.bench --account <id> --orders 20` (demo only; it
refuses a live account).

## 7. Optional modules
| Module | What Junait does | Doc |
| --- | --- | --- |
| AI providers | pastes API keys in ⚙ > AI keys, or runs Ollama, or signs in to Claude Code | README.md |
| Crypto order flow | nothing: public exchange data, no account | README.md "Order flow" |
| Rithmic (futures order flow) | Rithmic credentials from a prop firm or Rithmic trial, entered in ⚙ | docs/RITHMIC.md |
| Remote browser / phone | installs Tailscale on PC and phone, signs in to his own Tailscale account | docs/REMOTE.md |

## 8. What only Junait can do
- Install system tools if missing (Python, Node.js, MT5, Tailscale).
- Log in to each MT5 terminal once, enter MT5 passwords, AI keys and Rithmic credentials in the app.
- Say yes before any demo order test; decide when a live account is added.
- Approve every AI trade proposal; the AI never sends orders itself.

## 9. Updating
```powershell
git pull
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```
Settings and the journal live in `%LOCALAPPDATA%\TradingTerminal` and survive updates.
