// Research additions: Data manager (backfill, quality), rule backtest with variable spread and real-tick
// fills from the local store, rule and Pine repaint checks, and a shadow forward test.
// Run: CHROME_PATH=... node tests-ui/ui_research2.mjs   (engine on PORT with token dev, Vite on 5173)
import { chromium } from 'playwright';
const PORT = process.env.PORT || '8773';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1700, height: 1050 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
await page.addInitScript(() => {
  if (!sessionStorage.getItem('tt.r2')) { localStorage.clear(); sessionStorage.setItem('tt.r2', '1'); }
  localStorage.setItem('tt.startupSeen', '9999999999999');
  localStorage.setItem('tt.bt.tab', 'rules');
});
const out = {};
const fail = (m) => { out.failed = m; };
await page.goto(`http://localhost:5173/?port=${PORT}&token=dev&workspace=quant`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 40000 });
await page.waitForTimeout(2500);

// 1) Data manager: backfill 10 days of M1 and 1 day of ticks, then the quality report
await page.click('.dv-tab:has-text("Data manager")');
await page.waitForSelector('.data-manager', { timeout: 10000 });
await page.fill('.data-manager label:has-text("Days of M1") input', '10');
await page.fill('.data-manager label:has-text("Days of ticks") input', '1');
await page.click('.data-manager button:has-text("Backfill")');
await page.waitForFunction(() => /: done/.test(document.querySelector('.data-manager section .muted')?.textContent || ''), null, { timeout: 120000 });
await page.waitForSelector('.data-manager table tbody tr', { timeout: 20000 });
out.stored = await page.$eval('.data-manager table tbody tr', (r) => r.textContent);
await page.click('.data-manager button:has-text("Check quality")');
await page.waitForSelector('.data-manager .metric-grid', { timeout: 30000 });
out.quality = await page.$eval('.data-manager .metric-grid', (el) => [...el.querySelectorAll('div')].slice(0, 7).map((d) => d.textContent).join(' · '));
await page.screenshot({ path: '/tmp/r2-data-manager.png' });

// 2) Rule backtest from the local store with variable spread and real-tick fills
await page.click('.dv-tab:has-text("Strategy tester")');
await page.click('button:has-text("Rule backtest (engine)")');
await page.fill('.bt-tab label:has-text("Days") input', '5');
await page.waitForFunction(() => /local store/.test(document.querySelector('.data-source')?.textContent || ''), null, { timeout: 15000 });
out.sourceLine = await page.$eval('.data-source', (el) => el.textContent);
await page.selectOption('.bt-tab select[title^="Variable"]', 'variable');
await page.selectOption('.bt-tab select[title^="Real ticks"]', 'ticks');
await page.click('button:has-text("Run backtest")');
await page.waitForSelector('.bt-result .metric-grid', { timeout: 60000 });
out.backtest = await page.$eval('.bt-result > .muted', (el) => el.textContent);
out.costs = await page.$eval('.bt-result .metric-grid.costs', (el) => el.textContent).catch(() => null);
if (!/local store/.test(out.backtest) || !/variable spread/.test(out.backtest)) fail('backtest did not use the local store / variable spread');
if (!out.costs) fail('no costs grid');

// 3) rule repaint check
await page.click('button:has-text("Check repaint / look-ahead")');
await page.waitForSelector('.research-row .repaint-result', { timeout: 60000 });
out.ruleRepaint = await page.$eval('.research-row .repaint-result', (el) => el.textContent);
if (!/no repaint/i.test(out.ruleRepaint)) fail('rule repaint check did not pass');

// 4) shadow forward test
await page.click('button:has-text("Start forward test")');
await page.waitForSelector('.fw-table tbody tr', { timeout: 20000 });
out.forward = await page.$eval('.fw-table tbody tr', (r) => r.textContent);
await page.click('.fw-table tbody tr button:has-text("Compare")');
await page.waitForSelector('.fw-detail', { timeout: 20000 });
await page.waitForTimeout(1500);
out.forwardDetail = await page.$eval('.fw-detail', (el) => el.textContent.slice(0, 200));
await page.screenshot({ path: '/tmp/r2-rules.png' });
await page.click('.fw-table tbody tr button:has-text("Stop")');
await page.waitForFunction(() => /stopped/.test(document.querySelector('.fw-table tbody tr')?.textContent || ''), null, { timeout: 15000 });
page.once('dialog', (d) => d.accept());
await page.click('.fw-table tbody tr button:has-text("Delete")');
await page.waitForFunction(() => !document.querySelector('.fw-table tbody tr'), null, { timeout: 15000 });

// 5) Pine repaint check on truncated copies (its own PineTS worker)
await page.click('button:has-text("Pine editor")');
await page.waitForSelector('.pine-editor .cm-content', { timeout: 10000 });
await page.selectOption('.research-row label:has-text("Copies") select', '4');
await page.click('.research-row button:has-text("Check repaint")');
await page.waitForSelector('.research-row .repaint-result', { timeout: 120000 });
out.pineRepaint = await page.$eval('.research-row .repaint-result', (el) => el.textContent.slice(0, 200));
if (!/checks/.test(out.pineRepaint)) fail('pine repaint check gave no result');
await page.screenshot({ path: '/tmp/r2-pine.png' });

console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? 'ERRORS:\n' + errors.slice(0, 15).join('\n') : 'NO ERRORS');
await browser.close();
if (out.failed || errors.length) process.exit(1);
