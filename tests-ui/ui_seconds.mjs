// Seconds and tick charts on the simulator: history from the engine, live bars from ticks.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
// the chart's own bar list is not public, so read what the engine sent it for each timeframe
const fetched = {};
page.on('response', async (r) => {
  const u = new URL(r.url());
  if (!u.pathname.endsWith('/bars')) return;
  const tf = u.searchParams.get('timeframe');
  if (!/^\d+[ST]$/.test(tf || '')) return;
  try { const rows = await r.json(); fetched[tf] = { bars: rows.length, last: rows[rows.length - 1] ?? null }; } catch { /* aborted */ }
});
await page.addInitScript(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); });
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=chart`);
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2500);
const out = {};
for (const tf of ['5S', '20T']) {
  out[tf] = await page.evaluate(async (tf) => {
    const c = window.__ttWorkspace.chart;
    await c.setMarket({ timeframe: tf });
    await new Promise((r) => setTimeout(r, 6000));
    return { timeframe: c.market.timeframe };
  }, tf);
  out[tf] = { ...out[tf], ...(fetched[tf] || { bars: 0, last: null }) };
  if (out[tf].timeframe !== tf) errors.push(`${tf}: chart shows ${out[tf].timeframe}`);
  if (!(out[tf].bars > 10)) errors.push(`${tf}: the engine sent ${out[tf].bars} bars`);
  await page.screenshot({ path: `/tmp/chart-${tf}.png` });
}
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? errors.join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
