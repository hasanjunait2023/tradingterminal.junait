// Headless UI smoke test: loads the app against the dev engine, checks chart, ticket, order flow, timings.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const exe = process.env.CHROME_PATH; // optional: a local Chrome; empty = Playwright's own
const browser = await chromium.launch({ executablePath: exe, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
const t0 = Date.now();
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.topbar', { timeout: 20000 });
await page.waitForSelector('canvas', { timeout: 30000 });
const tChart = Date.now() - t0;
await page.waitForTimeout(3000);
await page.screenshot({ path: process.argv[2] || '/tmp/ui1.png' });
// ticket: enter SL below bid and check the preview sizes the order
const bid = await page.$eval('.q.sell b', (el) => Number(el.textContent));
await page.fill('.ticket label.field:has-text("Stop loss") input', String((bid - 5).toFixed(2)));
await page.waitForTimeout(900);
const preview = await page.$eval('.preview', (el) => el.textContent);
const disabled = await page.$eval('button.send', (b) => b.disabled);
const tSend = Date.now();
await page.click('button.send');
await page.waitForSelector('.toast', { timeout: 10000 });
const toastText = await page.$eval('.toast', (el) => el.textContent);
const tAck = Date.now() - tSend;
await page.waitForTimeout(1500);
const rows = await page.$$eval('.table-panel tbody tr', (r) => r.map((x) => x.textContent).slice(0, 3));
await page.screenshot({ path: (process.argv[2] || '/tmp/ui1.png').replace('.png', '-after.png') });
// fps probe while panning the chart with the mouse
const box = await (await page.$('canvas')).boundingBox();
const fps = await page.evaluate(async () => {
  let frames = 0; const start = performance.now();
  await new Promise((res) => { const f = () => { frames++; if (performance.now() - start < 2000) requestAnimationFrame(f); else res(); }; requestAnimationFrame(f); });
  return frames / ((performance.now() - start) / 1000);
});
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.down();
for (let i = 0; i < 30; i++) await page.mouse.move(box.x + box.width / 2 - i * 10, box.y + box.height / 2);
await page.mouse.up();
console.log(JSON.stringify({ tChart, bid, preview, disabled, toastText, tAck, rows, idleFps: Math.round(fps), errors: errors.slice(0, 10) }, null, 1));
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
