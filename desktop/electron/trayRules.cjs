// Pure rules for the tray and keep-alive (no Electron here, so node:test covers them):
// what closing a window does, the one-time notice, desktop prefs, and the quit confirm text.
'use strict';
const notifyRules = require('./notifyRules.cjs');

/** What a window's close (X button, Alt+F4, Ctrl+W) does.
 *  close: let it close · hide: hide to the tray · minimize: no tray, keep it in the taskbar · quit: ask to quit. */
function closeAction({ quitting, quitOnClose, otherWindows, trayOk, platform }) {
  if (quitting) return 'close';
  if (otherWindows > 0) return 'close';  // one of several windows: the others stay, the engine runs anyway
  if (quitOnClose) return 'quit';
  if (trayOk || platform === 'darwin') return 'hide';  // macOS: the dock icon brings it back
  return 'minimize';  // a desktop without a tray: the taskbar and a second launch bring it back
}

function normPrefs(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return { quitOnClose: r.quitOnClose === true, trayNoticeShown: r.trayNoticeShown === true, notify: notifyRules.normNotify(r.notify) };
}

/** Only these may be changed from a window (the notice flag is the main process's own). */
function settablePrefs(patch) {
  const out = {};
  if (patch && typeof patch.quitOnClose === 'boolean') out.quitOnClose = patch.quitOnClose;
  if (patch && patch.notify && typeof patch.notify === 'object') out.notify = notifyRules.normNotify(patch.notify);  // Settings > Notifications
  return out;
}

function showTrayNotice(prefs, action) {
  return (action === 'hide' || action === 'minimize') && !prefs.trayNoticeShown;
}

function trayNotice(action) {
  return {
    title: 'Trading Terminal is still running',
    body: action === 'minimize'
      ? 'The engine keeps guarding your accounts. The window is in the taskbar; quit from the app menu or Settings.'
      : 'The engine keeps guarding your accounts. Open it again or quit from the tray icon.',
  };
}

const MAX_LINES = 5;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const num = (v) => (typeof v === 'number' ? String(Math.round(v * 100000) / 100000) : String(v ?? ''));

function listLines(items, fmt) {
  const shown = items.slice(0, MAX_LINES).map(fmt);
  if (items.length > MAX_LINES) shown.push(`and ${items.length - MAX_LINES} more`);
  return shown;
}

/** The confirm shown before Quit stops the engine. summary is GET /engine/open-summary (null if it failed). */
function quitConfirm(summary, error, engineRunning) {
  const buttons = ['Cancel', 'Quit and stop the engine'];
  const stops = 'After quitting, the equity guard, trade manager (break-even, trailing, partial take-profit, OCO), '
    + 'alerts, Telegram away alerts and the morning brief stop. The broker keeps every position\'s own stop loss '
    + 'and take profit.';
  if (!engineRunning) return { needed: false, buttons, defaultId: 0, cancelId: 0, message: '', detail: '' };
  if (!summary) {
    return {
      needed: true, buttons, defaultId: 0, cancelId: 0,
      message: 'Quit and stop the engine?',
      detail: `The app could not read open positions from the engine (${error || 'no answer'}).\n\n${stops}`,
    };
  }
  const t = summary.totals || { positions: 0, pendings: 0, managed: 0 };
  const cp = summary.copier || { enabled: false };
  const alerts = summary.alerts_active || 0;
  if (!t.positions && !t.pendings && !t.managed && !cp.enabled && !alerts) {
    return { needed: false, buttons, defaultId: 0, cancelId: 0, message: '', detail: '' };
  }
  const parts = [];
  if (t.positions) parts.push(plural(t.positions, 'open position'));
  if (t.pendings) parts.push(plural(t.pendings, 'pending order'));
  const head = parts.length ? `Quit with ${parts.join(' and ')}?` : 'Quit and stop the engine?';
  const lines = [];
  for (const a of summary.accounts || []) {
    const who = `${a.name}${a.kind ? ` (${a.kind})` : ''}`;
    const items = [
      ...(a.positions || []).map((p) => `${p.symbol} ${p.side} ${num(p.volume)}`),
      ...(a.pendings || []).map((o) => `${o.symbol} ${o.side} ${o.type} ${num(o.volume)} at ${num(o.price)}`),
    ];
    if (items.length) lines.push(`${who}: ${listLines(items, (x) => x).join(', ')}`);
  }
  if (t.managed) lines.push(`${plural(t.managed, 'trade-management rule')} active (they stop moving stops).`);
  if (cp.enabled) lines.push(`Trade copier is on${cp.master ? ` (master ${cp.master} to ${(cp.followers || []).join(', ') || 'no followers'})` : ''}; it stops copying.`);
  if (alerts) lines.push(`${plural(alerts, 'price alert')} active; they stop firing.`);
  return { needed: true, buttons, defaultId: 0, cancelId: 0, message: head, detail: `${lines.join('\n')}\n\n${stops}` };
}

function trayTooltip(summary) {
  if (!summary) return 'Trading Terminal';
  const t = summary.totals || {};
  const n = (summary.running || []).length;
  const open = [];
  if (t.positions) open.push(plural(t.positions, 'position'));
  if (t.pendings) open.push(plural(t.pendings, 'pending order'));
  return `Trading Terminal: engine running, ${plural(n, 'account')}, ${open.length ? open.join(', ') : 'nothing open'}`;
}

/** What a window may know about the engine: the address and the API token, never the control token (only the
 *  main process may stop the engine, after the quit confirm; POST /engine/shutdown needs it). */
function rendererEngineInfo(engine) {
  if (!engine || typeof engine !== 'object') return engine ?? null;
  const out = {};
  for (const k of ['port', 'token', 'data_dir', 'error']) if (engine[k] !== undefined) out[k] = engine[k];
  return out;
}

/** A link a page asks to open (window.open, target=_blank): only plain https web addresses go to the system
 *  browser; no other scheme (file:, ms-settings:, a custom protocol handler), no user:password@, no huge URL. */
function externalUrlOk(url) {
  if (typeof url !== 'string' || url.length > 2048 || !/^https:\/\//i.test(url)) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password;
}

/** Browser permissions a window may get: copying text (Calculator's Copy) and full screen. Camera, microphone,
 *  location, notifications, MIDI, USB/serial/HID, screen capture and the rest are refused. */
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
function permissionAllowed(permission) { return ALLOWED_PERMISSIONS.has(permission); }

const SHUTDOWN_GRACE_MS = 15000;  // a graceful engine stop may take this long (workers stop, risk state saved)

module.exports = { closeAction, normPrefs, settablePrefs, showTrayNotice, trayNotice, quitConfirm, trayTooltip, rendererEngineInfo,
  externalUrlOk, permissionAllowed, SHUTDOWN_GRACE_MS };
