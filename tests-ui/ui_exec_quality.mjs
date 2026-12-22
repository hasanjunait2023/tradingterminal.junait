// Journal > Execution: paper orders show under the Simulator label (never as real fills), the summary
// cards, slippage-by-hour chart, session/symbol tables and latest orders; the Real view is empty for a
// simulator-only engine; the API answers the same numbers. Screenshots in dark and light.
// Run from /tmp/pw:  CHROME_PATH=... TT_PORT=8812 node ui_exec_quality.mjs   (engine with --token dev)
import { chromium } from 'playwright';

const PORT = process.env.TT_PORT || '8812';
const ENGINE = `http://127.0.0.1:${PORT}`;
const APP = `http://127.0.0.1:5173/?port=${PORT}&token=dev&workspace=chart`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const call = async (path, body, method) => {
  const r = await fetch(ENGINE + path, { method: method || (body ? 'POST' : 'GET'), headers: H, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
};
const stamp = Date.now().toString(36);
const out = {};
const fail = [];
const check = (name, ok, got) => { out[name] = ok ? 'ok' : `FAIL (${JSON.stringify(got)})`; if (!ok) fail.push(name); };

// ----- three paper orders, closed again ---------------------------------------------------------
for (let i = 0; i < 3; i++) {
  const q = (await call('/bars?account_id=paper&symbol=XAUUSD&timeframe=1&limit=3')).at(-1);
  const r = await call('/orders', { client_order_id: `ord-xq${i}-${stamp}`, account_id: 'paper', symbol: 'XAUUSD', side: i % 2 ? 'sell' : 'buy',
    risk_pct: 0.25, sl: +(i % 2 ? q.close + 15 : q.close - 15).toFixed(2), t_ui_ms: Date.now() });
  check(`paper order ${i} filled`, r.ok, r);
  if (r.ok) await call(`/positions/paper/${r.result.position_ticket}/close`, {});
}
const api = await call(`/journal/exec-quality?account=paper&since=${Date.now() - 3_600_000}&tz_min=360`);
check('api: simulator orders kept out of real', api.real.count === 0 && api.sim.count >= 3, { real: api.real.count, sim: api.sim.count });
check('api: round trip measured from the UI time', api.sim.rt_n >= 3 && api.sim.rt_p50 !== null, api.sim);
check('api: slippage per fill', api.sim.slip_n >= 3, api.sim.slip_n);
check('api: sessions documented', /^Asia 21:00-07:00/.test(api.sessions), api.sessions);

// ----- the Execution tab ------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, timezoneId: 'Asia/Dhaka', locale: 'en-GB' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(() => { if (!sessionStorage.getItem('xq-keep')) { localStorage.clear(); localStorage.setItem('tt.startupSeen', '9999999999999'); sessionStorage.setItem('xq-keep', '1'); } });
await page.goto(APP, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1500);

await page.click('.dv-tab:has-text("Journal")');
await page.waitForSelector('.journal .jr-head');
const g = await page.locator('.dv-groupview:has(.dv-tab:has-text("Journal"))').boundingBox();
if (g && g.y > 400) {  // give the journal room
  await page.mouse.move(g.x + g.width / 2, g.y - 1); await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, 150, { steps: 8 }); await page.mouse.up(); await page.waitForTimeout(300);
}
await page.click('.journal .tabs button:has-text("Execution")');
await page.waitForSelector('.xq .metric-grid', { timeout: 15000 });
check('opens on the simulator view when nothing is real', await page.isVisible('[data-testid=xq-sim-label]'), 'no label');
const orders = await page.locator('.xq .metric-grid div:has(span:text-is("Orders")) b').innerText();
check('orders card counts the paper orders', Number(orders) >= 3, orders);
const rt = await page.locator('.xq .metric-grid div:has(span:text-is("Round trip p50")) b').innerText();
check('round trip shown in ms', /\d+ ms|\d\.\d\d s/.test(rt), rt);
check('24 hour bars', (await page.$$('.xq-hours > div')).length === 24, 'bars');
const sessRows = await page.locator('.xq-cols > div:first-child tbody tr').count();
check('session table has a row', sessRows >= 1, sessRows);
const symRow = await page.locator('.xq-cols > div:nth-child(2) tbody tr').first().innerText();
check('symbol table shows XAUUSD', /XAUUSD/.test(symRow), symRow);
const recent = await page.locator('.xq > table.xq-table tbody tr').count();
check('latest orders listed', recent >= 3, recent);
check('no emoji in the tab', !/[\u{1F300}-\u{1FAFF}]/u.test(await page.locator('.xq').innerText()), 'emoji');
await page.locator('.journal').screenshot({ path: '/tmp/ref-exec-quality-sim-dark.png' });

await page.click('.xq .seg button:has-text("Real")');
await page.waitForSelector('.xq .jr-note');
const empty = await page.locator('.xq .jr-note').innerText();
check('real view empty for a simulator-only engine', /No orders sent to a real broker/.test(empty), empty);
check('simulator label hidden on the real view', !(await page.isVisible('[data-testid=xq-sim-label]')), 'label still shown');
await page.click('.xq .seg button:has-text("Simulator")');
await page.waitForSelector('.xq .metric-grid');

await page.click('button[aria-label="Menu"]');
await page.click('.menu-item:has-text("Theme")');
await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
await page.mouse.click(5, 500);
await page.waitForTimeout(300);
await page.locator('.journal').screenshot({ path: '/tmp/ref-exec-quality-sim-light.png' });
await page.click('button[aria-label="Menu"]');
await page.click('.menu-item:has-text("Theme")');

check('no page errors', errors.length === 0, errors);
console.log(JSON.stringify(out, null, 1));
await browser.close();
if (fail.length) { console.error('FAILED:', fail.join(', ')); process.exit(1); }
console.log('ui_exec_quality: all checks passed');
