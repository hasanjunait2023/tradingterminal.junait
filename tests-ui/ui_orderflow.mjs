// Order flow workspace with the simulator source: heatmap + bubbles, then footprint mode.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1700, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
await page.addInitScript(() => { if (!sessionStorage.getItem('init')) { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); localStorage.setItem('tt.of.src', 'sim'); localStorage.setItem('tt.of.sym', 'SIMBTC'); localStorage.setItem('tt.of.tf', '15000'); sessionStorage.setItem('init', '1'); } });
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=flow`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.of-canvas canvas', { timeout: 20000 });
await page.waitForTimeout(9000);
// frame time: how long a redraw takes while streaming
const perf = await page.evaluate(() => new Promise((res) => {
  let n = 0, worst = 0, last = performance.now();
  const f = (t) => { worst = Math.max(worst, t - last); last = t; if (++n < 120) requestAnimationFrame(f); else res({ frames: n, worstFrameMs: Math.round(worst) }); };
  requestAnimationFrame(f);
}));
await page.screenshot({ path: '/tmp/of-heatmap.png' });
await page.click('.of-panel button:has-text("Footprint")');
await page.waitForTimeout(1500);
const canvas = await page.$('.of-canvas canvas');
const box = await canvas.boundingBox();
await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -120); // zoom in rows to show numbers
await page.waitForTimeout(800);
await page.screenshot({ path: '/tmp/of-footprint.png' });
await page.click('.of-panel button:has-text("TPO")');
await page.waitForTimeout(1200);
await page.screenshot({ path: '/tmp/of-tpo.png' });
const status = await page.$eval('.of-panel .panel-bar', (e) => e.textContent);
console.log(JSON.stringify({ perf, status }, null, 1));
console.log(errors.length ? errors.join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
