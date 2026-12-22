// Electron smoke run of the tray keep-alive (ROADMAP 1): close hides, the engine keeps running, a second launch
// shows the window, Quit with an open position asks first, Cancel keeps everything, Quit stops the engine gracefully.
// Linux + Xvfb here; the Windows tray itself is a PC check (STATUS VERIFY-ON-PC).
// Setup (paths are env): APP = a folder holding desktop/{electron,package.json} and engine/ (a symlink is fine),
// ELECTRON = the electron binary, DATA = an empty data folder, Vite serving the UI on 5173.
// Run: cd /tmp/pw && xvfb-run -a env APP=... ELECTRON=... DATA=... node electron_tray_smoke.mjs
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const APP = process.env.APP, DATA = process.env.DATA;
const userData = path.join(DATA, 'userdata');
const fail = (m) => { throw new Error(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};

const app = await electron.launch({
  executablePath: process.env.ELECTRON,
  args: ['--no-sandbox', `--user-data-dir=${userData}`, path.join(APP, 'desktop')],
  env: { ...process.env, TT_DATA_DIR: DATA, TT_PYTHON: process.env.TT_PYTHON || 'python3', TT_DEV_URL: process.env.TT_DEV_URL || 'http://127.0.0.1:5173/' },
  timeout: 60000,
});
let closed = false;
app.on('close', () => { closed = true; });
try {
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  const info = await win.evaluate(() => window.tt.engine());
  if (!info?.port) fail('no engine info: ' + JSON.stringify(info));
  const E = `http://127.0.0.1:${info.port}`, H = { 'X-TT-Token': info.token, 'Content-Type': 'application/json' };
  const health = async () => { try { return (await fetch(E + '/health')).ok; } catch { return false; } };
  if (!(await health())) fail('engine not healthy at start');
  await sleep(2500);  // the window has shown itself (ready-to-show)

  // 1) close the only window: hidden (tray) or minimised (no tray), never destroyed; engine still up
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(800);
  out.afterClose = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), minimized: w.isMinimized() })));
  if (out.afterClose.length !== 1) fail('window was destroyed on close: ' + JSON.stringify(out.afterClose));
  if (out.afterClose[0].visible && !out.afterClose[0].minimized) fail('window still shown after close');
  if (!(await health())) fail('engine stopped when the window closed');
  const prefs = JSON.parse(fs.readFileSync(path.join(userData, 'desktop-prefs.json'), 'utf8'));
  if (!prefs.trayNoticeShown) fail('first-close notice not recorded');
  const dl = path.join(userData, 'desktop.log');
  out.trayLog = fs.existsSync(dl) ? fs.readFileSync(dl, 'utf8').split('\n').filter((l) => /tray/.test(l)).slice(-2) : [];

  // 2) a second launch shows the window again (single instance)
  await app.evaluate(({ app: a }) => a.emit('second-instance'));
  await sleep(500);
  const vis = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible() && !w.isMinimized()));
  if (!vis[0]) fail('second launch did not show the window');

  // 3) a second window closes normally while the first stays
  await win.evaluate(() => window.tt.newWindow({ workspace: 'chart' }));
  await sleep(1500);
  await app.evaluate(({ BrowserWindow }) => { const ws = BrowserWindow.getAllWindows().sort((a, b) => b.id - a.id); ws[0].close(); });
  await sleep(800);
  const n = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  if (n !== 1) fail('closing one of two windows left ' + n);

  // 4) an open position: Quit asks first, Cancel keeps the engine running
  const acc = (await (await fetch(E + '/accounts', { headers: H })).json())[0];
  const tick = await (await fetch(`${E}/bars?account_id=${acc.id}&symbol=XAUUSD&timeframe=1&limit=1`, { headers: H })).json();
  const px = tick[tick.length - 1].close;
  const r = await fetch(E + '/orders', { method: 'POST', headers: H, body: JSON.stringify({ client_order_id: 'ord-smoke-0001', account_id: acc.id, symbol: 'XAUUSD', side: 'buy', risk_pct: 0.5, sl: Math.round((px - 10) * 100) / 100, tp: Math.round((px + 20) * 100) / 100 }) });
  const placed = await r.json();
  if (!placed.ok) fail('order not placed: ' + JSON.stringify(placed).slice(0, 300));
  await sleep(1200);
  await app.evaluate(({ dialog }) => {
    globalThis.__asked = [];
    globalThis.__answer = 0;
    dialog.showMessageBox = async (...a) => { globalThis.__asked.push(a[a.length - 1]); return { response: globalThis.__answer }; };
  });
  await win.evaluate(() => window.tt.quit());
  await sleep(1500);
  const asked = await app.evaluate(() => globalThis.__asked);
  out.confirm = asked[0] && { message: asked[0].message, buttons: asked[0].buttons, detail: asked[0].detail.split('\n')[0] };
  if (!asked.length || !/1 open position/.test(asked[0].message)) fail('no quit confirm listing the position: ' + JSON.stringify(asked));
  if (closed || !(await health())) fail('Cancel still quit');

  // 4b) "quit when the window closes": closing the window asks the same confirm (Cancel: window stays)
  const p2 = await win.evaluate(() => window.tt.setPrefs({ quitOnClose: true, trayNoticeShown: false }));
  if (!p2.quitOnClose || !p2.trayNoticeShown) fail('prefs set wrong: ' + JSON.stringify(p2));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(1200);
  const asked2 = await app.evaluate(() => globalThis.__asked.length);
  const still = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
  if (asked2 !== 2 || !still[0]) fail('quit-on-close did not ask, or the window went away: ' + JSON.stringify({ asked2, still }));
  await win.evaluate(() => window.tt.setPrefs({ quitOnClose: false }));

  // 5) Quit confirmed: the engine is asked to stop, exits gracefully, the app ends
  await app.evaluate(() => { globalThis.__answer = 1; });
  await win.evaluate(() => window.tt.quit()).catch(() => {});
  for (let i = 0; i < 60 && !closed; i++) await sleep(250);
  if (!closed) fail('app did not quit');
  if (await health()) fail('engine still answering after quit');
  const dlog = fs.readFileSync(path.join(userData, 'desktop.log'), 'utf8');
  out.stopped = dlog.split('\n').filter((l) => /engine stopped|shutdown|killing/.test(l)).slice(-3);
  if (!/engine stopped \(graceful\)/.test(dlog)) fail('engine was not stopped gracefully: ' + out.stopped.join(' | '));
  const elog = fs.readFileSync(path.join(DATA, 'engine.log'), 'utf8');
  if (!/shutdown requested by the desktop app/.test(elog)) fail('engine.log has no shutdown request');
  console.log(JSON.stringify({ ok: true, ...out }, null, 1));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e), ...out }, null, 1));
  process.exitCode = 1;
} finally {
  if (!closed) await app.close().catch(() => {});
}
