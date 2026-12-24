// Panels audit screenshots (Boss order 2026-12-23): journal, alerts, screener, news/calendar,
// strategy tester + research (repaint/forward/costs), technicals/strength/derivs.
// Same pattern as screenshot_gate.mjs: headless Chrome + deterministic in-process MOCK engine.
// No secrets, no real account, no order can be placed — every number is mock, layout evidence only.
//   node tests-ui/audit_panels.mjs [--out DIR]
// Env: CHROME_PATH, TT_PANELS_PORT (vite), TT_PANELS_ENGINE_PORT.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const OUT = resolve(ROOT, argVal('--out', 'docs/evidence/audit-20261223/panels'));
const VITE_PORT = Number(process.env.TT_PANELS_PORT || 5327);
const ENGINE_PORT = Number(process.env.TT_PANELS_ENGINE_PORT || 19877);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.now();
const H = 3_600_000, D = 86_400_000;

function findChrome() {
  const cands = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  const pw = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pw)) for (const d of readdirSync(pw).sort().reverse())
    cands.push(join(pw, d, 'chrome-linux64', 'chrome'), join(pw, d, 'chrome-linux', 'chrome'),
      join(pw, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
  return cands.find((c) => existsSync(c)) || null;
}

// ---------------------------------------------------------------- mock data (labelled mock)
const SYMBOLS = { XAUUSD: 2650.25, XAGUSD: 31.4, USOIL: 78.4, EURUSD: 1.085, GBPUSD: 1.272, USDJPY: 154.6, AUDUSD: 0.652, USDCAD: 1.402, USDCHF: 0.884, NZDUSD: 0.591, EURJPY: 167.8, GBPJPY: 196.6, BTCUSD: 97400, ETHUSD: 3420 };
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
  broker: 'Mock engine — panels audit', status: 'connected', clock_ok: true,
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
const TRADES = [
  ['XAUUSD', 'buy', 0.03, 2641.2, 2658.9, 53.1, 1.77, -12.4, 61.2, 'London sweep', 'Gold sweep', 5, 2],
  ['EURUSD', 'sell', 0.1, 1.0892, 1.0861, 31.0, 1.03, -9.8, 38.5, 'ORB', 'London ORB', 4, 5],
  ['GBPUSD', 'buy', 0.05, 1.2684, 1.2669, -7.5, -0.5, -18.2, 6.1, 'ORB', 'London ORB', 3, 8],
  ['XAUUSD', 'sell', 0.02, 2662.0, 2671.5, -19.0, -0.95, -24.6, 8.4, 'Range fade', '', 2, 26],
  ['USDJPY', 'buy', 0.08, 154.12, 154.88, 39.4, 1.31, -11.0, 44.9, 'Trend pullback', 'Trend pullback', 4, 30],
  ['BTCUSD', 'buy', 0.01, 96200, 97400, 12.0, 0.6, -15.5, 21.0, 'Breakout', '', 3, 50],
  ['EURUSD', 'buy', 0.1, 1.0831, 1.0812, -19.0, -0.63, -21.3, 4.2, 'ORB', 'London ORB', 2, 74],
  ['XAUUSD', 'buy', 0.03, 2628.4, 2649.7, 63.9, 2.13, -8.9, 70.4, 'London sweep', 'Gold sweep', 5, 98],
].map(([symbol, side, volume, avg_entry, avg_exit, net, r_multiple, mae, mfe, setup, strategy, rating, hoursAgo], i) => ({
  account_id: 'mock-paper', position_id: 1001 + i, symbol, side, status: 'closed',
  open_ms: NOW - hoursAgo * H - 47 * 60_000, close_ms: NOW - hoursAgo * H,
  avg_entry, avg_exit, volume, gross: net + 1.2, costs: 1.2, net, r_multiple, mae, mfe,
  duration_ms: 47 * 60_000, setup, strategy, tags: '["mock"]', emotion: 'calm', rating,
  mistakes: '[]', notes: 'Mock trade — layout evidence only.', plan_followed: 1, checklist: '[0,1]',
}));
const dayStr = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const CAL_DAYS = [0, 1, 2, 4, 5, 7, 9].map((back, i) => ({
  date: dayStr(NOW - back * D), net: [53.1, 23.5, -19, 39.4, -7, 44.9, 63.9][i],
  trades: [2, 3, 1, 2, 1, 2, 1][i], wins: [2, 2, 0, 1, 0, 2, 1][i], r: [2.8, 0.53, -0.95, 1.31, -0.63, 1.91, 2.13][i],
})).filter((d) => new Date(d.date).getMonth() === new Date().getMonth());
const NEWS = [
  ['Fed officials signal patience on rate cuts as inflation cools slowly', 'Reuters (mock)', 'high', 'USD', 25],
  ['Gold steadies near record as dollar softens ahead of CPI', 'MarketWatch (mock)', 'high', 'XAUUSD', 70],
  ['ECB speakers split on December move; euro range holds', 'FXStreet (mock)', 'medium', 'EUR', 130],
  ['Oil slips as inventories build more than expected', 'Bloomberg (mock)', 'medium', 'USOIL', 210],
  ['Yen firms after BoJ governor repeats data-dependent stance', 'Reuters (mock)', '', 'JPY', 320],
  ['Bitcoin holds above 97k as ETF inflows continue', 'CoinDesk (mock)', '', 'BTCUSD', 460],
].map(([title, source, importance, cur, minsAgo]) => ({
  title, source, sources: [source], link: 'https://example.invalid/mock-news',
  time_ms: NOW - minsAgo * 60_000, importance, currencies: [cur], symbols: [cur],
  summary: 'Mock headline for layout evidence only — not a real news item.', stale: false, partial: false,
}));
const ALERTS = [
  { id: 1, account_id: 'mock-paper', symbol: 'XAUUSD', timeframe: '5', name: 'Gold above 2675', description: 'close crosses above 2675', condition: { left: { src: 'close' }, op: 'crosses_above', right: { value: 2675 } }, trigger: 'tick', frequency: 'once', delivery: ['app'], active: true, fired_count: 0, expires_ms: null },
  { id: 2, account_id: 'mock-paper', symbol: 'EURUSD', timeframe: '15', name: '', description: 'RSI(14) below 30', condition: { left: { ind: 'rsi', len: 14 }, op: '<', right: { value: 30 } }, trigger: 'bar_close', frequency: 'once_per_bar', delivery: ['app'], active: true, fired_count: 2, expires_ms: NOW + 3 * D },
  { id: 3, account_id: 'mock-paper', symbol: 'GBPUSD', timeframe: '60', name: 'Paused idea', description: 'EMA(20) crosses below EMA(50)', condition: { left: { ind: 'ema', len: 20 }, op: 'crosses_below', right: { ind: 'ema', len: 50 } }, trigger: 'bar_close', frequency: 'once', delivery: ['app', 'telegram'], telegram_chat_id: '', active: false, fired_count: 1, expires_ms: null },
];
const BT_TRADES = Array.from({ length: 24 }, (_, i) => {
  const win = i % 5 !== 3; const pnl = win ? 18 + (i % 7) * 6 : -22 - (i % 4) * 5;
  return { side: i % 3 ? 'long' : 'short', entry_time: NOW - (24 - i) * 6 * H, entry: 2600 + i * 3.2,
    exit_time: NOW - (24 - i) * 6 * H + 2 * H, exit: 2600 + i * 3.2 + (win ? 4.1 : -3.4), pnl, r: pnl / 30, reason: win ? 'target' : 'stop', volume: 0.03 };
});
const mockHits = new Map();
function mockBody(path, q, body) {
  if (path === '/health') return { ok: true, time_ms: Date.now(), contract_version: 1, build: { mock: true } };
  if (path === '/accounts') return [ACCOUNT];
  if (path.endsWith('/positions')) return { positions: [], pendings: [] };
  if (path.startsWith('/symbols/')) return Object.keys(SYMBOLS);
  if (path.startsWith('/instrument/')) {
    const sym = decodeURIComponent(path.split('/').pop()); const bid = SYMBOLS[sym] ?? 100;
    return { instrument: { broker_symbol: sym, canonical: sym, digits: sym.includes('JPY') ? 3 : sym === 'XAUUSD' ? 2 : 5,
      tick_size: sym === 'XAUUSD' ? 0.01 : 0.00001, tick_value: 1, contract_size: sym === 'XAUUSD' ? 100 : 100000,
      min_lot: 0.01, max_lot: 50, lot_step: 0.01, stops_level_points: 0 },
      point: 0.01, pip_size: sym === 'XAUUSD' ? 0.1 : 0.0001, bid, ask: bid + (SPREAD[sym] ?? 0.01),
      time_ms: Date.now(), balance: 10000, equity: 10042.5, leverage: 100, currency: 'USD' };
  }
  if (path === '/bars') return bars(q.get('symbol') || 'XAUUSD', q.get('timeframe') || '15', Number(q.get('limit') || 500));
  if (path === '/orders/preview') return { allowed: false, reasons: ['Mock engine: preview only, no order can be placed in the panels audit'], volume: 0.01, risk_amount: 10, risk_pct: 0.1, margin_required: 26.5, warnings: [] };
  if (path === '/reliability/startup_report') return { ok: true, time_ms: 1, issues: [] };
  if (path === '/copier') return { status: { enabled: false, active_links: 0, last_error: null }, config: { enabled: false, master: '', followers: [], max_delay_s: 30 }, warnings: [] };
  if (path === '/copier/links') return { links: [] };
  if (path === '/copier/log') return { log: [] };
  if (path === '/screener') return (body?.symbols || []).map((s, i) => ({
    symbol: s, last: SYMBOLS[s] ?? 100, change_pct: [0.42, 0.18, -0.61, 0.12, -0.08, 0.33, -0.21, 0.05, -0.14, 0.09, 0.27, 0.19, 1.84, 2.31][i % 14],
    atr_pct: 0.18 + (i % 5) * 0.07, rsi: 38 + (i * 7) % 42, rating: [0.72, 0.31, -0.58, 0.18, -0.05, 0.44, -0.22, 0.08, -0.16, 0.11, 0.39, 0.26, 0.81, 0.64][i % 14],
    ...(body?.condition ? { match: i % 4 === 0 } : {}),
  }));
  if (path === '/calendar') return [
    { time_ms: NOW + 2 * H, currency: 'USD', impact: 'High', title: 'Core CPI m/m (mock)', actual: '', forecast: '0.3%', previous: '0.3%' },
    { time_ms: NOW + 5 * H, currency: 'EUR', impact: 'Medium', title: 'ECB President speaks (mock)', actual: '', forecast: '', previous: '' },
    { time_ms: NOW - 3 * H, currency: 'GBP', impact: 'High', title: 'GDP m/m (mock)', actual: '0.1%', forecast: '0.2%', previous: '-0.1%' },
    { time_ms: NOW + 26 * H, currency: 'USD', impact: 'High', title: 'FOMC statement (mock)', actual: '', forecast: '', previous: '' },
    { time_ms: NOW + 30 * H, currency: 'JPY', impact: 'Medium', title: 'BoJ outlook report (mock)', actual: '', forecast: '', previous: '' },
  ];
  if (path === '/news') return NEWS;
  if (path.startsWith('/strength/')) return {
    currencies: { USD: -0.42, EUR: 0.18, GBP: -0.08, JPY: -0.71, AUD: -0.24, NZD: 0.06, CAD: 0.31, CHF: 0.52 },
    pairs: { EURUSD: 0.12, GBPUSD: -0.08, USDJPY: 0.33, AUDUSD: -0.21, USDCAD: -0.05, USDCHF: -0.14, NZDUSD: 0.09, EURJPY: 0.27, GBPJPY: 0.19, EURGBP: 0.16, AUDJPY: 0.04, CADJPY: 0.38 },
  };
  if (path === '/crypto/derivs') return (q.get('symbols') || 'BTCUSDT').split(',').map((s, i) => ({
    symbol: s, mark: [97400, 3420, 214, 2.41, 694, 0.32][i % 6], change_24h_pct: 1.8 - i * 0.7, premium_pct: 0.042 - i * 0.01,
    funding_pct: 0.01 - i * 0.004, funding_apr_pct: 10.95 - i * 4.4, next_funding_ms: NOW + 3 * H,
    open_interest_usd: 18.4e9 / (i + 1), oi_change_pct: 2.1 - i, oi_history: Array.from({ length: 12 }, (_, k) => [NOW - (12 - k) * H, 100 + k * (i % 2 ? -1 : 2)]),
    long_short_ratio: 1.24 - i * 0.09, taker_buy_sell_ratio: 1.08 - i * 0.05, volume_24h_usd: 42e9 / (i + 1),
  }));
  if (path === '/technicals') {
    const grp = (rating, label, rows) => ({ rating, label, buy: rows.filter((r) => r.vote > 0).length, neutral: rows.filter((r) => r.vote === 0).length, sell: rows.filter((r) => r.vote < 0).length, rows });
    const osc = [['RSI (14)', 58.4, 1], ['Stochastic %K', 71.2, -1], ['CCI (20)', 84.1, 1], ['ADX (14)', 27.6, 1], ['MACD level', 2.41, 1], ['Momentum (10)', 12.8, 1], ['Williams %R', -28.4, 0], ['Bull Bear Power', 3.12, 1], ['Ultimate Oscillator', 55.9, 0], ['Stochastic RSI', 0.62, -1], ['Awesome Oscillator', 4.87, 1]]
      .map(([name, value, vote]) => ({ name, value, vote }));
    const mas = [['EMA 10', 2648.2, 1], ['EMA 20', 2644.7, 1], ['EMA 30', 2641.9, 1], ['EMA 50', 2636.4, 1], ['EMA 100', 2622.8, 1], ['EMA 200', 2598.1, 1], ['SMA 10', 2647.5, 1], ['SMA 20', 2643.9, 1], ['SMA 30', 2640.6, 1], ['SMA 50', 2635.2, 1], ['SMA 100', 2620.4, 1], ['SMA 200', 2594.6, 1], ['Ichimoku base', 2639.0, 1], ['VWMA 20', 2645.8, 1], ['Hull MA 9', 2649.6, 1]]
      .map(([name, value, vote]) => ({ name, value, vote, distance_pct: (2650.25 - value) / value * 100 }));
    return { close: 2650.25, summary: grp(0.62, 'Buy', [...osc, ...mas]), oscillators: grp(0.27, 'Buy', osc),
      moving_averages: grp(1, 'Strong buy', mas),
      history: Array.from({ length: 40 }, (_, i) => ({ time_ms: NOW - (40 - i) * H, rating: Math.sin(i / 6) * 0.55 + i / 90 })),
      pivots: { from_time_ms: NOW - D, levels: {
        Classic: { R3: 2688.4, R2: 2674.1, R1: 2662.3, P: 2648.0, S1: 2636.2, S2: 2621.9, S3: 2610.1 },
        Fibonacci: { R3: 2671.0, R2: 2662.2, R1: 2656.8, P: 2648.0, S1: 2639.2, S2: 2633.8, S3: 2625.0 },
        Camarilla: { R3: 2658.9, R2: 2655.4, R1: 2651.9, P: 2648.0, S1: 2644.1, S2: 2640.6, S3: 2637.1 },
      } } };
  }
  if (path === '/technicals/mtf') return [['1', 0.18], ['5', 0.34], ['15', 0.51], ['30', 0.58], ['60', 0.62], ['240', 0.71], ['D', 0.44], ['W', 0.22], ['M', -0.05]]
    .map(([timeframe, rating]) => ({ timeframe, rating, label: rating > 0.5 ? 'Strong buy' : rating > 0.1 ? 'Buy' : rating >= -0.1 ? 'Neutral' : 'Sell' }));
  if (path === '/settings') return { accounts: [{ id: ACCOUNT.id, name: ACCOUNT.name, color: ACCOUNT.color, kind: 'demo', platform: 'sim', broker: 'Mock', server: '', login: 0, has_password: null, risk: ACCOUNT.risk }], ai: { providers: [], default_provider: '' }, rithmic: {}, signals: {}, remote: {}, notify: {} };
  if (path === '/ai/instructions') return {};
  if (path === '/ai/brief') return { history: [] };
  if (path === '/alerts') return body ? { id: 99, ...body } : ALERTS;
  if (path === '/alerts/log') return [
    { id: 2, time_ms: NOW - 42 * 60_000, message: 'EURUSD RSI(14) below 30 (mock)', delivered: 'app' },
    { id: 1, time_ms: NOW - 5 * H, message: 'GBPUSD EMA cross (mock)', delivered: 'app, telegram' },
  ];
  if (path === '/watch') return { ok: true };
  if (path === '/orders/unknown') return { orders: [] };
  if (path === '/journal/playbooks') return [
    { name: 'Gold sweep', rules: ['Asian range swept', 'Displacement back inside', 'Stop beyond the sweep wick'], notes: 'Mock playbook.' },
    { name: 'London ORB', rules: ['15m range marked', 'Close outside the range', 'Retest holds'], notes: '' },
    { name: 'Trend pullback', rules: ['EMA 50 slope up', 'Pullback to value', 'Trigger candle'], notes: '' },
  ];
  if (path === '/journal/tilt') return { score: 34, level: 'elevated', drivers: [
    { key: 'pace', points: 14, label: 'Trading faster than usual', detail: '5 trades today, 3 on a usual day (mock)' },
    { key: 'streak', points: 20, label: 'Two losses in a row', detail: 'last two closes were red (mock)' },
  ], trades_today: 5, usual_trades: 3, loss_streak: 2 };
  if (path === '/journal/trades') return { trades: TRADES, stats: { trades: 8, win_rate: 0.625, net: 153.9, profit_factor: 3.42, avg_r: 0.56, expectancy: 19.24, max_drawdown_money: 38 } };
  if (path === '/journal/sources') return [{ id: 'mock-paper', trades: 8, imported: false }, { id: 'import:Exness Dec (mock)', trades: 42, imported: true }];
  if (path === '/journal/calendar') return { days: CAL_DAYS, weeks: [], best_day: 63.9, worst_day: -19, green_days: CAL_DAYS.filter((d) => d.net > 0).length, red_days: CAL_DAYS.filter((d) => d.net < 0).length };
  if (path === '/journal/breakdown') {
    const row = (key, trades, win_rate, net, pf, avg_r) => ({ key, trades, win_rate, net, profit_factor: pf, avg_r, expectancy: net / trades, max_drawdown_money: 20 });
    return { setup: [row('London sweep', 2, 1, 117, null, 1.95), row('ORB', 3, 0.33, 4.5, 1.17, -0.03), row('Trend pullback', 1, 1, 39.4, null, 1.31), row('Range fade', 1, 0, -19, 0, -0.95), row('Breakout', 1, 1, 12, null, 0.6)],
      symbol: [row('XAUUSD', 3, 0.67, 98, 4.16, 0.98), row('EURUSD', 2, 0.5, 12, 1.63, 0.2), row('USDJPY', 1, 1, 39.4, null, 1.31)],
      weekday: [row('Mon', 2, 0.5, 23.5, 2.24, 0.53)], hour: [row('09:00', 3, 0.67, 84.6, 3.1, 0.9)],
      side: [row('buy', 6, 0.83, 172.9, 8.1, 0.94), row('sell', 2, 0.5, -19, 0.61, -0.46)],
      plan: [row('followed', 8, 0.625, 153.9, 3.42, 0.56)] };
  }
  if (path === '/journal/missed' && !body) return { missed: [
    { id: 1, account_id: 'mock-paper', symbol: 'XAUUSD', side: 'buy', time_ms: NOW - 6 * H, timeframe: '15', playbook: 'Gold sweep', entry: 2638.5, sl: 2631.0, tp: 2653.5, reason: 'hesitated', notes: '', outcome: { result: 'tp', r: 2, detail: 'TP reached first (mock bars)' } },
    { id: 2, account_id: 'mock-paper', symbol: 'EURUSD', side: 'sell', time_ms: NOW - 28 * H, timeframe: '15', playbook: 'London ORB', entry: null, sl: 1.0912, tp: 1.0842, reason: 'news lock', notes: '', outcome: { result: 'sl', r: -1, detail: 'SL reached first (mock bars)' } },
  ], summary: { count: 2, decided: 2, would_win: 1, would_lose: 1, total_r: 1, by_reason: { hesitated: 1, 'news lock': 1 } }, reasons: ['hesitated', 'news lock', 'away from desk', 'risk limit'] };
  if (path === '/journal/reviews') return { current: '2026-W52', weeks: [
    { week: '2026-W52', from_ms: NOW - 3 * D, to_ms: NOW + 4 * D, final: false, trades: 5, net: 84.6, tilt_peak: 34 },
    { week: '2026-W51', from_ms: NOW - 10 * D, to_ms: NOW - 3 * D, final: true, trades: 8, net: 153.9, tilt_peak: 52 },
  ] };
  if (path.startsWith('/journal/reviews/')) return { week: '2026-W51', from_ms: NOW - 10 * D, to_ms: NOW - 3 * D, final: true, generated_ms: NOW - 2 * H,
    stats: { trades: 8, win_rate: 0.625, net: 153.9, profit_factor: 3.42, avg_r: 0.56, expectancy: 19.24, max_drawdown_money: 38 },
    best_setup: { key: 'London sweep', trades: 2, net: 117, win_rate: 1 }, worst_setup: { key: 'Range fade', trades: 1, net: -19, win_rate: 0 },
    setups: [{ key: 'London sweep', trades: 2, net: 117 }, { key: 'Trend pullback', trades: 1, net: 39.4 }, { key: 'ORB', trades: 3, net: 4.5 }, { key: 'Range fade', trades: 1, net: -19 }],
    mistakes: [{ tag: 'early exit', count: 2, net: 31 }, { tag: 'chased entry', count: 1, net: -19 }],
    adherence: { marked: 8, followed: 7, broke: 1, rate: 0.875, net_followed: 172.9, net_broke: -19, checklist_avg: 0.8, checklist_trades: 6 },
    exits: { avg_captured: 0.71, left_on_table: 58.4, avg_mae_of_risk: 0.42, trades: 8 },
    tilt: { days: [22, 34, 52, 28, 41].map((score, i) => ({ date: dayStr(NOW - (9 - i) * D), score, level: score > 50 ? 'high' : 'elevated', trades: 2 })), peak: { date: dayStr(NOW - 7 * D), score: 52, level: 'high' }, avg: 35.4 },
    days: CAL_DAYS, missed: { count: 2, decided: 2, would_win: 1, would_lose: 1, total_r: 1 },
    notes: ['Mock weekly review — layout evidence only.', 'London sweep carried the week; range fades lost.'] };
  if (path.startsWith('/journal/media/')) return [];
  if (path === '/manage') return { positions: [], oco: [] };
  if (path === '/mcp-guard') return { ok: true, guarded: false };
  if (path === '/signals/status') return { running: false };
  if (path === '/signals/latest') return { signals: [] };
  if (path === '/disk') return { ok: true };
  if (path.endsWith('/tracker')) return { is_prop: false, checks: [], days_traded: [], profitable_days: [], largest_lots: 0, trades: 0, guard: [] };
  if (path === '/prop/presets') return { presets: [] };
  if (path === '/prop/ledger') return { entries: [], summary: { accounts: [], total: [] } };
  if (path === '/backups') return { backups: [], keep: 14, scheduler: null };
  if (path === '/remote/status') return { enabled: false, devices: [] };
  if (path === '/secrets/telegram:bot') return { exists: false };
  if (path === '/settings/notify') return { enabled: false };
  if (path === '/data/source') return { source: 'local store (mock)', covered_to: NOW - H };
  if (path === '/backtest') {
    let eq = 10000; const equity = [{ time: NOW - 25 * 6 * H, equity: eq }];
    for (const t of BT_TRADES) { eq += t.pnl; equity.push({ time: t.exit_time, equity: eq }); }
    return { bars: 2880, minute_bars: 43200, elapsed_ms: 412, realism: { spread: 'fixed', fills: 'bars', magnifier: true },
      metrics: { net: eq - 10000, net_pct: (eq - 10000) / 100, trades: 24, win_rate: 79.2, profit_factor: 2.41, avg_r: 0.38, max_dd: 64, max_dd_pct: 0.64, expectancy: (eq - 10000) / 24, longest_losing_streak: 1 },
      trades: BT_TRADES, equity, costs: { spread: 18.0, commission: 8.64, slippage: 2.4, swap: -1.8, total: 27.24, share_of_gross_pct: 7.9 } };
  }
  if (path === '/backtest/repaint') return { ok: true, summary: 'No repaint found in 40 checks (mock)', checks: 40, changed: [], warmup: { needed_bars: 50 } };
  if (path === '/backtest/montecarlo') return { prob_loss: 4.2, prob_dd_limit: 0.8, dd_limit_pct: 20, prob_target_first: null, basis: 'r',
    paths: Array.from({ length: 40 }, (_, k) => Array.from({ length: 25 }, (_, i) => 10000 + i * (9 + (k % 9) - 4) * 2)),
    median_path: Array.from({ length: 25 }, (_, i) => 10000 + i * 18),
    final_return_pct: { 5: -1.2, 25: 1.8, 50: 4.4, 75: 7.1, 95: 11.6 },
    max_dd_pct: { 5: 0.4, 25: 0.9, 50: 1.6, 75: 2.8, 95: 5.2 },
    losing_streak: { 5: 1, 25: 2, 50: 3, 75: 4, 95: 6 } };
  if (path === '/backtest/optimize') {
    const params = body?.optimize?.params || [{ path: 'stop.atr', values: [1, 1.5, 2] }];
    if (body?.optimize?.mode === 'walk_forward') return { mode: 'walk_forward',
      out_of_sample: { net: 96.4, net_pct: 0.96, trades: 18, profit_factor: 1.62 }, efficiency_pct: 64,
      equity: Array.from({ length: 10 }, (_, i) => ({ time: NOW - (10 - i) * D, equity: 10000 + i * 11 })),
      folds: [1, 2, 3, 4].map((fold) => ({ fold, params: { [params[0].path]: params[0].values[fold % params[0].values.length] },
        in_sample: { net_pct: 1.4 }, out_of_sample: { net_pct: 0.3, trades: 5 } })) };
    const axes = params.map((x) => x.values);
    const rows = [];
    for (const a of axes[0]) for (const b of axes[1] || [undefined]) {
      const score = 120 - Math.abs(a - 1.5) * 60 - (b ? Math.abs(b - 2) * 25 : 0);
      rows.push({ params: b === undefined ? { [params[0].path]: a } : { [params[0].path]: a, [params[1].path]: b },
        score, metrics: { net: score, profit_factor: 1.8, max_dd_pct: 0.7, trades: 24, expectancy: 5, avg_r: 0.3, win_rate: 62, sharpe_per_trade: 0.21 } });
    }
    return { mode: 'sweep', params: params.map((x) => x.path), axes, rows };
  }
  if (path === '/journal/missed' && body) return { id: 99, account_id: body.account_id, symbol: body.symbol, side: body.side,
    time_ms: body.time_ms, timeframe: body.timeframe, playbook: body.playbook, entry: body.entry, sl: body.sl, tp: body.tp,
    reason: body.reason, notes: body.notes, outcome: { result: 'tp', r: 1.5, detail: 'TP reached first (mock bars)' } };
  if (/^\/forward\/[^/]+\/compare$/.test(path)) return { ready: true, same: true, matched: 6, signal_mismatch_count: 0,
    signal_mismatches: [], forward: { net: 41.2, trades: 6 }, backtest: { net: 41.2, trades: 6 } };
  if (/^\/forward\/[^/]+$/.test(path)) return { id: path.split('/').pop(), strategy_name: 'EMA cross (mock)', bars: 384,
    metrics: { trades: 6, net: 41.2, win_rate: 66.7, profit_factor: 2.1, max_dd_pct: 0.4 }, open_trade: null,
    trades: BT_TRADES.slice(0, 6).map((t) => ({ ...t, paper: null })) };
  if (path === '/forward' && body) return { id: 'fw-new', status: 'running', mode: body.mode };
  if (path === '/forward') return { tests: [
    { id: 'fw1', name: 'EMA cross shadow (mock)', symbol: 'XAUUSD', timeframe: '15', mode: 'shadow', status: 'running', start_bar: NOW - 4 * D, last_bar: NOW - 12 * 60_000, metrics: { trades: 6, net: 41.2 }, open_trade: null, error: null },
    { id: 'fw2', name: 'ORB paper (mock)', symbol: 'EURUSD', timeframe: '15', mode: 'paper', status: 'stopped', start_bar: NOW - 9 * D, last_bar: NOW - 2 * D, metrics: { trades: 11, net: -18.4 }, open_trade: null, error: null },
  ] };
  return {};
}
function startMockEngine() {
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    mockHits.set(u.pathname, (mockHits.get(u.pathname) || 0) + 1);
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS,PATCH' });
      res.end(req.method === 'OPTIONS' ? '' : JSON.stringify(mockBody(u.pathname, u.searchParams, body)));
    });
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (obj) => {
      const p = Buffer.from(JSON.stringify(obj));
      const head = p.length < 126 ? Buffer.from([0x81, p.length])
        : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, p]));
    };
    send({ type: 'account', account: ACCOUNT, positions: [], pendings: [] });
    const tick = () => { for (const [sym, base] of Object.entries(SYMBOLS)) {
      const bid = base + Math.sin(Date.now() / 7000 + sym.length) * base * 0.0004;
      send({ type: 'tick', account_id: ACCOUNT.id, symbol: sym, bid, ask: bid + (SPREAD[sym] ?? 0.01), time_ms: Date.now() });
    } };
    tick(); const iv = setInterval(tick, 900);
    socket.on('data', (buf) => { if ((buf[0] & 0x0f) === 0x8) socket.end(); });
    socket.on('close', () => clearInterval(iv));
    socket.on('error', () => clearInterval(iv));
  });
  return new Promise((res) => server.listen(ENGINE_PORT, '127.0.0.1', () => res(server)));
}

// ---------------------------------------------------------------- CDP client (gate pattern)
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
  async waitFor(expression, timeoutMs = 45000, label = expression) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (await this.evalJs(`!!(${expression})`)) return; await sleep(250); }
    throw new Error(`timeout waiting for ${label}`);
  }
}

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
  for (const el of document.querySelectorAll('button, a, td, th, label, .chip, .muted, p, span, b, small')) {
    const text = (el.childNodes.length && [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()))
      ? el.textContent.trim().slice(0, 40) : '';
    if (!text || !vis(el)) continue;
    const fgS = getComputedStyle(el).color, fg = parse(fgS), bg = bgOf(el);
    const fgC = fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3]));
    const ratio = (Math.max(lum(fgC), lum(bg)) + 0.05) / (Math.min(lum(fgC), lum(bg)) + 0.05);
    if (ratio < 3) lowContrast.push({ text, ratio: +ratio.toFixed(2), fg: fgS, bg: 'rgb(' + bg.map(Math.round).join(',') + ')' });
    if (lowContrast.length >= 12) break;
  }
  const dialogs = [...document.querySelectorAll('[role="dialog"]')]
    .map(el => { const r = vis(el); return r && { label: el.getAttribute('aria-label') || el.className,
      offscreen: r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1,
      rect: [r.left, r.top, r.right, r.bottom].map(Math.round) }; }).filter(Boolean);
  return { innerWidth, scrollWidth: document.documentElement.scrollWidth,
    overflowX: document.documentElement.scrollWidth > innerWidth + 1,
    bodyText: document.body.innerText.slice(0, 6000), dialogs, lowContrast };
})()`;

async function main() {
  const chrome = findChrome();
  if (!chrome) { console.error('FAIL: no Chrome/Chromium found — set CHROME_PATH.'); process.exit(2); }
  mkdirSync(OUT, { recursive: true });
  if (!existsSync(join(ROOT, 'desktop/public/pine-worker.js')))
    execFileSync(process.execPath, [join(ROOT, 'desktop/scripts/extract-pine-worker.mjs')], { cwd: join(ROOT, 'desktop'), stdio: 'inherit' });
  const engine = await startMockEngine();
  const viteArgs = process.env.TT_PANELS_PREVIEW
    ? ['preview', '--port', String(VITE_PORT), '--strictPort', '--host', '127.0.0.1']
    : ['--port', String(VITE_PORT), '--strictPort', '--host', '127.0.0.1'];
  const vite = spawn(process.execPath,
    [join(ROOT, 'desktop/node_modules/vite/bin/vite.js'), ...viteArgs],
    { cwd: join(ROOT, 'desktop'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' } });
  let viteLog = ''; vite.stdout.on('data', (d) => (viteLog += d)); vite.stderr.on('data', (d) => (viteLog += d));
  const profile = join(tmpdir(), `tt-panels-profile-${process.pid}`);
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--hide-scrollbars',
    '--renderer-process-limit=1', '--disable-extensions', '--mute-audio', '--js-flags=--max-old-space-size=512',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => { try { browser.kill(); } catch {} try { vite.kill(); } catch {} engine.close(); };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  try {
    let appUp = false;
    for (let i = 0; i < 240 && !appUp; i++) { await sleep(500);
      appUp = await fetch(`http://127.0.0.1:${VITE_PORT}/`).then((r) => r.ok).catch(() => false); }
    if (!appUp) throw new Error('vite did not start:\n' + viteLog.slice(-2000));
    const wsUrl = await new Promise((res, rej) => { let buf = '';
      browser.stderr.on('data', (d) => { buf += d;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
      browser.on('exit', (code) => rej(new Error(`chrome exited (${code})`)));
      setTimeout(() => rej(new Error('chrome devtools endpoint timeout')), 30000); });
    const port = new URL(wsUrl).port;
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new Cdp(ws);
    const pageErrors = [], consoleErrors = [], stepErrors = [], shots = [];
    await cdp.call('Page.enable'); await cdp.call('Runtime.enable');
    const drain = () => { for (const e of cdp.events.splice(0)) {
      if (e.method === 'Runtime.exceptionThrown')
        pageErrors.push(e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
      if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
        consoleErrors.push(e.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300));
    } };
    const goto = async (workspace, theme = 'dark') => {
      await cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: `
        try { localStorage.clear();
          localStorage.setItem('tt.onboarding.v1', JSON.stringify({ version: 99, dismissedAt: Date.now() }));
          localStorage.setItem('tt.startupSeen', '9999999999999');
          localStorage.setItem('tt.theme', '${theme}'); localStorage.setItem('tt.account', 'mock-paper');
          localStorage.setItem('tt.symbol', 'XAUUSD'); localStorage.setItem('tt.tf', '15');
          localStorage.setItem('tt.bt.tab', 'rules');
        } catch (e) {}` });
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
      await cdp.call('Page.navigate', { url: `http://127.0.0.1:${VITE_PORT}/?port=${ENGINE_PORT}&token=<redacted>&workspace=${workspace}` });
      try { await cdp.waitFor(`document.querySelector('.topbar')`, 180000, 'topbar'); }
      catch (e) {
        const dump = await cdp.evalJs(`document.documentElement.outerHTML.slice(0, 1200)`).catch(() => '(no DOM)');
        throw new Error(`${e.message}; page: ${dump}; vite tail: ${viteLog.slice(-600)}`);
      }
      await cdp.waitFor(`document.body.innerText.includes('Paper (mock)')`, 90000, 'mock account');
      await sleep(1800); drain();
    };
    const click = async (expr, label, waitExpr = null) => {
      const pt = await cdp.evalJs(`(() => { let el = null; try { el = ${expr}; } catch { return null; } if (!el) return null;
        el.scrollIntoView?.({ block: 'nearest' });
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!pt) { stepErrors.push(`click target not found: ${label}`); console.error('STEP FAIL', label); return false; }
      await sleep(200);
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp.call('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      if (waitExpr) { try { await cdp.waitFor(waitExpr, 20000, label); }
        catch { stepErrors.push(`after clicking ${label}: ${waitExpr} never appeared`); } }
      await sleep(900); drain(); return true;
    };
    const dockTab = (label) => `[...document.querySelectorAll('.dv-tab')].find(e => e.textContent.trim().startsWith(${JSON.stringify(label)}))`;
    const btnText = (label, scope = 'document') => `[...${scope}.querySelectorAll('button')].find(e => e.textContent.trim() === ${JSON.stringify(label)} && e.getClientRects().length)`;
    const shoot = async (name, expectText = []) => {
      await sleep(450);
      const probe = await cdp.evalJs(PROBE); drain();
      const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(data, 'base64'), file = `${name}-1600x950.png`;
      writeFileSync(join(OUT, file), buf);
      const hard = [], warn = [];
      if (probe.overflowX) hard.push(`horizontal overflow: scrollWidth ${probe.scrollWidth} > viewport ${probe.innerWidth}`);
      for (const d of probe.dialogs) if (d.offscreen) hard.push(`dialog off-screen: ${d.label} ${JSON.stringify(d.rect)}`);
      if (/Cannot reach the engine/.test(probe.bodyText)) hard.push('engine-unreachable copy on screen');
      for (const s of expectText) if (!probe.bodyText.includes(s)) hard.push(`expected text not on screen: "${s}"`);
      for (const c of probe.lowContrast) warn.push(`contrast ${c.ratio}:1 on "${c.text}" (${c.fg} on ${c.bg})`);
      shots.push({ file, bytes: buf.length, hard, warn });
      console.log(`${hard.length ? 'FAIL' : warn.length ? 'WARN' : 'OK  '} ${file} ${(buf.length / 1024).toFixed(0)}KB`
        + (hard.length ? '\n     ' + hard.join('\n     ') : '') + (warn.length ? `\n     ${warn.length} warning(s): ${warn.slice(0, 3).join(' | ')}` : ''));
    };

    // ---- chart workspace: journal (all tabs + editor), alerts (+ editor), strategy tester
    await goto('chart');
    await click(dockTab('Journal'), 'Journal dock tab', `document.body.innerText.includes('London sweep')`);
    await shoot('journal-trades', ['Tilt today', 'London sweep', 'Export CSV']);
    await click(btnText('Calendar', `document.querySelector('.journal')`), 'Journal Calendar', `document.querySelector('.jr-cal')`);
    await shoot('journal-calendar', ['Month net', 'Green / red days']);
    await click(btnText('Breakdown', `document.querySelector('.journal')`), 'Journal Breakdown', `document.querySelector('.jr-break')`);
    await shoot('journal-breakdown', ['London sweep', 'Net P/L']);
    await click(btnText('Weekly review', `document.querySelector('.journal')`), 'Journal review', `document.body.innerText.includes('Plan followed')`);
    await shoot('journal-review', ['Plan followed', 'Tilt by day']);
    await click(btnText('Missed', `document.querySelector('.journal')`), 'Journal missed', `document.body.innerText.includes('Would win')`);
    await shoot('journal-missed', ['Would win', 'Log a missed trade']);
    await click(btnText('Playbooks', `document.querySelector('.journal')`), 'Journal playbooks', `document.querySelector('.jr-books')`);
    await shoot('journal-playbooks', ['Gold sweep', 'Save playbooks']);
    await click(btnText('Trades', `document.querySelector('.journal')`), 'Journal trades again', `document.querySelector('.jr-trades tbody tr.clickable')`);
    await click(`document.querySelector('.jr-trades tbody tr.clickable')`, 'Trade row editor', `document.querySelector('.jr-modal')`);
    await shoot('journal-trade-editor', ['Kept of MFE', 'Playbook']);
    await cdp.evalJs(`document.querySelector('.jr-modal .x')?.click()`); await sleep(600);

    await click(dockTab('Alerts'), 'Alerts dock tab', `document.body.innerText.includes('Gold above 2675')`);
    await shoot('alerts', ['Gold above 2675', 'Paused idea', 'Log']);
    await click(btnText('+ New alert'), 'New alert', `document.querySelector('[aria-labelledby="alert-editor-h"]')`);
    await shoot('alerts-editor', ['New alert on XAUUSD', 'off by default']);
    await cdp.evalJs(`[...document.querySelectorAll('button')].find(e => e.textContent.trim() === 'Cancel')?.click()`); await sleep(600);

    await click(dockTab('Strategy tester'), 'Tester dock tab', `document.body.innerText.includes('Forward tests')`);
    await shoot('tester-rules', ['Run backtest', 'Forward tests', 'Check repaint']);
    await click(btnText('Run backtest'), 'Run backtest', `document.querySelector('.bt-result')`);
    await cdp.evalJs(`document.querySelector('.bt-result')?.scrollIntoView({ block: 'start' })`); await sleep(500);
    await shoot('tester-result', ['Profit factor', 'Spread paid', 'Monte Carlo']);
    await click(btnText('Check repaint / look-ahead'), 'Repaint check', `document.querySelector('.repaint-result')`);
    await cdp.evalJs(`document.querySelector('.repaint-result')?.scrollIntoView({ block: 'center' })`); await sleep(500);
    await shoot('tester-research-repaint', ['No repaint found', 'Forward tests']);
    await click(btnText('Pine editor', `document.querySelector('.tester')`), 'Pine tab', `document.querySelector('.pine-wrap')`);
    await shoot('tester-pine', ['Add to chart', 'Repaint check']);

    // ---- market workspace: screener, news, calendar, strength, derivs
    await goto('market');
    await cdp.waitFor(`document.body.innerText.includes('Fed officials')`, 90000, 'news loaded').catch(() => stepErrors.push('news did not load in market workspace'));
    await click(dockTab('Screener'), 'Screener dock tab', `document.body.innerText.includes('Strong buy')`);
    await shoot('market-screener-news', ['Screener', 'News', 'Strong buy']);
    await click(dockTab('Calendar'), 'Calendar dock tab', `document.body.innerText.includes('ForexFactory')`);
    await shoot('market-calendar', ['Core CPI', 'ForexFactory weekly feed']);
    await click(dockTab('Crypto derivatives'), 'Derivs dock tab', `document.body.innerText.includes('Binance USD-M')`);
    await shoot('market-derivs', ['Binance USD-M', 'Open interest']);
    await click(dockTab('Alerts'), 'Market alerts tab', `document.body.innerText.includes('New alert')`);
    await shoot('market-alerts-news', ['Gold above 2675']);

    // ---- tech workspace: technicals gauge/research
    await goto('tech');
    await cdp.waitFor(`document.body.innerText.includes('Oscillators')`, 90000, 'technicals loaded').catch(() => stepErrors.push('technicals did not load'));
    await sleep(1200);
    await shoot('technicals', ['Oscillators', 'Moving averages', 'Pivots (yesterday)', 'not advice']);

    // ---- quant workspace: tester + screener + journal together
    await goto('quant');
    await cdp.waitFor(`document.body.innerText.includes('Forward tests')`, 90000, 'quant tester loaded').catch(() => stepErrors.push('quant tester did not load'));
    await sleep(1200);
    await shoot('quant-tester-screener', ['Strategy tester', 'Screener']);

    // ---- exhaustive interaction sweep (Boss clarification 2026-12-23):
    // inventory every interactive element in scope, click-test each distinct
    // control headless against the mock. Destructive actions run only against
    // mock data with confirm() stubbed true; no order control is ever touched.
    const inventory = [], steps = [];
    const inv = async (label, scope) => {
      const items = await cdp.evalJs(`(() => {
        const root = ${scope}; if (!root) return [];
        return [...root.querySelectorAll('button, a[href], input, select, textarea, [role="tab"], [role="radio"], [role="option"], tr.clickable')]
          .filter((el) => el.offsetParent || el.getClientRects().length)
          .map((el) => ({ tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || el.getAttribute('role') || '',
            label: (el.getAttribute('aria-label') || el.textContent || el.placeholder || el.value || '').trim().slice(0, 60),
            disabled: !!el.disabled }));
      })()`);
      inventory.push({ label, count: items.length, items });
      console.log(`INVENTORY ${label}: ${items.length} interactive elements`);
      return items;
    };
    const act = async (name, expr, waitExpr = null) => {
      try {
        const ok = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return false;
          el.scrollIntoView?.({ block: 'nearest' }); el.click(); return true; })()`);
        if (!ok) { steps.push({ name, ok: false, error: 'element not found' }); console.log('STEP FAIL', name); return false; }
        await sleep(300);
        if (waitExpr) await cdp.waitFor(waitExpr, 30000, name);
        steps.push({ name, ok: true }); drain(); return true;
      } catch (e) {
        steps.push({ name, ok: false, error: String(e.message || e).slice(0, 160) });
        console.log('STEP FAIL', name, e.message); drain(); return false;
      }
    };
    const setVal = async (name, expr, value) => {
      try {
        const ok = await cdp.evalJs(`(() => { const el = ${expr}; if (!el) return false;
          const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype
            : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
        await sleep(300);
        steps.push({ name, ok: !!ok, ...(ok ? {} : { error: 'element not found' }) });
        if (!ok) console.log('STEP FAIL', name);
        drain(); return !!ok;
      } catch (e) { steps.push({ name, ok: false, error: String(e.message || e).slice(0, 160) }); return false; }
    };
    const byText = (label, scope = 'document') =>
      `[...${scope}.querySelectorAll('button')].find(e => e.textContent.trim() === ${JSON.stringify(label)} && e.getClientRects().length)`;
    const byLabel = (label, scope = 'document') =>
      `${scope}.querySelector('[aria-label=${JSON.stringify(label)}]')`;

    await goto('chart');
    await cdp.evalJs(`window.confirm = () => true`);
    await cdp.waitFor(dockTab('Journal'), 60000, 'journal dock tab').catch(() => {});
    await click(dockTab('Journal'), 'Journal for sweep', `document.querySelector('.jr-trades tbody tr.clickable')`);
    await inv('journal-trades', `document.querySelector('.journal')`);
    await act('journal: tilt expand', `document.querySelector('.jx-tilt-head')`, `document.querySelector('.jx-tilt-body')`);
    await act('journal: Sync', byText('Sync', `document.querySelector('.journal')`));
    await act('journal: Export CSV', byText('Export CSV', `document.querySelector('.journal')`));
    await act('journal: Import statement opens', byText('Import statement', `document.querySelector('.journal')`), `document.querySelector('.jr-modal')`);
    await inv('journal-import-modal', `document.querySelector('.jr-modal')`);
    await act('journal: import cancel', byText('Cancel', `document.querySelector('.jr-modal')`));
    await setVal('journal: source select to imported', byLabel('Journal source'), 'import:Exness Dec (mock)');
    await setVal('journal: source select back to active', byLabel('Journal source'), 'mock-paper');
    await act('journal tab: Calendar', byText('Calendar', `document.querySelector('.journal')`), `document.querySelector('.jr-cal')`);
    await inv('journal-calendar', `document.querySelector('.journal')`);
    await act('journal calendar: previous month', byLabel('Previous month'));
    await act('journal calendar: next month', byLabel('Next month'));
    await act('journal calendar: This month', byText('This month', `document.querySelector('.journal')`));
    await act('journal calendar: day with trades filters trades', `document.querySelector('.jr-day.has')`, `document.querySelector('.jr-chip.on')`);
    await act('journal: clear day filter', `document.querySelector('.jr-chip.on')`);
    await act('journal tab: Breakdown', byText('Breakdown', `document.querySelector('.journal')`), `document.querySelector('.jr-break')`);
    for (const g of ['Setup', 'Symbol', 'Weekday', 'Hour', 'Side', 'Plan'])
      await act(`journal breakdown group: ${g}`, byText(g, `document.querySelector('.journal')`));
    await setVal('journal breakdown period: Last 30 days', byLabel('Period'), '30');
    await act('journal tab: Weekly review', byText('Weekly review', `document.querySelector('.journal')`), `document.body.innerText.includes('Plan followed')`);
    await inv('journal-review', `document.querySelector('.journal')`);
    await act('journal review: select running week', `document.querySelector('.jx-weeks li')`);
    await act('journal review: Rebuild', byText('Rebuild', `document.querySelector('.journal')`));
    await act('journal tab: Missed', byText('Missed', `document.querySelector('.journal')`), `document.querySelector('.jx-missed-table')`);
    await inv('journal-missed', `document.querySelector('.journal')`);
    await act('journal missed: Check (re-evaluate)', byText('Check', `document.querySelector('.journal')`));
    await act('journal missed: Log a missed trade opens', byText('Log a missed trade', `document.querySelector('.journal')`), `document.querySelector('.jr-modal')`);
    await inv('journal-missed-editor', `document.querySelector('.jr-modal')`);
    await act('journal missed editor: Sell side', byText('Sell', `document.querySelector('.jr-modal')`));
    await setVal('journal missed editor: stop loss', `[...document.querySelectorAll('.jr-modal label')].find(l => l.textContent.startsWith('Stop loss'))?.querySelector('input')`, '2653');
    await setVal('journal missed editor: take profit', `[...document.querySelectorAll('.jr-modal label')].find(l => l.textContent.startsWith('Take profit'))?.querySelector('input')`, '2631');
    await act('journal missed editor: Save and check', byText('Save and check', `document.querySelector('.jr-modal')`), `document.querySelector('.jx-result')`);
    await act('journal missed result: Done', byText('Done', `document.querySelector('.jr-modal')`));
    await act('journal missed: Edit opens', byText('Edit', `document.querySelector('.journal')`), `document.querySelector('.jr-modal')`);
    await act('journal missed editor: Cancel', byText('Cancel', `document.querySelector('.jr-modal')`));
    await act('journal missed: Delete (mock, confirm stubbed)', `document.querySelector('.jx-missed-table .x')`);
    await act('journal tab: Playbooks', byText('Playbooks', `document.querySelector('.journal')`), `document.querySelector('.jr-books')`);
    await inv('journal-playbooks', `document.querySelector('.journal')`);
    await act('journal playbooks: select second', `document.querySelectorAll('.jr-book-list li')[1]`);
    await act('journal playbooks: New playbook', byText('New playbook', `document.querySelector('.journal')`));
    await setVal('journal playbooks: new rule text', byLabel('New rule'), 'Mock rule from audit');
    await act('journal playbooks: Add rule', byText('Add rule', `document.querySelector('.journal')`));
    await act('journal playbooks: remove rule', byLabel('Remove rule 1'));
    await act('journal playbooks: Save playbooks', byText('Save playbooks', `document.querySelector('.journal')`));
    await act('journal playbooks: Delete playbook (mock)', byText('Delete playbook', `document.querySelector('.journal')`));
    await act('journal tab: Trades', byText('Trades', `document.querySelector('.journal')`), `document.querySelector('.jr-trades tbody tr.clickable')`);
    await act('journal: trade row opens editor', `document.querySelector('.jr-trades tbody tr.clickable')`, `document.querySelector('.jr-modal')`);
    await inv('journal-trade-editor', `document.querySelector('.jr-modal')`);
    await act('journal editor: checklist toggle', `document.querySelector('.jr-checkrow input')`);
    await act('journal editor: plan No', byText('No', `document.querySelector('.jr-modal')`));
    await act('journal editor: mistake chip', byText('early exit', `document.querySelector('.jr-modal')`));
    await act('journal editor: rating 4 stars', byLabel('4 of 5', `document.querySelector('.jr-modal')`));
    await setVal('journal editor: emotion', `[...document.querySelectorAll('.jr-modal label')].find(l => l.textContent.startsWith('Emotion'))?.querySelector('select')`, 'confident');
    await act('journal editor: Add screenshot (mock chart)', byText('Add screenshot', `document.querySelector('.jr-modal')`));
    await act('journal editor: auto-shots toggle', `document.querySelector('.jx-auto input')`);
    await act('journal editor: Save', byText('Save', `document.querySelector('.jr-modal')`));
    await sleep(600);

    await click(dockTab('Alerts'), 'Alerts for sweep', `document.body.innerText.includes('New alert')`);
    await inv('alerts', `document.querySelector('.alerts-panel')`);
    await act('alerts: Pause first', byText('Pause', `document.querySelector('.alerts-panel')`));
    await act('alerts: Resume paused', byText('Resume', `document.querySelector('.alerts-panel')`));
    await act('alerts: Edit opens', byText('Edit', `document.querySelector('.alerts-panel')`), `document.querySelector('[aria-labelledby="alert-editor-h"]')`);
    await inv('alerts-editor-edit', `document.querySelector('[aria-labelledby="alert-editor-h"]')`);
    await act('alerts editor: Cancel', byText('Cancel', `document.querySelector('[aria-labelledby="alert-editor-h"]')`));
    await act('alerts: New alert opens', byText('+ New alert'), `document.querySelector('[aria-labelledby="alert-editor-h"]')`);
    for (const k of ['Price', 'RSI', 'EMA cross', 'Drawing', 'Advanced JSON', 'Conditions'])
      await act(`alerts editor kind: ${k}`, byText(k, `document.querySelector('[aria-labelledby="alert-editor-h"]')`));
    await act('alerts editor: Add condition', byText('+ Add condition', `document.querySelector('[aria-labelledby="alert-editor-h"]')`));
    await act('alerts editor: remove condition', byLabel('Remove condition', `document.querySelector('[aria-labelledby="alert-editor-h"]')`));
    await act('alerts editor kind: Price again', byText('Price', `document.querySelector('[aria-labelledby="alert-editor-h"]')`));
    await act('alerts editor: Create with empty price is refused', byText('Create', `document.querySelector('[aria-labelledby="alert-editor-h"]')`),
      `document.body.innerText.includes('Price needs a number')`);
    await setVal('alerts editor: price value', `[...document.querySelectorAll('[role="dialog"] label')].find(l => l.textContent.startsWith('Price'))?.querySelector('input')`, '2675');
    await act('alerts editor: Telegram delivery reveals chat id', `[...document.querySelectorAll('[role="dialog"] label.inline')].find(l => l.textContent.includes('Telegram'))?.querySelector('input')`,
      `document.body.innerText.includes('Telegram chat id')`);
    await act('alerts editor: Webhook delivery reveals URL', `[...document.querySelectorAll('[role="dialog"] label.inline')].find(l => l.textContent.includes('Webhook'))?.querySelector('input')`,
      `document.body.innerText.includes('Webhook URL')`);
    await act('alerts editor: Telegram off again', `[...document.querySelectorAll('[role="dialog"] label.inline')].find(l => l.textContent.includes('Telegram'))?.querySelector('input')`);
    await act('alerts editor: Webhook off again', `[...document.querySelectorAll('[role="dialog"] label.inline')].find(l => l.textContent.includes('Webhook'))?.querySelector('input')`);
    await act('alerts editor: Create valid alert (mock)', byText('Create', `document.querySelector('[aria-labelledby="alert-editor-h"]')`));
    await sleep(600);
    await act('alerts: Delete (mock, confirm stubbed)', `document.querySelector('.alerts-panel .x')`);

    await click(dockTab('Strategy tester'), 'Tester for sweep', `document.querySelector('.tester')`);
    await inv('tester-rules', `document.querySelector('.tester')`);
    await setVal('tester: template select', byLabel('Rule strategy template'), await cdp.evalJs(`document.querySelector('[aria-label="Rule strategy template"] option:nth-child(2)')?.value || ''`));
    await setVal('tester: spread mode variable', byLabel('Spread mode'), 'variable');
    await setVal('tester: fills ticks', byLabel('Fill mode'), 'ticks');
    await act('tester: bar magnifier toggle', `[...document.querySelectorAll('.tester label.inline')].find(l => l.textContent.includes('Bar magnifier'))?.querySelector('input')`);
    await act('tester: Run backtest', byText('Run backtest', `document.querySelector('.tester')`), `document.querySelector('.bt-result')`);
    await inv('tester-result', `document.querySelector('.tester')`);
    await setVal('tester MC: method shuffle', `document.querySelector('.mc select')`, 'shuffle');
    await act('tester MC: Run 2,000 paths', byText('Run 2,000 paths', `document.querySelector('.tester')`), `document.querySelector('.mc-table')`);
    await act('tester optimize: Run sweep', byText('Run sweep', `document.querySelector('.tester')`), `document.querySelector('table.heat')`);
    await act('tester optimize: heat cell copies settings', `document.querySelector('table.heat .heat-pick:not(:disabled)')`);
    await setVal('tester optimize: mode walk-forward', byLabel('Optimize mode'), 'walk_forward');
    await act('tester optimize: Run walk-forward', byText('Run walk-forward', `document.querySelector('.tester')`),
      `document.body.innerText.includes('Out-of-sample net')`);
    await act('tester research: Check repaint / look-ahead', byText('Check repaint / look-ahead', `document.querySelector('.tester')`),
      `document.querySelector('.repaint-result')`);
    await setVal('tester forward: mode select (shadow)', `[...document.querySelectorAll('.tester select')].find(s => [...s.options].some(o => o.value === 'shadow'))`, 'shadow');
    await act('tester forward: Start forward test (mock shadow)', byText('Start forward test', `document.querySelector('.tester')`));
    await act('tester forward: expand first test', `document.querySelector('.fw-table .link')`, `document.querySelector('.fw-detail')`);
    await act('tester forward: Compare', byText('Compare', `document.querySelector('.tester')`),
      `document.body.innerText.includes('agree')`);
    await act('tester forward: Stop running', byText('Stop', `document.querySelector('.tester')`));
    await act('tester forward: Resume stopped', byText('Resume', `document.querySelector('.tester')`));
    await act('tester forward: Delete (mock, confirm stubbed)', byText('Delete', `document.querySelector('.tester')`));
    await act('tester: Data manager link', byText('Data manager', `document.querySelector('.tester')`));
    await click(dockTab('Strategy tester'), 'Tester back after data manager', `document.querySelector('.tester')`);
    await act('tester tab: Pine editor', byText('Pine editor', `document.querySelector('.tester')`), `document.querySelector('.pine-wrap')`);
    await inv('tester-pine', `document.querySelector('.tester')`);
    await setVal('tester pine: library select', byLabel('Pine library'),
      await cdp.evalJs(`document.querySelector('[aria-label="Pine library"] optgroup option')?.value || ''`));
    await act('tester pine: Add to chart (mock bars)', byText('Add to chart', `document.querySelector('.tester')`));
    await sleep(2500);
    await act('tester pine: Remove from chart', byText('Remove from chart', `document.querySelector('.tester')`));
    await act('tester pine: Check repaint', byText('Check repaint', `document.querySelector('.tester')`), `document.querySelector('.repaint-result')`);

    await goto('market');
    await cdp.evalJs(`window.confirm = () => true`);
    await cdp.waitFor(`document.body.innerText.includes('Fed officials')`, 90000, 'news for sweep').catch(() => {});
    await inv('market-news', `[...document.querySelectorAll('.table-panel')].find(e => e.querySelector('.news'))`);
    await setVal('news: filter gold', byLabel('Filter headlines'), 'gold');
    await setVal('news: filter cleared', byLabel('Filter headlines'), '');
    await setVal('news: currency USD', byLabel('News currency'), 'USD');
    await setVal('news: currency all', byLabel('News currency'), '');
    await setVal('news: importance high', byLabel('News importance'), 'high');
    await setVal('news: importance all', byLabel('News importance'), '');
    await act('news: Refresh', `[...document.querySelectorAll('.table-panel')].find(e => e.querySelector('.news'))?.querySelector('.panel-bar button')`);
    steps.push({ name: 'news: headline link present (external click not taken)', ok: await cdp.evalJs(`!!document.querySelector('.news-item[href]')`) });
    await click(dockTab('Screener'), 'Screener for sweep', `document.body.innerText.includes('Rating is an indicator vote')`);
    await inv('screener', `[...document.querySelectorAll('.table-panel')].find(e => e.innerText.includes('Rating is an indicator vote'))`);
    for (const h of ['Symbol', 'Last', 'Chg %', 'ATR %', 'RSI', 'Rating'])
      await act(`screener sort: ${h}`, `[...document.querySelectorAll('th .th-sort')].find(e => e.textContent.trim().startsWith(${JSON.stringify(h)}))`);
    await setVal('screener: timeframe 15', byLabel('Screener timeframe'), '15');
    await setVal('screener: condition JSON', byLabel('Optional condition JSON'), '{"left":{"ind":"rsi","len":14},"op":"<","right":60}');
    await act('screener: Scan with condition', byText('Scan'));
    await act('screener: row click opens chart symbol', `document.querySelector('.table-panel tbody tr.clickable')`);
    await click(dockTab('Calendar'), 'Calendar for sweep', `document.body.innerText.includes('ForexFactory')`);
    await inv('calendar', `[...document.querySelectorAll('.table-panel')].find(e => e.innerText.includes('ForexFactory'))`);
    await setVal('calendar: impact High', byLabel('Calendar impact'), 'High');
    await setVal('calendar: currency USD', byLabel('Calendar currency'), 'USD');
    await setVal('calendar: currency all', byLabel('Calendar currency'), '');
    await act('calendar: Refresh', `[...document.querySelectorAll('.table-panel')].find(e => e.innerText.includes('ForexFactory'))?.querySelector('.panel-bar button')`);
    await inv('strength', `[...document.querySelectorAll('.table-panel')].find(e => e.querySelector('.strength'))`);
    await setVal('strength: timeframe 60', byLabel('Strength timeframe'), '60');
    await act('strength: heat cell opens chart symbol', `document.querySelector('.heat-cell')`);
    await click(dockTab('Crypto derivatives'), 'Derivs for sweep', `document.body.innerText.includes('Binance USD-M')`);
    await inv('derivs', `[...document.querySelectorAll('.table-panel')].find(e => e.querySelector('.derivs-table'))`);
    await setVal('derivs: period 4h', byLabel('Derivatives period'), '4h');
    await setVal('derivs: symbols edit (debounced)', byLabel('Binance USD-M symbols, comma separated'), 'BTCUSDT,ETHUSDT');
    await sleep(1200);

    await goto('tech');
    await cdp.waitFor(`document.body.innerText.includes('Oscillators')`, 90000, 'technicals for sweep').catch(() => {});
    await inv('technicals', `document.querySelector('.technicals')`);
    for (const tf of ['1m', '1D', '1h'])
      await act(`technicals timeframe: ${tf}`, `[...document.querySelectorAll('.tf-tabs button')].find(e => e.textContent.trim() === ${JSON.stringify(tf)})`);
    await act('technicals: MTF cell click', `document.querySelector('.mtf-cell')`);
    drain();
    const stepFails = steps.filter((x) => !x.ok);
    console.log(`INTERACTIONS: ${steps.length - stepFails.length}/${steps.length} passed, inventory surfaces=${inventory.length}, elements=${inventory.reduce((a, x) => a + x.count, 0)}`);
    if (stepFails.length) console.log('STEP FAILURES:', stepFails.map((x) => `${x.name} (${x.error || 'assert'})`).join(' | '));

    // ---- light theme spot check (journal + market)
    await goto('chart', 'light');
    await click(dockTab('Journal'), 'Journal light', `document.querySelector('.journal')`);
    await shoot('journal-trades-light', ['Tilt today']);
    drain();

    const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim(); } catch { return 'unknown'; } })();
    const hardTotal = shots.reduce((a, s) => a + s.hard.length, 0) + pageErrors.length + stepErrors.length + steps.filter((x) => !x.ok).length;
    const warnTotal = shots.reduce((a, s) => a + s.warn.length, 0);
    const report = { generatedAt: new Date().toISOString(), commit, chrome,
      dataSource: 'MOCK engine (in-process, deterministic) — layout evidence only, no order placed',
      viewport: '1600x950', shots, pageErrors, consoleErrors: [...new Set(consoleErrors)].slice(0, 20),
      stepErrors, inventory, steps, mockRoutesHit: Object.fromEntries([...mockHits].sort()), hardTotal, warnTotal,
      verdict: hardTotal ? 'FAIL' : warnTotal ? 'PASS WITH FINDINGS (warnings need reviewer eyes)' : 'PASS (pending non-builder review)' };
    writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    console.log(`\n${report.verdict} — ${shots.length} screens, hard=${hardTotal} warn=${warnTotal} pageErrors=${pageErrors.length}`);
    console.log(`Evidence: ${OUT}`);
    if (hardTotal) process.exitCode = 1;
  } finally { cleanup(); }
}
main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
