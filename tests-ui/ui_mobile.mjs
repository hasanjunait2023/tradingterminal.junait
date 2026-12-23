import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const exe = process.env.CHROME_PATH; // optional: a local Chrome; empty = Playwright's own
const browser = await chromium.launch({ executablePath: exe, args: ['--use-gl=swiftshader', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev`);
await page.waitForSelector('canvas', { timeout: 30000 });
await page.waitForTimeout(2500);
await page.screenshot({ path: '/tmp/ui_m1.png' });
await page.click('.mobile-tabs button:has-text("Order")');
await page.waitForTimeout(800);
await page.screenshot({ path: '/tmp/ui_m2.png' });
console.log(JSON.stringify({ errors }));
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
