// Pure rules for Windows desktop notifications (no Electron here, so node:test covers them): which notices a
// window may ask for, the per-kind settings, quiet hours, when to show one, and the duplicate throttle.
//
// How it fits: each window already gets the engine's events and turns the ones that matter into a small notice
// (src/lib/desktopNotify.ts) that it hands to the main process through one preload function (tt.notify). The main
// process checks it here and shows a native notification only when no window is in front (hidden to the tray or
// minimised). Clicking it opens the window at the notice's panel. Phones and browsers (remote) have no preload and
// never ask. A notice carries no token and nothing comes back to the page.
'use strict';

const KINDS = ['alert', 'fill', 'risk', 'brief'];
const PANELS = ['alerts', 'positions', 'journal', 'ai'];
const DEFAULT_KINDS = { alert: true, fill: false, risk: true, brief: false };
const THROTTLE_MS = 60_000;      // the same notice (same key) at most once a minute, from any number of windows
const BURST_MAX = 6;             // at most this many notifications a minute in all (a watchlist firing at once)
const BURST_MS = 60_000;
const HARD_MAX = 20;            // critical risk notices skip BURST_MAX, but never more than this a minute in all
const TITLE_MAX = 80, BODY_MAX = 240, KEY_MAX = 160;

const hhmm = (s, dflt) => (typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : dflt);

/** The notification settings kept in desktop-prefs.json, with defaults: alerts and risk on, fills and the AI brief off. */
function normNotify(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const k = r.kinds && typeof r.kinds === 'object' ? r.kinds : {};
  const kinds = {};
  for (const n of KINDS) kinds[n] = typeof k[n] === 'boolean' ? k[n] : DEFAULT_KINDS[n];
  const q = r.quiet && typeof r.quiet === 'object' ? r.quiet : {};
  return {
    enabled: r.enabled !== false,
    kinds,
    whenUnfocused: r.whenUnfocused === true,   // also when the window is open but behind another app
    quiet: { enabled: q.enabled === true, start: hhmm(q.start, '23:00'), end: hhmm(q.end, '07:00'), riskThrough: q.riskThrough !== false },
  };
}

/** A notice from a window, cleaned: a known kind and panel, plain short text. null if it is not a notice. */
function cleanNotice(p) {
  if (!p || typeof p !== 'object' || !KINDS.includes(p.kind)) return null;
  const txt = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n) : '');
  const title = txt(p.title, TITLE_MAX);
  if (!title) return null;
  return {
    kind: p.kind, title, body: txt(p.body, BODY_MAX),
    key: txt(p.key, KEY_MAX) || `${p.kind}:${title}`,
    panel: PANELS.includes(p.panel) ? p.panel : null,
    critical: p.critical === true,
  };
}

const minutes = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };

/** Is local time `d` (a Date) inside quiet hours? The window may wrap past midnight (23:00 to 07:00). */
function inQuiet(quiet, d) {
  if (!quiet.enabled) return false;
  const a = minutes(quiet.start), b = minutes(quiet.end), t = d.getHours() * 60 + d.getMinutes();
  if (a === b) return false;
  return a < b ? t >= a && t < b : t >= a || t < b;
}

/** Should the main process show this notice now?
 *  windows: [{ visible, minimized, focused }] for every open window. state: { last: Map(key -> ms), recent: [ms] }
 *  (mutated when the answer is show). Returns { show, reason }. */
function decide(notice, prefs, windows, now, localDate, state) {
  if (!notice) return { show: false, reason: 'not a notice' };
  const p = normNotify(prefs);
  if (!p.enabled) return { show: false, reason: 'off' };
  if (!p.kinds[notice.kind]) return { show: false, reason: 'kind off' };
  const shown = (windows || []).filter((w) => w && w.visible && !w.minimized);
  if (shown.some((w) => w.focused)) return { show: false, reason: 'window in front' };
  if (shown.length && !p.whenUnfocused) return { show: false, reason: 'window open' };
  if (inQuiet(p.quiet, localDate) && !(notice.kind === 'risk' && p.quiet.riskThrough)) return { show: false, reason: 'quiet hours' };
  const prev = state.last.get(notice.key);
  if (prev !== undefined && now - prev < THROTTLE_MS) return { show: false, reason: 'duplicate' };
  state.recent = (state.recent || []).filter((t) => now - t < BURST_MS);
  if (state.recent.length >= HARD_MAX || (state.recent.length >= BURST_MAX && !(notice.kind === 'risk' && notice.critical))) return { show: false, reason: 'too many' };
  state.last.set(notice.key, now);
  for (const [k, t] of state.last) if (now - t > 10 * THROTTLE_MS) state.last.delete(k);
  state.recent.push(now);
  return { show: true, reason: 'shown' };
}

function newState() { return { last: new Map(), recent: [] }; }

module.exports = { KINDS, PANELS, DEFAULT_KINDS, THROTTLE_MS, BURST_MAX, HARD_MAX, normNotify, cleanNotice, inQuiet, decide, newState };
