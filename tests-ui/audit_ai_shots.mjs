// AI/top-bar audit shots (2026-12-23): same pattern as screenshot_gate.mjs —
// headless Chrome + deterministic in-process MOCK engine (paper numbers are
// mock, layout evidence only, no order can be placed, no secret exists here:
// the MCP token below is a labelled fake). Screenshots every surface in the
// AI/Quant + warnings + settings + signals + onboarding + top-bar area and
// probes the known defects (top-bar wrap/clip, settings fold, popover
// off-screen, quant scroll) as hard failures.
//   node tests-ui/audit_ai_shots.mjs [--out DIR]
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const OUT = resolve(ROOT, argVal('--out', 'docs/evidence/audit-20261223/ai'));
const VITE_PORT = Number(process.env.TT_AUDIT_PORT || 5237);
const ENGINE_PORT = Number(process.env.TT_AUDIT_ENGINE_PORT || 18793);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const cands = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  const pw = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pw)) for (const d of readdirSync(pw).sort().reverse())
    cands.push(join(pw, d, 'chrome-linux64', 'chrome'), join(pw, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
  return cands.find((c) => existsSync(c)) || null;
}

const SYMBOLS = { XAUUSD: 2650.25, EURUSD: 1.085, GBPUSD: 1.272, USDJPY: 154.6, BTCUSD: 97400, USOIL: 78.4 };
const SPREAD = { XAUUSD: 0.25, EURUSD: 0.00012, GBPUSD: 0.00015, USDJPY: 0.012, BTCUSD: 18, USOIL: 0.03 };
function seeded(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function bars(symbol, timeframe, limit) {
  const base = SYMBOLS[symbol] ?? 100;
  const mins = /^\d+$/.test(timeframe) ? Number(timeframe) : 15;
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
const RISK = { risk_per_trade_pct: 1, daily_loss_pct: 5, max_dd_pct: 20, max_open_risk_pct: 3,
  require_sl: true, max_spread_pct_of_stop: 12, warn_at_fraction: 0.8,
  close_positions_on_daily_limit: false, max_losses_in_row: 3, pause_minutes: 60,
  symbol_cooldown_minutes: 15, max_currency_risk_pct: 2, asset_class_risk_pct: {},
  max_correlated_risk_pct: 3, use_builtin_correlation: true, correlation_groups: {},
  max_trades_per_day: 10, max_trades_per_symbol_per_day: 4, news_lock_minutes_before: 5,
  news_lock_minutes_after: 5, news_lock_impact: 'high', news_lock_currencies: 'symbol',
  news_flatten: false, news_flatten_minutes_before: 10 };
const ACCOUNT = { id: 'mock-paper', name: 'Paper (mock)', color: '#3b82f6', kind: 'demo', platform: 'sim',
  broker: 'Mock engine — audit shots', status: 'connected', clock_ok: true, currency: 'USD',
  balance: 10000, equity: 10042.5, margin: 0, margin_free: 10042.5, leverage: 100, margin_level: null,
  pnl_today: 42.5, daily_loss_used_pct: 0.4, daily_loss_limit_pct: 5, drawdown_pct: 0.8, max_dd_pct: 20,
  positions: 0, pendings: 0, latency_ms_p50: 12, latency_ms_p95: 31, risk: RISK };
const SIGNAL = { id: 7, session: 'London', clock: '14:00', ts_ms: Date.now() - 12 * 60000, source: 'mock',
  text: 'mock', go: [{ symbol: 'XAUUSD', side: 'buy', score: 8, note: 'above VWAP' },
    { symbol: 'GBPUSD', side: 'sell', score: 7, note: 'range top' }],
  wait: [{ symbol: 'EURUSD', side: '', score: 5, note: 'news soon' }],
  skip: [{ symbol: 'USDJPY', side: '', score: 2, note: 'spread wide' }] };
function mockBody(path, q, body, method) {
  if (path === '/health') return { ok: true, time_ms: Date.now(), contract_version: 1, build: { mock: true } };
  if (path === '/accounts') return [ACCOUNT];
  if (path.endsWith('/positions')) return { positions: [], pendings: [] };
  if (path.startsWith('/symbols/')) return Object.keys(SYMBOLS);
  if (path.startsWith('/instrument/')) {
    const sym = decodeURIComponent(path.split('/').pop()); const bid = SYMBOLS[sym] ?? 100;
    return { instrument: { broker_symbol: sym, canonical: sym, digits: sym === 'XAUUSD' ? 2 : 5,
      tick_size: 0.01, tick_value: 1, contract_size: 100, min_lot: 0.01, max_lot: 50, lot_step: 0.01, stops_level_points: 0 },
      point: 0.01, pip_size: 0.1, bid, ask: bid + (SPREAD[sym] ?? 0.01), time_ms: Date.now(),
      balance: 10000, equity: 10042.5, leverage: 100, currency: 'USD' };
  }
  if (path === '/bars') return bars(q.get('symbol') || 'XAUUSD', q.get('timeframe') || '15', Number(q.get('limit') || 500));
  if (path === '/orders/preview') return { allowed: false, reasons: ['Mock engine: preview only'], volume: 0.01, risk_amount: 10, risk_pct: 0.1, margin_required: 26.5, warnings: [] };
  if (path === '/reliability/startup_report') return { ok: true, time_ms: 1, issues: [] };
  if (path === '/copier') return { status: { enabled: false, active_links: 0, last_error: null }, config: { enabled: false, master: '', followers: [], max_delay_s: 30 }, warnings: [] };
  if (path === '/copier/links') return { links: [] };
  if (path === '/copier/log') return { log: [] };
  if (path === '/screener') return (body?.symbols || []).map((s) => ({ symbol: s, change_pct: 0.12, rsi: 54, trend: 'up' }));
  if (path === '/settings') return { accounts: [{ id: ACCOUNT.id, name: ACCOUNT.name, color: ACCOUNT.color, kind: 'demo', platform: 'sim', broker: 'Mock', server: '', login: 0, has_password: null, risk: RISK }],
    ai: { providers: [
      { id: 'mock-a', label: 'Mock Provider A', model: 'mock-1', key_ref: 'ai:mock-a', has_key: true },
      { id: 'mock-b', label: 'Mock Provider B (local)', model: 'mock-2', key_ref: '', has_key: false }],
      default_provider: 'mock-a' }, rithmic: {}, signals: {}, remote: {}, notify: {} };
  if (path === '/ai/instructions') return { text: '', default_provider: '', analysis_provider: '' };
  if (path === '/alerts') return [];
  if (path === '/watch') return { ok: true };
  if (path === '/orders/unknown') return { orders: [] };
  if (path === '/journal/playbooks') return [];
  if (path === '/journal/tilt') return { score: 12, level: 'calm', drivers: [], trades_today: 0, usual_trades: null, loss_streak: 0 };
  if (path === '/manage') return { positions: [], oco: [] };
  if (path === '/mcp-guard') return { ok: true, guarded: false };
  if (path === '/mcp/status') return { connected: false, has_token: true, clients: [] };
  if (path === '/mcp/token') return method === 'DELETE' ? { ok: true } : { token: 'mock-token-not-a-secret' };
  if (path === '/signals/status') return { running: false, relay_configured: true, run_configured: true, poll_seconds: 60, has_token: true, last_error: '' };
  if (path === '/signals/latest') return { signal: SIGNAL };
  if (path === '/signals/run') return { signal: SIGNAL };
  if (path === '/settings/signals') return { relay_url: '', run_url: '', poll_seconds: 60, has_token: false };
  if (path === '/settings/rithmic') return { system: '', user: '', gateway: '', has_password: false };
  if (path === '/settings/remote') return { enabled: false, totp_set: false, devices: [] };
  if (path === '/calendar' || path === '/news' || path === '/crypto/derivs') return [];
  if (path.startsWith('/strength/')) return { currencies: {}, pairs: {} };
  if (path === '/ai/knowledge') return { items: [], fts: true,
    embeddings: { enabled: false, base_url: 'http://127.0.0.1:11434', model: 'nomic-embed-text', remote: false } };
  if (path === '/ai/skills' || path === '/ai/memory' || path === '/ai/evals/cases' || path === '/ai/evals/history') return [];
  if (path === '/ai/analyses') return { items: [], track_record: null };
  if (path === '/ai/analyses/check') return { scored: 0, pending: 0, failed: 0, track_record: null };
  if (path === '/ai/proposals/outcomes/check') return { linked: 0, scored: 0 };
  if (path === '/ai/proposals/outcomes') return { items: [], summary: null };
  if (path === '/ai/mt5-safety') return { done: false, done_ms: null, steps: ['Mock step (layout evidence only).'] };
  if (path === '/ai/brief') return { settings: { enabled: false, time: '13:30', weekdays_only: true, watchlist: [], provider_id: '', telegram: false }, history: [], running: false };
  if (path === '/ai/presets') return { presets: [], providers: [], fallback: [], default_provider: '', remote: false };
  if (path === '/ai/providers') return { providers: [] };
  if (path === '/ai/routing') return { fallback: [], auto_ollama: true, daily_budget_usd: 0,
    context_budget_tokens: 24000, routes: {}, providers: [], chain: [], spend: { today_usd: 0, month_usd: 0 }, route_names: [], resolved: {}, route_spend: {}, news_reader: '' };
  if (path === '/ai/brief/settings') return { enabled: false };
  if (path === '/ai/embeddings') return { enabled: false, base_url: 'http://127.0.0.1:11434', model: 'nomic-embed-text', remote: false };
  if (path === '/ai/prompt') return { text: '' };
  if (path === '/signals/history') return { signals: [SIGNAL, { ...SIGNAL, id: 6, session: 'Asia', clock: '09:00', ts_ms: Date.now() - 5 * 3600000 }] };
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
  return {};
}
function startMockEngine() {
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      if (u.pathname === '/ai/chat') { res.writeHead(200, { 'Content-Type': 'application/x-ndjson',
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
        res.end(JSON.stringify({ type: 'text', text: 'Mock answer (layout evidence only). Propose-only: I cannot place orders.' }) + '\n'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
      res.end(req.method === 'OPTIONS' ? '' : JSON.stringify(mockBody(u.pathname, u.searchParams, body, req.method)));
    });
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (obj) => { const p = Buffer.from(JSON.stringify(obj));
      const head = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, p])); };
    send({ type: 'account', account: ACCOUNT, positions: [], pendings: [] });
    setTimeout(() => send({ type: 'notification', account_id: ACCOUNT.id, kind: 'system', tone: 'bad',
      title: 'Mock warning', text: 'Audit mock warning — layout evidence only.' }), 700);
    setTimeout(() => send({ type: 'notification', account_id: ACCOUNT.id, kind: 'system', tone: 'info',
      title: 'Mock note', text: 'Second mock warning for dismiss/clear testing.' }), 1100);
    const tick = () => { for (const [sym, base] of Object.entries(SYMBOLS)) {
      const bid = base + Math.sin(Date.now() / 7000 + sym.length) * base * 0.0004;
      send({ type: 'tick', account_id: ACCOUNT.id, symbol: sym, bid, ask: bid + (SPREAD[sym] ?? 0.01), time_ms: Date.now() }); } };
    tick(); const iv = setInterval(tick, 900);
    socket.on('data', (buf) => { if ((buf[0] & 0x0f) === 0x8) socket.end(); });
    socket.on('close', () => clearInterval(iv)); socket.on('error', () => clearInterval(iv));
  });
  return new Promise((res) => server.listen(ENGINE_PORT, '127.0.0.1', () => res(server)));
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    this.onDialog = null;
    ws.onmessage = (m) => { const d = JSON.parse(m.data);
      if (d.method === 'Page.javascriptDialogOpening' && this.onDialog) { this.onDialog(d); return; }
      if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id);
        d.error ? rej(new Error(d.error.message)) : res(d.result); } else this.events.push(d); }; }
  call(method, params = {}) { const id = ++this.id;
    return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async evalJs(expression) {
    const r = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page eval failed');
    return r.result.value;
  }
  async waitFor(expression, timeoutMs = 30000, label = expression) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await this.evalJs(`!!(${expression})`)) return; await sleep(250); }
    throw new Error(`timeout waiting for ${label}`);
  }
}

const PROBE = `(() => {
  const vis = (el) => { if (!el) return null; const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' ? r : null; };
  const rect = (sel) => { const r = vis(document.querySelector(sel));
    return r && [r.left, r.top, r.right, r.bottom].map(Math.round); };
  const bar = document.querySelector('.topbar');
  const barKids = bar ? [...bar.children].map(el => { const r = vis(el);
    return r && { cls: el.className && el.className.baseVal !== undefined ? '' : String(el.className).slice(0, 40),
      text: (el.textContent || '').trim().slice(0, 28), left: Math.round(r.left), right: Math.round(r.right),
      top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) }; }).filter(Boolean) : [];
  const kvWrap = [...document.querySelectorAll('.topbar .kv')].map(el => {
    const r = vis(el); return r && { text: el.textContent.trim().slice(0, 30), h: Math.round(r.height) }; }).filter(Boolean);
  const saveBtn = [...document.querySelectorAll('.settings-card button')].find(b => b.textContent.trim() === 'Save account');
  const card = rect('.settings-card');
  const saveR = saveBtn ? vis(saveBtn) : null;
  const quant = document.querySelector('.aiq-quant');
  return { innerWidth, innerHeight, overflowX: document.documentElement.scrollWidth > innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    topbar: rect('.topbar'), barKids, kvWrap,
    warnPanel: rect('.warn-panel'), signalsPanel: rect('.signals-panel'),
    settingsCard: card, saveAccount: saveR && [saveR.left, saveR.top, saveR.right, saveR.bottom].map(Math.round),
    saveBelowCardFold: !!(saveR && card && saveR.bottom > card[3] + 1),
    quantScroll: quant ? { scrollH: quant.scrollHeight, clientH: quant.clientHeight,
      overflowY: getComputedStyle(quant).overflowY, canScroll: quant.scrollHeight > quant.clientHeight + 4
        && ['auto', 'scroll'].includes(getComputedStyle(quant).overflowY) } : null,
    bodyText: document.body.innerText.slice(0, 3000) };
})()`;

async function main() {
  const chrome = findChrome();
  if (!chrome) { console.error('FAIL: no Chrome found — set CHROME_PATH'); process.exit(2); }
  mkdirSync(OUT, { recursive: true });
  if (!existsSync(join(ROOT, 'desktop/public/pine-worker.js')))
    execFileSync(process.execPath, [join(ROOT, 'desktop/scripts/extract-pine-worker.mjs')], { cwd: join(ROOT, 'desktop'), stdio: 'inherit' });
  const engine = await startMockEngine();
  // Isolated dep cache: worktrees symlink one node_modules, so parallel vite
  // servers otherwise re-optimize each other's deps and pages never paint.
  const auditCfg = join(ROOT, 'desktop/vite.audit.config.ts');
  writeFileSync(auditCfg, `import react from '@vitejs/plugin-react';\n`
    + `export default { base: './', plugins: [react()], cacheDir: '/tmp/tt-audit-vite-cache-${process.pid}',`
    + ` server: { port: ${VITE_PORT}, strictPort: true } };\n`);
  const vite = spawn(process.execPath,
    [join(ROOT, 'desktop/node_modules/vite/bin/vite.js'), ...(args.includes('--preview') ? ['preview'] : []),
     '--config', 'vite.audit.config.ts',
     '--port', String(VITE_PORT), '--strictPort', '--host', '127.0.0.1'],
    { cwd: join(ROOT, 'desktop'), stdio: ['ignore', 'pipe', 'pipe'] });
  let viteLog = ''; vite.stdout.on('data', (d) => (viteLog += d)); vite.stderr.on('data', (d) => (viteLog += d));
  const profile = join(tmpdir(), `tt-audit-profile-${process.pid}`);
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--hide-scrollbars',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => { try { browser.kill(); } catch {} try { vite.kill(); } catch {} engine.close(); try { rmSync(auditCfg); } catch {} };
  try {
    let appUp = false;
    for (let i = 0; i < 360 && !appUp; i++) { await sleep(500);
      appUp = await fetch(`http://127.0.0.1:${VITE_PORT}/`).then((r) => r.ok).catch(() => false); }
    if (!appUp) throw new Error('vite did not start:\n' + viteLog.slice(-2000));
    await fetch(`http://127.0.0.1:${VITE_PORT}/src/main.tsx`).then((r) => r.text()).catch(() => {}); // pre-warm transform + deps
    const wsUrl = await new Promise((res, rej) => { let buf = '';
      browser.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
      browser.on('exit', (code) => rej(new Error(`chrome exited (${code})`)));
      setTimeout(() => rej(new Error('chrome devtools timeout')), 30000); });
    const port = new URL(wsUrl).port;
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new Cdp(ws);
    const pageErrors = [];
    await cdp.call('Page.enable'); await cdp.call('Runtime.enable');
    const drain = () => { for (const e of cdp.events.splice(0))
      if (e.method === 'Runtime.exceptionThrown')
        pageErrors.push(e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text); };
    const seed = (tour) => cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: `
      try { localStorage.clear();
        ${tour ? '' : "localStorage.setItem('tt.onboarding.v1', JSON.stringify({ version: 99, dismissedAt: Date.now() }));"}
        localStorage.setItem('tt.startupSeen', '9999999999999');
        localStorage.setItem('tt.theme', 'dark'); localStorage.setItem('tt.account', 'mock-paper');
        localStorage.setItem('tt.symbol', 'XAUUSD'); localStorage.setItem('tt.tf', '15');
        localStorage.setItem('tt.aiQuant.v1', JSON.stringify({ folders: ['Gold'], setup: { riskStyle: '', sessions: '', pairs: '', dismissed: true, done: false },
          chats: [{ id: 'mock1', title: 'XAUUSD London plan (mock)', folder: 'Gold', accountId: 'mock-paper', sessionId: null, provider: '', updated: Date.now(),
            msgs: [{ role: 'user', text: 'mock question' }, { role: 'ai', text: 'mock answer' }] }] }));
      } catch (e) {}` });
    const goto = async (tour = false) => {
      await seed(tour);
      await cdp.call('Page.navigate', { url: `http://127.0.0.1:${VITE_PORT}/?port=${ENGINE_PORT}&token=dev&workspace=chart` });
      await cdp.waitFor(`document.querySelector('.topbar')`, 120000, 'topbar');
      await cdp.waitFor(`document.body.innerText.includes('Paper (mock)')`, 90000, 'mock account');
      await sleep(1800); drain();
    };
    const shots = [], hard = [];
    const shoot = async (name, w, h, checks = {}) => {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
      await sleep(900);
      const probe = await cdp.evalJs(PROBE); drain();
      const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(data, 'base64'), file = `${name}-${w}x${h}.png`;
      writeFileSync(join(OUT, file), buf);
      const fails = [];
      if (probe.overflowX) fails.push(`horizontal overflow ${probe.scrollWidth}>${probe.innerWidth}`);
      for (const s of checks.text || []) if (!probe.bodyText.includes(s)) fails.push(`missing text "${s}"`);
      for (const [label, r] of [['warnings panel', probe.warnPanel], ['signals panel', probe.signalsPanel], ['settings card', probe.settingsCard]])
        if (r && (r[0] < -1 || r[1] < -1 || r[2] > w + 1 || r[3] > h + 1)) fails.push(`${label} off-screen ${JSON.stringify(r)} in ${w}x${h}`);
      if (checks.topbar) {
        const clipped = probe.barKids.filter((k) => k.right > w + 1);
        if (clipped.length) fails.push(`top-bar children clipped: ${clipped.map((k) => `${k.cls || k.text}@${k.right}`).join(', ')}`);
        const wrapped = probe.kvWrap.filter((k) => k.h > 34);
        if (wrapped.length) fails.push(`top-bar kv wrapped tall: ${wrapped.map((k) => `${k.text} h=${k.h}`).join(', ')}`);
        if (probe.topbar && probe.topbar[3] - probe.topbar[1] > 46) fails.push(`top bar taller than 46px: ${probe.topbar[3] - probe.topbar[1]}px`);
      }
      if (checks.settingsFold && probe.saveBelowCardFold)
        fails.push(`Save account below settings card fold: btn ${JSON.stringify(probe.saveAccount)} card ${JSON.stringify(probe.settingsCard)}`);
      if (checks.quantScroll && probe.quantScroll && probe.quantScroll.scrollH > probe.quantScroll.clientH + 4 && !probe.quantScroll.canScroll)
        fails.push(`Quant tab content unreachable: scrollH=${probe.quantScroll.scrollH} clientH=${probe.quantScroll.clientH} overflowY=${probe.quantScroll.overflowY}`);
      shots.push({ file, bytes: buf.length, probe: { topbar: probe.topbar, kvWrap: probe.kvWrap,
        warnPanel: probe.warnPanel, signalsPanel: probe.signalsPanel, settingsCard: probe.settingsCard,
        saveAccount: probe.saveAccount, quantScroll: probe.quantScroll }, fails });
      hard.push(...fails.map((f) => `${file}: ${f}`));
      console.log(`${fails.length ? 'FAIL' : 'OK  '} ${file} ${(buf.length / 1024).toFixed(0)}KB${fails.length ? '\n     ' + fails.join('\n     ') : ''}`);
    };
    const click = async (expr, label, waitExpr = null) => {
      const pt = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return null;
        el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!pt) { hard.push(`click target not found: ${label}`); console.error('STEP FAIL', label); return; }
      await sleep(250);
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp.call('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      if (waitExpr) { try { await cdp.waitFor(waitExpr, 20000, label); } catch { hard.push(`after ${label}: never appeared`); } }
      await sleep(1100); drain();
    };
    const key = async (k, code, vk) => {
      await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
      await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
      await sleep(600); drain();
    };

    // ---- exhaustive inventory + click tests (Boss 2026-12-23 4:38 PM) ----
    const inventory = [], tested = [], untestable = [];
    let dialogAnswer = { accept: false, promptText: '' };
    await cdp.call('Page.enable');
    cdp.onDialog = (e) => { tested.push(`native dialog: ${e.params.type} "${String(e.params.message).slice(0, 60)}" -> ${dialogAnswer.accept ? 'accept' : 'dismiss'}`);
      cdp.call('Page.handleJavaScriptDialog', dialogAnswer).catch(() => {}); };
    const dialogDrain = () => { for (const e of cdp.events.splice(0)) {
      if (e.method === 'Page.javascriptDialogOpening') {
        tested.push(`native dialog: ${e.params.type} "${String(e.params.message).slice(0, 60)}" -> ${dialogAnswer.accept ? 'accept' : 'dismiss'}`);
        cdp.call('Page.handleJavaScriptDialog', dialogAnswer).catch(() => {});
      } else if (e.method === 'Runtime.exceptionThrown')
        pageErrors.push(e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
    } };
    const inv = async (surface, selector) => {
      const items = await cdp.evalJs(`[...document.querySelectorAll(${JSON.stringify(selector)})]
        .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .map(el => (el.getAttribute('aria-label') || el.textContent || el.placeholder || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 48)
          + (el.disabled ? ' [disabled]' : ''))`);
      inventory.push({ surface, count: items.length, items });
      console.log(`INV ${surface}: ${items.length}`);
      return items;
    };
    const T = (name, ok = true) => { tested.push(name); if (!ok) hard.push(`click-test failed: ${name}`); };
    const clickT = async (expr, label, waitExpr = null) => {
      const before = hard.length;
      await click(expr, label, waitExpr);
      T(label, hard.length === before);
    };
    const setVal = async (expr, value, label) => {
      const ok = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return false;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await sleep(400); dialogDrain(); T(label, !!ok);
    };
    const exists = (expr) => cdp.evalJs(`!!(${expr})`);
    const btn = (scope, text) => `[...document.querySelectorAll('${scope} button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`;
    const btnHas = (scope, text) => `[...document.querySelectorAll('${scope} button')].find(b => b.textContent.includes(${JSON.stringify(text)}))`;

    if (args.includes('--only')) {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
      await goto(false);
      await clickT(`document.querySelector('.ai-rail button')`, 'AI rail open', `document.querySelector('.ai-left .aiq-tabs')`);
      await clickT(`document.querySelector('button[aria-label="More"]')`, 'ai More for settings');
      await clickT(btn('.aiq-menu', 'AI settings'), 'ai menu AI settings', `document.querySelector('.ais-card')`);
      await inv('ai settings tabs', '.ais-tabs button');
      const tabs = await cdp.evalJs(`[...document.querySelectorAll('.ais-tabs button')].map(b => b.textContent.trim())`);
      for (const tab of tabs) {
        await clickT(btn('.ais-tabs', tab), `ai settings tab ${tab}`);
        await inv(`ai settings ${tab}`, '.ais-body button, .ais-body select, .ais-body input');
        await shoot(`ai-settings-${tab.toLowerCase()}`, 1366, 768, {});
      }
      await key('Escape', 'Escape', 27);
      T('ai settings Escape closes', !(await exists(`document.querySelector('.ais-card')`)));
      dialogDrain(); drain();
      const report = { generatedAt: new Date().toISOString(), only: 'ai-settings', shots, pageErrors, hard, inventory, tested, untestable,
        verdict: hard.length || pageErrors.length ? 'FAIL' : 'PASS (pending reviewer eyes)' };
      writeFileSync(join(OUT, 'report-ai-settings.json'), JSON.stringify(report, null, 1));
      console.log(`\n${report.verdict} — ${shots.length} screens, hard=${hard.length} pageErrors=${pageErrors.length}`);
      console.log(`inventory surfaces=${inventory.length} elements=${inventory.reduce((a,i)=>a+i.count,0)} click-tested=${tested.length}`);
      if (hard.length) console.log(hard.map((f) => ' - ' + f).join('\n'));
      if (pageErrors.length) console.log(pageErrors.map((f) => ' - ' + f.split('\n')[0]).join('\n'));
      if (hard.length || pageErrors.length) process.exitCode = 1;
      return;
    }
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
    // 1) Onboarding: dots, Back, Next to Done; then Escape; then Skip
    await goto(true);
    await inv('onboarding', '.onboarding-card button');
    await shoot('onboarding', 1600, 950, { text: ['Watchlist: click vs double-click'] });
    await clickT(`document.querySelectorAll('.onboarding-dots button')[3]`, 'onboarding dot 4');
    await clickT(btn('.onboarding-actions', 'Back'), 'onboarding Back');
    await clickT(btn('.onboarding-actions', 'Next'), 'onboarding Next');
    await clickT(btn('.onboarding-actions', 'Next'), 'onboarding Next to last');
    await shoot('onboarding-last', 1600, 950, { text: ['AI panel and shortcuts'] });
    await clickT(btn('.onboarding-actions', 'Done'), 'onboarding Done');
    T('onboarding closed after Done', !(await exists(`document.querySelector('.onboarding-card')`)));
    await goto(true);
    await key('Escape', 'Escape', 27); dialogDrain();
    T('onboarding Escape dismisses', !(await exists(`document.querySelector('.onboarding-card')`)));
    await goto(true);
    await clickT(btn('.onboarding-actions', 'Skip tour'), 'onboarding Skip tour');
    await goto(true);
    await clickT(`document.querySelector('button[aria-label="Dismiss tour"]')`, 'onboarding x dismiss');

    // 2) Top bar at four widths + every control
    await goto(false);
    await inv('topbar', '.topbar button, .topbar select');
    await shoot('topbar-1600', 1600, 950, { topbar: true, text: ['Paper (mock)', 'London'] });
    await shoot('topbar-1366', 1366, 768, { topbar: true });
    await shoot('topbar-1100', 1100, 768, { topbar: true });
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    for (const ws of ['Market', 'Quant', 'Technicals', 'Chart', 'Order flow']) {
      await clickT(btn('.ws-switch', ws), `workspace ${ws}`);
      await sleep(900);
      await shoot(`workspace-${ws.toLowerCase().replace(' ', '-')}`, 1366, 768, {});
      if (!(await exists(`document.querySelector('.topbar')`))) {
        untestable.push(`${ws} workspace: app blanked under mock engine (see pageErrors) — panel stream owns that surface; reloaded to continue`);
        await goto(false);
        await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
        await sleep(700);
      }
    }
    await shoot('topbar-after-workspaces', 1366, 768, {});
    await goto(false);
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    // accounts menu (strip) if present
    if (await exists(`document.querySelector('.topbar [aria-label*="ccount"]')`)) {
      await clickT(`document.querySelector('.topbar [aria-label*="ccount"]')`, 'accounts menu open');
      await inv('accounts menu', '.topbar button');
      await shoot('accounts-menu', 1366, 768, {});
      await key('Escape', 'Escape', 27);
    } else untestable.push('accounts menu button not found in mock top bar');
    // bell: filters, clear, escape
    await clickT(`document.querySelector('button[aria-label="Notifications"]')`, 'bell open', `document.querySelector('.bell-panel')`);
    await inv('bell', '.bell-panel button');
    await shoot('bell', 1366, 768, { text: ['Notifications'] });
    for (const f of ['Fills', 'Closed', 'Risk', 'Alerts', 'System', 'All'])
      await clickT(btn('.bell-panel', f), `bell filter ${f}`);
    await clickT(btn('.bell-panel', 'Clear'), 'bell Clear');
    await key('Escape', 'Escape', 27);
    T('bell Escape closes', !(await exists(`document.querySelector('.bell-panel')`)));
    // app menu: theme, sounds (end OFF), shortcuts, export; import = file chooser
    await clickT(`document.querySelector('button[aria-label="Menu"]')`, 'app menu open', `document.querySelector('.appmenu .menu')`);
    await inv('app menu', '.appmenu .menu button');
    await shoot('app-menu', 1366, 768, {});
    await clickT(btnHas('.appmenu .menu', 'Theme'), 'menu theme to light');
    await shoot('topbar-light', 1366, 768, { topbar: true });
    await clickT(btnHas('.appmenu .menu', 'Theme'), 'menu theme back to dark');
    await clickT(btnHas('.appmenu .menu', 'Sound for alerts'), 'menu alert sound on');
    await clickT(btnHas('.appmenu .menu', 'Sound for alerts'), 'menu alert sound back OFF');
    await clickT(btnHas('.appmenu .menu', 'Sound when a trade closes'), 'menu close sound toggle');
    await clickT(btnHas('.appmenu .menu', 'Sound when a trade closes'), 'menu close sound toggle back');
    await clickT(btnHas('.appmenu .menu', 'Keyboard shortcuts'), 'menu shortcuts', `document.querySelector('[aria-label="Keyboard shortcuts"]')`);
    await inv('shortcuts sheet', '[aria-label="Keyboard shortcuts"] button, [aria-label="Keyboard shortcuts"] input');
    await shoot('shortcuts', 1366, 768, { text: ['Keyboard shortcuts'] });
    await setVal(`document.querySelector('[aria-label="Keyboard shortcuts"] input')`, 'kill', 'shortcuts search');
    await key('Escape', 'Escape', 27);
    await clickT(`document.querySelector('button[aria-label="Menu"]')`, 'app menu reopen');
    dialogAnswer = { accept: false, promptText: '' };
    await clickT(btnHas('.appmenu .menu', 'Export workspace'), 'menu export workspace (mock download)');
    untestable.push('Import workspace: native file chooser (headless); import logic unit-tested elsewhere');
    untestable.push('New window button: Electron-only (window.tt absent in browser mock)');
    // kill switch: confirm dialog dismissed — never armed in this test
    await clickT(`document.querySelector('.topbar .kill')`, 'kill switch click -> confirm dismissed');
    await sleep(600); dialogDrain();
    T('kill switch stayed off after dismiss', await exists(`document.querySelector('.topbar .kill') && !document.querySelector('.topbar .kill.on')`));

    // 3) Signals strip + popover: every path
    await clickT(`document.querySelector('.signals-strip')`, 'signals strip open', `document.querySelector('.signals-panel')`);
    await inv('signals popover', '.signals-panel button');
    await shoot('signals-popover', 1366, 768, { text: ['GO', 'XAUUSD'] });
    await clickT(btn('.signals-panel', 'JSON'), 'signals JSON view');
    await shoot('signals-json', 1366, 768, {});
    await clickT(btn('.signals-panel', 'Result'), 'signals Result view');
    await clickT(`document.querySelector('.sig-history button:not(.on)')`, 'signals history item');
    await clickT(btnHas('.signals-panel', 'hi · Run now'), 'signals Run now (mock)');
    await clickT(`document.querySelector('.sig-section.go .sig-item')`, 'signals GO item opens chart');
    T('signals panel closed after GO item', !(await exists(`document.querySelector('.signals-panel')`)));
    await clickT(`document.querySelector('.signals-strip')`, 'signals reopen');
    await clickT(`document.querySelector('.sig-prepare')`, 'signals Prepare (ticket only, no order)');
    await clickT(`document.querySelector('.signals-strip')`, 'signals reopen 2');
    await clickT(`document.querySelector('.sig-backdrop')`, 'signals backdrop close');
    await clickT(`document.querySelector('.signals-strip')`, 'signals reopen 3');
    await key('Escape', 'Escape', 27);
    T('signals Escape closes', !(await exists(`document.querySelector('.signals-panel')`)));

    // 4) Warnings centre: dismiss, clear, escape, outside
    await clickT(`document.querySelector('.warn-badge-btn')`, 'warnings open', `document.querySelector('.warn-panel')`);
    await inv('warnings centre', '.warn-panel button');
    await shoot('warnings-centre', 1366, 768, { text: ['Warnings'] });
    await clickT(`document.querySelector('.warn-item .x')`, 'warnings dismiss one');
    await key('Escape', 'Escape', 27);
    T('warnings Escape closes', !(await exists(`document.querySelector('.warn-panel')`)));
    await clickT(`document.querySelector('.warn-badge-btn')`, 'warnings reopen');
    await clickT(btn('.warn-panel', 'Clear all'), 'warnings Clear all');
    await shoot('warnings-empty', 1366, 768, { text: ['No warnings'] });
    await cdp.evalJs(`document.querySelector('.topbar .dot')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await sleep(500);
    T('warnings outside click closes', !(await exists(`document.querySelector('.warn-panel')`)));

    await goto(false);
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    // 5) AI panel: Chat / All / Quant / MCP / AI settings
    await clickT(`document.querySelector('.ai-rail button')`, 'AI rail open', `document.querySelector('.ai-left .aiq-tabs')`);
    await inv('ai chat', '.ai-left button, .ai-left select, .ai-left textarea, .ai-left input');
    await shoot('ai-chat', 1366, 768, { text: ['Chat', 'propose'] });
    await clickT(btnHas('.aiq-empty', 'My chart'), 'ai chip My chart fills composer');
    await clickT(btn('.aiq-composer-top', '/ commands'), 'ai slash commands open');
    await inv('ai slash list', '.aiq-slash button');
    await clickT(`document.querySelector('.aiq-slash button')`, 'ai slash command pick');
    await setVal(`document.querySelector('textarea[aria-label="Message AI"]')`, '/go XAUUSD 15', 'ai composer type /go');
    await clickT(`document.querySelector('.aiq-send')`, 'ai send /go (local chart command)');
    await setVal(`document.querySelector('textarea[aria-label="Message AI"]')`, 'Bias? (mock)', 'ai composer type question');
    await clickT(`document.querySelector('.aiq-send')`, 'ai send question (mock stream)', `document.body.innerText.includes('Mock answer')`);
    await shoot('ai-chat-answer', 1366, 768, { text: ['Mock answer'] });
    await clickT(btn('.aiq-composer-top', 'Deep'), 'ai Deep toggle on');
    await clickT(btn('.aiq-composer-top', 'Deep'), 'ai Deep toggle off');
    await setVal(`document.querySelector('select[aria-label="AI provider"]')`, 'mock-b', 'ai provider select mock-b');
    await setVal(`document.querySelector('select[aria-label="AI provider"]')`, 'mock-a', 'ai provider select back');
    await clickT(`document.querySelector('button[aria-label="Voice input"]')`, 'ai Mic click (no SR in headless -> toast)');
    untestable.push('AI attach file / screenshot: native file chooser (headless)');
    await clickT(`document.querySelector('button[aria-label="Morning briefs"]')`, 'ai briefs open');
    await shoot('ai-briefs', 1366, 768, { text: ['Morning briefs'] });
    await clickT(`document.querySelector('button[aria-label="Morning briefs"]')`, 'ai briefs close');
    await clickT(`document.querySelector('button[aria-label="New chat"]')`, 'ai New chat button');
    // setup questions via More menu
    await clickT(`document.querySelector('button[aria-label="More"]')`, 'ai More menu open');
    await inv('ai more menu', '.aiq-menu button');
    await shoot('ai-more-menu', 1366, 768, {});
    await key('Escape', 'Escape', 27);
    T('ai More menu Escape closes', !(await exists(`document.querySelector('.aiq-menu')`)));
    await clickT(`document.querySelector('button[aria-label="More"]')`, 'ai More reopen');
    await clickT(btn('.aiq-menu', 'Trade setup questions'), 'ai menu Trade setup questions');
    await shoot('ai-setup', 1366, 768, {});
    if (await exists(btn('.aiq-setup', 'Cancel'))) await clickT(btn('.aiq-setup', 'Cancel'), 'ai setup Cancel');
    // All chats
    await clickT(btn('.aiq-tabs', 'All chats'), 'ai All chats tab');
    await inv('ai all chats', '.aiq-all button, .aiq-all select, .aiq-all input');
    await shoot('ai-all-chats', 1366, 768, { text: ['XAUUSD London plan (mock)'] });
    await setVal(`document.querySelector('input[aria-label="Search chats"]')`, 'zzz-no-match', 'ai search no match');
    await shoot('ai-all-empty-filter', 1366, 768, { text: ['No chat matches'] });
    await setVal(`document.querySelector('input[aria-label="Search chats"]')`, '', 'ai search clear');
    await clickT(btn('.aiq-folders', 'Gold'), 'ai folder chip Gold');
    await clickT(btn('.aiq-folders', 'All'), 'ai folder chip All');
    dialogAnswer = { accept: true, promptText: 'Silver' };
    await clickT(btnHas('.aiq-folders', 'Folder'), 'ai + Folder prompt');
    await sleep(600); dialogDrain();
    dialogAnswer = { accept: true, promptText: 'Renamed mock chat' };
    await clickT(`document.querySelector('button[aria-label^="Rename"]')`, 'ai rename chat prompt');
    await sleep(600); dialogDrain();
    await setVal(`document.querySelector('select[aria-label="Move to folder"]')`, 'Silver', 'ai move chat to folder');
    await clickT(`document.querySelector('.aiq-chat')`, 'ai resume chat row');
    await clickT(btn('.aiq-tabs', 'All chats'), 'ai All chats again');
    await clickT(`document.querySelector('button[aria-label^="Delete"]')`, 'ai delete chat');
    // Quant: every flow button
    await clickT(btn('.aiq-tabs', 'Quant'), 'ai Quant tab');
    await inv('ai quant', '.aiq-quant button, .aiq-quant textarea');
    await shoot('ai-quant', 1366, 768, { text: ['Quant coding agent'], quantScroll: true });
    await setVal(`document.querySelector('textarea[aria-label="Quant detail or code"]')`, 'mock detail', 'quant detail type');
    const flows = await cdp.evalJs(`[...document.querySelectorAll('.aiq-flow b')].map(b => b.textContent)`);
    for (const f of flows) {
      if (f === 'Screenshot analysis') { untestable.push('Quant Screenshot analysis: native file chooser (headless)'); continue; }
      await clickT(`[...document.querySelectorAll('.aiq-flow')].find(b => b.querySelector('b')?.textContent === ${JSON.stringify(f)})`, `quant flow ${f}`);
      await clickT(btn('.aiq-tabs', 'Quant'), `quant back after ${f}`);
    }
    await clickT(btnHas('.aiq-mini-bar', 'Refresh'), 'quant mini chart Refresh');
    await shoot('ai-quant-scrolled', 1366, 768, { quantScroll: true });
    // Connect MCP via More menu
    await clickT(btn('.aiq-tabs', 'Chat'), 'ai Chat tab back');
    await clickT(`document.querySelector('button[aria-label="More"]')`, 'ai More for MCP');
    await clickT(btn('.aiq-menu', 'Connect AI (MCP)'), 'ai menu Connect AI (MCP)', `document.querySelector('[aria-label="Connect Claude ChatGPT Codex"]')`);
    await inv('connect mcp', '[aria-label="Connect Claude ChatGPT Codex"] button');
    await shoot('ai-connect-mcp', 1366, 768, { text: ['Connect Claude / ChatGPT / Codex', 'propose-only'] });
    await clickT(btnHas('[aria-label="Connect Claude ChatGPT Codex"]', 'Regenerate token'), 'mcp regenerate token (mock)');
    const snippetLeak = await cdp.evalJs(`[...document.querySelectorAll('[aria-label="Connect Claude ChatGPT Codex"] code')]
      .filter(c => c.textContent.includes('mock-token-not-a-secret')).length`);
    if (snippetLeak > 1) hard.push(`MCP token repeated in ${snippetLeak} code blocks (snippets must mask it)`);
    T('mcp token masked in snippets', snippetLeak <= 1);
    await shoot('ai-connect-mcp-token', 1366, 768, {});
    const copies = await cdp.evalJs(`[...document.querySelectorAll('[aria-label="Connect Claude ChatGPT Codex"] button')]
      .filter(b => b.textContent.trim() === 'Copy').length`);
    for (let i = 0; i < copies; i++)
      await clickT(`[...document.querySelectorAll('[aria-label="Connect Claude ChatGPT Codex"] button')].filter(b => b.textContent.trim() === 'Copy')[${i}]`, `mcp Copy button ${i + 1}`);
    await clickT(btn('[aria-label="Connect Claude ChatGPT Codex"]', 'Revoke'), 'mcp Revoke (mock)');
    // AI settings modal + every tab
    await clickT(`document.querySelector('button[aria-label="More"]')`, 'ai More for settings');
    await clickT(btn('.aiq-menu', 'AI settings'), 'ai menu AI settings', `document.querySelector('.ais-card')`);
    await inv('ai settings tabs', '.ais-tabs button');
    const aisTabs = await cdp.evalJs(`[...document.querySelectorAll('.ais-tabs button')].map(b => b.textContent.trim())`);
    for (const tab of aisTabs) {
      await clickT(btn('.ais-tabs', tab), `ai settings tab ${tab}`);
      await inv(`ai settings ${tab}`, '.ais-body button, .ais-body select, .ais-body input');
    }
    await shoot('ai-settings', 1366, 768, {});
    await key('Escape', 'Escape', 27);
    T('ai settings Escape closes', !(await exists(`document.querySelector('.ais-card')`)));
    await clickT(`document.querySelector('.ai-rail button')`, 'AI rail close');

    await goto(false);
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    // 6) Settings: search, every rail section, account form, saves (mock)
    await clickT(`document.querySelector('button[aria-label="Settings"]')`, 'settings open', `document.querySelector('.settings-card')`);
    await inv('settings', '.settings-card button, .settings-card select, .settings-card input');
    await shoot('settings', 1366, 768, { text: ['Settings', 'Save account'], settingsFold: true });
    await shoot('settings-1600', 1600, 950, { settingsFold: true });
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await sleep(600);
    await setVal(`document.querySelector('input[aria-label="Search settings"]')`, 'news', 'settings search type');
    await inv('settings search results', '.settings-results button');
    await shoot('settings-search', 1366, 768, {});
    await clickT(`document.querySelector('.settings-results button')`, 'settings search result jump');
    const rail = await cdp.evalJs(`[...document.querySelectorAll('.settings-rail button')].map(b => b.textContent.trim())`);
    for (const sec of rail) await clickT(btn('.settings-rail', sec), `settings rail ${sec}`);
    await shoot('settings-remote', 1366, 768, {});
    await clickT(btn('.settings-rail', 'Accounts'), 'settings rail back to Accounts');
    await setVal(`[...document.querySelectorAll('.settings-sec select')][0]`, 'exness_api', 'settings platform Exness API');
    await shoot('settings-exness-api', 1366, 768, { settingsFold: true });
    await setVal(`[...document.querySelectorAll('.settings-sec select')][0]`, 'mt5', 'settings platform back to MT5');
    await clickT(btn('.settings-card', 'Save account'), 'settings Save account validation (empty form)');
    await clickT(btn('.settings-rail', 'Risk rules'), 'settings rail Risk for save');
    if (await exists(btn('.settings-card', 'Save risk rules')))
      await clickT(btn('.settings-card', 'Save risk rules'), 'settings Save risk rules (mock)');
    await clickT(btn('.settings-rail', 'Signals (Seating Time)'), 'settings rail Signals for save');
    await shoot('settings-signals', 1366, 768, {});
    if (await exists(btn('.settings-card', 'Save signals')))
      await clickT(btn('.settings-card', 'Save signals'), 'settings Save signals (mock)');
    await clickT(btn('.settings-rail', 'AI provider keys'), 'settings rail AI keys');
    T('settings Save key disabled without key', await cdp.evalJs(
      `[...document.querySelectorAll('.settings-card button')].find(b => b.textContent.trim() === 'Save key')?.disabled === true`));
    untestable.push('Settings secret fields (password/API key/token): never typed in tests, by rule');
    untestable.push('Settings Restore backup / authenticator setup: destructive/secret flows, not run even on mock');
    await key('Escape', 'Escape', 27);
    T('settings Escape closes', !(await exists(`document.querySelector('.settings-card')`)));
    await clickT(`document.querySelector('button[aria-label="Settings"]')`, 'settings reopen');
    await clickT(`document.querySelector('button[aria-label="Close settings"]')`, 'settings x close');

    // 7) phone width top bar
    await goto(false);
    await inv('topbar phone', '.topbar button, .topbar select');
    await shoot('topbar-390', 390, 844, {});
    dialogDrain(); drain();
    const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim(); } catch { return 'unknown'; } })();
    const report = { generatedAt: new Date().toISOString(), commit, chrome,
      dataSource: 'MOCK engine (in-process, deterministic, paper) — layout evidence only; MCP token is a labelled fake',
      shots, pageErrors, hard, inventory, tested, untestable, verdict: hard.length || pageErrors.length ? 'FAIL' : 'PASS (pending reviewer eyes)' };
    writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    console.log(`\n${report.verdict} — ${shots.length} screens, hard=${hard.length} pageErrors=${pageErrors.length}`);
    console.log(`inventory surfaces=${inventory.length} elements=${inventory.reduce((a,i)=>a+i.count,0)} click-tested=${tested.length} untestable=${untestable.length}`);
    if (hard.length) console.log(hard.map((f) => ' - ' + f).join('\n'));
    console.log(`Evidence: ${OUT}`);
    if (hard.length || pageErrors.length) process.exitCode = 1;
  } finally { cleanup(); }
}
main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
