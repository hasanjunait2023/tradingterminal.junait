// Rendered screenshot gate (docs/REVIEW-SYSTEM.md §2): headless Chrome renders the real
// desktop UI against a deterministic in-process MOCK engine (no secrets, no real account,
// no order can be placed — every number on screen is mock and proves layout only).
// Zero new dependencies: drives Chrome over CDP with Node's built-in fetch/WebSocket,
// so it runs wherever a Chrome/Chromium exists (CHROME_PATH overrides discovery).
//
//   node tests-ui/screenshot_gate.mjs [--out DIR] [--strict] [--keep-open]
//   CHROME_PATH=/path/to/chrome TT_SHOT_PORT=5199 node tests-ui/screenshot_gate.mjs
//
// Exit 1 on a hard defect (page error, missing/blank surface, horizontal overflow,
// dialog off-screen, engine-unreachable copy). Contrast/overlap findings are warnings
// for the reviewer unless --strict. Writes PNGs + report.json + REPORT.md into --out
// (default docs/evidence/screenshots-<yyyymmdd>/). This is E2 evidence only after a
// non-builder reviewer has actually looked at the PNGs full-size (§2.3).
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const STRICT = args.includes('--strict');
const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
const OUT = resolve(ROOT, argVal('--out', `docs/evidence/screenshots-${stamp}`));
const VITE_PORT = Number(process.env.TT_SHOT_PORT || 5199);
const ENGINE_PORT = Number(process.env.TT_SHOT_ENGINE_PORT || 18765);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- chrome discovery
function findChrome() {
  const cands = [process.env.CHROME_PATH,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  // Playwright's Chrome-for-Testing cache (the Chrome DevTools connector uses it too)
  const pw = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pw)) for (const d of readdirSync(pw).sort().reverse())
    cands.push(join(pw, d, 'chrome-linux64', 'chrome'), join(pw, d, 'chrome-linux', 'chrome'),
      join(pw, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
  return cands.find((c) => existsSync(c)) || null;
}

// ---------------------------------------------------------------- mock engine
// Deterministic seeded bars/ticks so before/after packs differ by code, not by market.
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
const ACCOUNT = {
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
const mockHits = new Map();
function mockBody(path, q, body) {
  if (path === '/health') return { ok: true, time_ms: Date.now(), contract_version: 1, build: { mock: true } };
  if (path === '/accounts') return [ACCOUNT];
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
  if (path === '/reliability/startup_report') return { ok: true, time_ms: 1, issues: [] };
  if (path === '/copier') return { status: { enabled: false, active_links: 0, last_error: null },
    config: { enabled: false, master: '', followers: [], max_delay_s: 30 }, warnings: [] };
  if (path === '/copier/links') return { links: [] };
  if (path === '/copier/log') return { log: [] };
  if (path === '/screener') return (body?.symbols || []).map((s) => ({ symbol: s, change_pct: 0.12, rsi: 54, trend: 'up' }));
  if (path === '/settings') return { accounts: [{ id: ACCOUNT.id, name: ACCOUNT.name, color: ACCOUNT.color,
      kind: 'demo', platform: 'sim', broker: 'Mock', server: '', login: 0, has_password: null, risk: ACCOUNT.risk }],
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
  if (path === '/disk') return { ok: true };
  if (path.endsWith('/tracker')) return { is_prop: false, checks: [], days_traded: [], profitable_days: [], largest_lots: 0, trades: 0, guard: [] };
  if (path === '/prop/presets') return { presets: [] };
  if (path === '/prop/ledger') return { entries: [], summary: { accounts: [], total: [] } };
  if (path === '/journal/trades') return { trades: [], stats: {} };
  if (path === '/journal/sources') return [];
  if (path === '/alerts/log') return [];
  if (path === '/backups') return { backups: [], keep: 14, scheduler: null };
  if (path === '/remote/status') return { enabled: false, devices: [] };
  if (path === '/secrets/telegram:bot') return { exists: false };
  if (path === '/settings/notify') return { enabled: false };
  return {}; // unknown route: honest empty object, recorded in the report for the reviewer
}
function startMockEngine() {
  const sockets = new Set();
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    mockHits.set(u.pathname, (mockHits.get(u.pathname) || 0) + 1);
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
      res.end(req.method === 'OPTIONS' ? '' : JSON.stringify(mockBody(u.pathname, u.searchParams, body)));
    });
  });
  // Minimal WebSocket (server->client text frames; client frames are read and ignored
  // except close) — enough for the app's event stream without a dependency.
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    const send = (obj) => {
      const p = Buffer.from(JSON.stringify(obj));
      const head = p.length < 126 ? Buffer.from([0x81, p.length])
        : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, p]));
    };
    send({ type: 'account', account: ACCOUNT, positions: [], pendings: [] });
    // One labelled mock warning so the warnings centre renders populated, not just empty.
    setTimeout(() => send({ type: 'notification', account_id: ACCOUNT.id, kind: 'system', tone: 'info',
      title: 'Mock engine', text: 'Screenshot-gate mock data — layout evidence only, not a trading figure.' }), 600);
    const tick = () => { for (const [sym, base] of Object.entries(SYMBOLS)) {
      const bid = base + Math.sin(Date.now() / 7000 + sym.length) * base * 0.0004;
      send({ type: 'tick', account_id: ACCOUNT.id, symbol: sym, bid, ask: bid + (SPREAD[sym] ?? 0.01), time_ms: Date.now() });
    } };
    tick(); const iv = setInterval(tick, 900);
    socket.on('data', (buf) => { if ((buf[0] & 0x0f) === 0x8) socket.end(); });
    socket.on('close', () => { clearInterval(iv); sockets.delete(socket); });
    socket.on('error', () => clearInterval(iv));
  });
  return new Promise((res) => server.listen(ENGINE_PORT, '127.0.0.1', () => res(server)));
}

// ---------------------------------------------------------------- CDP client
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    ws.onmessage = (m) => { const d = JSON.parse(m.data);
      if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id);
        d.error ? rej(new Error(d.error.message)) : res(d.result); }
      else this.events.push(d); }; }
  call(method, params = {}) { const id = ++this.id;
    return new Promise((res, rej) => { this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params })); }); }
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

// PNG decode (8-bit, colour types 2/6) for the blank-surface check: a rendered chart
// has many colours; a blank/failed paint is near-uniform. No image dependency needed.
function pngStats(buf) {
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

// In-page defect probe: overflow, off-screen dialogs, low-contrast text, top-bar overlap.
const PROBE = `(() => {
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
  const lowContrast = [];
  for (const el of document.querySelectorAll('button, a, td, th, label, .chip, .muted, p, span, b')) {
    const text = (el.childNodes.length && [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()))
      ? el.textContent.trim().slice(0, 40) : '';
    if (!text || !vis(el)) continue;
    const fgS = getComputedStyle(el).color, fg = parse(fgS), bg = bgOf(el);
    const fgC = fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3]));
    const ratio = (Math.max(lum(fgC), lum(bg)) + 0.05) / (Math.min(lum(fgC), lum(bg)) + 0.05);
    if (ratio < 3) lowContrast.push({ text, ratio: +ratio.toFixed(2), fg: fgS, bg: 'rgb(' + bg.map(Math.round).join(',') + ')' });
    if (lowContrast.length >= 12) break;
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
  const canvases = [...document.querySelectorAll('canvas')].map(el => { const r = vis(el);
    return r && { w: Math.round(r.width), h: Math.round(r.height) }; }).filter(Boolean);
  return { clipped, innerWidth, scrollWidth: document.documentElement.scrollWidth,
    overflowX: document.documentElement.scrollWidth > innerWidth + 1,
    bodyText: document.body.innerText.slice(0, 4000), canvases, dialogs, overlaps, lowContrast,
    title: document.title };
})()`;

async function main() {
  const chrome = findChrome();
  if (!chrome) { console.error('FAIL: no Chrome/Chromium found — set CHROME_PATH. Gate not skipped (§2.4).'); process.exit(2); }
  mkdirSync(OUT, { recursive: true });
  // pine-worker.js is generated (gitignored); the chart needs it in a fresh worktree.
  if (!existsSync(join(ROOT, 'desktop/public/pine-worker.js')))
    execFileSync(process.execPath, [join(ROOT, 'desktop/scripts/extract-pine-worker.mjs')], { cwd: join(ROOT, 'desktop'), stdio: 'inherit' });

  const engine = await startMockEngine();
  const vite = spawn(process.execPath,
    [join(ROOT, 'desktop/node_modules/vite/bin/vite.js'), '--port', String(VITE_PORT), '--strictPort', '--host', '127.0.0.1'],
    { cwd: join(ROOT, 'desktop'), stdio: ['ignore', 'pipe', 'pipe'] });
  let viteLog = ''; vite.stdout.on('data', (d) => (viteLog += d)); vite.stderr.on('data', (d) => (viteLog += d));
  const profile = join(tmpdir(), `tt-shot-profile-${process.pid}`);
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--hide-scrollbars',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => { try { browser.kill(); } catch {} try { vite.kill(); } catch {} engine.close(); };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  try {
    // wait for vite + chrome devtools endpoint
    let appUp = false;
    for (let i = 0; i < 80 && !appUp; i++) { await sleep(500);
      appUp = await fetch(`http://127.0.0.1:${VITE_PORT}/`).then((r) => r.ok).catch(() => false); }
    if (!appUp) throw new Error('vite did not start:\n' + viteLog.slice(-2000));
    const wsUrl = await new Promise((res, rej) => { let buf = '';
      browser.stderr.on('data', (d) => { buf += d;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
      browser.on('exit', (code) => rej(new Error(`chrome exited (${code}) before DevTools was ready — set CHROME_PATH to a working Chrome. Tail: ${buf.slice(-400)}`)));
      setTimeout(() => rej(new Error('chrome devtools endpoint timeout')), 30000); });
    const port = new URL(wsUrl).port;
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new Cdp(ws);
    const pageErrors = [], consoleErrors = [];
    await cdp.call('Page.enable'); await cdp.call('Runtime.enable'); await cdp.call('Log.enable').catch(() => {});
    const drain = () => { for (const e of cdp.events.splice(0)) {
      if (e.method === 'Runtime.exceptionThrown')
        pageErrors.push(e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
      if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
        consoleErrors.push(e.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300));
    } };
    const seed = (theme) => cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: `
      try { localStorage.clear();
        localStorage.setItem('tt.onboarding.v1', JSON.stringify({ version: 99, dismissedAt: Date.now() }));
        localStorage.setItem('tt.startupSeen', '9999999999999');
        localStorage.setItem('tt.theme', '${theme}'); localStorage.setItem('tt.account', 'mock-paper');
        localStorage.setItem('tt.symbol', 'XAUUSD'); localStorage.setItem('tt.tf', '15');
      } catch (e) {}` });
    const goto = async (theme = 'dark') => {
      await seed(theme);
      await cdp.call('Page.navigate', { url: `http://127.0.0.1:${VITE_PORT}/?port=${ENGINE_PORT}&token=dev&workspace=chart` });
      await cdp.waitFor(`document.querySelector('.topbar')`, 60000, 'topbar');
      await cdp.waitFor(`document.querySelector('canvas')`, 60000, 'chart canvas');
      await cdp.waitFor(`document.body.innerText.includes('Paper (mock)')`, 20000, 'mock account on screen');
      await sleep(3500); drain();
      if (pageErrors.length) console.error('page errors so far:', pageErrors);
    };
    const stepErrors = [];
    const click = async (expr, label, waitExpr = null) => {
      const pt = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return null;
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!pt) { stepErrors.push(`click target not found: ${label}`); console.error('STEP FAIL', label); return; }
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp.call('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      if (waitExpr) { try { await cdp.waitFor(waitExpr, 20000, label); }
        catch { stepErrors.push(`after clicking ${label}: ${waitExpr} never appeared`); } }
      await sleep(1400); drain();
    };
    const shots = [];
    const shoot = async (name, w, h, expect) => {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
      await sleep(900);
      const probe = await cdp.evalJs(PROBE); drain();
      const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(data, 'base64'), file = `${name}-${w}x${h}.png`;
      writeFileSync(join(OUT, file), buf);
      const stats = pngStats(buf);
      const hard = [], warn = [];
      if (probe.overflowX) hard.push(`horizontal overflow: scrollWidth ${probe.scrollWidth} > viewport ${probe.innerWidth}`);
      for (const d of probe.dialogs) if (d.offscreen) hard.push(`dialog off-screen: ${d.label} ${JSON.stringify(d.rect)}`);
      if (/Cannot reach the engine/.test(probe.bodyText)) hard.push('engine-unreachable copy on screen (mock engine not reached)');
      if (expect?.canvas && !probe.canvases.some((c) => c.w > 200 && c.h > 150)) hard.push('no chart-sized canvas rendered (blank chart?)');
      if (stats.sampledColors < 24) hard.push(`near-uniform screenshot (${stats.sampledColors} sampled colours) — blank surface?`);
      for (const s of expect?.text || []) if (!probe.bodyText.includes(s)) hard.push(`expected text not on screen: "${s}"`);
      for (const s of expect?.selector || [])
        if (!(await cdp.evalJs(`!!document.querySelector(${JSON.stringify(s)})`))) hard.push(`expected element missing: ${s}`);
      for (const c of probe.lowContrast) warn.push(`contrast ${c.ratio}:1 on "${c.text}" (${c.fg} on ${c.bg})`);
      for (const o of probe.overlaps) warn.push(`top-bar overlap: "${o[0]}" x "${o[1]}"`);
      for (const c of probe.clipped || []) warn.push(`control clipped at right edge: "${c.label}" ends ${c.right}px > viewport ${c.innerWidth}px`);
      shots.push({ file, bytes: buf.length, ...stats, canvases: probe.canvases, hard, warn });
      console.log(`${hard.length ? 'FAIL' : warn.length ? 'WARN' : 'OK  '} ${file} ${(buf.length / 1024).toFixed(0)}KB colours=${stats.sampledColors}`
        + (hard.length ? '\n     ' + hard.join('\n     ') : '') + (warn.length ? `\n     ${warn.length} warning(s)` : ''));
    };

    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await goto('dark');
    await shoot('workspace-dark', 1920, 1080, { canvas: true, text: ['Paper (mock)'], selector: ['.ticket'] });
    await shoot('workspace-dark', 1366, 768, { canvas: true, selector: ['.ticket'] });
    await click(`[...document.querySelectorAll('.dv-tab')].find(e => e.textContent.trim().startsWith('Watchlist'))`, 'Watchlist tab', `document.querySelector('.wl')`);
    await shoot('watchlist-dark', 1366, 768, { text: ['XAUUSD'] });
    await click(`document.querySelector('.ai-rail button')`, 'AI rail', `document.querySelector('.ai-left') && !document.querySelector('.ai-left').innerText.includes('Loading AI')`);
    await shoot('ai-panel-dark', 1366, 768, { selector: ['.ai-left'] });
    await click(`document.querySelector('.ai-rail button')`, 'AI rail close');
    await click(`document.querySelector('.warn-badge-btn')`, 'Warnings centre');
    await shoot('warnings-dark', 1366, 768, { selector: ['.warn-panel'], text: ['Warnings'] });
    await cdp.evalJs(`document.querySelector('.warn-badge-btn')?.click()`); await sleep(500);
    await click(`document.querySelector('button[aria-label="Settings"]')`, 'Settings', `document.querySelector('.settings-card')`);
    await shoot('settings-dark', 1366, 768, { selector: ['.settings-card'], text: ['Settings'] });
    await goto('light');
    await shoot('workspace-light', 1366, 768, { canvas: true, selector: ['.ticket'] });
    await goto('dark');
    await shoot('mobile-chart-dark', 390, 844, { canvas: true });
    drain();

    const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim(); }
      catch { return 'unknown'; } })();
    const hardTotal = shots.reduce((a, s) => a + s.hard.length, 0) + pageErrors.length + stepErrors.length;
    const warnTotal = shots.reduce((a, s) => a + s.warn.length, 0);
    const report = { generatedAt: new Date().toISOString(), commit, chrome, dataSource: 'MOCK engine (in-process, deterministic) — layout evidence only',
      viewports: [...new Set(shots.map((s) => `${s.width}x${s.height}`))], shots, pageErrors,
      consoleErrors: [...new Set(consoleErrors)].slice(0, 20),
      stepErrors, mockRoutesHit: Object.fromEntries([...mockHits].sort()), hardTotal, warnTotal,
      verdict: hardTotal ? 'FAIL' : warnTotal ? 'PASS WITH FINDINGS (warnings need reviewer eyes)' : 'PASS (pending non-builder review, §2.3)' };
    writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    writeFileSync(join(OUT, 'REPORT.md'), [
      `# Screenshot gate pack — ${stamp}`, '',
      `- Commit: \`${commit}\` · Chrome: \`${chrome}\` · Data: **mock engine** (deterministic, in-process; proves layout, never a trading figure)`,
      `- Verdict (script): **${report.verdict}** — hard defects ${hardTotal}, warnings ${warnTotal}, page errors ${pageErrors.length}`,
      `- E2 requires a non-builder reviewer to open every PNG full-size (REVIEW-SYSTEM §2.3); this script alone is not the verdict.`, '',
      '| Screen | Size | KB | Colours | Hard | Warn |', '|---|---|---|---|---|---|',
      ...shots.map((s) => `| ${s.file} | ${s.width}x${s.height} | ${(s.bytes / 1024).toFixed(0)} | ${s.sampledColors} | ${s.hard.length} | ${s.warn.length} |`),
      '', '## Findings', '',
      ...(() => { const lines = [...stepErrors.map((f) => `- FAIL · step · ${f}`),
          ...shots.flatMap((s) => [...s.hard.map((f) => `- FAIL · ${s.file} · ${f}`), ...s.warn.map((f) => `- WARN · ${s.file} · ${f}`)])];
        return lines.length ? lines : ['- none']; })(),
      '', '## Page errors', '', ...(pageErrors.length ? pageErrors.map((e) => `- ${e}`) : ['- none']),
      '', '## Console errors (deduped, first 20)', '', ...(report.consoleErrors.length ? report.consoleErrors.map((e) => `- ${e}`) : ['- none']),
      '', `Mock routes hit: ${Object.keys(report.mockRoutesHit).join(', ')}`, '',
    ].join('\n'));
    console.log(`\n${report.verdict} — ${shots.length} screens, hard=${hardTotal} warn=${warnTotal} pageErrors=${pageErrors.length}`);
    console.log(`Evidence: ${OUT}`);
    if (hardTotal || (STRICT && warnTotal)) process.exitCode = 1;
  } finally { cleanup(); }
}
main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
