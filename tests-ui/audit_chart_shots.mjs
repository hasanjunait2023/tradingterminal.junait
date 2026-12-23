// Chart-area audit screenshots (Boss order 2026-12-23): chart, pair tabs/layout,
// watchlist, drawing tools + favourites, indicators incl. the 8 Pravex specs, and
// order flow (heatmap / footprint / TPO / DOM / smart tape). Extends the
// screenshot_gate.mjs pattern: headless Chrome over CDP against a deterministic
// in-process MOCK engine (paper only, no secrets, no order can be placed — every
// number is mock and proves layout only). Zero new dependencies.
//
//   node tests-ui/audit_chart_shots.mjs [--out DIR]
//   CHROME_PATH=/path/to/chrome TT_AUDIT_PORT=5217 node tests-ui/audit_chart_shots.mjs
//
// Writes PNGs + report.json + SHOTS.md into --out
// (default docs/evidence/audit-20261223/chart/). Exit 1 on a hard defect:
// page error, blank/near-uniform surface, horizontal page overflow, watchlist
// columns clipped inside their rail, or an expected surface missing.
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
const OUT = resolve(ROOT, argVal('--out', 'docs/evidence/audit-20261223/chart'));
const VITE_PORT = Number(process.env.TT_AUDIT_PORT || 5217);
const ENGINE_PORT = Number(process.env.TT_AUDIT_ENGINE_PORT || 18771);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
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
const ACCOUNT = {
  id: 'mock-paper', name: 'Paper (mock)', color: '#3b82f6', kind: 'demo', platform: 'sim',
  broker: 'Mock engine — chart audit', status: 'connected', clock_ok: true,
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

// Deterministic order-flow snapshot (GC-proxy shaped, centred on the mock gold
// price): footprint bars, heatmap columns, book ladder, session profile.
const OF_CENTER = 2650, OF_STEP = 0.5;
function ofBook(rnd) {
  const bids = [], asks = [];
  for (let i = 0; i < 60; i++) {
    bids.push(OF_CENTER - OF_STEP * (i + 1), Math.round(20 + rnd() * 380 + (i % 9 === 0 ? 900 : 0)));
    asks.push(OF_CENTER + OF_STEP * i, Math.round(20 + rnd() * 380 + (i % 11 === 0 ? 800 : 0)));
  }
  return { bids, asks };
}
function ofCol(t, rnd) {
  const base = OF_CENTER - 40 * OF_STEP, sizes = [];
  for (let i = 0; i < 80; i++) {
    const dist = Math.abs(i - 40);
    sizes.push(Math.round(Math.max(0, (40 - dist) * rnd() * rnd() * 22 + (i % 13 === 0 ? 420 : 0))));
  }
  return [t, base, OF_STEP, sizes, [OF_CENTER, 42000, 39000]];
}
function ofSnapshot() {
  const rnd = seeded(4242);
  const now = Math.floor(Date.now() / 60000) * 60000;
  const fpBars = []; let price = OF_CENTER - 6, cvd = 0; const cvdPts = [], profile = new Map();
  for (let i = 39; i >= 0; i--) {
    const t = now - i * 60000, open = price;
    const close = open + (OF_CENTER - open) * 0.08 + Math.sin((40 - i) / 6) * 0.9 + (rnd() - 0.48) * 1.6;
    const high = Math.max(open, close) + rnd() * 1.5, low = Math.min(open, close) - rnd() * 1.5;
    const rows = []; let volume = 0, delta = 0, poc = null, pocVol = -1;
    for (let p = Math.floor(low / OF_STEP) * OF_STEP; p <= high; p += OF_STEP) {
      const bid = Math.round(rnd() * 160), ask = Math.round(rnd() * 190);
      rows.push(+p.toFixed(2), bid, ask); volume += bid + ask; delta += ask - bid;
      if (bid + ask > pocVol) { pocVol = bid + ask; poc = +p.toFixed(2); }
      const cur = profile.get(+p.toFixed(2)) || [0, 0]; cur[0] += bid; cur[1] += ask;
      profile.set(+p.toFixed(2), cur);
    }
    cvd += delta; cvdPts.push([t, cvd]);
    fpBars.push({ t, o: open, h: high, l: low, c: close, volume, delta, trades: 300 + Math.round(rnd() * 500),
      max_delta: Math.max(0, delta), min_delta: Math.min(0, delta), poc, rows });
    price = close;
  }
  const heat = [];
  for (let i = 359; i >= 0; i--) heat.push(ofCol(Date.now() - i * 500, rnd));
  return { key: 'mock-of', status: 'live', detail: 'Mock engine — chart audit layout evidence only',
    heat_every_ms: 500, big_trade: 25,
    footprint: { step: OF_STEP, bar_ms: 60000, cvd, bars: fpBars, cvd_points: cvdPts,
      profile: [...profile.entries()].flatMap(([p, v]) => [p, v[0], v[1]]) },
    heatmap: heat, book: ofBook(rnd),
    liquidations: [[Date.now() - 60000, OF_CENTER + 4, 12, 'SELL'], [Date.now() - 30000, OF_CENTER - 5, 9, 'BUY']] };
}
function mvSnapshot(symbol) {
  const rnd = seeded(99);
  const venues = [
    { id: 'binance-futures', label: 'Binance perp', kind: 'perp', status: 'live', detail: 'mock', last: OF_CENTER, cvd: 120, volume: 9000 },
    { id: 'binance-spot', label: 'Binance spot', kind: 'spot', status: 'live', detail: 'mock', last: OF_CENTER, cvd: 40, volume: 3000 },
    { id: 'bybit-linear', label: 'Bybit perp', kind: 'perp', status: 'live', detail: 'mock', last: OF_CENTER, cvd: -30, volume: 5000 },
    { id: 'okx-swap', label: 'OKX perp', kind: 'perp', status: 'live', detail: 'mock', last: OF_CENTER, cvd: 15, volume: 4000 }];
  const cols = [], cvd = [];
  for (let i = 239; i >= 0; i--) {
    const t = Date.now() - i * 500, sizes = {};
    for (const v of venues) { sizes[v.id] = [];
      for (let r = 0; r < 160; r++) sizes[v.id].push(Math.round(Math.max(0, (80 - Math.abs(r - 80)) * rnd() * 6))); }
    cols.push([t, OF_CENTER - 80 * OF_STEP, OF_STEP, sizes]);
    cvd.push([t, Object.fromEntries(venues.map((v) => [v.id, Math.round((240 - i) * (rnd() - 0.42))]))]);
  }
  return { key: 'mock-mv', symbol, step: OF_STEP, rows: 160, every_ms: 500, venues, cols, cvd };
}
const mockHits = new Map();
let mockRec = null;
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
  if (path === '/orders/preview') return { allowed: false, reasons: ['Mock engine: preview only, no order can be placed in the chart audit'],
    volume: 0.01, risk_amount: 10, risk_pct: 0.1, margin_required: 26.5, warnings: [] };
  if (path === '/orderflow/sources') return [
    { id: 'rithmic', label: 'Rithmic (mock)' }, { id: 'binance-futures', label: 'Binance Futures (mock)' },
    { id: 'sim', label: 'Simulator (mock)' }];
  if (path === '/orderflow/open') return ofSnapshot();
  if (path === '/orderflow/venues/open') return mvSnapshot(body?.symbol || 'GC');
  if (path === '/orderflow/recordings') return { sessions: [
      { id: 'mock-session', source: 'rithmic', symbol: 'GC', kind: 'record', status: 'done',
        start_ms: Date.now() - 3600_000, end_ms: Date.now() - 1800_000, trades: 12345, book_records: 3600, bytes: 5242880 }],
    active: mockRec ? [mockRec] : [], backfills: [],
    settings: { session_cap: 536870912, total_cap: 2147483648, retention_days: 30 } };
  if (path === '/orderflow/recordings/start') { mockRec = { id: 'mock-rec', source: body?.source || 'rithmic',
    symbol: body?.symbol || 'GC', status: 'recording', detail: '', trades: 0, bytes: 0, start_ms: Date.now() };
    return mockRec; }
  if (path === '/orderflow/recordings/stop') { mockRec = null; return { ok: true }; }
  if (path === '/orderflow/recordings/delete') return { ok: true };
  if (path === '/orderflow/backfill') return { id: 'mock-bf', status: 'running', detail: '', progress: 0.25,
    trades: 1000, session_id: '', symbol: body?.symbol || 'GC' };
  if (path === '/orderflow/backfill/cancel') return { ok: true };
  if (path === '/orderflow/replay' || path === '/orderflow/replay/control') return {
    session_id: 'mock-session', symbol: 'GC', start_ms: Date.now() - 3600_000, end_ms: Date.now() - 1800_000,
    now_ms: Date.now() - 2700_000, speed: body?.action === 'speed' ? body.value : 1,
    paused: body?.action !== 'play', ended: false, wall_ms: Date.now() };
  if (path === '/orderflow/analytics') return { key: 'mock-of', walls: [], stacked: [], naked_pocs: [], unfinished: [], absorption: [] };
  if (path === '/orderflow/venues') return { venues: [
    { id: 'binance-futures', label: 'Binance perp', kind: 'perp' },
    { id: 'binance-spot', label: 'Binance spot', kind: 'spot' },
    { id: 'bybit-linear', label: 'Bybit perp', kind: 'perp' },
    { id: 'okx-swap', label: 'OKX perp', kind: 'perp' }] };
  if (path === '/orderflow/venues/keepalive') return { ok: true };
  if (path === '/reliability/startup_report') return { ok: true, time_ms: 1, issues: [] };
  if (path === '/copier') return { status: { enabled: false, active_links: 0, last_error: null },
    config: { enabled: false, master: '', followers: [], max_delay_s: 30 }, warnings: [] };
  if (path === '/copier/links') return { links: [] };
  if (path === '/copier/log') return { log: [] };
  if (path === '/screener') return (body?.symbols || []).map((s, i) => {
    const last = SYMBOLS[s] ?? 100, prev = last * (1 - (i % 3 - 1) * 0.0016);
    return { symbol: s, prev_close: prev, change_pct: (last / prev - 1) * 100, atr_pct: 0.4, rating: (i % 3 - 1) * 0.3, trend: 'up' };
  });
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
  if (path === '/crypto/derivs') return [];
  if (path === '/calendar' || path === '/news') return [];
  if (path.startsWith('/strength/')) return { pairs: { EURUSD: 0.42, GBPUSD: -0.18, USDJPY: 0.25, XAUUSD: 0.61 },
    currencies: { USD: 0.31, EUR: -0.22, GBP: 0.08, JPY: -0.35, AUD: 0.12 } };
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
  return {};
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
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    const send = (obj) => {
      const p = Buffer.from(JSON.stringify(obj));
      const head = p.length < 126 ? Buffer.from([0x81, p.length])
        : p.length < 65536 ? Buffer.from([0x81, 126, p.length >> 8, p.length & 255])
        : (() => { const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); return h; })();
      if (!socket.destroyed) socket.write(Buffer.concat([head, p]));
    };
    send({ type: 'account', account: ACCOUNT, positions: [], pendings: [] });
    const rnd = seeded(777);
    const tick = () => {
      for (const [sym, base] of Object.entries(SYMBOLS)) {
        const bid = base + Math.sin(Date.now() / 7000 + sym.length) * base * 0.0004;
        send({ type: 'tick', account_id: ACCOUNT.id, symbol: sym, bid, ask: bid + (SPREAD[sym] ?? 0.01), time_ms: Date.now() });
      }
      // order-flow push: trades feed footprint dots + smart tape, col feeds heatmap
      const trades = [];
      for (let i = 0; i < 14; i++)
        trades.push([Date.now() - i * 60, OF_CENTER + (rnd() - 0.5) * 7, Math.round(1 + rnd() * (i === 0 ? 90 : 22)), rnd() > 0.45 ? 1 : 0]);
      send({ type: 'of', key: 'mock-of', status: 'live', trades, col: ofCol(Date.now(), rnd), book: ofBook(rnd), cvd: 1234 });
    };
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
    const r = await Promise.race([
      this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
      sleep(240000).then(() => { throw new Error('page eval timeout (240s) — renderer hung or starved'); })]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page eval failed');
    return r.result.value;
  }
  async waitFor(expression, timeoutMs = 30000, label = expression) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await this.evalJs(`!!(${expression})`)) return; await sleep(250); }
    throw new Error(`timeout waiting for ${label}`);
  }
}

function pngStats(buf) {
  let off = 8, w = 0, h = 0, type = 0; const idat = [];
  while (off < buf.length) { const len = buf.readUInt32BE(off), kind = buf.toString('ascii', off + 4, off + 8);
    if (kind === 'IHDR') { w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12); type = buf[off + 17]; }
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
  return { width: w, height: h, sampledColors: colors.size };
}

// In-page probe for the chart-area surfaces.
const PROBE = `(() => {
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
      right: Math.round(r.right), bottom: Math.round(r.bottom) }; };
  const wl = document.querySelector('.wl'), wlScroll = document.querySelector('.wl-scroll');
  const wlHeadBtns = [...document.querySelectorAll('.wl-head button')].map((b) => ({ title: b.title, ...rect(b) }));
  const lockedRow = document.querySelector('.wl tr.wl-row.wl-locked, .wl tr.wl-row.locked');
  const ctx = document.querySelector('.wl-ctx');
  const topbar = document.querySelector('.topbar');
  const ofBar = document.querySelector('.of-panel .panel-bar');
  return {
    innerWidth, innerHeight,
    overflowX: document.documentElement.scrollWidth > innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    bodyText: document.body.innerText.slice(0, 6000),
    topbarH: topbar ? Math.round(topbar.getBoundingClientRect().height) : null,
    canvases: [...document.querySelectorAll('canvas')].map(rect).filter((r) => r && r.w > 0 && r.h > 0),
    chartTabs: [...document.querySelectorAll('.tt-tab')].map((t) => t.textContent.trim()),
    favTools: [...document.querySelectorAll('.fav-tool button:first-child')].map((b) => b.textContent.trim()),
    favBar: rect(document.querySelector('.fav-tools')),
    layoutMenu: !!document.querySelector('.tt-layout-menu'),
    wl: wl ? { ...rect(wl),
      scrollClientW: wlScroll?.clientWidth ?? null, scrollW: wlScroll?.scrollWidth ?? null,
      headBtns: wlHeadBtns,
      lockedRowBg: lockedRow ? getComputedStyle(lockedRow).backgroundColor : null,
      lockedRowDisplay: lockedRow ? getComputedStyle(lockedRow).display : null,
      firstRowText: document.querySelector('.wl tr.wl-row')?.innerText.replace(/\\s+/g, ' ') ?? null } : null,
    wlCtx: ctx ? rect(ctx) : null,
    ofBarH: ofBar ? Math.round(ofBar.getBoundingClientRect().height) : null,
    ofText: document.querySelector('.of-panel')?.innerText.slice(0, 800) ?? null,
  };
})()`;

async function main() {
  const chrome = findChrome();
  if (!chrome) { console.error('FAIL: no Chrome/Chromium found — set CHROME_PATH. Audit not skipped.'); process.exit(2); }
  mkdirSync(OUT, { recursive: true });
  if (!existsSync(join(ROOT, 'desktop/public/pine-worker.js')))
    execFileSync(process.execPath, [join(ROOT, 'desktop/scripts/extract-pine-worker.mjs')], { cwd: join(ROOT, 'desktop'), stdio: 'inherit' });

  const engine = await startMockEngine();
  const vite = spawn(process.execPath,
    [join(ROOT, 'desktop/node_modules/vite/bin/vite.js'), '--port', String(VITE_PORT), '--strictPort', '--host', '127.0.0.1'],
    { cwd: join(ROOT, 'desktop'), stdio: ['ignore', 'pipe', 'pipe'] });
  let viteLog = ''; vite.stdout.on('data', (d) => (viteLog += d)); vite.stderr.on('data', (d) => (viteLog += d));
  const profile = join(tmpdir(), `tt-audit-chart-profile-${process.pid}`);
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--hide-scrollbars',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => { try { browser.kill(); } catch {} try { vite.kill(); } catch {} engine.close(); };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  try {
    let appUp = false;
    for (let i = 0; i < 80 && !appUp; i++) { await sleep(500);
      appUp = await fetch(`http://127.0.0.1:${VITE_PORT}/`).then((r) => r.ok).catch(() => false); }
    if (!appUp) throw new Error('vite did not start:\n' + viteLog.slice(-2000));
    const wsUrl = await new Promise((res, rej) => { let buf = '';
      browser.stderr.on('data', (d) => { buf += d;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
      browser.on('exit', (code) => rej(new Error(`chrome exited (${code}). Tail: ${buf.slice(-400)}`)));
      setTimeout(() => rej(new Error('chrome devtools endpoint timeout')), 90000); });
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
        localStorage.setItem('tt.chartTabs.v1', JSON.stringify({ activeId: 't1', tabs: [
          { id: 't1', symbol: 'XAUUSD', timeframe: '15', layoutId: '1' },
          { id: 't2', symbol: 'EURUSD', timeframe: '60', layoutId: '1' },
          { id: 't3', symbol: 'BTCUSD', timeframe: '240', layoutId: '1' } ] }));
        localStorage.setItem('tt.drawingFavourites.v1',
          JSON.stringify(['trendline', 'fibretracement', 'hline', 'box', 'text']));
      } catch (e) {}` });
    const goto = async (workspace = 'chart', theme = 'dark') => {
      await seed(theme);
      await cdp.call('Page.navigate', { url: `http://127.0.0.1:${VITE_PORT}/?port=${ENGINE_PORT}&token=audit&workspace=${workspace}` });
      await cdp.waitFor(`document.querySelector('.topbar')`, 180000, 'topbar');
      await cdp.waitFor(`document.querySelector('canvas')`, 120000, 'chart canvas');
      await cdp.waitFor(`document.body.innerText.includes('Paper (mock)')`, 60000, 'mock account on screen');
      // under parallel-audit CPU load the first paint can lag seconds behind the
      // canvas mount; wait for the Vela legend (bars loaded) before shooting
      try { await cdp.waitFor(`document.body.innerText.includes('MT5')`, 45000, 'chart legend'); }
      catch { stepErrors.push('chart legend (MT5) never appeared — bars may not have painted'); }
      await sleep(2500); drain();
    };
    const stepErrors = [], notes = {}, checks = [];
    // Exhaustive interaction checks (Boss clarification 2026-12-23): every button,
    // menu item and handler in the chart area is exercised headless where possible;
    // each check records pass/fail with what was observed. DOM clicks are used for
    // breadth, real CDP clicks for the screenshot surfaces above.
    const check = async (name, expr) => {
      try { const r = await cdp.evalJs(`(async () => { ${expr} })()`);
        const ok = r === true || (r && r.ok === true);
        checks.push({ name, ok, detail: typeof r === 'object' && r ? String(r.detail ?? '') : String(r) });
        console.log(`${ok ? 'PASS' : 'FAIL'} check · ${name}${ok ? '' : ' · ' + JSON.stringify(r)}`);
      } catch (e) { checks.push({ name, ok: false, detail: e.message });
        console.log(`FAIL check · ${name} · ${e.message}`); }
      drain();
    };
    const wait = (ms) => sleep(ms);
    const click = async (expr, label, waitExpr = null) => {
      const pt = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return null;
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!pt) { stepErrors.push(`click target not found: ${label}`); console.error('STEP FAIL', label); return false; }
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp.call('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      if (waitExpr) { try { await cdp.waitFor(waitExpr, 20000, label); }
        catch { stepErrors.push(`after clicking ${label}: ${waitExpr} never appeared`); } }
      await sleep(1400); drain(); return true;
    };
    const shots = [];
    const shoot = async (name, w, h, expect = {}) => {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(900);
      const probe = await cdp.evalJs(PROBE); drain();
      const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(data, 'base64'), file = `${name}-${w}x${h}.png`;
      writeFileSync(join(OUT, file), buf);
      const stats = pngStats(buf);
      const hard = [], warn = [];
      if (probe.overflowX) hard.push(`horizontal overflow: scrollWidth ${probe.scrollWidth} > viewport ${probe.innerWidth}`);
      if (/Cannot reach the engine/.test(probe.bodyText)) hard.push('engine-unreachable copy on screen (mock engine not reached)');
      if (expect.canvas && !probe.canvases.some((c) => c.w > 200 && c.h > 150)) hard.push('no chart-sized canvas rendered (blank chart?)');
      if (stats.sampledColors < 24) hard.push(`near-uniform screenshot (${stats.sampledColors} sampled colours) — blank surface?`);
      for (const s of expect.text || []) if (!probe.bodyText.includes(s)) hard.push(`expected text not on screen: "${s}"`);
      for (const s of expect.selector || [])
        if (!(await cdp.evalJs(`!!document.querySelector(${JSON.stringify(s)})`))) hard.push(`expected element missing: ${s}`);
      if (expect.wlFit && probe.wl && probe.wl.scrollW > probe.wl.scrollClientW + 1)
        hard.push(`watchlist columns clipped: table scrollWidth ${probe.wl.scrollW} > rail clientWidth ${probe.wl.scrollClientW}`);
      if (probe.wl) for (const b of probe.wl.headBtns)
        if (b.right > probe.wl.right + 1) warn.push(`watchlist head button "${b.title}" clipped (ends ${b.right}, panel ends ${probe.wl.right})`);
      if (probe.wlCtx && (probe.wlCtx.right > probe.innerWidth + 1 || probe.wlCtx.bottom > probe.innerHeight + 1))
        hard.push(`watchlist context menu off-screen: ${JSON.stringify(probe.wlCtx)} in ${probe.innerWidth}x${probe.innerHeight}`);
      if (probe.topbarH && probe.topbarH > 48) warn.push(`top bar wrapped: height ${probe.topbarH}px (design --bar-top 40)`);
      if (probe.ofBarH && probe.ofBarH > 84) warn.push(`order-flow toolbar wrapped tall: ${probe.ofBarH}px`);
      const { bodyText, ...probeLite } = probe;
      shots.push({ file, bytes: buf.length, ...stats, probe: probeLite, hard, warn });
      console.log(`${hard.length ? 'FAIL' : warn.length ? 'WARN' : 'OK  '} ${file} ${(buf.length / 1024).toFixed(0)}KB colours=${stats.sampledColors}`
        + (hard.length ? '\n     ' + hard.join('\n     ') : '') + (warn.length ? `\n     ${warn.join('\n     ')}` : ''));
    };

    // 1) chart + pair tabs + favourites bar
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
    await goto('chart');
    await shoot('chart-tabs-favourites-dark', 1600, 950,
      { canvas: true, text: ['XAUUSD', 'EURUSD', 'BTCUSD'], selector: ['.tt-tabsbar', '.fav-tools'] });
    // 2) layout + link-charts menu, then 4-grid
    await click(`document.querySelector('.tt-layout-btn')`, 'Layout button', `document.querySelector('.tt-layout-menu')`);
    await shoot('chart-layout-menu-dark', 1600, 950, { selector: ['.tt-layout-menu'], text: ['LINK CHARTS'] });
    await click(`document.querySelector('.tt-layout-preset[title="4 grid"]')`, '4 grid preset');
    await sleep(2500);
    await shoot('chart-grid4-dark', 1600, 950, { canvas: true });
    // 3) drawings placed + drawing rail flyout (first Vela rail group button)
    await goto('chart');
    notes.drawings = await cdp.evalJs(`(async () => {
      const chart = window.__ttWorkspace?.chart; if (!chart) return 'no workspace hook';
      const r = await fetch('http://127.0.0.1:${ENGINE_PORT}/bars?symbol=XAUUSD&timeframe=15&limit=300');
      const bs = await r.json(); const n = bs.length;
      const at = (k, f) => ({ time: bs[Math.max(0, n - 1 - k)].time, price: bs[Math.max(0, n - 1 - k)][f] });
      const out = {};
      for (const [type, anchors] of Object.entries({
        trendline: [at(90, 'low'), at(30, 'high')], hline: [at(50, 'close')],
        fibretracement: [at(120, 'low'), at(60, 'high')], box: [at(45, 'high'), at(15, 'low')] })) {
        try { out[type] = chart.drawings.add(type, { anchors }) ? 'ok' : 'null'; }
        catch (e) { out[type] = 'ERR ' + e.message; }
      }
      return out;
    })()`);
    await sleep(1200);
    await shoot('chart-drawings-dark', 1600, 950, { canvas: true, selector: ['.fav-tools'] });
    notes.velaRailButtons = await cdp.evalJs(`[...document.querySelectorAll('.chart-wrap button')]
      .map((b) => (b.title || b.getAttribute('aria-label') || b.textContent.trim()).slice(0, 40)).filter(Boolean).slice(0, 40)`);
    // hover the first drawing-rail group (left edge buttons inside the chart host)
    const railPt = await cdp.evalJs(`(() => { const host = document.querySelector('.chart-host');
      const hr = host.getBoundingClientRect();
      const btns = [...host.querySelectorAll('button')].filter((b) => {
        const r = b.getBoundingClientRect(); return r.width > 0 && r.left < hr.left + 60 && r.top > hr.top + 60; });
      if (!btns.length) return null; const r = btns[1]?.getBoundingClientRect() || btns[0].getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, count: btns.length }; })()`);
    if (railPt) {
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: railPt.x, y: railPt.y });
      await sleep(900);
      await shoot('drawing-rail-flyout-dark', 1600, 950, { canvas: true });
    } else stepErrors.push('drawing rail buttons not found in chart host');
    // 4) indicator picker (Pravex search) + Pravex overlays in two groups of four
    await click(`[...document.querySelectorAll('.chart-wrap button')].find((b) => b.textContent.trim() === 'Indicators')`,
      'Indicators button');
    await sleep(1200);
    const pickerInput = await cdp.evalJs(`(() => { const inp = [...document.querySelectorAll('input')]
      .find((i) => i.offsetParent && /search/i.test(i.placeholder || '')); if (!inp) return null;
      inp.focus(); document.execCommand('insertText', false, 'Pravex'); return inp.placeholder; })()`);
    notes.indicatorPicker = pickerInput;
    await sleep(1200);
    await shoot('indicators-picker-pravex-dark', 1600, 950, { canvas: true });
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    const pravex = ['tt.pravex-hvn-visual', 'tt.pravex-heavy-absorption', 'tt.pravex-liquidity-all-in-one',
      'tt.pravex-liquidity-zones', 'tt.pravex-sessions', 'tt.pravex-htf-candles',
      'tt.pravex-htf-c1c4-advanced', 'tt.pravex-ema-fx-mtf'];
    for (const [label, group] of [['pravex-a', pravex.slice(0, 4)], ['pravex-b', pravex.slice(4)]]) {
      await goto('chart');
      notes[label] = await cdp.evalJs(`(async () => {
        const chart = window.__ttWorkspace?.chart; if (!chart) return 'no workspace hook';
        const out = {};
        for (const type of ${JSON.stringify(group)}) {
          const t0 = performance.now();
          try { const h = chart.addNativeIndicator(type);
            await new Promise((r) => { h?.on?.('ready', r); setTimeout(r, 4000); });
            out[type] = Math.round(performance.now() - t0) + 'ms';
          } catch (e) { out[type] = 'ERR ' + e.message; }
        }
        return out;
      })()`);
      await sleep(2000); drain();
      await shoot(`indicators-${label}-dark`, 1600, 950, { canvas: true });
    }
    // 5) watchlist in the 280px rail (1600 + 1366), extra columns, context menu
    await goto('chart');
    await click(`[...document.querySelectorAll('.dv-tab')].find((e) => e.textContent.trim().startsWith('Watchlist'))`,
      'Watchlist tab', `document.querySelector('.wl')`);
    await shoot('watchlist-dark', 1600, 950, { text: ['XAUUSD'], selector: ['.wl'], wlFit: true });
    await shoot('watchlist-dark', 1366, 768, { text: ['XAUUSD'], selector: ['.wl'], wlFit: true });
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    await click(`document.querySelector('button[title="Watchlist menu"]')`, 'Watchlist menu', `document.querySelector('.wl-menu')`);
    await click(`[...document.querySelectorAll('.wl-menu .menu-item')].find((e) => e.textContent.includes('Bid/Ask'))`,
      'extra columns toggle');
    await shoot('watchlist-extra-cols-dark', 1600, 950, { selector: ['.wl'], text: ['Bid', 'Spread'] });
    // context menu from a row at the panel's right edge (must stay on screen)
    await cdp.evalJs(`(() => { const row = document.querySelector('.wl tr.wl-row');
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.right - 4, clientY: innerHeight - 30 }));
    })()`);
    await sleep(700);
    await shoot('watchlist-context-menu-dark', 1600, 950, { selector: ['.wl-ctx'] });
    // 6) market workspace: grid4 + wide watchlist
    await goto('market');
    await sleep(2000);
    await shoot('market-grid-watchlist-dark', 1600, 950, { canvas: true, selector: ['.wl'], wlFit: true });
    // 7) order flow: heatmap (+DOM+tape), footprint, TPO
    await goto('flow');
    await cdp.waitFor(`document.querySelector('.of-panel')`, 20000, 'order flow panel');
    await sleep(3000); drain();
    await shoot('orderflow-heatmap-dom-tape-dark', 1600, 950,
      { canvas: true, selector: ['.of-panel'], text: ['Heatmap', 'Smart tape'] });
    await click(`[...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === 'Footprint')`,
      'Footprint mode');
    await sleep(1500);
    await shoot('orderflow-footprint-dark', 1600, 950, { canvas: true, selector: ['.of-panel'] });
    await click(`[...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === 'TPO')`, 'TPO mode');
    await sleep(1500);
    await shoot('orderflow-tpo-dark', 1600, 950, { canvas: true, selector: ['.of-panel'] });
    await shoot('orderflow-tpo-dark', 1366, 768, { canvas: true, selector: ['.of-panel'] });
    // 7b) exhaustive interactions — order flow panel (still on flow workspace)
    await goto('flow');
    await cdp.waitFor(`document.querySelector('.of-panel')`, 20000, 'order flow panel (interactions)');
    await wait(2500);
    await check('of: mode buttons heatmap/footprint/tpo', `
      const btn = (t) => [...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === t);
      const seen = [];
      for (const m of ['Footprint', 'TPO', 'Heatmap']) { btn(m).click(); await new Promise((r) => setTimeout(r, 500));
        seen.push(m + ':' + (btn(m).classList.contains('on') ? 'on' : 'off')); }
      return { ok: seen.every((s) => s.endsWith(':on')), detail: seen.join(' ') };`);
    await check('of: footprint cluster + template selects', `
      [...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === 'Footprint').click();
      await new Promise((r) => setTimeout(r, 600));
      const cluster = [...document.querySelectorAll('.of-panel select')]
        .find((s) => [...s.options].some((o) => o.textContent.includes('Bid')));
      cluster.focus();
      window.__auditClusterBefore = cluster.value;
      return { ok: !!cluster, detail: 'cluster focused, before=' + cluster.value };`);
    // real keyboard: native select ArrowDown fires React onChange (synthetic
    // value+change does not under React 19)
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown' });
    await sleep(600);
    await check('of: footprint cluster changes via keyboard', `
      const cluster = [...document.querySelectorAll('.of-panel select')]
        .find((s) => [...s.options].some((o) => o.textContent.includes('Bid')));
      const tpl = document.querySelector('select[aria-label="Footprint template"]');
      return { ok: !!tpl && cluster.value !== window.__auditClusterBefore,
        detail: 'cluster ' + window.__auditClusterBefore + '->' + cluster.value + ', template options ' + (tpl?.options.length ?? 0) };`);
    await check('of: smooth + ruler toggles (heatmap)', `
      [...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === 'Heatmap').click();
      await new Promise((r) => setTimeout(r, 600));
      const btn = (t) => [...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === t);
      btn('Smooth').click(); await new Promise((r) => setTimeout(r, 300));
      const sigma = !!document.querySelector('select[aria-label*="smoothing"]');
      btn('Ruler').click(); await new Promise((r) => setTimeout(r, 300));
      const rulerOn = btn('Ruler').classList.contains('on');
      btn('Ruler').click(); btn('Smooth').click();
      return { ok: sigma && rulerOn, detail: 'sigma select ' + sigma + ', ruler on ' + rulerOn };`);
    await check('of: DOM / depth / tape toggles', `
      const btn = (t) => [...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.includes(t));
      const out = [];
      for (const t of ['DOM', 'Depth history', 'Smart tape']) {
        const was = btn(t).classList.contains('on'); btn(t).click();
        await new Promise((r) => setTimeout(r, 350));
        out.push(t + ' ' + was + '->' + btn(t).classList.contains('on')); btn(t).click();
        await new Promise((r) => setTimeout(r, 350)); }
      return { ok: out.every((s) => /true->false|false->true/.test(s)), detail: out.join('; ') };`);
    await check('of: tape filters + pause', `
      const bar = document.querySelector('.of-tape-bar'); if (!bar) return { ok: false, detail: 'no tape bar' };
      const sels = [...bar.querySelectorAll('select')];
      for (const s of sels) { const v = s.options[Math.min(1, s.options.length - 1)].value;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, v);
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true })); }
      const abs = bar.querySelector('input[type="checkbox"]'); abs.click();
      await new Promise((r) => setTimeout(r, 400));
      const pause = [...bar.querySelectorAll('button')].find((b) => /pause|live/i.test(b.textContent));
      pause.click(); await new Promise((r) => setTimeout(r, 400));
      const paused = /paused/i.test(bar.textContent);
      pause.click(); abs.click();
      return { ok: sels.length === 3 && paused, detail: sels.length + ' selects, paused state shown ' + paused };`);
    await click(`[...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.includes('Analytics'))`,
      'Analytics menu', `document.querySelector('.fx-menu')`);
    await shoot('orderflow-analytics-menu-dark', 1600, 950, { selector: ['.fx-menu'] });
    await check('of: analytics checkboxes + number inputs', `
      const menu = document.querySelector('.fx-menu'); if (!menu) return { ok: false, detail: 'menu closed' };
      const boxes = [...menu.querySelectorAll('input[type="checkbox"]')];
      for (const b of boxes) { b.click(); await new Promise((r) => setTimeout(r, 120)); }
      const nums = [...menu.querySelectorAll('input[type="number"]')];
      for (const n of nums) { n.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, n.value); }
      const npoc = menu.querySelector('select');
      return { ok: boxes.length === 5 && nums.length === 5 && !!npoc,
        detail: boxes.length + ' checkboxes, ' + nums.length + ' number inputs, npoc select ' + !!npoc };`);
    await click(`[...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === 'Mapping')`,
      'Mapping table', `document.querySelector('.of-map')`);
    await shoot('orderflow-mapping-dark', 1600, 950, { selector: ['.of-map'] });
    await check('of: mapping add row / save / reset', `
      const map = document.querySelector('.of-map'); if (!map) return { ok: false, detail: 'no mapping table' };
      const rows0 = map.querySelectorAll('tbody tr').length;
      [...map.querySelectorAll('button')].find((b) => b.textContent === 'Add row').click();
      await new Promise((r) => setTimeout(r, 300));
      const rows1 = map.querySelectorAll('tbody tr').length;
      const save = [...map.querySelectorAll('button')].find((b) => b.textContent === 'Save mapping');
      const saveEnabled = !save.disabled; save.click();
      await new Promise((r) => setTimeout(r, 300));
      [...map.querySelectorAll('button')].find((b) => b.textContent === 'Reset defaults').click();
      await new Promise((r) => setTimeout(r, 300));
      return { ok: rows1 === rows0 + 1 && saveEnabled, detail: 'rows ' + rows0 + '->' + rows1 + ', save enabled ' + saveEnabled };`);
    await click(`[...document.querySelectorAll('.of-panel button')].find((b) => b.textContent.trim() === 'Mapping')`, 'Mapping close');
    await check('of: follow toggle, source select, symbol form, tf + step', `
      const panel = document.querySelector('.of-panel');
      const follow = panel.querySelector('label.inline input[type="checkbox"]');
      const was = follow.checked; follow.click(); await new Promise((r) => setTimeout(r, 500));
      const off = follow.checked !== was; follow.click(); await new Promise((r) => setTimeout(r, 500));
      const sels = [...panel.querySelectorAll('.panel-bar select')];
      return { ok: off && sels.length >= 2, detail: 'follow toggled ' + off + ', toolbar selects ' + sels.length };`);
    await check('of: record toggle (mock)', `
      const btn = [...document.querySelectorAll('.of-replay button')].find((b) => /Record|Stop/.test(b.textContent));
      if (!btn) return { ok: false, detail: 'no record button' };
      btn.click(); await new Promise((r) => setTimeout(r, 900));
      const stop = [...document.querySelectorAll('.of-replay button')].find((b) => /Stop/.test(b.textContent));
      if (stop) { stop.click(); await new Promise((r) => setTimeout(r, 700)); }
      return { ok: !!stop, detail: 'record -> stop shown ' + !!stop };`);
    await click(`[...document.querySelectorAll('.of-replay button')].find((b) => b.textContent.includes('Replay'))`,
      'Replay sessions menu', `document.querySelector('.rp-menu')`);
    await shoot('orderflow-replay-sessions-dark', 1600, 950, { selector: ['.rp-menu'] });
    await click(`[...document.querySelectorAll('.of-replay button')].find((b) => b.textContent.includes('Backfill'))`,
      'Backfill menu', `document.querySelector('.rp-bf')`);
    await shoot('orderflow-backfill-menu-dark', 1600, 950, { selector: ['.rp-bf'] });
    await check('of: backfill start + cancel (mock)', `
      const menu = document.querySelector('.rp-bf'); if (!menu) return { ok: false, detail: 'no backfill menu' };
      [...menu.querySelectorAll('button')].find((b) => b.textContent === 'Start').click();
      await new Promise((r) => setTimeout(r, 900));
      const job = document.querySelector('.rp-job');
      const cancel = job && [...job.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
      if (cancel) cancel.click();
      return { ok: !!job, detail: 'job row shown ' + !!job };`);
    await click(`[...document.querySelectorAll('.of-replay button')].find((b) => b.textContent.includes('Replay'))`,
      'Replay sessions menu again', `document.querySelector('.rp-menu .rp-row')`);
    await click(`[...document.querySelectorAll('.rp-menu .rp-row button')].find((b) => b.textContent.trim() === 'Replay')`,
      'Start replay (mock session)', `document.querySelector('.of-replay.replay-on')`);
    await wait(1500);
    await shoot('orderflow-replay-mode-dark', 1600, 950, { selector: ['.of-replay.replay-on'] });
    await check('of: replay transport buttons + speed + seek', `
      const bar = document.querySelector('.of-replay.replay-on'); if (!bar) return { ok: false, detail: 'not replaying' };
      const btns = [...bar.querySelectorAll('button')];
      for (const b of btns) { if (/Exit/.test(b.textContent)) continue; b.click();
        await new Promise((r) => setTimeout(r, 250)); }
      const seek = bar.querySelector('input[type="range"]');
      const speed = bar.querySelector('select');
      return { ok: btns.length >= 7 && !!seek && !!speed,
        detail: btns.length + ' transport buttons clicked, seek+speed present' };`);
    await click(`[...document.querySelectorAll('.of-replay button')].find((b) => b.textContent.includes('Exit replay'))`,
      'Exit replay');
    // multi-venue panel (flow workspace, venues tab in the bottom group)
    await click(`[...document.querySelectorAll('.dv-tab')].find((e) => e.textContent.trim().startsWith('Multi-venue'))`,
      'Multi-venue tab', `document.querySelector('.mv-panel')`);
    await wait(2500);
    await shoot('orderflow-multivenue-dark', 1600, 950, { canvas: true, selector: ['.mv-panel'] });
    await check('of: multi-venue follow off streams BTCUSDT (mock)', `
      const panel = document.querySelector('.mv-panel'); if (!panel) return { ok: false, detail: 'no mv panel' };
      const follow = panel.querySelector('label.inline input[type="checkbox"]');
      if (follow.checked) follow.click();
      await new Promise((r) => setTimeout(r, 2500));
      return { ok: panel.innerText.indexOf('unmapped') < 0, detail: panel.innerText.slice(0, 120).split(String.fromCharCode(10)).join(' ') };`);
    await shoot('orderflow-multivenue-populated-dark', 1600, 950, { canvas: true, selector: ['.mv-panel'] });
    await check('of: multi-venue toggles + follow', `
      const panel = document.querySelector('.mv-panel'); if (!panel) return { ok: false, detail: 'no mv panel' };
      const venues = [...panel.querySelectorAll('.mv-venue input[type="checkbox"]')];
      for (const v of venues) { v.click(); await new Promise((r) => setTimeout(r, 200)); v.click(); }
      return { ok: venues.length >= 3, detail: venues.length + ' venue toggles cycled' };`);

    // 7c) exhaustive interactions — chart, tabs, favourites, screenshot, watchlist
    await goto('chart');
    await check('chart: pair tab activate + add via picker + close', `
      const tabs = () => [...document.querySelectorAll('.tt-tab')];
      const n0 = tabs().length;
      tabs()[1].click(); await new Promise((r) => setTimeout(r, 900));
      const active = document.querySelector('.tt-tab.active')?.textContent || '';
      document.querySelector('.tt-tab-add').click(); await new Promise((r) => setTimeout(r, 700));
      const picker = document.querySelector('.tt-tab-picker');
      const inp = picker?.querySelector('input');
      if (inp) { inp.focus(); document.execCommand('insertText', false, 'GBP'); }
      await new Promise((r) => setTimeout(r, 500));
      const item = [...document.querySelectorAll('.tt-tab-picker-list button')]
        .find((b) => b.textContent.trim() === 'GBPUSD');
      if (item) item.click();
      await new Promise((r) => setTimeout(r, 1200));
      const n1 = tabs().length;
      const x = [...document.querySelectorAll('.tt-tab-x')].pop(); if (x) x.click();
      await new Promise((r) => setTimeout(r, 900));
      return { ok: /EURUSD/.test(active) && n1 === n0 + 1 && tabs().length === n0,
        detail: 'activate ' + active.trim() + ', tabs ' + n0 + '->' + n1 + '->' + tabs().length };`);
    await check('chart: layout presets + link switches', `
      document.querySelector('.tt-layout-btn').click(); await new Promise((r) => setTimeout(r, 600));
      const presets = [...document.querySelectorAll('.tt-layout-preset')];
      const titles = presets.map((p) => p.title);
      for (const t of ['2 side by side', '3: main + 2 stacked', '4 grid', '1 chart']) {
        const p = presets.find((x) => x.title === t); if (p) { p.click(); await new Promise((r) => setTimeout(r, 900)); }
        if (!document.querySelector('.tt-layout-menu')) {
          document.querySelector('.tt-layout-btn').click(); await new Promise((r) => setTimeout(r, 500)); } }
      const switches = [...document.querySelectorAll('.tt-switch:not(:disabled)')];
      for (const s of switches) { s.click(); await new Promise((r) => setTimeout(r, 200)); s.click(); }
      const menuOpen = !!document.querySelector('.tt-layout-menu');
      document.querySelector('.tt-layout-btn').click();
      return { ok: presets.length >= 14 && switches.length === 4,
        detail: presets.length + ' presets (' + titles.slice(0, 4).join(', ') + '…), ' + switches.length + ' link switches cycled, menu stayed open during preset clicks: ' + menuOpen };`);
    await check('chart: favourite arm + remove', `
      const favs = () => [...document.querySelectorAll('.fav-tool')];
      const n0 = favs().length; if (!n0) return { ok: false, detail: 'no favourites bar' };
      favs()[0].querySelector('button').click(); await new Promise((r) => setTimeout(r, 500));
      const x = favs()[n0 - 1].querySelector('.fav-x'); x.click();
      await new Promise((r) => setTimeout(r, 500));
      return { ok: favs().length === n0 - 1, detail: 'favourites ' + n0 + '->' + favs().length + ' after remove' };`);
    await click(`document.querySelector('.tt-shot-btn')`, 'Screenshot menu', `document.querySelector('.tt-shot-menu')`);
    await shoot('chart-screenshot-menu-dark', 1600, 950, { selector: ['.tt-shot-menu'] });
    await check('chart: screenshot select-portion + Esc cancels', `
      const item = [...document.querySelectorAll('.tt-shot-menu button')]
        .find((b) => b.textContent.includes('Select portion'));
      if (!item) return { ok: false, detail: 'no select portion item' };
      item.click(); await new Promise((r) => setTimeout(r, 500));
      const selecting = !!document.querySelector('.tt-shot-select');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const cancelled = !document.querySelector('.tt-shot-select');
      return { ok: selecting && cancelled, detail: 'selecting ' + selecting + ', Esc cancelled ' + cancelled };`);
    await check('chart: all tt.* indicators add (51 specs incl. 8 Pravex)', `
      const chart = window.__ttWorkspace?.chart; if (!chart) return { ok: false, detail: 'no workspace hook' };
      const all = (await chart.availableNativeIndicators()).map((n) => n.type).filter((t) => t.startsWith('tt.'));
      const errs = [];
      for (const type of all) {
        try { const h = chart.addNativeIndicator(type);
          await new Promise((r) => { h?.on?.('ready', r); setTimeout(r, 350); }); }
        catch (e) { errs.push(type + ': ' + e.message); } }
      return { ok: errs.length === 0, detail: all.length + ' indicators added, errors: ' + (errs.join('; ') || 'none') };`);
    await shoot('indicators-all-tt-dark', 1600, 950, { canvas: true });
    await goto('chart');
    await check('chart: drawing catalogue tools add (98 grouped tools)', `
      const chart = window.__ttWorkspace?.chart; if (!chart) return { ok: false, detail: 'no workspace hook' };
      const r = await fetch('http://127.0.0.1:${ENGINE_PORT}/bars?symbol=XAUUSD&timeframe=15&limit=300');
      const bs = await r.json(); const n = bs.length;
      const at = (k, f) => ({ time: bs[Math.max(0, n - 1 - k)].time, price: bs[Math.max(0, n - 1 - k)][f] });
      const anchors = [at(90, 'low'), at(60, 'high'), at(40, 'low'), at(20, 'high'),
        at(10, 'low'), at(5, 'high'), at(2, 'close')];
      const tools = ${JSON.stringify(['trendline','ray','extendedline','hline','hray','vline','crossline','infoline','trendangle','parallelchannel','disjointchannel','flattopbottom','regressionchannel','pitchfork','schiffpitchfork','modifiedschiffpitchfork','insidepitchfork','tt.pitchfan','fibretracement','fibextension','fibextensiontrend','fibfan','fibchannel','fibspeedfan','fibtimezones','trendfibtime','fibcircles','fibarcs','fibwedge','fibspiral','gannfan','gannbox','gannsquare','tt.gann-square-fixed','dedekind','sonic','supersonic','goldensonic','goldensupersonic','xabcd','abcd','elliottimpulse','elliottcorrection','headshoulders','gartley','bat','butterfly','crab','shark','cypher','tt.triangle-pattern','tt.three-drives','tt.elliott-triangle','tt.elliott-double-combo','tt.elliott-triple-combo','position','datepricerange','tt.position-forecast','tt.bars-pattern','tt.ghost-feed','anchoredvwap','fixedrangevp','magnifier','fairvaluegap','orderblock','liquidity','box','rotatedrect','ellipse','circle','triangle','polyline','path','arc','curve','tt.double-curve','tt.sector','freehand','highlighter','tt.sine-line','tt.cyclic-lines','tt.time-cycles','text','note','callout','comment','pricenote','pricelabel','signpost','tt.anchored-note','arrow','tt.arrow-marker','arrowmarkup','arrowmarkdown','tt.arrow-mark-left','tt.arrow-mark-right','flagmark','iconstamp'])};
      let ok = 0; const errs = [];
      for (const type of tools) {
        try { const d = chart.drawings.add(type, { anchors }); if (d) ok++; else errs.push(type + ':null'); }
        catch (e) { errs.push(type + ':' + e.message.slice(0, 60)); } }
      return { ok: ok >= 90, detail: ok + '/' + tools.length + ' tools placed; failures: ' + (errs.slice(0, 12).join('; ') || 'none') };`);
    await check('chart: custom chart types apply', `
      const labels = ['Hollow candles','Volume candles','HLC area','High-low','Renko (ATR box)',
        'Line break (3)','Range bars (ATR)','Kagi (ATR reversal)','Point & figure (ATR box, 3)'];
      const applied = [], errs = [];
      for (const label of labels) {
        const styleBtn = [...document.querySelectorAll('button')]
          .find((b) => ((b.title || '') + (b.getAttribute('aria-label') || '')).startsWith('Chart style'));
        if (!styleBtn) { errs.push(label + ':no style button'); break; }
        styleBtn.click(); await new Promise((r) => setTimeout(r, 600));
        const item = [...document.querySelectorAll('button, [role="menuitem"], [role="option"], li')]
          .find((e) => e.textContent.trim().includes(label) && e.offsetParent !== null);
        if (!item) { errs.push(label + ':not in menu'); document.body.click(); continue; }
        item.click(); await new Promise((r) => setTimeout(r, 700));
        const now = [...document.querySelectorAll('button')]
          .find((b) => ((b.title || '') + (b.getAttribute('aria-label') || '')).startsWith('Chart style'));
        const nowLabel = now ? (now.title || '') + (now.getAttribute('aria-label') || '') : '';
        if (nowLabel.includes(label)) applied.push(label); else errs.push(label + ':label=' + (nowLabel || '?'));
      }
      return { ok: applied.length === labels.length,
        detail: applied.length + '/' + labels.length + ' chart types applied via style menu; errors: ' + (errs.join('; ') || 'none') };`);
    await shoot('chart-type-pnf-dark', 1600, 950, { canvas: true });

    // watchlist interactions
    await goto('chart');
    await click(`[...document.querySelectorAll('.dv-tab')].find((e) => e.textContent.trim().startsWith('Watchlist'))`,
      'Watchlist tab (interactions)', `document.querySelector('.wl')`);
    await check('watchlist: flag chips, group collapse, row click', `
      const chips = [...document.querySelectorAll('.wl-chip')];
      chips[1].click(); await new Promise((r) => setTimeout(r, 400));
      const filtered = document.querySelectorAll('.wl tr.wl-row').length;
      chips[0].click(); await new Promise((r) => setTimeout(r, 400));
      const group = document.querySelector('.wl tr.wl-group');
      const rows0 = document.querySelectorAll('.wl tr.wl-row').length;
      group.click(); await new Promise((r) => setTimeout(r, 400));
      const rows1 = document.querySelectorAll('.wl tr.wl-row').length;
      group.click(); await new Promise((r) => setTimeout(r, 400));
      const row = [...document.querySelectorAll('.wl tr.wl-row')]
        .find((r) => r.textContent.includes('EURUSD'));
      if (row) row.click();
      let activeTab = '';
      for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 400));
        activeTab = document.querySelector('.tt-tab.active')?.textContent || '';
        if (activeTab.includes('EURUSD')) break; }
      return { ok: rows1 < rows0 && activeTab.includes('EURUSD'),
        detail: 'flag filter rows ' + filtered + ', collapse ' + rows0 + '->' + rows1 + ', row click active tab ' + activeTab.trim() };`);
    await check('watchlist: add symbol, menu sort/extra, context flag + remove', `
      document.querySelector('button[title="Add symbol"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const inp = document.querySelector('.wl-add input');
      if (inp) { inp.focus(); document.execCommand('insertText', false, 'ETHUSD'); }
      const addBtn = [...document.querySelectorAll('.wl-add button')].find((b) => b.textContent === 'Add');
      if (addBtn) addBtn.click();
      await new Promise((r) => setTimeout(r, 600));
      const added = document.body.innerText.includes('ETHUSD');
      document.querySelector('button[title="Watchlist menu"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const sort = [...document.querySelectorAll('.wl-menu .menu-item')]
        .find((b) => b.textContent.includes('Sort: symbol'));
      if (sort) sort.click();
      await new Promise((r) => setTimeout(r, 400));
      const row = [...document.querySelectorAll('.wl tr.wl-row')]
        .find((r) => r.textContent.includes('ETHUSD'));
      if (row) { const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 40, clientY: r.top + 10 })); }
      await new Promise((r) => setTimeout(r, 500));
      const ctx = document.querySelector('.wl-ctx');
      const flagBtn = ctx?.querySelector('.flags-row button');
      if (flagBtn) flagBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      const flagged = !!document.querySelector('.wl .flag-dot');
      return { ok: added && !!ctx && flagged,
        detail: 'added ETHUSD ' + added + ', context menu ' + !!ctx + ', flag dot shown ' + flagged };`);
    await check('watchlist: new list + list select', `
      document.querySelector('button[title="Watchlist menu"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const item = [...document.querySelectorAll('.wl-menu .menu-item')]
        .find((b) => b.textContent === 'New list');
      if (item) item.click();
      await new Promise((r) => setTimeout(r, 500));
      const sel = document.querySelector('.wl-head select');
      const opts = sel ? [...sel.options].map((o) => o.textContent) : [];
      const empty = /No symbols in this list/.test(document.querySelector('.wl')?.innerText || '');
      return { ok: opts.length >= 2 && empty, detail: 'lists: ' + opts.join(', ') + '; empty state ' + empty };`);

    // 8) light theme chart + watchlist
    await goto('chart', 'light');
    await click(`[...document.querySelectorAll('.dv-tab')].find((e) => e.textContent.trim().startsWith('Watchlist'))`,
      'Watchlist tab (light)', `document.querySelector('.wl')`);
    await shoot('chart-watchlist-light', 1366, 768, { canvas: true, selector: ['.wl'], wlFit: true });
    drain();

    const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim(); }
      catch { return 'unknown'; } })();
    const checkFails = checks.filter((c) => !c.ok);
    const hardTotal = shots.reduce((a, s) => a + s.hard.length, 0) + pageErrors.length + stepErrors.length + checkFails.length;
    const warnTotal = shots.reduce((a, s) => a + s.warn.length, 0);
    const report = { generatedAt: new Date().toISOString(), commit, chrome,
      dataSource: 'MOCK engine (in-process, deterministic) — layout evidence only, paper only, no orders',
      shots, notes, checks, pageErrors, consoleErrors: [...new Set(consoleErrors)].slice(0, 20),
      stepErrors, mockRoutesHit: Object.fromEntries([...mockHits].sort()), hardTotal, warnTotal,
      verdict: hardTotal ? 'FAIL' : warnTotal ? 'PASS WITH FINDINGS (warnings need reviewer eyes)' : 'PASS (pending non-builder review)' };
    writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    writeFileSync(join(OUT, 'SHOTS.md'), [
      '# Chart-area audit shots — 20261223', '',
      `- Commit: \`${commit}\` · Chrome: \`${chrome}\` · Data: **mock engine** (deterministic, in-process; proves layout, never a trading figure)`,
      `- Script verdict: **${report.verdict}** — hard defects ${hardTotal}, warnings ${warnTotal}, page errors ${pageErrors.length}`,
      '- Generated by `tests-ui/audit_chart_shots.mjs`. The audit findings live in `REPORT.md` beside this file.', '',
      '| Screen | Size | KB | Colours | Hard | Warn |', '|---|---|---|---|---|---|',
      ...shots.map((s) => `| ${s.file} | ${s.width}x${s.height} | ${(s.bytes / 1024).toFixed(0)} | ${s.sampledColors} | ${s.hard.length} | ${s.warn.length} |`),
      '', '## Findings', '',
      ...(() => { const lines = [...stepErrors.map((f) => `- FAIL · step · ${f}`),
          ...shots.flatMap((s) => [...s.hard.map((f) => `- FAIL · ${s.file} · ${f}`), ...s.warn.map((f) => `- WARN · ${s.file} · ${f}`)])];
        return lines.length ? lines : ['- none']; })(),
      '', `## Interaction checks (${checks.length - checkFails.length}/${checks.length} pass)`, '',
      ...checks.map((c) => `- ${c.ok ? 'PASS' : 'FAIL'} · ${c.name} — ${c.detail}`),
      '', '## Page errors', '', ...(pageErrors.length ? pageErrors.map((e) => `- ${e}`) : ['- none']),
      '', '## Console errors (deduped, first 20)', '', ...(report.consoleErrors.length ? report.consoleErrors.map((e) => `- ${e}`) : ['- none']),
      '', `Notes: ${JSON.stringify(notes)}`, '',
      `Mock routes hit: ${Object.keys(report.mockRoutesHit).join(', ')}`, '',
    ].join('\n'));
    console.log(`\n${report.verdict} — ${shots.length} screens, hard=${hardTotal} warn=${warnTotal} pageErrors=${pageErrors.length}`);
    console.log(`Evidence: ${OUT}`);
    if (hardTotal) process.exitCode = 1;
  } finally { cleanup(); }
}
main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
