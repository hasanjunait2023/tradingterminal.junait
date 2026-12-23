// Strategy tester: rule backtest, Monte Carlo on its trades, sweep heatmap and walk-forward.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(() => (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')));
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=chart`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2000);
await page.click('.dv-tab:has-text("Strategy tester")');
await page.click('button:has-text("Rule backtest (engine)")');
await page.fill('.bt-tab input[type=number]', '20');
await page.click('button:has-text("Run backtest")');
await page.waitForSelector('.bt-result .metric-grid', { timeout: 60000 });
const out = {};
out.trades = await page.$eval('.bt-result .metric-grid', (e) => e.textContent);
await page.click('.mc button:has-text("Run 2,000 paths")');
await page.waitForSelector('.mc-table', { timeout: 30000 });
out.mc = await page.$eval('.mc', (e) => e.querySelector('.metric-grid')?.textContent);
await page.click('.opt button:has-text("Run sweep")');
await page.waitForSelector('table.heat', { timeout: 120000 });
out.heatCells = await page.$$eval('table.heat td', (e) => e.length);
await page.screenshot({ path: '/tmp/ref-tester.png', fullPage: false });
await page.selectOption('.opt select >> nth=1', 'walk_forward');
await page.click('.opt button:has-text("Run walk-forward")');
await page.waitForSelector('.opt td:has-text("1")', { timeout: 120000 });
out.wf = await page.$eval('.opt .metric-grid', (e) => e.textContent);
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? 'ERRORS ' + errors.join(' | ') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
