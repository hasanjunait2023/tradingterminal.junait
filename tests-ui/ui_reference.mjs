// Features from the Pravex / Exness / TradingView study: Technicals workspace, Calculator, order form
// units and one-click, positions tabs + bulk close menu, status bar, bell, theme, shortcuts,
// every Pine template compiling, and the trader indicators (MTF panel, FX strength, ATR trail).
import { chromium } from 'playwright';
const TT_PORT = process.env.TT_PORT || process.env.PORT || '8765'; // engine port (8765 = his dev engine)
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1700, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if ((m.type() === 'error' && !m.text().includes('Failed to load resource')) || (m.type() === 'warning' && m.text().includes('[tt.'))) errors.push(m.type() + ': ' + m.text()); });
await page.addInitScript(() => { if (!sessionStorage.getItem('init')) { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); sessionStorage.setItem('init', '1'); } });
const out = {};
const shot = (n) => page.screenshot({ path: `/tmp/ref-${n}.png` });

console.error('step1');
// 1) Technicals workspace: gauges, timeframe ratings, tables, pivots, calculator
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=tech`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForSelector('.gauge-label', { timeout: 30000 });
await page.waitForTimeout(2500);
out.gauges = await page.$$eval('.gauge-label', (e) => e.map((x) => x.textContent));
out.mtfCells = await page.$$eval('.mtf-cell', (e) => e.length);
out.oscRows = await page.$$eval('.tech-tables table:first-child tbody tr', (e) => e.length);
out.pivots = await page.$$eval('table.pivots thead th', (e) => e.map((x) => x.textContent).join(','));
await page.click('.dv-tab:has-text("Calculator")');
await page.waitForSelector('.calc', { timeout: 10000 });
await page.waitForTimeout(800);
await page.click('.chips button:has-text("1%")');
await page.click('.chips button:has-text("2R")');
await page.waitForSelector('.calc-size b', { timeout: 60000 });
out.calc = await page.$eval('.calc-out', (e) => ({ lot: e.querySelector('.calc-size b')?.textContent, rows: e.querySelectorAll('.calc-table tbody tr').length, rr: e.querySelector('.calc-cards div:nth-child(3) b')?.textContent }));
await shot('tech'); console.error('tech ok', JSON.stringify(out));
await page.click('button:has-text("Send to order form")');
await page.click('.dv-tab:has-text("Order")');
await page.waitForTimeout(1200);
out.ticketFromPlan = await page.$eval('.ticket', (e) => ({ sl: e.querySelector('label.field:nth-of-type(2) input')?.value, mode: e.querySelector('.seg.small button.on')?.textContent, preview: e.querySelector('.preview')?.textContent?.slice(0, 120) }));

console.error('step2', JSON.stringify(out.ticketFromPlan));
// 2) chart workspace: SL in pips, one-click strip, positions tabs + bulk menu, status bar, bell, theme, shortcuts
await page.goto(`http://localhost:5173/?port=${TT_PORT}&token=dev&workspace=chart`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2500);
await page.click('.dv-tab:has-text("Order")');
await page.click('.ticket button:has-text("Fixed lots")');
await page.selectOption('.ticket select[aria-label="Stop loss unit"]', 'pips');
await page.fill('.ticket label.field:has-text("Stop loss") input', '50');
await page.selectOption('.ticket select[aria-label="Take profit unit"]', 'r');
await page.fill('.ticket label.field:has-text("Take profit") input', '2');
await page.waitForTimeout(1500);
out.ticketPips = await page.$eval('.ticket', (e) => ({ hints: [...e.querySelectorAll('label.field small')].map((x) => x.textContent), preview: e.querySelector('.preview')?.textContent?.slice(0, 140) }));
console.error('pips', JSON.stringify(out.ticketPips)); await page.click('.ticket .send');
await page.waitForTimeout(1500);
await page.click('.ticket button:has-text("One-click")');
await page.check('.oc-settings input[type=checkbox]');
await page.fill('.oc-settings label:has-text("Stop loss, pips") input', '40');
await page.waitForSelector('.oneclick', { timeout: 5000 });
await page.click('.oneclick .oc-sell');
await page.waitForTimeout(2000);
console.error('oneclick sent'); out.positions = await page.$$eval('.table-panel tbody tr', (r) => r.map((x) => x.textContent).filter((t) => /buy|sell/.test(t)).length);
out.openBadge = await page.$eval('.tabs button:has-text("Open")', (e) => e.textContent);
await page.click('.split .caret');
out.closeMenu = await page.$$eval('.menu .menu-item', (e) => e.map((x) => x.textContent));
await page.click('.menu .menu-item:has-text("Close profitable")').catch(() => {});
page.once('dialog', (d) => d.dismiss());
await page.waitForTimeout(500);
out.status = await page.$eval('.statusbar', (e) => e.textContent);
await page.click('.bell > button');
out.notices = await page.$$eval('.notice', (e) => e.length);
await page.click('.bell > button');
await shot('chart-dark');
await page.click('.appmenu > button');
await page.click('.menu-item:has-text("Theme")');
await page.waitForTimeout(1000);
out.theme = await page.evaluate(() => document.documentElement.dataset.theme);
await shot('chart-light');
await page.keyboard.press('Control+/');
await page.waitForSelector('.modal-card.shortcuts', { timeout: 5000 });
out.shortcuts = await page.$$eval('.shortcut', (e) => e.length);
await page.keyboard.press('Escape');

console.error('step3');
// 3) every Pine template compiles and runs; trader indicators mount
out.pine = await page.evaluate(async () => {
  const mod = await import('/src/lib/pineLibrary.ts');
  const chart = window.__ttWorkspace.chart;
  const res = [];
  for (const t of mod.PINE_TEMPLATES) {
    const r = await chart.runScript(t.source).catch((e) => ({ ok: false, error: e }));
    res.push({ id: t.id, ok: !!r.ok, err: r.ok ? '' : String(r.error?.message ?? r.error).slice(0, 160) });
    r.remove?.();
  }
  return { total: res.length, failed: res.filter((x) => !x.ok) };
});
console.error('pine', JSON.stringify(out.pine)); out.trader = await page.evaluate(async () => {
  const chart = window.__ttWorkspace.chart;
  const types = ['tt.ema-stack', 'tt.ema-cross', 'tt.ut-bot', 'tt.mtf-ema-panel', 'tt.mtf-alignment', 'tt.fx-strength-panel'];
  for (const t of types) chart.addNativeIndicator(t);
  await new Promise((r) => setTimeout(r, 6000));
  const present = chart.presentNativeIndicators().filter((x) => String(x).startsWith('tt.'));
  const drawn = chart.indicators().filter((i) => String(i.nativeType ?? '').startsWith('tt.')).map((i) => ({ t: i.nativeType, series: Object.values(i.series || {}).reduce((a, b) => a + b, 0), labels: i.labels, boxes: i.boxes, err: i.error ?? '' }));
  return { present: present.length, drawn };
});
await shot('trader');
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? 'ERRORS:\n' + errors.slice(0, 20).join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
