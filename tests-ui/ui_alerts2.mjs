// Alerts round 2 (ROADMAP 8, 10, 11): message placeholders with a live preview, watchlist alerts, a timeframe per
// operand (trend + cross, RSI on another timeframe), the screener's higher-timeframe trend filter, and no Windows
// notification settings in a plain browser. Screenshots in /tmp/alerts2-*.png.
// Run from /tmp/pw:  CHROME_PATH=... TT_PORT=8832 node ui_alerts2.mjs   (engine with --token dev, fresh data dir)
import { chromium } from 'playwright';

const PORT = process.env.TT_PORT || '8832';
const ENGINE = `http://127.0.0.1:${PORT}`;
const APP = `http://127.0.0.1:5173/?port=${PORT}&token=dev&workspace=chart`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const call = async (path, body, method) => {
  const r = await fetch(ENGINE + path, { method: method || (body ? 'POST' : 'GET'), headers: H, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
};
const out = {};
const fail = [];
const check = (name, ok, got) => { out[name] = ok ? 'ok' : `FAIL (${JSON.stringify(got)})`; if (!ok) fail.push(name); };

// ----- API ------------------------------------------------------------------------------------------------------
const ph = await call('/alerts/placeholders');
check('api: placeholder whitelist', ['symbol', 'close', 'time', 'account', 'level', 'rsi'].every((n) => ph.some((p) => p.name === n)), ph.map((p) => p.name));
const pv = await call('/alerts/preview', { account_id: 'paper', symbol: 'XAUUSD', timeframe: '5', message: '{{symbol}} {{close}} on {{account}} {{nope}}',
  condition: { left: { src: 'close' }, op: '>', right: { value: 99999 } } });
check('api: preview fills placeholders, keeps unknown', /^XAUUSD \d+\.\d{2} on Paper \(simulator\) \{\{nope\}\}$/.test(pv.text) && pv.unknown[0] === 'nope', pv);
const bad = await fetch(ENGINE + '/screener', { method: 'POST', headers: H, body: JSON.stringify({ account_id: 'paper', symbols: ['XAUUSD'], timeframe: '5', condition: { left: { src: 'close', tf: '100T' }, op: '>', right: 1 } }) });
check('api: screener refuses a tick-bar operand', bad.status === 400, bad.status);

// ----- UI -------------------------------------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, timezoneId: 'Asia/Dhaka', locale: 'en-GB' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(() => {
  if (!sessionStorage.getItem('al2-keep')) {
    localStorage.clear();
    localStorage.setItem('tt.startupSeen', '9999999999999');
    localStorage.setItem('tt.checklist.dismissed', '1');  // the first-run setup checklist (another panel's test)
    localStorage.setItem('tt.watch', JSON.stringify(['XAUUSD', 'EURUSD', 'GBPUSD']));
    sessionStorage.setItem('al2-keep', '1');
  }
});
await page.goto(APP, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1500);
await page.click('.dv-tab:has-text("Alerts")');
await page.click('button:has-text("+ New alert")');
await page.waitForSelector('.modal-card');

// trend + cross, on a symbol list, with a message
await page.click('.modal-card .seg button:has-text("trend + cross")');
check('trend timeframe defaults to H1', await page.locator('select[aria-label="Trend timeframe"]').inputValue() === '60', await page.locator('select[aria-label="Trend timeframe"]').inputValue());
await page.locator('.modal-card label', { hasText: /^Timeframe/ }).locator('select').selectOption('5');
await page.selectOption('select[aria-label="Watch"]', 'list');
await page.fill('textarea[aria-label="Symbol list"]', 'xauusd, eurusd');
await page.fill('textarea[aria-label="Alert message"]', '{{symbol}} {{close}} at {{time}} ');
await page.click('.alert-message .chips button:has-text("{{timeframe}}")');
await page.locator('textarea[aria-label="Alert message"]').press('End');
await page.locator('textarea[aria-label="Alert message"]').type(' {{bogus}}');
await page.waitForSelector('.alert-preview', { timeout: 10000 });
await page.waitForFunction(() => /XAUUSD \d/.test(document.querySelector('.alert-preview')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
const prevText = await page.locator('.alert-preview').innerText();
check('preview shows the filled message', /XAUUSD \d+\.\d{2} at 20\d\d-\d\d-\d\d \d\d:\d\d:\d\d UTC\+6 M5 \{\{bogus\}\}/.test(prevText), prevText);
check('unknown placeholder warned', /Not a placeholder.*\{\{bogus\}\}/.test(await page.locator('.alert-message .warn').innerText()), 'no warning');
await page.screenshot({ path: '/tmp/alerts2-form.png' });
await page.click('.modal-actions button:has-text("Create")');
await page.waitForSelector('.modal-card', { state: 'detached', timeout: 10000 });
let rows = await call('/alerts');
const wl = rows.find((r) => r.symbols?.length);
check('saved as a watchlist alert', wl && wl.symbols.join() === 'XAUUSD,EURUSD' && wl.watchlist === 'Symbol list' && wl.symbol === 'Symbol list (2)', wl);
check('trend operand on H1, cross on M5', wl && wl.timeframe === '5' && wl.condition.all[0].left.tf === '60' && wl.condition.all[0].op === 'rising' && !wl.condition.all[1].left.tf, wl?.condition);
check('message and his time zone kept', wl && wl.message.includes('{{timeframe}}') && wl.tz_min === 360, wl && { m: wl.message, tz: wl.tz_min });
check('described with the timeframe', wl && /H1 EMA\(50\) rising/.test(wl.description), wl?.description);
await page.waitForTimeout(5500);  // the panel reloads every 5 s
check('list shows the watchlist and its size', /Symbol list \(2\)\s*2 symbols/.test(await page.locator('.table-panel tr', { hasText: 'Symbol list' }).first().innerText()), 'row');

// RSI on H4 for an M15 alert, on the watchlist
await page.click('button:has-text("+ New alert")');
await page.click('.modal-card .seg button:has-text("rsi")');
await page.locator('.modal-card label', { hasText: /^Timeframe/ }).locator('select').selectOption('15');
await page.selectOption('select[aria-label="RSI timeframe"]', '240');
await page.selectOption('select[aria-label="Watch"]', 'watchlist');
await page.click('.modal-actions button:has-text("Create")');
await page.waitForSelector('.modal-card', { state: 'detached', timeout: 10000 });
rows = await call('/alerts');
const rsi = rows.find((r) => r.condition?.left?.ind === 'rsi');
check('RSI operand on H4, alert on M15, my watchlist', rsi && rsi.condition.left.tf === '240' && rsi.timeframe === '15' && rsi.symbols.join() === 'XAUUSD,EURUSD,GBPUSD', rsi);

// drawing alerts stay on the one chart symbol
await page.click('button:has-text("+ New alert")');
await page.click('.modal-card .seg button:has-text("drawing")');
check('drawing alert: watch picker locked to this symbol', await page.locator('select[aria-label="Watch"]').isDisabled(), 'enabled');
await page.click('.modal-actions button:has-text("Cancel")');

// the engine checks watchlist alerts without errors
await page.waitForTimeout(4500);
const log = await call('/alerts/log?limit=20');
check('alert pass runs (no disabled rules)', (await call('/alerts')).filter((r) => r.symbols?.length).every((r) => r.active), rows.map((r) => r.active));
out.log = log.length;

// ----- screener: higher-timeframe trend ---------------------------------------------------------------------------
await page.evaluate(() => window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'screener', title: 'Screener' } })));
await page.waitForSelector('select[aria-label="Higher-timeframe trend"]', { timeout: 10000 });
const scr = page.waitForResponse((r) => r.url().endsWith('/screener') && r.request().method() === 'POST' && (r.request().postData() || '').includes('"tf":"60"'), { timeout: 15000 });
await page.selectOption('select[aria-label="Higher-timeframe trend"]', '60');
const resp = await scr;
const body = JSON.parse(resp.request().postData());
const res = await resp.json();
check('screener sends the H1 EMA trend operand', body.condition.left?.tf === '60' && body.condition.op === 'rising', body.condition);
check('screener rows carry a match', res.length > 0 && res.filter((r) => !r.error).every((r) => typeof r.match === 'boolean'), res.slice(0, 3));
await page.waitForSelector('th:has-text("Match")', { timeout: 5000 });
check('screener shows the Match column', await page.isVisible('th:has-text("Match")'), 'none');
await page.screenshot({ path: '/tmp/alerts2-screener.png' });

// ----- no Windows notification settings in a browser --------------------------------------------------------------
await page.click('button[aria-label="Settings"], button[title="Settings"]').catch(() => {});
await page.waitForTimeout(800);
check('no Windows notification section in a browser', (await page.locator('#dnotify-h').count()) === 0, 'shown');

check('no page errors', errors.length === 0, errors);
await browser.close();
console.log(JSON.stringify(out, null, 1));
if (fail.length) { console.error('FAILED:', fail.join(', ')); process.exit(1); }
