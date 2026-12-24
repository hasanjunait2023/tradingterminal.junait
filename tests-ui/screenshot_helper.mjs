// Shared screenshot-gate helper (robustness audit 2026-12-23).
//
// One import gives any stream a rendered-evidence session against a
// deterministic in-process MOCK engine (no secrets, no real account, no
// order can be placed — every number on screen is mock and proves layout
// only). Zero new dependencies: Chrome over CDP with Node's built-in
// fetch/WebSocket. Full API + examples: tests-ui/README.md
// ("Screenshot gate helper").
//
//   import { startGate } from './screenshot_helper.mjs';
//   const gate = await startGate({ out: 'docs/evidence/my-pack' });
//   await gate.goto('dark');                       // mock account + chart up
//   await gate.openPanel('journal', 'Journal');    // any dock surface
//   await gate.shoot('journal-dark', { w: 1366, h: 768, expect: { text: ['Journal'] } });
//   const inv = await gate.inventory('journal');   // click-test safe controls
//   const report = await gate.finish();            // writes report.json/REPORT.md
//   process.exit(report.hardTotal ? 1 : 0);
//
// Hard defects (exit-worthy): page error, missing/blank surface, horizontal
// overflow, dialog off-screen, engine-unreachable copy, mobile layout not
// engaged on a phone viewport, expected text/selector missing, a safe
// inventory click that throws or blanks the app. Contrast (< 4.5:1, or
// < 3:1 for WCAG large text), overlap and clipping are warnings for the
// reviewer unless the caller passes { strict: true } to finish().
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- chrome discovery
export function findChrome() {
  const cands = [process.env.CHROME_PATH,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  const pw = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pw)) for (const d of readdirSync(pw).sort().reverse())
    cands.push(join(pw, d, 'chrome-linux64', 'chrome'), join(pw, d, 'chrome-linux', 'chrome'),
      join(pw, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
  return cands.find((c) => existsSync(c)) || null;
}

// ---------------------------------------------------------------- click inventory safety
// Inventory clicks must never place/close an order, arm anything, save,
// delete, restore, or leave the mock. Anything matching is inventoried and
// reported as skipped with the reason — never silently untested.
export const UNSAFE_CLICK = new RegExp([
  'buy', 'sell', 'kill', 'close all', 'close position', 'place order', 'send',
  'submit', 'confirm', 'approve', 'refuse', 'delete', 'remove', 'restore',
  'save', 'apply', 'reset', 'clear', 'import', 'export', 'download', 'copy',
  'enable', 'disable', 'pause', 'resume', 'record', 'backfill', 'flatten',
  'one-click', 'live', 'prop firm rules', 'disconnect', 'sign out', 'restart',
  'link as oco', 'unlink', 'resolve', 'executed', 'not executed', 'arm',
].map((w) => `\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).join('|'), 'i');

/** Pure classifier, unit-tested in tests-ui/screenshot_helper.test.mjs.
 *  el: { tag, role, type, label, disabled, href } -> { action, reason } */
export function classifyInteractive(el) {
  const label = String(el.label || '').trim();
  if (el.disabled) return { action: 'skip', reason: 'disabled' };
  const tag = String(el.tag || '').toLowerCase();
  if (['input', 'select', 'textarea'].includes(tag))
    return { action: 'skip', reason: `form control (${tag}) — inventoried, not driven` };
  if (tag === 'a' && el.href && /^https?:/i.test(el.href))
    return { action: 'skip', reason: 'external link' };
  if (label === '×' || label === '✕' || /close panel/i.test(label))
    return { action: 'skip', reason: 'panel/layout close — would remove the surface under test' };
  if (UNSAFE_CLICK.test(label))
    return { action: 'skip', reason: 'state-changing or trading action — never clicked by the gate' };
  if (['chart', 'market', 'quant', 'flow', 'tech', 'technicals'].includes(label.toLowerCase())
    && el.inTopbar)
    return { action: 'skip', reason: 'workspace switch — covered as its own surface' };
  return { action: 'click', reason: '' };
}

// ---------------------------------------------------------------- mock engine
const SYMBOLS = { XAUUSD: 2650.25, EURUSD: 1.085, GBPUSD: 1.272, USDJPY: 154.6, BTCUSD: 97400, USOIL: 78.4 };
const SPREAD = { XAUUSD: 0.25, EURUSD: 0.00012, GBPUSD: 0.00015, USDJPY: 0.012, BTCUSD: 18, USOIL: 0.03 };
function seeded(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function bars(symbol, timeframe, limit) {
  const base = SYMBOLS[symbol] ?? 100;
  const mins = /^\d+$/.test(timeframe) ? Number(timeframe) : { D: 1440, W: 10080, M: 43200 }[timeframe] || 15;
  const step = mins * 60_000, n = Math.max(2, Math.min(limit || 500, 1500));
  const end = Math.floor(Date.now() / step) * step;
  const rnd = seeded([...symbol].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) + mins);
  const vol = base * 0.0012; let price = base - vol * 18; const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const open = price, drift = (base - price) * 0.004 + Math.sin((n - i) / 9) * vol * 0.35;
    const close = open + drift + (rnd() - 0.48) * vol * 1.6;
    out.push({ time: end - i * step, open, high: Math.max(open, close) + rnd() * vol * 0.7,
      low: Math.min(open, close) - rnd() * vol * 0.7, close, volume: Math.round(400 + rnd() * 1600) });
    price = close;
  }
  const shift = base - out[out.length - 1].close;
  for (const b of out) { b.open += shift; b.high += shift; b.low += shift; b.close += shift; }
  return out;
}
export const MOCK_ACCOUNT = {
  id: 'mock-paper', name: 'Paper (mock)', color: '#3b82f6', kind: 'demo', platform: 'sim',
  broker: 'Mock engine — screenshot gate', status: 'connected', clock_ok: true,
  currency: 'USD', balance: 10000, equity: 10042.5, margin: 0, margin_free: 10042.5,
  leverage: 100, margin_level: null, pnl_today: 42.5, daily_loss_used_pct: 0.4,
  daily_loss_limit_pct: 5, drawdown_pct: 0.8, max_dd_pct: 20, positions: 0, pendings: 0,
  risk: { risk_per_trade_pct: 1, daily_loss_pct: 5, max_dd_pct: 20, max_open_risk_pct: 3,
    require_sl: true, max_spread_pct_of_stop: 12, warn_at_fraction: 0.8,
    close_positions_on_daily_limit: false, max_losses_in_row: 3, pause_minutes: 60,
    symbol_cooldown_minutes: 15, max_currency_risk_pct: 2, asset_class_risk_pct: {},
    max_correlated_risk_pct: 3, use_builtin_correlation: true, correlation_groups: {},
    max_trades_per_day: 10, max_trades_per_symbol_per_day: 4, news_lock_minutes_before: 5,
    news_lock_minutes_after: 5, news_lock_impact: 'high', news_lock_currencies: 'symbol',
    news_flatten: false, news_flatten_minutes_before: 10 },
};
function mockBody(path, q, body) {
  if (path === '/health') return { ok: true, time_ms: Date.now(), contract_version: 1, build: { mock: true } };
  if (path === '/accounts') return [MOCK_ACCOUNT];
  if (path.endsWith('/positions')) return { positions: [], pendings: [] };
  if (path.startsWith('/symbols/')) return Object.keys(SYMBOLS);
  if (path.startsWith('/instrument/')) {
    const sym = decodeURIComponent(path.split('/').pop());
    const bid = SYMBOLS[sym] ?? 100;
    return { instrument: { broker_symbol: sym, canonical: sym, digits: sym.includes('JPY') ? 3 : sym === 'XAUUSD' ? 2 : 5,
      tick_size: sym === 'XAUUSD' ? 0.01 : 0.00001, tick_value: 1,
      contract_size: sym === 'XAUUSD' ? 100 : 100000, min_lot: 0.01, max_lot: 50, lot_step: 0.01, stops_level_points: 0 },
      point: 0.01, pip_size: sym === 'XAUUSD' ? 0.1 : 0.0001, bid, ask: bid + (SPREAD[sym] ?? 0.01),
      time_ms: Date.now(), balance: 10000, equity: 10042.5, leverage: 100, currency: 'USD' };
  }
  if (path === '/bars') return bars(q.get('symbol') || 'XAUUSD', q.get('timeframe') || '15', Number(q.get('limit') || 500));
  if (path === '/orders/preview') return { allowed: false, reasons: ['Mock engine: preview only, no order can be placed in the screenshot gate'],
    volume: 0.01, risk_amount: 10, risk_pct: 0.1, margin_required: 26.5, warnings: [] };
  if (path === '/plan') return { ok: true, margin: 26.5, pip_value: 1, sl_pips: 50 };
  if (path === '/reliability/startup_report') return { ok: true, time_ms: 1, issues: [] };
  if (path === '/copier') return { status: { enabled: false, active_links: 0, last_error: null },
    config: { enabled: false, master: '', followers: [], max_delay_s: 30 }, warnings: [] };
  if (path === '/copier/links') return { links: [] };
  if (path === '/copier/log') return { log: [] };
  if (path === '/screener') return (body?.symbols || []).map((s) => ({ symbol: s, change_pct: 0.12, rsi: 54, trend: 'up' }));
  if (path === '/settings') return { accounts: [{ id: MOCK_ACCOUNT.id, name: MOCK_ACCOUNT.name, color: MOCK_ACCOUNT.color,
      kind: 'demo', platform: 'sim', broker: 'Mock', server: '', login: 0, has_password: null, risk: MOCK_ACCOUNT.risk }],
    ai: { providers: [], default_provider: '' }, rithmic: {}, signals: {}, remote: {}, notify: {} };
  if (path === '/ai/instructions') return {};
  if (path === '/ai/brief') return { history: [] };
  if (path === '/alerts') return [];
  if (path === '/watch') return { ok: true };
  if (path === '/orders/unknown') return { orders: [] };
  if (path === '/journal/playbooks') return [];
  if (path === '/journal/tilt') return { score: 12, level: 'calm', drivers: [], trades_today: 0, usual_trades: null, loss_streak: 0 };
  if (path === '/manage') return { positions: [], oco: [] };
  if (path === '/mcp-guard') return { ok: true, guarded: false };
  if (path === '/signals/status') return { running: false };
  if (path === '/signals/latest') return { signals: [] };
  if (path === '/disk') return { ok: true, free_bytes: 50 * 1073741824, level: 'ok' };
  if (path.endsWith('/tracker')) return { is_prop: false, checks: [], days_traded: [], profitable_days: [], largest_lots: 0, trades: 0, guard: [] };
  if (path === '/prop/presets') return { presets: [] };
  if (path === '/prop/ledger') return { entries: [], summary: { accounts: [], total: [] } };
  if (path === '/journal/trades') return { trades: [], stats: {} };
  if (path === '/journal/sources') return [];
  if (path === '/journal/missed') return { missed: [], summary: { count: 0, decided: 0, would_win: 0, would_lose: 0, total_r: 0, by_reason: {} }, reasons: [] };
  if (path === '/journal/reviews') return { weeks: [], current: '2026-W52' };
  if (path === '/alerts/log') return [];
  if (path === '/backups') return { backups: [], keep: 14, scheduler: null };
  if (path === '/remote/status') return { enabled: false, devices: [] };
  if (path === '/secrets/telegram:bot') return { exists: false };
  if (path === '/settings/notify') return { enabled: false };
  if (path === '/orderflow/sources') return [{ id: 'simulator', label: 'Simulator (mock)', symbols: ['BTCUSDT', 'XAUUSD'] }];
  if (path === '/orderflow/venues') return { venues: [{ id: 'binance-spot', label: 'Binance spot' }, { id: 'bybit', label: 'Bybit' }, { id: 'okx', label: 'OKX' }] };
  if (path === '/orderflow/open' || path === '/orderflow/venues/open')
    return { key: 'mock-of', status: 'live', detail: 'mock stream', heat_every_ms: 500, rows: [], venues: [] };
  if (path === '/orderflow/venues/keepalive') return { ok: true };
  if (path === '/orderflow/recordings') return { sessions: [], active: [], backfills: [], settings: { session_cap: 1073741824, total_cap: 10737418240, retention_days: 30 } };
  if (path === '/data/status') return { ok: true, symbols: [], total_bars: 0 };
  if (path === '/data/settings') return {};
  if (path.startsWith('/calendar') || path.startsWith('/news') || path.startsWith('/strength') || path.startsWith('/derivs')
    || path.startsWith('/technicals') || path.startsWith('/market')) return { events: [], items: [], rows: [], currencies: [] };
  return {}; // unknown route: honest empty object, recorded in the report for the reviewer
}

// ---------------------------------------------------------------- CDP client
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; this.handlers = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data);
      if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id);
        d.error ? rej(new Error(d.error.message)) : res(d.result); }
      else { this.events.push(d); const h = this.handlers.get(d.method); if (h) h(d.params); } }; }
  call(method, params = {}) { const id = ++this.id;
    return new Promise((res, rej) => { this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, ...(this.sessionId ? { sessionId: this.sessionId } : {}) })); }); }
  on(method, fn) { this.handlers.set(method, fn); }
  async evalJs(expression) {
    const r = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page eval failed');
    return r.result.value;
  }
  async waitFor(expression, timeoutMs = 20000, label = expression) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await this.evalJs(`!!(${expression})`)) return; await sleep(250); }
    throw new Error(`timeout waiting for ${label}`);
  }
}

// PNG decode (8-bit, colour types 2/6) for the blank-surface check.
export function pngStats(buf) {
  let off = 8, w = 0, h = 0, depth = 0, type = 0; const idat = [];
  while (off < buf.length) { const len = buf.readUInt32BE(off), kind = buf.toString('ascii', off + 4, off + 8);
    if (kind === 'IHDR') { w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12); depth = buf[off + 16]; type = buf[off + 17]; }
    if (kind === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len; }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = type === 6 ? 4 : 3, stride = w * bpp, colors = new Set(); let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) { const f = raw[y * (stride + 1)], row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) { const a = x >= bpp ? row[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      row[x] = (row[x] + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1
        : f === 4 ? (() => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
            return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; })() : 0)) & 255; }
    if (y % 7 === 0) for (let x = 0; x < w; x += 7) colors.add(row.readUIntBE(x * bpp, 3));
    prev = row; }
  return { width: w, height: h, depth, sampledColors: colors.size };
}

// In-page defect probe: overflow, off-screen dialogs, contrast vs the
// DESIGN-SYSTEM checklist (WCAG AA: 4.5:1 normal text, 3:1 large text =
// >=24px, or >=18.66px at weight >=700), top-bar overlap, clipped controls,
// mobile-layout engagement. Disabled controls are WCAG-exempt and skipped.
export const PROBE = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' ? r : null; };
  const parse = (c) => { const m = (c.match(/[\\d.]+/g) || []).map(Number);
    if (c.startsWith('color(srgb')) return [m[0] * 255, m[1] * 255, m[2] * 255, m[3] ?? 1];
    return [m[0] || 0, m[1] || 0, m[2] || 0, m[3] ?? 1]; };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const bgOf = (el) => { const layers = [];
    for (let n = el; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor);
      if (c[3] > 0) layers.push(c); if (c[3] >= 0.99) break; }
    let out = parse(getComputedStyle(document.body).backgroundColor).slice(0, 3);
    for (const c of layers.reverse()) out = out.map((v, i) => c[i] * c[3] + v * (1 - c[3]));
    return out; };
  const lowContrast = [], seenContrast = new Set();
  for (const el of document.querySelectorAll('button, a, td, th, label, .chip, .muted, p, span, b, li, small, div, h3, h4')) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const text = (el.childNodes.length && [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()))
      ? el.textContent.trim().slice(0, 40) : '';
    if (!text || !vis(el)) continue;
    const cs = getComputedStyle(el);
    if (Number(cs.opacity) < 0.99) continue; // faded/disabled presentation, WCAG-exempt
    const fgS = cs.color, fg = parse(fgS), bg = bgOf(el);
    const fgC = fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3]));
    const ratio = (Math.max(lum(fgC), lum(bg)) + 0.05) / (Math.min(lum(fgC), lum(bg)) + 0.05);
    const px = parseFloat(cs.fontSize), weight = Number(cs.fontWeight) || 400;
    const large = px >= 24 || (px >= 18.66 && weight >= 700);
    const threshold = large ? 3 : 4.5;
    if (ratio < threshold) {
      const key = text + '|' + fgS + '|' + bg.map(Math.round).join(',');
      if (seenContrast.has(key)) continue;
      seenContrast.add(key);
      lowContrast.push({ text, ratio: +ratio.toFixed(2), threshold, fontPx: px, weight, fg: fgS,
        bg: 'rgb(' + bg.map(Math.round).join(',') + ')',
        cls: String(el.className || '').slice(0, 60),
        vendor: !!el.closest('.chart-host') }); // Vela legend DOM: vendor colours, reported separately
    }
    if (lowContrast.length >= 40) break;
  }
  const dialogs = [...document.querySelectorAll('[role="dialog"], .warn-panel, .bell-panel')]
    .map(el => { const r = vis(el); return r && { label: el.getAttribute('aria-label') || el.className,
      offscreen: r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1,
      rect: [r.left, r.top, r.right, r.bottom].map(Math.round) }; }).filter(Boolean);
  const barBtns = [...document.querySelectorAll('.topbar button')].map(el => ({ el, r: vis(el) })).filter(x => x.r);
  const overlaps = [];
  for (let i = 0; i < barBtns.length; i++) for (let j = i + 1; j < barBtns.length; j++) {
    const a = barBtns[i].r, b = barBtns[j].r;
    if (a.left < b.right - 2 && b.left < a.right - 2 && a.top < b.bottom - 2 && b.top < a.bottom - 2)
      overlaps.push([barBtns[i].el.getAttribute('aria-label') || barBtns[i].el.textContent.trim().slice(0, 20),
                     barBtns[j].el.getAttribute('aria-label') || barBtns[j].el.textContent.trim().slice(0, 20)]);
  }
  const clipped = [...document.querySelectorAll('.ticket button, .ticket input, .ticket select, .topbar button')]
    .map(el => { const r = vis(el); return r && r.right > innerWidth + 2 &&
      { label: (el.getAttribute('aria-label') || el.textContent || el.value || el.tagName).trim().slice(0, 30),
        right: Math.round(r.right), innerWidth }; }).filter(Boolean).slice(0, 8);
  // Boss 2026-12-24: watchlist headers/prices clipped at narrow panel width
  // and the gate never saw it (only 1920/1366, clipped probe = ticket/topbar).
  const wlClipped = [...document.querySelectorAll('.wl th, .wl td')]
    .filter(el => vis(el) && el.scrollWidth > el.clientWidth + 1)
    .map(el => el.textContent.trim().slice(0, 24)).filter(Boolean).slice(0, 8);
  const clippedHeaders = [...document.querySelectorAll('th')]
    .filter(el => vis(el) && el.scrollWidth > el.clientWidth + 1 && !el.closest('.wl-scroll'))
    .map(el => el.textContent.trim().slice(0, 24)).filter(Boolean).slice(0, 8);
  const canvases = [...document.querySelectorAll('canvas')].map(el => { const r = vis(el);
    return r && { w: Math.round(r.width), h: Math.round(r.height) }; }).filter(Boolean);
  const mobileTabs = document.querySelector('.mobile-tabs');
  const dock = document.querySelector('.dock');
  return { clipped, wlClipped, clippedHeaders, innerWidth, innerHeight, scrollWidth: document.documentElement.scrollWidth,
    overflowX: document.documentElement.scrollWidth > innerWidth + 1,
    bodyText: document.body.innerText.slice(0, 6000), canvases, dialogs, overlaps, lowContrast,
    title: document.title,
    mobile: { tabsVisible: !!(mobileTabs && vis(mobileTabs)),
      tabLabels: mobileTabs ? [...mobileTabs.querySelectorAll('button')].map(b => b.textContent.trim()) : [],
      dockVisible: !!(dock && vis(dock)),
      metaViewport: document.querySelector('meta[name="viewport"]')?.content || '',
      devicePixelRatio, maxTouchPoints: navigator.maxTouchPoints || 0,
      narrowClass: document.querySelector('.app')?.classList.contains('narrow') || false },
    boundaries: [...document.querySelectorAll('.error-boundary')].map(el => el.innerText.slice(0, 120)) };
})()`;

const INTERACTIVE_SELECTOR = 'button, a[href], input, select, textarea, summary, [role="button"], [role="tab"], [role="menuitem"], [role="radio"], [role="checkbox"]';
const ENUMERATE = `(() => [...document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)})].map((el, i) => {
  const r = el.getBoundingClientRect(), s = getComputedStyle(el);
  const visible = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
    && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  return { i, visible, tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '',
    type: el.getAttribute('type') || '',
    label: (el.getAttribute('aria-label') || el.title || el.textContent || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 60),
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
    href: el.getAttribute('href') || '', inTopbar: !!el.closest('.topbar'),
    x: r.left + r.width / 2, y: r.top + r.height / 2 };
}).filter((e) => e.visible))()`;

// ---------------------------------------------------------------- gate session
export async function startGate({ out, vitePort = Number(process.env.TT_SHOT_PORT || 5199),
  enginePort = Number(process.env.TT_SHOT_ENGINE_PORT || 18765), title = 'Screenshot gate pack' } = {}) {
  const chrome = findChrome();
  if (!chrome) throw new Error('no Chrome/Chromium found — set CHROME_PATH. Gate not skipped (REVIEW-SYSTEM §2.4).');
  const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const OUT = resolve(ROOT, out || `docs/evidence/screenshots-${stamp}`);
  mkdirSync(OUT, { recursive: true });
  if (!existsSync(join(ROOT, 'desktop/public/pine-worker.js')))
    execFileSync(process.execPath, [join(ROOT, 'desktop/scripts/extract-pine-worker.mjs')], { cwd: join(ROOT, 'desktop'), stdio: 'inherit' });

  const mockHits = new Map();
  const overrides = new Map(); // path -> body | (q, body) => body ; malformed-payload proof
  const sockets = new Set();
  const engine = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    mockHits.set(u.pathname, (mockHits.get(u.pathname) || 0) + 1);
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      const ov = overrides.get(u.pathname);
      const payload = ov !== undefined ? (typeof ov === 'function' ? ov(u.searchParams, body) : ov)
        : mockBody(u.pathname, u.searchParams, body);
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
      res.end(req.method === 'OPTIONS' ? '' : JSON.stringify(payload));
    });
  });
  engine.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const entry = { socket, send: (obj) => {
      const p = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
      const head = p.length < 126 ? Buffer.from([0x81, p.length])
        : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, p]));
    } };
    sockets.add(entry);
    entry.send({ type: 'account', account: MOCK_ACCOUNT, positions: [], pendings: [] });
    setTimeout(() => entry.send({ type: 'notification', account_id: MOCK_ACCOUNT.id, kind: 'system', tone: 'info',
      title: 'Mock engine', text: 'Screenshot-gate mock data — layout evidence only, not a trading figure.' }), 600);
    const tick = () => { for (const [sym, base] of Object.entries(SYMBOLS)) {
      const bid = base + Math.sin(Date.now() / 7000 + sym.length) * base * 0.0004;
      entry.send({ type: 'tick', account_id: MOCK_ACCOUNT.id, symbol: sym, bid, ask: bid + (SPREAD[sym] ?? 0.01), time_ms: Date.now() });
    } };
    tick(); const iv = setInterval(tick, 900);
    socket.on('data', (buf) => { if ((buf[0] & 0x0f) === 0x8) socket.end(); });
    socket.on('close', () => { clearInterval(iv); sockets.delete(entry); });
    socket.on('error', () => clearInterval(iv));
  });
  await new Promise((res) => engine.listen(enginePort, '127.0.0.1', res));

  const vite = spawn(process.execPath,
    [join(ROOT, 'desktop/node_modules/vite/bin/vite.js'), '--port', String(vitePort), '--strictPort', '--host', '127.0.0.1'],
    { cwd: join(ROOT, 'desktop'), stdio: ['ignore', 'pipe', 'pipe'] });
  let viteLog = ''; vite.stdout.on('data', (d) => (viteLog += d)); vite.stderr.on('data', (d) => (viteLog += d));
  const profile = join(tmpdir(), `tt-shot-profile-${process.pid}`);
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--hide-scrollbars',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => { try { browser.kill(); } catch {} try { vite.kill(); } catch {} engine.close(); };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  process.on('exit', cleanup); // never orphan vite/chrome on a failed run

  let appUp = false;
  for (let i = 0; i < 80 && !appUp; i++) { await sleep(500);
    appUp = await fetch(`http://127.0.0.1:${vitePort}/`).then((r) => r.ok).catch(() => false); }
  if (!appUp) { cleanup(); throw new Error('vite did not start:\n' + viteLog.slice(-2000)); }
  const wsUrl = await new Promise((res, rej) => { let buf = '';
    browser.stderr.on('data', (d) => { buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
    browser.on('exit', (code) => rej(new Error(`chrome exited (${code}) before DevTools was ready — set CHROME_PATH to a working Chrome. Tail: ${buf.slice(-400)}`)));
    setTimeout(() => rej(new Error('chrome devtools endpoint timeout')), 30000); });
  const port = new URL(wsUrl).port;
  // Chrome creates a target via /json/new; Obscura's CDP server (CHROME_PATH
  // shim when no Chrome is installed) only lists its existing page.
  let target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  let obscuraSession = null;
  if (!target?.webSocketDebuggerUrl) {
    // Obscura: browser-level ws + Target.createTarget, page commands carry
    // the attached sessionId. Verified against obscura 0.2.7 serve.
    target = { webSocketDebuggerUrl: wsUrl };
    obscuraSession = 'pending';
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const cdp = new Cdp(ws);
  if (obscuraSession) {
    const attached = new Promise((res) => {
      const iv = setInterval(() => {
        const ev = cdp.events.find((e) => e.method === 'Target.attachedToTarget');
        if (ev) { clearInterval(iv); res(ev.params.sessionId); }
      }, 100);
      setTimeout(() => { clearInterval(iv); res(null); }, 10000);
    });
    await cdp.call('Target.createTarget', { url: 'about:blank' });
    cdp.sessionId = await attached;
    if (!cdp.sessionId) throw new Error('Obscura CDP did not attach a page session');
  }
  const pageErrors = [], consoleErrors = [], stepErrors = [], shots = [], inventories = [], shortcutResults = [];
  await cdp.call('Page.enable'); await cdp.call('Runtime.enable'); await cdp.call('Log.enable').catch(() => {});
  const drain = () => { for (const e of cdp.events.splice(0)) {
    if (e.method === 'Runtime.exceptionThrown')
      pageErrors.push(e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
    if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
      consoleErrors.push(e.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300));
  } };

  const gate = {
    out: OUT, cdp, shots, inventories, shortcutResults, pageErrors, stepErrors,
    /** Override a mock route (object or fn). Use for malformed-payload proof. */
    mockOverride(path, body) { overrides.set(path, body); },
    clearMockOverrides() { overrides.clear(); },
    /** Push a raw WS frame (object or malformed string) to the app. */
    sendWs(frame) { for (const s of sockets) s.send(frame); },
    async evalJs(expr) { const v = await cdp.evalJs(expr); drain(); return v; },
    async waitFor(expr, label, ms = 20000) { await cdp.waitFor(expr, ms, label || expr); drain(); },
    async goto(theme = 'dark', workspace = 'chart') {
      await cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: `
        try { localStorage.clear();
          localStorage.setItem('tt.onboarding.v1', JSON.stringify({ version: 99, dismissedAt: Date.now() }));
          localStorage.setItem('tt.startupSeen', '9999999999999');
          localStorage.setItem('tt.theme', '${theme}'); localStorage.setItem('tt.account', 'mock-paper');
          localStorage.setItem('tt.symbol', 'XAUUSD'); localStorage.setItem('tt.tf', '15');
        } catch (e) {}` });

      // Obscura's CDP browser opens WebSockets but never delivers server
      // frames (verified 2026-12-24), so the mock account/ticks cannot arrive
      // over the wire there. TT_SHOT_WS_SHIM=1 installs an evidence-only
      // in-page socket that synthesizes the same mock events; HTTP mock
      // routes stay real. Real Chrome runs never set this.
      if (process.env.TT_SHOT_WS_SHIM === '1') {
        await cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: `
          (() => {
            const account = ${JSON.stringify(MOCK_ACCOUNT)};
            const bases = ${JSON.stringify(SYMBOLS)};
            class ShimWS {
              constructor(url) {
                this.url = url; this.readyState = 0;
                setTimeout(() => {
                  this.readyState = 1;
                  this.onopen && this.onopen({});
                  const send = (o) => this.onmessage && this.onmessage({ data: JSON.stringify(o) });
                  send({ type: 'account', account, positions: [], pendings: [] });
                  const tick = () => { for (const [sym, base] of Object.entries(bases)) {
                    const bid = base + Math.sin(Date.now() / 7000 + sym.length) * base * 0.0004;
                    send({ type: 'tick', account_id: account.id, symbol: sym, bid, ask: bid + 0.25, time_ms: Date.now() });
                  } };
                  tick(); this._iv = setInterval(tick, 900);
                }, 50);
              }
              send() {}
              close() { this.readyState = 3; clearInterval(this._iv); this.onclose && this.onclose({ code: 1000 }); }
            }
            ShimWS.CONNECTING = 0; ShimWS.OPEN = 1; ShimWS.CLOSING = 2; ShimWS.CLOSED = 3;
            window.WebSocket = ShimWS;
            // Obscura fetch rejects AbortSignal; strip it (timeouts are
            // unit-tested, evidence only needs the mock answer)
            const realFetch = window.fetch.bind(window);
            window.fetch = (input, init) => realFetch(input, init ? { ...init, signal: undefined } : init);
          })();` });
      }
      await cdp.call('Page.navigate', { url: `http://127.0.0.1:${vitePort}/?port=${enginePort}&token=dev&workspace=${workspace}` }) .catch(() => {}); // Obscura waits for network idle; engine WS + Vite HMR never idle — DOM waits below decide
      await cdp.waitFor(`document.querySelector('.topbar')`, Number(process.env.TT_SHOT_TIMEOUT_MS || 120000), 'topbar');
      // With the WS shim the account name may not render in the redesigned
      // strip; the chart symbol on screen is the boot proof there.
      await cdp.waitFor(process.env.TT_SHOT_WS_SHIM === '1'
        ? `document.body.innerText.includes('XAUUSD')`
        : `document.body.innerText.includes('Paper (mock)')`,
        Number(process.env.TT_SHOT_TIMEOUT_MS || 120000), 'mock account on screen');
      await sleep(3000); drain();
    },
    /** Click the element an expression returns. Records a step error if absent. */
    async click(expr, label, waitExpr = null) {
      const pt = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return null;
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!pt) { stepErrors.push(`click target not found: ${label}`); console.error('STEP FAIL', label); return false; }
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp.call('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      if (waitExpr) { try { await cdp.waitFor(waitExpr, 20000, label); }
        catch { stepErrors.push(`after clicking ${label}: ${waitExpr} never appeared`); } }
      await sleep(1200); drain();
      return true;
    },
    /** Open any dock panel through the app's own tt:open-panel route. */
    async openPanel(id, titleText) {
      await cdp.evalJs(`window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: ${JSON.stringify(id)}, title: ${JSON.stringify(titleText)} } }))`);
      await sleep(1600); drain();
    },
    /** Keyboard: press('k', {ctrl:true}), press('Escape'), press('1', {alt:true})… */
    async press(key, { ctrl = false, alt = false, shift = false, meta = false, settleMs = 700 } = {}) {
      const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (shift ? 8 : 0);
      const code = key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : `Digit${key}`) : key;
      for (const type of ['rawKeyDown', 'keyUp'])
        await cdp.call('Input.dispatchKeyEvent', { type, key, code, modifiers, windowsVirtualKeyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0 });
      await sleep(settleMs); drain();
    },
    /** Touch tap at CSS-pixel coordinates (phone proof). */
    async tap(x, y) {
      await cdp.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      await cdp.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(900); drain();
    },
    /** Fail matching requests (lazy-chunk failure -> error-boundary proof). */
    async blockRequests(urlPattern) {
      await cdp.call('Fetch.enable', { patterns: [{ urlPattern }] });
      cdp.on('Fetch.requestPaused', (p) => {
        cdp.call('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' }).catch(() => {});
      });
    },
    async unblockRequests() { await cdp.call('Fetch.disable').catch(() => {}); },
    /**
     * Capture one surface. expect: { canvas, text:[], selector:[],
     * mobile:true (phone layout must be engaged, dsf 2 + touch),
     * boundary:'Journal' (an error-boundary card naming it must show) }
     */
    async shoot(name, { w = 1366, h = 768, expect = {} } = {}) {
      const mobile = !!expect.mobile;
      await cdp.call('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 0 }).catch(() => {});
      await cdp.call('Emulation.setDeviceMetricsOverride',
        { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await sleep(900);
      // A page loaded at desktop width can keep a stale innerWidth after
      // mobile emulation switches on (observed 1256 at 390 CSS px): reload
      // once so the phone viewport is real, then re-probe.
      if (mobile && await cdp.evalJs(`innerWidth`) !== w) {
        await cdp.call('Page.reload', { ignoreCache: true });
        await cdp.waitFor(`document.querySelector('.topbar')`, Number(process.env.TT_SHOT_TIMEOUT_MS || 120000), 'topbar after mobile reload');
        await sleep(2500);
      }
      const probe = await cdp.evalJs(PROBE); drain();
      const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(data, 'base64'), file = `${name}-${w}x${h}.png`;
      writeFileSync(join(OUT, file), buf);
      const stats = pngStats(buf);
      const hard = [], warn = [];
      if (probe.overflowX) hard.push(`horizontal overflow: scrollWidth ${probe.scrollWidth} > viewport ${probe.innerWidth}`);
      for (const d of probe.dialogs) if (d.offscreen) hard.push(`dialog off-screen: ${d.label} ${JSON.stringify(d.rect)}`);
      if (/Cannot reach the engine/.test(probe.bodyText)) hard.push('engine-unreachable copy on screen (mock engine not reached)');
      if (expect.canvas && !probe.canvases.some((c) => c.w > 200 && c.h > 150)) hard.push('no chart-sized canvas rendered (blank chart?)');
      if (stats.sampledColors < 24) hard.push(`near-uniform screenshot (${stats.sampledColors} sampled colours) — blank surface?`);
      for (const s of expect.text || []) if (!probe.bodyText.includes(s)) hard.push(`expected text not on screen: "${s}"`);
      for (const s of expect.selector || [])
        if (!(await cdp.evalJs(`!!document.querySelector(${JSON.stringify(s)})`))) hard.push(`expected element missing: ${s}`);
      if (expect.boundary && !probe.boundaries.some((b) => b.includes(expect.boundary)))
        hard.push(`error-boundary card for "${expect.boundary}" not on screen (boundaries: ${JSON.stringify(probe.boundaries)})`);
      if (mobile) {
        // Real phone proof, not a shrunk desktop: mobile layout engaged,
        // dock gone, viewport meta present, touch on, PNG at dsf 2.
        if (!probe.mobile.tabsVisible) hard.push('mobile tab bar not visible — phone layout not engaged (false-pass guard)');
        if (probe.mobile.dockVisible) hard.push('desktop dock still visible at phone width');
        if (!probe.mobile.narrowClass) hard.push('app .narrow class not set at phone width');
        if (!/width=device-width/.test(probe.mobile.metaViewport)) hard.push(`meta viewport missing width=device-width: "${probe.mobile.metaViewport}"`);
        if (probe.innerWidth !== w) hard.push(`innerWidth ${probe.innerWidth} != phone width ${w}`);
        if (probe.mobile.maxTouchPoints < 1) hard.push('touch emulation not active (maxTouchPoints 0)');
        if (stats.width !== w * 2 || stats.height !== h * 2)
          hard.push(`PNG ${stats.width}x${stats.height} != ${w * 2}x${h * 2} (deviceScaleFactor 2 not applied)`);
        if (probe.mobile.tabLabels.length < 5) hard.push(`mobile tabs look wrong: ${JSON.stringify(probe.mobile.tabLabels)}`);
      }
      for (const c of probe.lowContrast)
        warn.push(`${c.vendor ? 'vendor chart legend ' : ''}contrast ${c.ratio}:1 < ${c.threshold}:1 on "${c.text}" (${c.fontPx}px/${c.weight}, ${c.fg} on ${c.bg}${c.cls ? `, .${c.cls}` : ''})`);
      for (const o of probe.overlaps) warn.push(`top-bar overlap: "${o[0]}" x "${o[1]}"`);
      for (const c of probe.wlClipped || []) hard.push(`watchlist cell clipped: "${c}"`);
      for (const c of probe.clippedHeaders || []) warn.push(`table header clipped: "${c}"`);
      for (const c of probe.clipped || []) warn.push(`control clipped at right edge: "${c.label}" ends ${c.right}px > viewport ${c.innerWidth}px`);
      const shot = { file, bytes: buf.length, ...stats, viewport: `${w}x${h}`, mobile,
        mobileProof: mobile ? probe.mobile : undefined,
        canvases: probe.canvases, boundaries: probe.boundaries, hard, warn };
      shots.push(shot);
      console.log(`${hard.length ? 'FAIL' : warn.length ? 'WARN' : 'OK  '} ${file} ${(buf.length / 1024).toFixed(0)}KB colours=${stats.sampledColors}`
        + (hard.length ? '\n     ' + hard.join('\n     ') : '') + (warn.length ? `\n     ${warn.length} warning(s)` : ''));
      return shot;
    },
    /**
     * Inventory every visible interactive element on the current surface and
     * click-test the safe ones (classifyInteractive). A click that throws a
     * page error, blanks the body, or trips an error boundary is a hard
     * finding. Returns { surface, total, clicked, skipped:[{label,reason}],
     * failures:[{label,error}] } and records it for the report.
     */
    async inventory(surface, { maxClicks = 80, settleMs = 110 } = {}) {
      const initial = await cdp.evalJs(ENUMERATE); drain();
      const result = { surface, total: initial.length, clicked: 0, skipped: [], failures: [], capped: false };
      const seen = new Set();
      for (const el of initial) {
        const key = `${el.tag}|${el.role}|${el.label}`;
        if (seen.has(key)) { result.skipped.push({ label: el.label, reason: 'duplicate label on surface (first instance tested)' }); continue; }
        seen.add(key);
        const { action, reason } = classifyInteractive(el);
        if (action !== 'click') { result.skipped.push({ label: el.label || `(${el.tag})`, reason }); continue; }
        if (result.clicked >= maxClicks) { result.capped = true; result.skipped.push({ label: el.label, reason: `click cap ${maxClicks} reached` }); continue; }
        // Verify the element at the stored point is still the inventoried
        // one (earlier clicks may have opened/closed surfaces) — never click
        // blind coordinates. Re-enumerate only on mismatch.
        let target = el;
        const atPoint = await cdp.evalJs(`(() => { const n = document.elementFromPoint(${el.x}, ${el.y});
          const hit = n?.closest(${JSON.stringify(INTERACTIVE_SELECTOR)});
          if (!hit) return null;
          return { tag: hit.tagName.toLowerCase(), role: hit.getAttribute('role') || '',
            label: (hit.getAttribute('aria-label') || hit.title || hit.textContent || hit.value || '').trim().replace(/\s+/g, ' ').slice(0, 60),
            disabled: !!hit.disabled }; })()`);
        if (!atPoint || atPoint.tag !== el.tag || atPoint.role !== el.role || atPoint.label !== el.label || atPoint.disabled) {
          const now = await cdp.evalJs(ENUMERATE);
          target = now.find((e) => e.tag === el.tag && e.role === el.role && e.label === el.label && !e.disabled);
          if (!target) { result.skipped.push({ label: el.label, reason: 'no longer present after earlier clicks' }); continue; }
        }
        const errorsBefore = pageErrors.length;
        const boundariesBefore = await cdp.evalJs(`document.querySelectorAll('.error-boundary').length`);
        for (const type of ['mousePressed', 'mouseReleased'])
          await cdp.call('Input.dispatchMouseEvent', { type, x: target.x, y: target.y, button: 'left', clickCount: 1 });
        await sleep(settleMs); drain();
        const state = await cdp.evalJs(`({ text: document.body.innerText.trim().length,
          boundaries: document.querySelectorAll('.error-boundary').length })`);
        result.clicked++;
        if (pageErrors.length > errorsBefore)
          result.failures.push({ label: el.label, error: `page error: ${pageErrors[pageErrors.length - 1].slice(0, 200)}` });
        else if (state.text < 20)
          result.failures.push({ label: el.label, error: 'body blank after click' });
        else if (state.boundaries > boundariesBefore)
          result.failures.push({ label: el.label, error: 'error boundary tripped after click' });
        await gate.press('Escape', { settleMs: 60 }); // close any menu/dialog the click opened
      }
      inventories.push(result);
      console.log(`INV  ${surface}: ${result.total} interactive, ${result.clicked} click-tested, `
        + `${result.skipped.length} skipped, ${result.failures.length} failure(s)${result.capped ? ' (capped)' : ''}`);
      for (const f of result.failures) console.log(`     FAIL click "${f.label}": ${f.error}`);
      return result;
    },
    /** Record one shortcut test result for the report. */
    shortcut(name, keys, outcome) {
      shortcutResults.push({ name, keys, outcome });
      console.log(`KEY  ${keys} ${name}: ${outcome}`);
    },
    /** Write report.json + REPORT.md, clean up, return the report. */
    async finish({ strict = false, notes = [] } = {}) {
      drain();
      const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim(); }
        catch { return 'unknown'; } })();
      const invFailures = inventories.flatMap((i) => i.failures.map((f) => `${i.surface} click "${f.label}": ${f.error}`));
      const hardTotal = shots.reduce((a, s) => a + s.hard.length, 0) + pageErrors.length + stepErrors.length + invFailures.length;
      const warnTotal = shots.reduce((a, s) => a + s.warn.length, 0);
      const invTotals = inventories.reduce((a, i) => ({ total: a.total + i.total, clicked: a.clicked + i.clicked,
        skipped: a.skipped.length + i.skipped.length, failures: a.failures + i.failures.length }),
        { total: 0, clicked: 0, skipped: 0, failures: 0 });
      const report = { generatedAt: new Date().toISOString(), commit, chrome,
        dataSource: 'MOCK engine (in-process, deterministic) — layout evidence only',
        viewports: [...new Set(shots.map((s) => s.viewport))], shots, inventories, invTotals,
        shortcuts: shortcutResults, pageErrors,
        consoleErrors: [...new Set(consoleErrors)].slice(0, 20),
        stepErrors, mockRoutesHit: Object.fromEntries([...mockHits].sort()), hardTotal, warnTotal,
        verdict: hardTotal ? 'FAIL' : warnTotal ? 'PASS WITH FINDINGS (warnings need reviewer eyes)' : 'PASS (pending non-builder review, §2.3)' };
      writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
      writeFileSync(join(OUT, 'REPORT.md'), [
        `# ${title} — ${stamp}`, '',
        `- Commit: \`${commit}\` · Chrome: \`${chrome}\` · Data: **mock engine** (deterministic, in-process; proves layout, never a trading figure)`,
        `- Verdict (script): **${report.verdict}** — hard defects ${hardTotal}, warnings ${warnTotal}, page errors ${pageErrors.length}`,
        `- Click inventory: ${invTotals.total} interactive elements seen, ${invTotals.clicked} click-tested, ${invTotals.skipped} skipped with reasons (report.json), ${invTotals.failures} failure(s)`,
        `- E2 requires a non-builder reviewer to open every PNG full-size (REVIEW-SYSTEM §2.3); this script alone is not the verdict.`, '',
        '| Screen | Size | KB | Colours | Hard | Warn |', '|---|---|---|---|---|---|',
        ...shots.map((s) => `| ${s.file} | ${s.width}x${s.height} | ${(s.bytes / 1024).toFixed(0)} | ${s.sampledColors} | ${s.hard.length} | ${s.warn.length} |`),
        '', '## Click inventory by surface', '',
        '| Surface | Interactive | Click-tested | Skipped | Failures |', '|---|---|---|---|---|',
        ...inventories.map((i) => `| ${i.surface} | ${i.total} | ${i.clicked} | ${i.skipped.length} | ${i.failures.length} |`),
        '', '## Shortcuts tested', '',
        ...(shortcutResults.length
          ? shortcutResults.map((s) => `- ${s.keys} — ${s.name}: ${s.outcome}`) : ['- none']),
        '', '## Findings', '',
        ...(() => { const lines = [...stepErrors.map((f) => `- FAIL · step · ${f}`),
            ...invFailures.map((f) => `- FAIL · inventory · ${f}`),
            ...shots.flatMap((s) => [...s.hard.map((f) => `- FAIL · ${s.file} · ${f}`), ...s.warn.map((f) => `- WARN · ${s.file} · ${f}`)])];
          return lines.length ? lines : ['- none']; })(),
        '', '## Page errors', '', ...(pageErrors.length ? pageErrors.map((e) => `- ${e}`) : ['- none']),
        '', '## Console errors (deduped, first 20)', '', ...(report.consoleErrors.length ? report.consoleErrors.map((e) => `- ${e}`) : ['- none']),
        '', `Mock routes hit: ${Object.keys(report.mockRoutesHit).join(', ')}`, '',
        ...(notes.length ? ['## Notes', '', ...notes.map((n) => `- ${n}`), ''] : []),
      ].join('\n'));
      console.log(`\n${report.verdict} — ${shots.length} screens, hard=${hardTotal} warn=${warnTotal} pageErrors=${pageErrors.length}`);
      console.log(`Evidence: ${OUT}`);
      cleanup();
      if (strict && warnTotal) report.hardTotal += warnTotal;
      return report;
    },
  };
  return gate;
}
