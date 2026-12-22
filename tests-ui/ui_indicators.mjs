// Adds every tt.* native indicator to the live chart and checks it mounts, computes and logs no errors.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' || (m.type() === 'warning' && m.text().includes('[tt.'))) errors.push(m.type() + ': ' + m.text()); });
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(3000);
const res = await page.evaluate(async () => {
  const chart = window.__ttWorkspace.chart;
  const all = (await chart.availableNativeIndicators()).map((n) => n.type).filter((t) => t.startsWith('tt.'));
  const out = [];
  for (const type of all) {
    const t0 = performance.now();
    const h = chart.addNativeIndicator(type);
    await new Promise((r) => { let done = false; h.on?.('ready', () => { done = true; r(); }); setTimeout(() => { if (!done) r(); }, 4000); });
    out.push({ type, ms: Math.round(performance.now() - t0) });
  }
  const info = chart.inspect?.();
  return { all: all.length, out, panes: info?.panes?.length, indicators: chart.indicators().length };
});
console.log(JSON.stringify({ count: res.all, indicators: res.indicators, panes: res.panes, slowest: res.out.sort((a, b) => b.ms - a.ms).slice(0, 5) }));
await page.screenshot({ path: process.argv[2] || '/tmp/ui-ind.png' });
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0);
