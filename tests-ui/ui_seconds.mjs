// Seconds and tick charts on the simulator: history from the engine, live bars from ticks.
import { chromium } from 'playwright';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
await page.addInitScript(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); });
await page.goto('http://localhost:5173/?port=8765&token=dev&workspace=chart');
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2500);
const out = {};
for (const tf of ['5S', '20T']) {
  out[tf] = await page.evaluate(async (tf) => {
    const c = window.__ttWorkspace.chart;
    await c.setMarket({ timeframe: tf });
    await new Promise((r) => setTimeout(r, 6000));
    const bars = c.bars?.() ?? c.data?.bars?.() ?? null;
    return { timeframe: c.market.timeframe, bars: Array.isArray(bars) ? bars.length : 'n/a', last: Array.isArray(bars) ? bars[bars.length - 1] : null };
  }, tf);
  await page.screenshot({ path: `/tmp/chart-${tf}.png` });
}
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? errors.join('\n') : 'NO ERRORS');
await browser.close();
