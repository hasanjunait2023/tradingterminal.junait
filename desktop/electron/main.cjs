// Electron main process: starts the Python engine, opens windows, hands the engine
// address + token to the renderer through the preload bridge. One engine, many windows.
const { app, BrowserWindow, dialog, ipcMain, net, protocol, screen, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

// The UI is served from app://local instead of file:// so it has a real origin: workers (Pine runs
// in one) load from the same origin, and the page CSP applies cleanly. Must run before 'ready'.
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const DIST = path.resolve(__dirname, '..', 'dist');

let engine = null;          // { port, token, data_dir }
let engineProc = null;
const windows = new Set();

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
  let hangKill = false;  // we killed a hung renderer ourselves and reload it below
  win.webContents.on('render-process-gone', (_e, details) => {
    logLine(`renderer gone (${label}): reason=${details.reason} exitCode=${details.exitCode}`);
    if (hangKill) { hangKill = false; return; }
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
        logLine(`${label} reloaded after hang`);
        hangKill = true;
        win.webContents.forcefullyCrashRenderer();
        win.webContents.reload();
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

function startEngine() {
  return new Promise((resolve, reject) => {
    const args = process.platform === 'win32' && pythonCmd() === 'py' ? ['-3', '-m', 'tt_engine'] : ['-m', 'tt_engine'];
    engineProc = spawn(pythonCmd(), args, { cwd: engineDir(), windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    const rl = readline.createInterface({ input: engineProc.stdout });
    const timer = setTimeout(() => reject(new Error('engine did not start in 30 s (see engine.log)')), 30000);
    rl.once('line', (line) => {
      clearTimeout(timer);
      try { engine = JSON.parse(line); resolve(engine); } catch (e) { reject(e); }
    });
    let err = '';
    engineProc.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    engineProc.on('exit', (code) => {
      for (const w of windows) w.webContents.send('engine:exit', { code, err });
      engineProc = null;
    });
  });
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
  win.on('close', () => { clearTimeout(saveTimer); saveState(stateKey, win); });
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

if (gotLock) app.whenReady().then(async () => {
  serveApp();
  try { await startEngine(); } catch (e) { engine = { error: String(e) }; }
  createWindow({ workspace: 'chart' });
});

app.on('window-all-closed', () => { app.quit(); });
app.on('before-quit', () => { if (engineProc) engineProc.kill(); });
