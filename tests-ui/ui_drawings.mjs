// Places every tt.* drawing tool on the live chart from code and checks each paints without errors.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !m.text().includes('GL Driver Message')) errors.push(m.type() + ': ' + m.text()); }); // GL Driver Message: headless software-GL noise
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(3000);
const res = await page.evaluate(async (TT_PORT) => {
  const chart = window.__ttWorkspace.chart;
  const r = await fetch(`http://127.0.0.1:${TT_PORT}/bars?account_id=paper&symbol=XAUUSD&timeframe=15&limit=300`, { headers: { 'X-TT-Token': 'dev' } });
  const bars = (await r.json()).map((b) => ({ ...b, time: b.time ?? b.t }));
  const n = bars.length;
  const at = (k, f) => ({ time: bars[Math.max(0, n - 1 - k)].time, price: bars[Math.max(0, n - 1 - k)][f] });
  const tools = {
    'tt.arrow-mark-left': [at(20, 'high')], 'tt.arrow-mark-right': [at(40, 'low')], 'tt.arrow-marker': [at(60, 'low'), at(50, 'high')],
    'tt.anchored-note': [at(70, 'high'), at(65, 'high')], 'tt.double-curve': [at(90, 'close'), at(80, 'close'), at(85, 'high')],
    'tt.sine-line': [at(120, 'high'), at(110, 'low')], 'tt.cyclic-lines': [at(150, 'close'), at(140, 'close')], 'tt.time-cycles': [at(160, 'low'), at(150, 'low')],
    'tt.sector': [at(30, 'close'), at(20, 'high'), at(20, 'low')], 'tt.gann-square-fixed': [at(100, 'low'), at(80, 'high')], 'tt.pitchfan': [at(60, 'low'), at(50, 'high'), at(40, 'low')],
    'tt.triangle-pattern': [at(60, 'high'), at(55, 'low'), at(50, 'high'), at(45, 'low')], 'tt.three-drives': [0, 1, 2, 3, 4, 5, 6].map((i) => at(70 - i * 8, i % 2 ? 'high' : 'low')),
    'tt.elliott-triangle': [0, 1, 2, 3, 4, 5].map((i) => at(60 - i * 8, i % 2 ? 'high' : 'low')), 'tt.elliott-triple-combo': [0, 1, 2, 3, 4, 5].map((i) => at(55 - i * 8, i % 2 ? 'low' : 'high')),
    'tt.elliott-double-combo': [0, 1, 2, 3].map((i) => at(45 - i * 8, i % 2 ? 'high' : 'low')), 'tt.position-forecast': [at(10, 'close'), { time: bars[n - 1].time + 3600e3 * 5, price: bars[n - 1].close * 1.003 }],
    'tt.bars-pattern': [at(40, 'close'), at(30, 'close'), { time: bars[n - 1].time + 3600e3, price: bars[n - 1].close }], 'tt.ghost-feed': [at(0, 'close'), { time: bars[n - 1].time + 3600e3 * 2, price: bars[n - 1].close * 1.002 }, { time: bars[n - 1].time + 3600e3 * 4, price: bars[n - 1].close * 0.999 }],
  };
  const out = {};
  for (const [type, anchors] of Object.entries(tools)) {
    try { const d = chart.drawings.add(type, { anchors }); out[type] = d ? 'ok' : 'null'; } catch (e) { out[type] = 'ERR ' + e.message; }
  }
  await new Promise((r) => setTimeout(r, 800));
  return { n, out, count: chart.drawings.all().length };
}, TT_PORT);
console.log(JSON.stringify(res));
await page.screenshot({ path: process.argv[2] || '/tmp/ui-draw.png' });
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
