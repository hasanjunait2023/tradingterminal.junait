// Market (Bloomberg-style) and Quant workspaces: screener, strength, alerts, Pine strategy and engine backtest.
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1700, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
await page.addInitScript(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); });
const out = {};
// 1) market workspace
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=market`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.topbar', { timeout: 20000 });
await page.waitForTimeout(6000);
out.screenerRows = await page.$$eval('.table-panel tbody tr', (r) => r.length);
out.heatCells = await page.$$eval('.heat-cell', (r) => r.length);
await page.screenshot({ path: '/tmp/ws-market.png' });
// 2) alerts: create a price alert through the form
await page.evaluate(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); });
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=chart`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2500);
await page.click('.dv-tab:has-text("Alerts")');
await page.click('button:has-text("+ New alert")');
await page.fill('.modal-card label:has-text("Price") input', '99999');
await page.click('.modal-card button:has-text("Create")');
await page.waitForTimeout(1500);
out.alertRows = await page.$$eval('.table-panel tbody tr', (r) => r.map((x) => x.textContent).filter((t) => t.includes('crosses above')).length);
// 3) quant workspace: engine rule backtest + Pine strategy
await page.evaluate(() => { localStorage.setItem('tt.bt.tab', 'rules'); });
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=quant`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2500);
await page.click('button:has-text("Rule backtest (engine)")');
await page.click('button:has-text("Run backtest")');
await page.waitForSelector('.metric-grid', { timeout: 30000 });
out.engineBacktest = await page.$eval('.bt-result', (el) => el.querySelector('.muted')?.textContent + ' | ' + [...el.querySelectorAll('.metric-grid div')].slice(0, 4).map((d) => d.textContent).join(' · '));
await page.screenshot({ path: '/tmp/ws-quant-rules.png' });
await page.click('button:has-text("Pine editor")');
await page.waitForSelector('.pine-editor .cm-content', { timeout: 10000 });
await page.click('button:has-text("Add to chart")');
await page.waitForSelector('.bt-result .metric-grid, .pine-err', { timeout: 60000 });
out.pine = await page.$eval('.bt-tab', (el) => (el.querySelector('.pine-err')?.textContent || '') + ' ' + [...el.querySelectorAll('.metric-grid div')].slice(0, 4).map((d) => d.textContent).join(' · '));
await page.screenshot({ path: '/tmp/ws-quant-pine.png' });
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? 'ERRORS:\n' + errors.slice(0, 15).join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
