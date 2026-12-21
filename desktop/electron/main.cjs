// Electron main process: starts the Python engine, opens windows, hands the engine
// address + token to the renderer through the preload bridge. One engine, many windows.
const { app, BrowserWindow, ipcMain, net, protocol, screen, shell } = require('electron');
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
  const win = new BrowserWindow({
    x: d.bounds.x + 40, y: d.bounds.y + 40, width: Math.min(1680, d.workArea.width - 80),
    height: Math.min(1000, d.workArea.height - 80), backgroundColor: '#0b0e14', show: false,
    title: 'Trading Terminal', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const query = { workspace: opts.workspace || 'chart' };
  if (process.env.TT_DEV_URL) win.loadURL(`${process.env.TT_DEV_URL}?workspace=${query.workspace}`);
  else win.loadURL(`app://local/index.html?workspace=${encodeURIComponent(query.workspace)}`);
  win.once('ready-to-show', () => { win.show(); if (opts.fullscreen) win.setFullScreen(true); });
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

app.whenReady().then(async () => {
  serveApp();
  try { await startEngine(); } catch (e) { engine = { error: String(e) }; }
  createWindow({ workspace: 'chart' });
});

app.on('window-all-closed', () => { app.quit(); });
app.on('before-quit', () => { if (engineProc) engineProc.kill(); });
