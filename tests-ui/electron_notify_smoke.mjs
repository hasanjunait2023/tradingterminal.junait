// Electron smoke run of Windows desktop notifications (ROADMAP 8): an alert that fires while the window is in view
// shows no notification; hidden to the tray, it does; clicking it brings the window back at the Alerts panel; with
// alerts switched off in the settings, nothing is shown. Native toasts can't be seen headless, so the main process
// records what it showed or skipped and exposes the click (TT_TEST_HOOKS=1, main.cjs). The Windows toast itself is a
// PC check (STATUS VERIFY-ON-PC).
// Setup as electron_tray_smoke.mjs: APP = a folder holding desktop/ and engine/, ELECTRON, DATA (empty), Vite on 5173.
// Run: cd /tmp/pw && xvfb-run -a env APP=... ELECTRON=... DATA=... node electron_notify_smoke.mjs
import { _electron as electron } from 'playwright';
import path from 'node:path';

const APP = process.env.APP, DATA = process.env.DATA;
const userData = path.join(DATA, 'userdata');
const fail = (m) => { throw new Error(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};

const app = await electron.launch({
  executablePath: process.env.ELECTRON,
  args: ['--no-sandbox', `--user-data-dir=${userData}`, path.join(APP, 'desktop')],
  env: { ...process.env, TT_TEST_HOOKS: '1', TT_DATA_DIR: DATA, TT_PYTHON: process.env.TT_PYTHON || 'python3', TT_DEV_URL: process.env.TT_DEV_URL || 'http://127.0.0.1:5173/' },
  timeout: 60000,
});
const hooks = () => app.evaluate(() => ({ shown: globalThis.__ttNotify.shown.slice(), skipped: globalThis.__ttNotify.skipped.slice() }));
const waitFor = async (pred, ms, what) => { for (let t = 0; t < ms; t += 500) { const h = await hooks(); if (pred(h)) return h; await sleep(500); } fail(`timed out waiting for ${what}: ${JSON.stringify(await hooks()).slice(0, 600)}`); };
try {
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { localStorage.setItem('tt.startupSeen', '9999999999999'); localStorage.setItem('tt.checklist.dismissed', '1'); });
  await win.reload();
  const info = await win.evaluate(() => window.tt.engine());
  if (!info?.port) fail('no engine info');
  if (info.control !== undefined) fail('control token reached the window');
  if (typeof (await win.evaluate(() => typeof window.tt.notify))) out.bridge = await win.evaluate(() => Object.keys(window.tt).sort());
  const E = `http://127.0.0.1:${info.port}`, H = { 'X-TT-Token': info.token, 'Content-Type': 'application/json' };
  const prefs = await win.evaluate(() => window.tt.prefs());
  out.defaults = prefs.notify.kinds;
  if (!prefs.notify.kinds.alert || !prefs.notify.kinds.risk || prefs.notify.kinds.fill || prefs.notify.kinds.brief) fail('wrong default kinds');
  await win.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await sleep(1500);

  // an alert that fires often: the forming 5-second bar closes above the previous one (paper feed walks every 200 ms)
  const r = await fetch(E + '/alerts', { method: 'POST', headers: H, body: JSON.stringify({ account_id: 'paper', symbol: 'XAUUSD', timeframe: '5S',
    trigger: 'tick', frequency: 'every_time', message: '{{symbol}} up to {{close}} ({{timeframe}})', condition: { left: { src: 'close' }, op: 'rising' } }) });
  if (!r.ok) fail('alert not saved: ' + await r.text());

  // 1) window in view: the alert's notice is skipped
  const h1 = await waitFor((h) => h.skipped.some((n) => n.kind === 'alert'), 45000, 'an alert while the window is shown');
  const sk = h1.skipped.find((n) => n.kind === 'alert');
  out.inView = { reason: sk.reason, title: sk.title, body: sk.body };
  if (!['window in front', 'window open'].includes(sk.reason) || h1.shown.length) fail('shown while the window was in view: ' + JSON.stringify(h1));
  if (!/^XAUUSD up to \d+\.\d\d \(5S\)$/.test(sk.body)) fail('message not filled: ' + sk.body);

  // 2) hidden to the tray: shown
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(500);
  const h2 = await waitFor((h) => h.shown.some((n) => n.kind === 'alert'), 45000, 'a notification while hidden');
  const sh = h2.shown.find((n) => n.kind === 'alert');
  out.hidden = { title: sh.title, panel: sh.panel };
  if (sh.panel !== 'alerts' || sh.title !== 'Alert: XAUUSD') fail('wrong notice ' + JSON.stringify(sh));

  // 3) click: the window comes back at the Alerts panel
  await win.evaluate(() => { const t = document.querySelector('.dv-tab[data-tab-panel-id="news"]'); t && t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  await app.evaluate(() => globalThis.__ttNotify.click());
  await sleep(1200);
  const vis = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible() && !w.isMinimized()));
  if (!vis[0]) fail('click did not show the window');
  const active = await win.evaluate(() => !!document.querySelector('.dv-tab.dv-active-tab[data-tab-panel-id="alerts"]'));
  out.clickOpensAlerts = active;
  if (!active) fail('click did not open the Alerts panel');

  // 4) alerts switched off: hidden again, nothing more is shown
  const p2 = await win.evaluate((n) => window.tt.setPrefs({ notify: { ...n, kinds: { ...n.kinds, alert: false } } }), prefs.notify);
  if (p2.notify.kinds.alert) fail('setting not saved');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  const before = (await hooks()).shown.length;
  await waitFor((h) => h.skipped.some((n) => n.reason === 'kind off'), 45000, 'a skipped alert with alerts off');
  if ((await hooks()).shown.length !== before) fail('shown although alerts are off');
  out.ok = true;
  console.log(JSON.stringify(out, null, 1));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e), ...out }, null, 1));
  process.exitCode = 1;
} finally {
  await app.evaluate(() => { globalThis.__answer = 1; }).catch(() => {});
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); }).catch(() => {});
  await app.close().catch(() => {});
}
