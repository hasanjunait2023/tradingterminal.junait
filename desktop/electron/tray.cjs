// Tray icon, desktop prefs and the engine's graceful stop. The decisions live in trayRules.cjs (unit tested);
// this file only talks to Electron, the disk and the engine.
'use strict';
const { Menu, Notification, Tray, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const rules = require('./trayRules.cjs');

// ----- desktop prefs (userData/desktop-prefs.json) -------------------------------------------------------------
function prefsFile(app) { return path.join(app.getPath('userData'), 'desktop-prefs.json'); }
function readPrefs(app) {
  try { return rules.normPrefs(JSON.parse(fs.readFileSync(prefsFile(app), 'utf8'))); } catch { return rules.normPrefs(null); }
}
function writePrefs(app, prefs) {
  const p = rules.normPrefs(prefs);
  try {
    const tmp = prefsFile(app) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(p, null, 1));
    fs.renameSync(tmp, prefsFile(app));
  } catch { /* a prefs write must never stop a close or a quit */ }
  return p;
}

// ----- engine HTTP (127.0.0.1 only, with the per-start token) ------------------------------------------------
async function engineCall(engine, method, route, timeoutMs, extraHeaders = {}) {
  if (!engine || !engine.port || !engine.token) throw new Error('engine not running');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${engine.port}${route}`, {
      method, headers: { 'X-TT-Token': engine.token, ...extraHeaders }, signal: ctl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    return text ? JSON.parse(text) : null;
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? `no answer in ${Math.round(timeoutMs / 1000)} s` : String((e && e.message) || e));
  } finally { clearTimeout(timer); }
}
const engineGet = (engine, route, timeoutMs = 3000) => engineCall(engine, 'GET', route, timeoutMs);
const enginePost = (engine, route, timeoutMs = 3000, extraHeaders = {}) => engineCall(engine, 'POST', route, timeoutMs, extraHeaders);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stop the engine gracefully: ask it (POST /engine/shutdown; on Windows a child gets no SIGTERM), wait for the
 *  process to end, SIGTERM if it can't be asked, kill only as the last resort. Resolves when it has exited. */
async function stopEngine(proc, engine, log, graceMs = rules.SHUTDOWN_GRACE_MS) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return 'gone';
  const exited = new Promise((res) => proc.once('exit', () => res(true)));
  try {
    // the control token is the main process's own (the windows never get it): only this Quit path can stop it
    await enginePost(engine, '/engine/shutdown', 3000, engine && engine.control ? { 'X-TT-Control': engine.control } : {});
    log('engine: graceful shutdown requested');
  } catch (e) {
    log(`engine: shutdown request failed (${e.message}); sending SIGTERM`);
    try { proc.kill(); } catch { /* already gone */ }
  }
  if (await Promise.race([exited, sleep(graceMs).then(() => false)])) return 'graceful';
  log(`engine: still running after ${Math.round(graceMs / 1000)} s; killing it`);
  try { proc.kill('SIGKILL'); } catch { /* already gone */ }
  await Promise.race([exited, sleep(3000)]);
  return 'killed';
}

// ----- tray -----------------------------------------------------------------------------------------------------
function trayImage() {
  // tray-icon.png (32 px) with tray-icon@2x.png beside it for high-DPI screens
  const img = nativeImage.createFromPath(path.join(__dirname, 'tray-icon.png'));
  return process.platform === 'win32' ? img : img.resize({ width: 22, height: 22 });
}

/** The tray icon with Open and Quit. Returns null where the desktop has no tray (closeAction then minimises). */
function createTray({ onOpen, onQuit, log }) {
  try {
    const img = trayImage();
    if (img.isEmpty()) throw new Error('tray icon image missing');
    const tray = new Tray(img);
    tray.setToolTip('Trading Terminal');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Trading Terminal', click: () => onOpen() },
      { type: 'separator' },
      { label: 'Quit (stops the engine)…', click: () => onQuit() },
    ]));
    tray.on('click', () => onOpen());  // Windows: a left click opens; the menu is on the right click
    tray.on('double-click', () => onOpen());
    return tray;
  } catch (e) {
    log(`tray not available: ${e.message || e}`);
    return null;
  }
}

/** The one-time "still running" notice: a balloon from the tray on Windows, a system notification elsewhere. */
function notify(tray, { title, body }) {
  try {
    if (tray && process.platform === 'win32' && tray.displayBalloon) { tray.displayBalloon({ title, content: body, iconType: 'info' }); return; }
    if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
  } catch { /* a notice must never stop the close */ }
}

module.exports = { readPrefs, writePrefs, engineGet, enginePost, stopEngine, createTray, notify };
