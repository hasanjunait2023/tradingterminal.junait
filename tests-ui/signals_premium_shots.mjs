// Premium signals evidence (Boss 2026-12-24): top-bar GO/WAIT pair chips +
// redesigned popover, mock London 14:00 result from Boss's screenshot
// (GO1 WAIT2 SKIP3). One Chromium + one Vite via screenshot_helper.
//   node tests-ui/signals_premium_shots.mjs
import { startGate } from './screenshot_helper.mjs';

const now = Date.now();
const SIGNAL = {
  id: 42, session: 'London', clock: '14:00', ts_ms: now - 6 * 60000,
  source: 'schedule', text: 'London · 14:00',
  go: [{ symbol: 'Bitcoin', chart_symbol: 'BTCUSD', side: 'buy', score: 63, note: '15m trend + OR break' }],
  wait: [
    { symbol: 'AUD/USD', chart_symbol: 'AUDUSD', side: 'buy', score: 56, note: '4H/1H align, wait pullback' },
    { symbol: 'GBP/JPY', chart_symbol: 'GBPJPY', side: 'sell', score: 33, note: 'range top, no trigger yet' },
  ],
  skip: [
    { symbol: 'EUR/USD', chart_symbol: 'EURUSD', score: 39, note: 'mid-range chop' },
    { symbol: 'EUR/JPY', chart_symbol: 'EURJPY', score: 39, note: 'spread wide for the stop' },
    { symbol: 'Gold', chart_symbol: 'XAUUSD', side: 'sell', score: 28, note: 'against 4H trend' },
  ],
};
const OLDER = {
  ...SIGNAL, id: 41, session: 'Asia', clock: '09:00', ts_ms: now - 5 * 3600000,
  go: [{ symbol: 'EUR/USD', chart_symbol: 'EURUSD', side: 'buy', score: 71, note: 'Asia range break' }],
  wait: [], skip: SIGNAL.skip.slice(0, 2),
};


// ATAS orderflow mock: London-session footprint bars around gold 2650
function ofMock() {
  const bars = []; const prof = new Map(); let cvd = 0; const cvdPts = [];
  const start = now - 7 * 3600000;
  let price = 2642;
  for (let i = 0; i < 84; i++) {
    const t = start + i * 300000;
    const drift = Math.sin(i / 9) * 1.6 + (i > 55 ? 0.55 : 0.12);
    const o = price; price = Math.round((price + drift) * 2) / 2;
    const hi = Math.max(o, price) + 2, lo = Math.min(o, price) - 2;
    const rows = []; let vol = 0, delta = 0;
    for (let p = lo; p <= hi; p += 1) {
      const mid = 1 - Math.abs(p - (o + price) / 2) / 6;
      const bid = Math.round(40 + 260 * Math.max(0.05, mid) * (0.6 + ((i * 7 + p) % 5) / 6));
      const ask = Math.round(bid * (drift >= 0 ? 1.35 : 0.7));
      rows.push(p, bid, ask); vol += bid + ask; delta += ask - bid;
      const r = prof.get(p) || [0, 0]; r[0] += bid; r[1] += ask; prof.set(p, r);
    }
    cvd += delta; cvdPts.push([t, cvd]);
    bars.push({ t, o, h: hi, l: lo, c: price, volume: vol, delta, trades: Math.round(vol / 9),
      max_delta: Math.round(delta * 1.4), min_delta: Math.round(delta * 0.4), poc: Math.round((o + price) / 2), rows });
  }
  const bids = [], asks = [];
  for (let i = 0; i < 30; i++) { bids.push(price - 0.5 - i, 300 + ((i * 137) % 900)); asks.push(price + 0.5 + i, 280 + ((i * 211) % 850)); }
  return {
    key: 'mock-of', status: 'live', detail: 'mock stream (evidence)', heat_every_ms: 500, big_trade: 120,
    footprint: { step: 1, bar_ms: 300000, cvd, bars, cvd_points: cvdPts,
      profile: [...prof.entries()].flatMap(([p, [b, a]]) => [p, b, a]) },
    heatmap: [], book: { bids, asks }, liquidations: [],
  };
}

const gate = await startGate({ out: 'docs/evidence/signals-premium-20261224', title: 'Signals premium icons' });
try {
  gate.mockOverride('/signals/latest', { signal: SIGNAL });
  gate.mockOverride('/signals/status', {
    running: false, relay_configured: true, run_configured: true,
    poll_seconds: 60, has_token: true, last_error: '',
  });
  gate.mockOverride('/signals/history', { signals: [SIGNAL, OLDER] });
  gate.mockOverride('/orderflow/open', ofMock());
  gate.mockOverride('/orderflow/analytics', {
    step: 1, stacked: [], naked_pocs: [], unfinished: [], walls: [],
    absorption: [{ t: now - 1800000, side: 'buy', price: 2658, volume: 2400, delta: 900, vol_ratio: 3.2, label: 'abs?' }],
  });
  await gate.cdp.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await gate.goto('dark');
  await gate.waitFor(`document.querySelector('.signals-strip')?.innerText.includes('BTC/USD')`, 'GO chip on strip');
  await new Promise((r) => setTimeout(r, 3500)); // let dock/chart layout settle at emulated size
  await gate.evalJs(`window.dispatchEvent(new Event('resize'))`);
  await new Promise((r) => setTimeout(r, 1500));

  const probe = await gate.evalJs(`(() => {
    const strip = document.querySelector('.signals-strip');
    const r = strip.getBoundingClientRect();
    return { text: strip.innerText.replace(/\\s+/g, ' '), height: Math.round(r.height),
      width: Math.round(r.width), title: strip.title,
      chips: [...strip.querySelectorAll('.sig-pair-chip')].map((c) => c.innerText.replace(/\\s+/g, ' ')),
      topbarH: Math.round(document.querySelector('.topbar').getBoundingClientRect().height) };
  })()`);
  console.log('STRIP PROBE', JSON.stringify(probe));
  if (probe.height !== 34) gate.stepErrors.push(`strip height ${probe.height} != 34`);
  for (const want of ['BTC/USD', '63', 'AUD/USD', '56', 'GBP/JPY', '33'])
    if (!probe.text.includes(want)) gate.stepErrors.push(`strip missing ${want}: ${probe.text}`);
  if (!probe.title.includes('SKIP 3')) gate.stepErrors.push(`strip title missing SKIP count: ${probe.title}`);

  await gate.shoot('topbar-signals-strip', { w: 1600, h: 900, expect: { text: ['BTC/USD', 'AUD/USD'], selector: ['.signals-strip'] } });
  await gate.click(`document.querySelector('.signals-strip')`, 'signals strip open', `document.querySelector('.signals-panel')`);
  await gate.shoot('signals-popover-premium', {
    w: 1600, h: 900,
    expect: { text: ['London', 'BTC/USD', 'Prepare', 'History', 'Top GO'], selector: ['.signals-panel', '.sig-score-bar'] },
  });
  await gate.press('Escape');
  // narrow: session name yields, GO/WAIT chips stay
  await gate.shoot('topbar-signals-narrow', { w: 1100, h: 768, expect: { text: ['BTC/USD', 'AUD/USD'], selector: ['.signals-strip'] } });
  const narrow = await gate.evalJs(`(() => {
    const strip = document.querySelector('.signals-strip');
    return { text: strip.innerText.replace(/\\s+/g, ' '),
      sessionVisible: getComputedStyle(strip.querySelector('.sig-session-name')).display !== 'none',
      height: Math.round(strip.getBoundingClientRect().height) };
  })()`);
  console.log('NARROW PROBE', JSON.stringify(narrow));
  if (!narrow.text.includes('BTC/USD') || !narrow.text.includes('AUD/USD'))
    gate.stepErrors.push(`narrow strip lost GO/WAIT chips: ${narrow.text}`);

  // chart tools + restore surfaces (Boss adds 2:30/2:42 PM)
  await gate.shoot('chart-tools-topbar', { w: 1600, h: 900, expect: { text: ['Pine', 'Sessions', 'Layout'], selector: ['.tt-tabsbar'] } });
  const tools = await gate.evalJs(`(() => ({
    chartDockTab: [...document.querySelectorAll('.dv-tab')].map((t) => t.innerText.trim()),
    soloChart: !!document.querySelector('.tt-solo-chart'),
    quoteAgeChip: !!document.querySelector('.quote-age'),
    toolBtns: [...document.querySelectorAll('.tt-tool-btn')].map((b) => b.title),
  }))()`);
  console.log('TOOLS PROBE', JSON.stringify(tools));
  if (tools.quoteAgeChip) gate.stepErrors.push('live-seconds quote-age chip still on frontline');
  await gate.click(`document.querySelector('button[aria-label="Menu"]')`, 'app menu', `document.querySelector('.menu')`);
  await gate.click(`[...document.querySelectorAll('.menu-item')].find((b) => b.innerText.startsWith('Add panel'))`, 'add panel list', `document.querySelector('.menu-add-panel')`);
  await gate.shoot('restore-add-panel-menu', { w: 1600, h: 900, expect: { text: ['Restore default layout', 'Order flow', 'Pine Editor'] } });
  await gate.press('Escape');
  await gate.click(`document.querySelector('button[aria-label="Minimize right panel"]')`, 'minimize right panel', `document.querySelector('.right-rail')`);
  await gate.shoot('right-panel-icon-rail', { w: 1600, h: 900, expect: { selector: ['.right-rail'] } });
  await gate.click(`document.querySelector('.right-rail-btn.expand')`, 'expand right panel');
  const railGone = await gate.evalJs(`!document.querySelector('.right-rail')`);
  if (!railGone) gate.stepErrors.push('right rail did not expand back');
  // ATAS-style orderflow: open panel, footprint mode, profile columns + CVD/Delta
  await gate.evalJs(`window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'orderflow', title: 'Order flow' } }))`);
  await gate.waitFor(`document.querySelector('.of-panel')`, 'orderflow panel');
  await gate.click(`[...document.querySelectorAll('.of-panel button')].find((b) => b.innerText === 'Footprint')`, 'footprint mode');
  await new Promise((r) => setTimeout(r, 2500));
  const ofProbe = await gate.evalJs(`(() => ({
    profileSelect: [...document.querySelectorAll('.of-panel select')].map((s) => s.value),
    canvas: (() => { const c = document.querySelector('.of-canvas canvas'); return c ? [c.width, c.height] : null; })(),
  }))()`);
  console.log('ORDERFLOW PROBE', JSON.stringify(ofProbe));
  await gate.shoot('orderflow-atas-layout', { w: 1600, h: 900, expect: { text: ['Profile: London', 'Footprint'], selector: ['.of-panel'] } });
  // Blank-chart guard: simulate a stalled bars pipe (empty answers) with
  // last-good bars cached — honest chip + Retry, chart keeps painted bars.
  gate.mockOverride('/bars', []);
  await gate.evalJs(`(() => {
    const bars = []; let price = 2640; const t0 = Date.now() - 200 * 900000;
    for (let i = 0; i < 200; i++) { const o = price; price += Math.sin(i / 8) * 1.2;
      bars.push({ time: t0 + i * 900000, open: o, high: Math.max(o, price) + 0.8, low: Math.min(o, price) - 0.8, close: price, volume: 500 }); }
    localStorage.setItem('tt.barsCache.v1', JSON.stringify({
      'mock-paper|XAUUSD|15': { at: Date.now() - 120000, bars } }));
    window.dispatchEvent(new CustomEvent('tt:chart-bars', { detail: { state: 'error', ticker: 'XAUUSD', timeframe: '15', detail: 'bars came back empty (simulated stall)' } }));
  })()`);
  await gate.waitFor(`document.querySelector('.chart-bars-chip')`, 'bars error chip');
  await gate.shoot('chart-bars-stall-chip', { w: 1600, h: 900, expect: { text: ['Bars failed to load', 'Retry'], selector: ['.chart-bars-chip'] } });
  await gate.click(`document.querySelector('.chart-bars-chip button')`, 'bars retry');
  await new Promise((r) => setTimeout(r, 3000));
  const chipAfter = await gate.evalJs(`!!document.querySelector('.chart-bars-chip')`);
  console.log('BARS CHIP AFTER RETRY (last-good paint):', chipAfter);
  await gate.shoot('chart-bars-lastgood-paint', { w: 1600, h: 900, expect: { selector: ['.chart-host'] } });
} catch (e) { console.error('EVIDENCE FAIL', e); gate.stepErrors.push(String(e?.message || e)); } finally {
  const report = await gate.finish();
  console.log('hard', report.hardTotal, 'warn', report.warnTotal);
  process.exit(report.hardTotal ? 1 : 0);
}
