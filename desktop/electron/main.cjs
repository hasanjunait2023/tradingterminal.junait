// Electron main process: starts the Python engine, opens windows, hands the engine
// address + token to the renderer through the preload bridge. One engine, many windows.
const { app, BrowserWindow, dialog, ipcMain, net, protocol, screen, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');
const supervisorPolicy = require('./supervisor-policy.cjs');
const closeGuardPolicy = require('./close-guard-policy.cjs');
const hangReloadPolicy = require('./hang-reload-policy.cjs');

// The UI is served from app://local instead of file:// so it has a real origin: workers (Pine runs
// in one) load from the same origin, and the page CSP applies cleanly. Must run before 'ready'.
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const DIST = path.resolve(__dirname, '..', 'dist');

let engine = null;          // { port, token, data_dir }
let engineProc = null;
const windows = new Set();

// ----- engine supervisor (audit F1) -----------------------------------------------------------------
// The engine holds trailing/BE/OCO, the equity guard, copier and news lock, so its death
// must not wait for the user to notice: auto-restart with backoff (policy in
// supervisor-policy.cjs, max 3 in 5 min), loud banner in every window, positions-open
// warning, and a dialog when the budget is spent. Clean quit never restarts.
let quitting = false;
const supervisor = supervisorPolicy.createSupervisor();
let restartTimer = null;
let lastPositions = { count: null, at: null }; // renderer-reported, for the warning text

// ----- close-app guard (ATAS-style close warning, clean-room) ---------------------------------------
// Closing the last window / quitting stops the engine and every protection it runs, while
// open positions stay open at the broker. That must never be silent: with exposure (above
// all a position with no stop loss) or an unconfirmable position report, the user gets a
// loud, specific confirmation first. Policy/text in close-guard-policy.cjs; the renderer
// reports read-only exposure beside the supervisor count (positionsReport.ts).
let lastCloseReport = { report: null, at: null };
let closeConfirmed = false; // user already said "close anyway" for this shutdown
function confirmClose(win) {
  const warning = closeGuardPolicy.closeWarning(
    lastCloseReport.report,
    lastCloseReport.at === null ? null : Date.now() - lastCloseReport.at);
  if (!warning) return true; // fresh report, flat: close silently as before
  const opts = {
    type: warning.severity, buttons: ['Keep app open', 'Close anyway'],
    defaultId: 0, cancelId: 0, noLink: true,
    title: 'Trading Terminal', message: warning.message, detail: warning.detail,
  };
  const response = win && !win.isDestroyed()
    ? dialog.showMessageBoxSync(win, opts) : dialog.showMessageBoxSync(opts);
  logLine(`close guard: ${warning.severity} "${warning.message}" -> ${response === 1 ? 'close anyway' : 'kept open'}`);
  return response === 1;
}

// ----- one app per PC ---------------------------------------------------------------------------
// A second copy would start a second engine on the same accounts. The engine also refuses a second
// start on the same data folder; this lock makes the second launch just focus the open window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => {
  const win = [...windows].pop();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

// ----- desktop log (renderer crashes, hangs); rotated at 5 MB ---------------------------------------
function logLine(msg) {
  try {
    const file = path.join(app.getPath('userData'), 'desktop.log');
    try { if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + '.1'); } catch { /* new file */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
  } catch { /* logging must never crash the app */ }
}

// ----- window position and size, per workspace ----------------------------------------------------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function readStates() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {}; } catch { return {}; } }
function saveState(key, win) {
  if (win.isDestroyed()) return;
  const all = readStates();
  const maximized = win.isMaximized(), fullscreen = win.isFullScreen();
  const bounds = maximized || fullscreen ? (all[key]?.bounds || win.getNormalBounds()) : win.getNormalBounds();
  all[key] = { bounds, maximized, fullscreen };
  try {
    const tmp = stateFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
    fs.renameSync(tmp, stateFile());
  } catch (e) { logLine(`window state not saved: ${e}`); }
}
function savedState(key) {
  const st = readStates()[key];
  const b = st && st.bounds;
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width < 400 || b.height < 300) return null;
  // only if most of the window is still on a connected display (a monitor may have been unplugged)
  const area = screen.getDisplayMatching(b).workArea;
  const ix = Math.max(0, Math.min(b.x + b.width, area.x + area.width) - Math.max(b.x, area.x));
  const iy = Math.max(0, Math.min(b.y + b.height, area.y + area.height) - Math.max(b.y, area.y));
  return ix * iy >= 0.5 * b.width * b.height ? st : null;
}

// ----- renderer crash and hang handling ---------------------------------------------------------------
const CRASH_LIMIT = 3, CRASH_WINDOW_MS = 5 * 60 * 1000;
function guardRenderer(win, label) {
  const crashes = [];
  // Hang reload: crash first, reload only after render-process-gone (same-tick
  // reload races the crash and is lost — dead window, 2026-12-24).
  const hangReloader = hangReloadPolicy.createHangReloader({
    crash: () => win.webContents.forcefullyCrashRenderer(),
    reload: () => { if (!win.isDestroyed()) win.webContents.reload(); },
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    logLine(`renderer gone (${label}): reason=${details.reason} exitCode=${details.exitCode}`);
    if (hangReloader.onRenderProcessGone()) return; // our hang kill: reload fired, no crash accounting
    if (details.reason === 'clean-exit' || win.isDestroyed()) return;
    const now = Date.now();
    while (crashes.length && now - crashes[0] > CRASH_WINDOW_MS) crashes.shift();
    crashes.push(now);
    if (crashes.length <= CRASH_LIMIT) {
      logLine(`reloading ${label} (crash ${crashes.length} of ${CRASH_LIMIT} in 5 min)`);
      setTimeout(() => { if (!win.isDestroyed()) win.webContents.reload(); }, 500);
      return;
    }
    logLine(`${label}: too many crashes, asking before reloading`);
    dialog.showMessageBox(win, {
      type: 'error', buttons: ['Reload', 'Close window'], defaultId: 0, cancelId: 1,
      title: 'Trading Terminal', message: 'This window crashed several times.',
      detail: 'Your positions and the engine are not affected (the engine keeps running). See desktop.log.',
    }).then(({ response }) => {
      if (win.isDestroyed()) return;
      if (response === 0) { crashes.length = 0; win.webContents.reload(); } else win.close();
    }).catch(() => {});
  });
  let asking = false;
  win.on('unresponsive', () => {
    logLine(`${label} unresponsive`);
    if (asking || win.isDestroyed()) return;
    asking = true;
    dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Wait', 'Reload window'], defaultId: 0, cancelId: 0,
      title: 'Trading Terminal', message: 'This window is not responding.',
      detail: 'The engine keeps running and managing your accounts. Reloading only restarts this window.',
    }).then(({ response }) => {
      asking = false;
      if (response === 1 && !win.isDestroyed()) {
        logLine(`${label} reloading after hang (crash, then reload on render-process-gone)`);
        hangReloader.request();
      }
    }).catch(() => { asking = false; });
  });
  win.on('responsive', () => logLine(`${label} responsive again`));
}
app.on('child-process-gone', (_e, d) => logLine(`child process gone: type=${d.type} reason=${d.reason} exitCode=${d.exitCode}`));

function engineDir() {
  // dev: ../engine next to desktop/. Packaged (personal build): the repo's engine folder, whose path
  // `npm run dist` writes into resources/engine-path.txt, so the exe uses the repo's .venv.
  if (!app.isPackaged) return path.resolve(__dirname, '..', '..', 'engine');
  try {
    const p = fs.readFileSync(path.join(process.resourcesPath, 'engine-path.txt'), 'utf8').trim();
    if (p && fs.existsSync(path.join(p, 'tt_engine'))) return p;
  } catch { /* fall through */ }
  return path.join(process.resourcesPath || '', 'engine');
}

function pythonCmd() {
  if (process.env.TT_PYTHON) return process.env.TT_PYTHON;
  const venv = path.join(engineDir(), '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  try { fs.accessSync(venv); return venv; } catch { /* fall back */ }
  return process.platform === 'win32' ? 'py' : 'python3';
}

function broadcast(channel, payload) {
  for (const w of windows) if (!w.isDestroyed()) w.webContents.send(channel, payload);
}

function startEngine() {
  return new Promise((resolve, reject) => {
    const args = process.platform === 'win32' && pythonCmd() === 'py' ? ['-3', '-m', 'tt_engine'] : ['-m', 'tt_engine'];
    const proc = spawn(pythonCmd(), args, { cwd: engineDir(), windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    engineProc = proc;
    const startedAt = Date.now();
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    const rl = readline.createInterface({ input: proc.stdout });
    let timer = null;
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        logLine(`engine did not start in ${supervisorPolicy.STARTUP_BUDGET_MS / 1000} s; killing it so the supervisor can retry`);
        try { proc.kill(); } catch { /* already gone */ }
        fail(new Error('engine did not start in time (see engine.log)'));
      }, supervisorPolicy.STARTUP_BUDGET_MS);
    };
    armTimer();
    rl.on('line', (line) => {
      if (settled) return;
      let parsed;
      try { parsed = JSON.parse(line); } catch (e) { clearTimeout(timer); try { proc.kill(); } catch { /* already gone */ } fail(e); return; }
      if (parsed.starting) { armTimer(); return; } // heartbeat: alive and loading, not hung
      clearTimeout(timer);
      engine = parsed; settled = true; resolve(engine);
    });
    let err = '';
    proc.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    let exited = false;
    const onGone = (code, signal) => {
      if (exited) return; // 'error' (spawn failure) and 'exit' can both fire
      exited = true;
      clearTimeout(timer);
      fail(new Error(`engine exited before it was ready (code ${code})`));
      onEngineExit(proc, code, signal, err, Date.now() - startedAt);
    };
    proc.on('error', (e) => { err = (err + String(e)).slice(-4000); onGone(null, null); });
    proc.on('exit', (code, signal) => onGone(code, signal));
  });
}

function onEngineExit(proc, code, signal, err, uptimeMs) {
  if (proc !== engineProc) return; // a stale process; the current one is unaffected
  engineProc = null;
  engine = null;
  const decision = supervisorPolicy.decideOnExit(supervisor, { now: Date.now(), uptimeMs, quitting });
  const warning = supervisorPolicy.positionsWarning(
    lastPositions.count, lastPositions.at === null ? null : Date.now() - lastPositions.at);
  logLine(`engine exit code=${code} signal=${signal} uptimeMs=${uptimeMs} supervisor=${decision.action}` +
    (decision.action === 'restart' ? ` attempt=${decision.attempt} delayMs=${decision.delayMs}` : '') +
    (warning ? ` warning="${warning}"` : ''));
  if (decision.action === 'none') return; // clean quit: no banner, no restart
  broadcast('engine:exit', {
    code, signal, err,
    restarting: decision.action === 'restart',
    giveUp: decision.action === 'give-up',
    attempt: decision.attempt || decision.attempts || 0,
    maxAttempts: supervisorPolicy.MAX_RESTARTS,
    delayMs: decision.delayMs || 0,
    positionsWarning: warning,
    positionsCount: lastPositions.count,
    severity: supervisorPolicy.bannerSeverity({ restarting: decision.action === 'restart', giveUp: decision.action === 'give-up', positionsCount: lastPositions.count }),
  });
  if (decision.action === 'give-up' || lastPositions.count > 0) for (const w of windows) if (!w.isDestroyed() && !w.isFocused()) w.flashFrame(true);
  if (decision.action === 'restart') {
    restartTimer = setTimeout(() => { restartTimer = null; relaunchEngine(); }, decision.delayMs);
    return;
  }
  // Budget spent: stop looping and ask. The banner also carries a restart button.
  const win = [...windows].find((w) => !w.isDestroyed());
  dialog.showMessageBox(win, {
    type: 'error', buttons: ['Restart engine now', 'Leave stopped'], defaultId: 0, cancelId: 1,
    title: 'Trading Terminal', message: 'The engine keeps stopping and was not restarted again.',
    detail: `It died ${decision.attempts + 1} times in 5 minutes (last exit code ${code}).` +
      (warning ? `\n\n${warning}` : '') + '\n\nSee engine.log and desktop.log.',
  }).then(({ response }) => { if (response === 0) manualRestartEngine(); }).catch(() => {});
}

function relaunchEngine() {
  if (quitting || engineProc) return;
  startEngine()
    .then((info) => {
      logLine('engine restarted by supervisor');
      broadcast('engine:restarted', { info });
    })
    .catch((e) => logLine(`engine restart attempt failed: ${e}`)); // exit handler already decided next step
}

function manualRestartEngine() {
  if (quitting || engineProc) return false;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  supervisorPolicy.resetSupervisor(supervisor); // the user asked: fresh budget
  relaunchEngine();
  return true;
}

function createWindow(opts = {}) {
  const displays = screen.getAllDisplays();
  const d = displays[Math.min(opts.display ?? 0, displays.length - 1)];
  const stateKey = `workspace:${opts.workspace || 'chart'}`;
  // a window opened on a chosen display goes there; otherwise it comes back where it was last time
  const sameOpen = [...windows].some((w) => w.ttStateKey === stateKey);  // a second copy does not sit on top of the first
  const saved = opts.display === undefined && !sameOpen ? savedState(stateKey) : null;
  const place = saved ? saved.bounds : {
    x: d.bounds.x + 40, y: d.bounds.y + 40, width: Math.min(1680, d.workArea.width - 80),
    height: Math.min(1000, d.workArea.height - 80),
  };
  const win = new BrowserWindow({
    ...place, backgroundColor: '#0b0e14', show: false,
    title: 'Trading Terminal', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const query = { workspace: opts.workspace || 'chart' };
  if (process.env.TT_DEV_URL) win.loadURL(`${process.env.TT_DEV_URL}?workspace=${query.workspace}`);
  else win.loadURL(`app://local/index.html?workspace=${encodeURIComponent(query.workspace)}`);
  win.once('ready-to-show', () => {
    if (saved && saved.maximized) win.maximize();
    win.show();
    if (opts.fullscreen || (saved && saved.fullscreen)) win.setFullScreen(true);
  });
  let saveTimer = null;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => saveState(stateKey, win), 800); };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, saveSoon);
  win.on('close', (e) => {
    clearTimeout(saveTimer); saveState(stateKey, win);
    // Only the LAST window's close quits the app (and stops the engine); closing
    // one of several windows leaves everything running, so it never warns.
    if (windows.size <= 1 && !closeConfirmed) {
      if (!confirmClose(win)) { e.preventDefault(); return; }
      closeConfirmed = true; // before-quit must not ask a second time
    }
  });
  win.ttStateKey = stateKey;
  guardRenderer(win, `window ${win.id} (${opts.workspace || 'chart'})`);
  // external links open in the system browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  windows.add(win);
  win.on('closed', () => windows.delete(win));
  return win;
}

ipcMain.handle('engine:info', () => engine);
ipcMain.handle('engine:restart', () => manualRestartEngine());
ipcMain.on('engine:positions', (_e, count) => {
  if (Number.isInteger(count) && count >= 0) lastPositions = { count, at: Date.now() };
});
ipcMain.on('engine:close-guard', (_e, raw) => {
  const report = closeGuardPolicy.sanitizeReport(raw);
  if (report) lastCloseReport = { report, at: Date.now() };
});
ipcMain.handle('window:new', (_e, opts) => { createWindow(opts || {}); return true; });
ipcMain.handle('window:displays', () => screen.getAllDisplays().map((d, i) => ({ index: i, label: d.label || `Display ${i + 1}`, bounds: d.bounds })));

function serveApp() {
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    let rel = decodeURIComponent(u.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const full = path.normalize(path.join(DIST, rel));
    if (u.host !== 'local' || !full.startsWith(DIST + path.sep)) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(full).toString());
  });
}

if (gotLock) app.whenReady().then(() => {
  serveApp();
  // Window FIRST, engine behind it (permanent fix, 2026-12-24): awaiting the
  // engine before createWindow meant a slow MT5/engine start (30 s budget)
  // showed no window at all — "terminal load hocche na". The renderer shows an
  // honest "engine starting" state and connects when engine:info answers.
  createWindow({ workspace: 'chart' });
  startEngine()
    .then((info) => { logLine('engine ready'); broadcast('engine:restarted', { info }); })
    .catch((e) => { if (!engine) engine = { error: String(e) }; logLine(`first engine start failed: ${e}`); });
});

app.on('window-all-closed', () => { app.quit(); });
app.on('before-quit', (e) => {
  // Quit routes that bypass the window close (app menu, OS quit): same guard.
  // Skipped when the last-window close already confirmed, and for the
  // single-instance loser's immediate quit (it never owned the engine).
  if (gotLock && !closeConfirmed) {
    const win = [...windows].find((w) => !w.isDestroyed());
    if (!confirmClose(win)) { e.preventDefault(); return; }
    closeConfirmed = true;
  }
  quitting = true; // clean quit: the supervisor must not restart the engine we are killing
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (engineProc) engineProc.kill();
});
