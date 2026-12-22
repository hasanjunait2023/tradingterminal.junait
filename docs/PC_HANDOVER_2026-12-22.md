# PC handover — Trading Terminal on Junait's Windows PC (2026-12-22)

Written by the PC setup agent (Sara/Shakil team) at Junait's request, so the developing
agent can see exactly what was set up on the PC, what broke, what was fixed, and what is
still open. Evidence for every claim is in `docs/VERIFY_LOG.md` (newest run at the top).
Read `AGENTS.md` and `docs/PC_SETUP_AGENT.md` first; their hard rules override this file.

## 1. Machine and repo state

- PC: `DESKTOP-UL7FL8M`, user `Junait`, Windows 11 Home Single Language build 26300.
- Python 3.12.10 64-bit, Node v24.12.0, npm 11.6.2, git 2.53.0.windows.1.
- Repo: `C:\Users\Junait\tradingterminal.junait`, branch **`pc-fixes`** (never push `main`
  without Junait's explicit word).
- 2026-12-22 afternoon: `origin/main` (`6aad1b7`, 5 Dec-22 feature commits) was **merged
  into** `pc-fixes` (merge `fbcc3b0`, no conflicts). Do not `git pull` main alone over this
  branch: main does not contain the PC fixes below and pulling it alone would regress them.
- Fix commits on top of the merge: `82bbbfb`, `e4a9628`, `33e51ee`, `d130602`, plus the
  verify-log/handover commit. Earlier PC fixes under the merge: `13d279c` (Binance routed
  websockets), `a89eb6a` (pytest basetemp), base `7712760`.
- 2026-12-22 evening: `origin/main` advanced to `ccf5db4` "AI provider presets:
  subscriptions, APIs, local, FreeLLMAPI, Antigravity CLI" (21 presets; runbook
  `docs/PC_SETUP_AGENT.md` section 14b, VERIFY-ON-PC 44-51). Merged into `pc-fixes`
  -> merge `2d09740`; one conflict (`STATUS.md` top: PC handover pointer vs the new
  AI-presets section), kept both. Evening fix commits: `fb47a17` (Antigravity
  settings-path test expected `os.path.join` backslashes for a posix `aux_dir`;
  `build_argv` joins in the style of `aux_dir` - test fixed, Windows-path assertion
  added) and `cfc3158` (desktop build case collision `AIProviders.tsx` vs
  `aiProviders.ts` on Windows; logic file renamed to `aiProviderPresets.ts`, test to
  `aiProviderPresets.test.ts`). Final evening verify: engine pytest **671 passed,
  10 skipped**, desktop `npm test` **128 pass**, typecheck exit 0, build exit 0
  (427 modules). Doctor still FAIL on `mt5-mcp-server` only (16 OK, 7 WARN, 1 FAIL).
  No dependency changed in `ccf5db4`, so `setup.ps1` was not re-run and nothing was
  installed. `tests-ui/ui_ai_presets.mjs` is a Linux-test-machine script by design
  (its header says nothing there runs on Junait's PC) - SKIPPED here, covered by the
  engine + desktop preset tests. AI presets read-only surface on this PC: 21 presets
  load; claude/antigravity (`agy`)/copilot CLIs found, codex/gemini not found;
  ollama/LM Studio/FreeLLMAPI ports not listening; settings.json provider entries
  carry `key_ref: ai:<id>` and no key. Items 44-51 (Add/Test connection, every key
  and CLI login) are Junait's - PENDING BOSS, see checklist. The portable exe on
  disk still predates the AI-presets merge (rebuilt 17:11, before `ccf5db4` was
  merged); rebuild with `npm run dist` only on Junait's word / when he wants the new
  Providers tab in the exe. App was left open as found. `pc-fixes` was PUSHED
  2026-12-22 18:16 +06 (one-time scheduled task in Junait's interactive session,
  `git push -u origin pc-fixes`, no credential prompt appeared, task deleted after;
  verified `origin/pc-fixes` == `a35b669` by fetch + `ls-remote`). `main` was not
  pushed. Next: check GitHub Actions CI for the branch (V-CI).
- Untracked, left untouched on purpose: `.claude/STATE.md`, `.claude/file-cache.json`,
  `desktop/tsconfig.tsbuildinfo`. A pre-merge encoding-mojibake diff of
  `docs/VERIFY_LOG.md` is kept as `stash@{0}` ("verify-log encoding mojibake 2026-12-22
  pre-merge") — inspect before dropping; it is not needed for the log to be correct.
- Disk C: is small (118 GB) and under pressure: 14.41 GB free at 15:56 on 2026-12-22,
  10.06 GB after setup + `npm run dist`. Builds, `node_modules`, portable-exe Temp
  extractions (~0.5 GB per launch) and the pagefile all eat it. Check free space before
  big builds; do not delete Junait's files to make room without his word.

## 2. What was set up (2026-12-21 and 2026-12-22)

- **Install**: `scripts\setup.ps1` full run passes (2026-12-22 16:46): engine pytest
  **605 passed, 5 skipped**, desktop `npm test` **117 pass**, typecheck clean, Vite build
  done (425 modules). `STATUS.md` says engine 606; on this PC 610 are collected and 5
  skip — worth a look if the count matters.
- **Portable exe**: `desktop\release\Trading Terminal 0.1.0.exe` rebuilt 2026-12-22
  17:11 (118,115,497 bytes) with `npm run dist`; `desktop\release\win-unpacked\` exists
  again (it had been deleted in a C: cleanup on 2026-12-22 night; rebuild any time with
  `cd desktop; npm run dist`). Desktop shortcut `Trading Terminal.lnk` points at the
  portable exe. The exe uses this repo's `engine\.venv` (path written at build time).
  Portable launch extracts to Temp and can take minutes on this PC.
- **MT5 demo terminal**: separate portable copy at `C:\MT5\exness-demo-1` (program files
  only, created with `scripts\new-mt5-terminal.ps1`; Junait's other MT5 installs were not
  touched). Desktop shortcut "MT5 Exness Demo 1".
- **Demo account connected**: Exness demo login **464351375**, server
  **Exness-MT5Trial17**, USD, leverage 1:2000, Algo Trading on. Account `exness-demo-1`
  in the app (kind demo, symbol XAUUSD plain, no suffix map). The password lives only in
  Windows Credential Manager (keyring ref `mt5:exness-demo-1`); it is not in this repo
  and must never be typed, printed or committed by an agent.
- **Doctor** (2026-12-22): 25 checks, 17 OK, 7 WARN, 1 FAIL. The FAIL is
  `mt5-mcp-server` (see problems). WARNs: AI keys not stored (4), MT5 AI manual check,
  BitLocker off, and an SSH-session artefact on the account password line (below).
- **Feeds**: calendar 50 events, headlines 55 — PASS.
- **Order flow**: Binance futures 600 s PASS (9,381 trades, 0 crossed), spot 120 s PASS
  (1,974 trades, 0 crossed) on 2026-12-22.
- **MT5 connect re-verify** (read-only): PASS, demo, XAUUSD digits 3, tick_value 0.1,
  min lot 0.01, tick age 0.8 s, `last_m1_lag_s` -37.58.
- **Demo bench**: 2026-12-21 night 20/20 (send p95 117 ms). 2026-12-22: first run stopped
  at order 5 on a requote (fixed, `d130602`), second run **20/20 completed, failures 0**,
  send p50 117.1 / p95 147.8 ms, close p50 119.6 / p95 528.4 ms (requote retries
  included), slippage 0. Demo balance after: **$993.02**, 0 positions, 0 pending.
  Junait said yes to demo order tests in that session; that yes does not carry to yours.

## 3. Problems found, root causes, fixes

1. **Binance futures order flow: zero trades** (2026-12-21, `13d279c`). Binance split
   USD-M futures websockets into routed paths: depth/bookTicker only on `/public`,
   aggTrade/forceOrder only on `/market`. The legacy combined `/stream` silently
   delivered depth only. Fix: two routed connections with independent reconnect in
   `engine/tt_engine/orderflow/sources.py`; spot unchanged. Tests added.
2. **pytest Temp lock** (2026-12-21, `a89eb6a`). Pytest scanned
   `Temp\pytest-of-Junait` and hit a locked dir (portable Electron extraction). Fix:
   `engine/tests/conftest.py` redirects basetemp to repo-local `engine/.pytest_tmp/`,
   `engine/pytest.ini` retention 0.
3. **Keyring FAIL in SSH sessions** (standing caveat, not a store bug). Over SSH
   (network logon) `CredRead` fails with error 1312, so `verify keyring` FAILs and
   doctor shows "no password stored" for `exness-demo-1`. In Junait's interactive
   desktop session the same store works (password write+read verified 2026-12-21).
   Any agent working over SSH will see this; re-run V-KEYRING once in an interactive
   PowerShell to log the real PASS. Do not "fix" it by moving secrets out of Credential
   Manager.
4. **Ctrl+C test could not run on Windows** (2026-12-22, `82bbbfb`).
   `Popen.send_signal(SIGINT)` is unsupported on Windows, and
   `CREATE_NEW_PROCESS_GROUP` disables `CTRL_C_EVENT` for the child. The test now sends
   `CTRL_BREAK_EVENT`, and the engine maps `SIGBREAK` to `default_int_handler` so
   Ctrl+Break also stops cleanly with exit 0 (it exited 3 before).
5. **`update.sh` unusable from this PC** (2026-12-22, `82bbbfb`, `33e51ee`).
   `core.autocrlf=true` wrote CRLF into the checkout and bash refused the script;
   `.gitattributes` now pins `*.sh text eol=lf`. The ref-refusal test also had to call
   WSL via `wsl --exec` (the System32 `bash.exe` launcher re-parses arguments through a
   shell, so `origin/main;id` executed `id` instead of being refused) with a `/mnt/c`
   path, and needed a 120 s timeout for cold WSL starts.
6. **`npm ci` 404** (2026-12-22, `e4a9628`). Junait's PC-wide npm registry is
   npmmirror; npm rewrote lockfile tarball hosts to the mirror, which 404ed on
   `@zag-js/tooltip`. `scripts/setup.ps1` now pins `--registry=https://registry.npmjs.org/`.
   Junait's global npm config was not changed.
7. **Desktop build case collision** (2026-12-22, `e4a9628`). `NewsLockRules.tsx`
   (component) vs `newsLockRules.ts` (pure rules) differ only by case; TypeScript on
   Windows resolved `./NewsLockRules` to the rules file (TS2305/TS1149). Rules module
   renamed to `newsLock.ts` (+ test), imports updated. Avoid case-only filename pairs.
8. **Bench requote abort** (2026-12-22, `d130602`). One 10004 requote on close aborted
   the bench at order 5/20, left the position to close by hand, and still exited 0.
   Close now retries 10004/10020 up to 5 times, result reports `completed`/`failures`,
   exit 1 if incomplete. The demo-only check was not touched.
9. **MT5 internal MCP server is ON** (open, Junait's clicks). Doctor FAIL:
   127.0.0.1:22346 listening, `assistant.ini` MCP Enable=1 in two terminals. This can
   trade around the app's risk engine. Junait must untick it in every MT5 terminal
   (runbook step 10b); agents must never connect to it or click inside MT5.
10. **Push auth** (history). Pushing from this PC failed before (GitHub HTTPS username
    prompt, no credential handled). Junait ordered the `pc-fixes` push on 2026-12-22;
    result is recorded in `docs/VERIFY_LOG.md`. Never handle credentials to make a push
    work; if auth fails, report the exact error.
11. **C: space pressure** (standing). See section 1. The portable exe re-extracts
    ~0.5 GB to Temp per launch; `release\win-unpacked\Trading Terminal.exe` avoids that
    if Junait prefers a shortcut change (his call).

## 4. Verify status (summary; evidence in docs/VERIFY_LOG.md)

PASS: V-INSTALL, V-FEEDS, V-OF-BINANCE, V-MT5-CONNECT, V-ORDERS (bench part),
V-LATENCY, V-PACKAGE (automated part).
FAIL: V-DOCTOR (mt5-mcp-server), V-MT5-AI (same cause), V-KEYRING (SSH session only).
PENDING BOSS (GUI clicks / his yes / his secrets): V-APP-DEV visual, V-APP-FEATURES,
V-APP-NIGHT, V-APP-DEC22, V-PACKAGE visual, V-BENCH, V-OF-RECORD, V-OF-VENUES,
V-EXNESS-API, V-DATASTORE, V-DEMO-FEATURES, V-MANAGE, V-OCO, V-HOTKEYS,
V-JOURNAL-SHOTS, V-EXPOSURE, V-MT5-EMPTY, V-COPIER, V-PROP-GUARD, V-PROP-PRESETS,
V-IMPORT, V-RESTART, V-BACKUP, V-NOTIFY, V-BRIEF, V-AI, V-AI-OLLAMA, V-CLI,
V-TELEGRAM, V-RITHMIC, V-REMOTE.
Next day/weekend: V-DAYSTART, V-WEEKEND. After push: V-CI.
Do not run yet: V-UPDATE (`scripts\update.ps1` pulls origin/main; on `pc-fixes` that
would undo the merge state — Junait's yes plus a clean checkout and nothing open).

## 5. Remaining work checklist for the developing agent

Code-fixable now (no Junait input needed):
- [ ] Re-run V-KEYRING + doctor account line in an interactive desktop session; log PASS.
- [ ] After the `pc-fixes` push, check GitHub Actions (V-CI) windows + ubuntu jobs.
- [ ] Engine test count: STATUS.md 606 vs 605 passed + 5 skipped here; reconcile.
- [ ] Consider a case-collision guard for desktop filenames (problem 7 class).
- [ ] `STATUS.md` VERIFY-ON-PC: mark only what truly passed, with dates.

Needs Junait's click or yes (ask, wait, do not work around):
- [ ] Step 10b: MT5 MCP off + AI Assistant no-trading in every terminal, restart MT5;
      then doctor re-run + `python -m tt_engine.doctor --ack-mt5-ai` (V-MT5-AI, V-DOCTOR).
- [ ] App visual passes: steps 6, 6b, 6c, 6d, 7 visual (V-APP-*, V-PACKAGE visual).
- [ ] Demo GUI features step 11 (V-DEMO-FEATURES, V-MANAGE, V-OCO, V-HOTKEYS,
      V-JOURNAL-SHOTS, V-EXPOSURE, V-MT5-EMPTY) — his yes in that session, demo only.
- [ ] V-BENCH Playwright install yes; V-OF-RECORD/VENUES GUI; V-DATASTORE Max bars.
- [ ] V-COPIER separate yes + second demo account. V-UPDATE yes (see warning above).
- [ ] Backup restore test yes (step 13b item 7). BitLocker/Device Encryption decision.

Needs Junait's secret or account (he types it himself in the app):
- [ ] AI providers (V-AI-PROVIDERS, VERIFY-ON-PC 44-51, runbook section 14b): pick
      subscription/API/local cards in AI settings > Providers; Junait types every API
      key himself and logs in to each CLI himself (`claude`, `codex login`, `gemini`,
      `copilot` + `/login`, `agy login`); installing a CLI or FreeLLMAPI is a
      system-wide install - ask first, he installs FreeLLMAPI himself. Then agent
      presses Test connection and logs it (paid API test spends a little - say so
      first). Already on this PC: claude/agy/copilot CLIs found, codex/gemini not
      found, ollama/LM Studio/FreeLLMAPI not running, no AI keys stored yet.
- [ ] AI keys (V-AI), Telegram token + chat id (V-TELEGRAM, V-NOTIFY, V-BRIEF),
      Exness Trader API demo key (V-EXNESS-API, never Allow live trading),
      Rithmic login (V-RITHMIC), Tailscale (V-REMOTE), prop firm reset/dashboard
      (V-PROP-GUARD, V-PROP-PRESETS), MT5 History import file (V-IMPORT).

Next day / weekend:
- [ ] V-DAYSTART next trading day after demo orders; V-WEEKEND next weekend start.

## 6. Commands

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1   # install + tests + build + doctor
powershell -File scripts\doctor.ps1 --json                    # health check
cd engine; .venv\Scripts\python -m pytest -q                  # engine tests
cd desktop; npm test; npm run typecheck; npm run build        # desktop tests/types/build
cd desktop; npm run dist                                      # portable exe + win-unpacked
powershell -File scripts\start.ps1                            # run app (Paper)
cd engine; .venv\Scripts\python -m tt_engine.verify feeds
cd engine; .venv\Scripts\python -m tt_engine.verify mt5 --account exness-demo-1 --symbol XAUUSD
cd engine; .venv\Scripts\python -m tt_engine.verify orderflow --source binance-futures --symbol BTCUSDT --seconds 600
cd engine; .venv\Scripts\python -m tt_engine.bench --account exness-demo-1 --symbol XAUUSD --orders 20 --confirm-demo
```

Bench only after Junait's yes in that session, app closed, demo only.

## 7. Hard rules (summary; AGENTS.md + runbook win)

- Never ask for, type, print, log or commit passwords, API keys or tokens. Junait types
  secrets in the app; they live in Windows Credential Manager.
- Never place/modify/close orders on live or prop accounts. Demo/Paper order tests only
  after Junait's yes in that session. Never enable one-click, copier, hotkeys or
  click-to-place on live/prop; never tick Exness "Allow live trading".
- Never raise risk ceilings (1% per trade, 5% daily, 20% max drawdown), weaken a risk
  check, the prop equity guard, exposure caps, or the bench demo check to pass a test.
- Ask before system-wide installs, new dependencies, killing Junait's processes,
  restoring a backup, or running `scripts\update.ps1`.
- Commit on `pc-fixes`; push `main` only on Junait's explicit word. Log every verify
  result honestly in `docs/VERIFY_LOG.md` — SKIPPED/PENDING, never PASS without proof.
- Talk to Junait in Bangla with English technical terms.
