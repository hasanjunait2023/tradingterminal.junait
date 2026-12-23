// Journal > What-if, the setup checklist and in-app help, in the browser against a real engine with paper trades.
// What-if: presets run against the closed paper trades, summary rows for "What you did" and each rule set, the
// equity chart has one line per row, counts line, the trade list. Help: the ? in a panel header opens that panel's
// page (Bangla summary first), pages link to each other, nothing in a page is HTML. Checklist: opens at the first
// start, 10 read-only items with status chips, a button opens Settings at the right section, "Done" is remembered.
// Run from /tmp/pw:  CHROME_PATH=... TT_PORT=8833 node ui_whatif_help.mjs   (engine with --token dev, fresh data dir)
import { chromium } from 'playwright';

const PORT = process.env.TT_PORT || '8833';
const ENGINE = `http://127.0.0.1:${PORT}`;
const APP = `http://127.0.0.1:5173/?port=${PORT}&token=dev&workspace=chart`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const call = async (path, body, method) => {
  const r = await fetch(ENGINE + path, { method: method || (body ? 'POST' : 'GET'), headers: H, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now().toString(36);
const out = {};
const fail = [];
const check = (name, ok, got) => { out[name] = ok ? 'ok' : `FAIL (${JSON.stringify(got)})`; if (!ok) fail.push(name); };

// ----- closed paper trades that lived a little over a minute ------------------------------------------
const existing = await call('/journal/whatif', { rules: { name: 'probe' }, since: 0, filters: { account_id: 'paper' } });
if (existing.counts.trades < 3) {
  const tickets = [];
  for (let i = 0; i < 3; i++) {
    const q = (await call('/bars?account_id=paper&symbol=XAUUSD&timeframe=1&limit=3')).at(-1);
    const buy = i !== 1;
    const r = await call('/orders', { client_order_id: `ord-wi${i}-${stamp}`, account_id: 'paper', symbol: 'XAUUSD', side: buy ? 'buy' : 'sell',
      risk_pct: 0.25, sl: +(buy ? q.close - 4 : q.close + 4).toFixed(2), t_ui_ms: Date.now() });
    check(`paper order ${i} filled`, r.ok, r);
    if (r.ok) tickets.push(r.result.position_ticket);
  }
  await sleep(70_000);
  for (const t of tickets) { try { await call(`/positions/paper/${t}/close`, {}); } catch (e) { /* stopped out already */ } }
  await sleep(4000);
}
const presets = (await call('/journal/whatif/presets')).presets;
check('api: four presets', presets.map((p) => p.name).join('|') === 'BE at 1R|TP 2R fixed|Trail 1.5 ATR|Time stop 4h', presets.map((p) => p.name));
const apiRep = await call('/journal/whatif', { rules: presets.slice(0, 2), since: 0, filters: { account_id: 'paper' } });
check('api: closed paper trades counted', apiRep.counts.trades >= 3, apiRep.counts);
check('api: trades replayed', apiRep.counts.used >= 1, apiRep.counts);
check('api: two rule sets', apiRep.alts.length === 2 && apiRep.alts[0].name === 'BE at 1R', apiRep.alts.map((a) => a.name));
check('api: same-bar rule documented', /stop first/.test(apiRep.notes.same_bar), apiRep.notes);
const cl = await call('/setup/checklist');
check('api: checklist has 10 items', cl.items.length === 10, cl.items.map((i) => i.id));
check('api: Linux shows MT5 items as not on this OS', cl.items.find((i) => i.id === 'mt5_path').status === 'not_this_os', cl.items.find((i) => i.id === 'mt5_path'));
check('api: simulator only means the demo item needs him', cl.items.find((i) => i.id === 'demo').status === 'needs_you', cl.items.find((i) => i.id === 'demo'));

// ----- browser -----------------------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, timezoneId: 'Asia/Dhaka', locale: 'en-GB' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('dialog', (d) => d.dismiss());
await page.addInitScript(() => {
  if (!sessionStorage.getItem('wi-keep')) {
    localStorage.clear(); localStorage.setItem('tt.startupSeen', '9999999999999'); localStorage.setItem('tt.checklist.dismissed', '1');
    sessionStorage.setItem('wi-keep', '1');
  }
});
await page.goto(APP, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1500);
check('checklist stays closed once dismissed', !(await page.isVisible('.checklist')), 'open');

await page.click('.dv-tab:has-text("Journal")');
await page.waitForSelector('.journal .jr-head');
const g = await page.locator('.dv-groupview:has(.dv-tab:has-text("Journal"))').boundingBox();
if (g && g.y > 400) {
  await page.mouse.move(g.x + g.width / 2, g.y - 1); await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, 140, { steps: 8 }); await page.mouse.up(); await page.waitForTimeout(300);
}
await page.click('.journal .tabs button:has-text("What-if")');
await page.waitForSelector('.wi .chips button:has-text("TP 2R fixed")');
check('presets drawn as toggles', (await page.locator('.wi .chips button').count()) === 5, await page.locator('.wi .chips button').allInnerTexts());
check('two presets picked by default', (await page.locator('.wi .chips button[aria-pressed="true"]').count()) === 2, 'pressed');
await page.click('.wi .chips button:has-text("Time stop 4h")');
await page.click('.wi .chips button:has-text("Custom")');
await page.selectOption('select[aria-label="Take profit mode"]', 'r');
await page.fill('input[aria-label="Take profit value"]', '');
await page.click('.wi button:has-text("Run what-if")');
await page.waitForSelector('.wi [role=alert]');
check('custom form says what is missing', /Take profit in R needs a number/.test(await page.locator('.wi [role=alert]').innerText()), await page.locator('.wi [role=alert]').innerText());
await page.fill('input[aria-label="Take profit value"]', '1.5');
await page.click('.wi button:has-text("Run what-if")');
await page.waitForSelector('.wi table.wi-sum tbody tr', { timeout: 60000 });
const sumRows = await page.locator('.wi table.wi-sum tbody tr').count();
check('summary: you + 4 rule sets', sumRows === 5, sumRows);
check('summary: first row is what he did', /What you did/.test(await page.locator('.wi table.wi-sum tbody tr').first().innerText()), 'row');
const counts = await page.locator('[data-testid=wi-counts]').innerText();
check('counts line', /closed trades?: \d+ replayed/.test(counts), counts);
check('equity chart: one line per row', (await page.locator('.wi-chart polyline').count()) === 5, await page.locator('.wi-chart polyline').count());
check('trade list rows', (await page.locator('.wi-trades tbody tr').count()) >= 3, await page.locator('.wi-trades tbody tr').count());
check('R figures formatted', /[+-]\d+\.\d\dR|0\.00R/.test(await page.locator('.wi table.wi-sum').innerText()), 'R');
check('session table', (await page.locator('.wi-cols > div:nth-child(2) tbody tr').count()) >= 1, 'sessions');
check('no emoji in the tab', !/[\u{1F300}-\u{1FAFF}]/u.test(await page.locator('.wi').innerText()), 'emoji');
await page.locator('.journal').screenshot({ path: '/tmp/ref-whatif-dark.png' });

// ----- help: ? in the panel header ----------------------------------------------------------------------
const helpBtn = page.locator('.dv-groupview:has(.dv-tab.dv-active-tab:has-text("Journal")) .dv-help-btn');
check('? button on the journal panel header', (await helpBtn.count()) === 1, await helpBtn.count());
await helpBtn.click();
await page.waitForSelector('.help-card [data-testid=help-page]');
check('help opens the journal page', (await page.locator('#help-h').innerText()) === 'Journal', await page.locator('#help-h').innerText());
check('Bangla summary first', (await page.locator('.help-page > *').first().evaluate((e) => e.tagName)) === 'H2'
  && (await page.locator('.help-page blockquote[lang=bn]').count()) === 1, 'quote');
check('journal page explains what-if', /same bar|touches both the stop and the target/i.test(await page.locator('.help-page').innerText()), 'what-if');
await page.click('.help-nav button:has-text("Help contents")');
await page.waitForFunction(() => document.querySelector('#help-h')?.textContent === 'Help');
await page.click('.help-page a:has-text("Alerts")');
await page.waitForFunction(() => document.querySelector('#help-h')?.textContent === 'Alerts');
check('links between help pages', true, '');
const injected = await page.evaluate(() => document.querySelectorAll('.help-page script, .help-page iframe, .help-page img, .help-page [onerror], .help-page a[href^="javascript"]').length);
check('no HTML elements from pages', injected === 0, injected);
const pagesOk = await page.evaluate(async () => {
  const navs = [...document.querySelectorAll('.help-nav button')].map((b) => b.textContent);
  return navs.length;
});
check('13 help pages plus the checklist link', pagesOk === 14, pagesOk);
await page.locator('.help-card').screenshot({ path: '/tmp/ref-help-dark.png' });
await page.keyboard.press('Escape');
await page.waitForSelector('.help-card', { state: 'detached' });

// chart group too
const chartHelp = page.locator('.dv-groupview:has(.dv-tab.dv-active-tab:has-text("Chart")) .dv-help-btn');
if (await chartHelp.count()) {
  await chartHelp.click();
  await page.waitForFunction(() => document.querySelector('#help-h')?.textContent === 'Chart');
  check('chart ? opens the chart page', true, '');
  await page.keyboard.press('Escape');
}

// ----- checklist ------------------------------------------------------------------------------------------
await page.evaluate(() => localStorage.removeItem('tt.checklist.dismissed'));
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.checklist .cl-item', { timeout: 30000 });
check('checklist opens at the first start', true, '');
const items = await page.locator('.checklist .cl-item').count();
check('10 checklist items', items === 10, items);
check('needs-you items first', (await page.locator('.checklist .cl-item').first().getAttribute('class')).includes('needs_you'), await page.locator('.checklist .cl-item').first().getAttribute('class'));
check('summary line', /needs? you · \d+ OK/.test(await page.locator('[data-testid=cl-summary]').innerText()), await page.locator('[data-testid=cl-summary]').innerText());
check('Bangla hints', (await page.locator('.checklist .cl-hint[lang=bn]').count()) === 10, 'bn');
check('not-on-this-OS chips', (await page.locator('.checklist .chip:has-text("Not on this OS")').count()) >= 2, 'chips');
await page.locator('.checklist').screenshot({ path: '/tmp/ref-checklist-dark.png' });
await page.click('.cl-item[data-id=demo] button:has-text("Open Settings > Accounts")');
await page.waitForSelector('.modal h3:has-text("Accounts")', { timeout: 10000 });
check('button opens Settings', !(await page.isVisible('.checklist')), 'still open');
await page.keyboard.press('Escape');
await page.mouse.click(5, 5);
await page.waitForTimeout(400);
if (await page.isVisible('.modal h3:has-text("Accounts")')) { await page.locator('.modal button[aria-label="Close"]').first().click().catch(() => {}); }
await page.waitForTimeout(300);
await page.keyboard.press('Control+k');
await page.fill('.cmdk input', 'checklist');
await page.keyboard.press('Enter');
await page.waitForSelector('.checklist .cl-item');
check('Ctrl+K opens the checklist', true, '');
await page.click('.checklist button:has-text("Done, don\'t show at start")');
check('dismissal stored', (await page.evaluate(() => localStorage.getItem('tt.checklist.dismissed'))) === '1', 'not stored');
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1200);
check('checklist stays closed after Done', !(await page.isVisible('.checklist')), 'open');
await page.click('button[aria-label="Menu"]');
await page.click('.menu-item:has-text("Setup checklist")');
await page.waitForSelector('.checklist .cl-item');
check('menu opens the checklist', true, '');
await page.keyboard.press('Escape');

check('no page errors', errors.length === 0, errors);
console.log(JSON.stringify(out, null, 1));
await browser.close();
if (fail.length) { console.error('FAILED:', fail.join(', ')); process.exit(1); }
console.log('ui_whatif_help: all checks passed');
