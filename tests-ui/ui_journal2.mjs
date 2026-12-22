// Journal upgrade: auto entry/exit screenshots on a paper trade (chart on screen, and a hidden chart
// for a symbol that is not open), thumbnails, exit efficiency and replay in the trade editor, the
// tilt meter (card and status bar), a missed trade with its outcome from bars, the weekly review.
// Run from /tmp/pw:  CHROME_PATH=... TT_PORT=8776 node ui_journal2.mjs   (engine with --token dev)
import { chromium } from 'playwright';

const PORT = process.env.TT_PORT || '8776';
const ENGINE = `http://127.0.0.1:${PORT}`;
const APP = `http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`;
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(300); }
  return v;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, timezoneId: 'Asia/Dhaka', locale: 'en-GB' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('dialog', (d) => d.accept());
await page.addInitScript(() => { if (!sessionStorage.getItem('jx-keep')) { localStorage.clear(); localStorage.setItem('tt.startupSeen', '9999999999999'); sessionStorage.setItem('jx-keep', '1'); } });

await page.goto(APP, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(2500);
await page.mouse.move(700, 300); await page.mouse.down(); await page.mouse.up(); // this window answers chart requests

// ----- auto screenshots on a paper trade --------------------------------------------------------
const sym = await page.evaluate(() => window.__ttWorkspace.chart.market?.symbol);
out.chartSymbol = sym;
const q = (await call('/bars?account_id=paper&symbol=XAUUSD&timeframe=1&limit=5')).at(-1);
const r1 = await call('/orders', { client_order_id: `ord-ui2a-${stamp}`, account_id: 'paper', symbol: 'XAUUSD', side: 'buy', risk_pct: 0.5,
  sl: +(q.close - 15).toFixed(2), tp: +(q.close + 30).toFixed(2) });
check('paper order filled', r1.ok, r1);
const pid = r1.result.position_ticket;
const entry = await until(async () => (await call(`/journal/media/paper/${pid}`)).find((x) => x.kind === 'entry' && x.id));
check('entry screenshot stored by the app', !!entry && /\.(webp|png)$/.test(entry.id) && entry.bytes > 5000, entry);
await sleep(1500);
await call(`/positions/paper/${pid}/close`, {});
await call('/journal/sync', {});
const exit = await until(async () => (await call(`/journal/media/paper/${pid}`)).find((x) => x.kind === 'exit' && x.id));
check('exit screenshot stored after the close', !!exit, exit);

// a symbol the chart does not show: drawn on a hidden chart (or a note says why not)
const e2 = (await call('/bars?account_id=paper&symbol=EURUSD&timeframe=1&limit=5')).at(-1);
const r2 = await call('/orders', { client_order_id: `ord-ui2b-${stamp}`, account_id: 'paper', symbol: 'EURUSD', side: 'sell', risk_pct: 0.25,
  sl: +(e2.close + 0.002).toFixed(5) });
const pid2 = r2.result.position_ticket;
const off = await until(async () => (await call(`/journal/media/paper/${pid2}`)).find((x) => x.kind === 'entry'));
check('other symbol: picture from a hidden chart, or a skip note', !!off && off.symbol === 'EURUSD' && (!!off.id || !!off.skipped), off);
out.offscreen = off?.id ? `picture ${off.bytes} bytes` : `skipped: ${off?.skipped}`;
const chartStill = await page.evaluate(() => window.__ttWorkspace.chart.market?.symbol);
check('the chart on screen was not switched', chartStill === sym, chartStill);
await call(`/positions/paper/${pid2}/close`, {});
await call('/journal/sync', {});
if (off?.id) {
  const f = await fetch(`${ENGINE}/journal/media-file/${off.id}`, { headers: H });
  const buf = Buffer.from(await f.arrayBuffer());
  (await import('node:fs')).writeFileSync('/tmp/ref-journal2-offscreen.' + off.id.split('.')[1], buf);
}
if (entry?.id) {
  const f = await fetch(`${ENGINE}/journal/media-file/${entry.id}`, { headers: H });
  (await import('node:fs')).writeFileSync('/tmp/ref-journal2-entry.' + entry.id.split('.')[1], Buffer.from(await f.arrayBuffer()));
}

// ----- journal: tilt, trades, editor ------------------------------------------------------------
await page.click('.dv-tab:has-text("Journal")');
await page.waitForSelector('.journal .jr-head');
const g = await page.locator('.dv-groupview:has(.dv-tab:has-text("Journal"))').boundingBox();
if (g && g.y > 400) {
  await page.mouse.move(g.x + g.width / 2, g.y - 1); await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, 200, { steps: 8 }); await page.mouse.up(); await page.waitForTimeout(300);
}
await page.click('.journal button:has-text("Sync")');
await page.waitForSelector(`.jr-trades tbody tr.clickable`);
check('tilt card on the trades tab', !!(await page.$('.jx-tilt [role=meter]')), 'missing');
check('tilt meter in the status bar', !!(await page.$('.statusbar .jx-tilt-sb [role=meter]')), 'missing');
await page.click('.jx-tilt-head');
out.tilt = (await page.innerText('.jx-tilt')).replace(/\s+/g, ' ').slice(0, 200);
const kept = await page.$$eval('.jr-trades thead th', (t) => t.map((x) => x.textContent).includes('Kept'));
check('exit efficiency column', kept, 'no Kept column');
await page.locator('.jr-trades tbody tr.clickable', { hasText: 'XAUUSD' }).first().click();
await page.waitForSelector('.jr-modal .jx-shots');
const imgs = await until(async () => {
  const n = await page.$$eval('.jx-shots img', (i) => i.filter((x) => x.complete && x.naturalWidth > 100).length);
  return n >= 2 ? n : 0;
}, 10000);
check('entry and exit thumbnails in the editor', imgs >= 2, imgs);
const caps = await page.$$eval('.jx-shot .jx-cap', (c) => c.map((x) => x.textContent));
check('thumbnails labelled entry and exit', caps.includes('entry') && caps.includes('exit'), caps);
check('exit efficiency facts', !!(await page.$('.jx-eff')), 'missing');
await page.locator('.jr-modal').screenshot({ path: '/tmp/ref-journal2-editor.png' });
// manual: add a screenshot from the chart
await page.click('.jx-shots button:has-text("Add screenshot")');
await until(async () => (await page.$$('.jx-shot')).length >= 3, 10000);
const manual = (await call(`/journal/media/paper/${pid}`)).filter((x) => x.kind === 'manual');
check('manual screenshot added', manual.length === 1 && !!manual[0].id, manual);
// lightbox
await page.click('.jx-shot button.jx-thumb >> nth=0');
await page.waitForSelector('.jx-lightbox img');
await page.screenshot({ path: '/tmp/ref-journal2-lightbox.png' });
await page.click('.jx-lightbox');
// replay
await page.click('.jr-modal button:has-text("Replay on chart")');
await page.waitForSelector('.jr-modal', { state: 'detached' });
const rep = await until(async () => page.evaluate(() => {
  const c = window.__ttWorkspace.chart;
  const ids = new Set(window.__ttReplayIds?.() || []);
  const ds = c.drawings.all().filter((d) => ids.has(d.id));
  return ds.length ? { n: ds.length, types: ds.map((d) => d.type), tf: c.market.timeframe, sym: c.market.symbol } : null;
}), 8000);
check('replay drew entry/exit/SL/TP on the chart', !!rep && rep.n >= 3 && rep.types.includes('position'), rep);
out.replay = rep;
{ // give the chart room again to look at the replay
  const gb = await page.locator('.dv-groupview:has(.dv-tab:has-text("Journal"))').boundingBox();
  if (gb) { await page.mouse.move(gb.x + gb.width / 2, gb.y - 1); await page.mouse.down(); await page.mouse.move(gb.x + gb.width / 2, 820, { steps: 8 }); await page.mouse.up(); }
  await page.waitForTimeout(800);
  await page.screenshot({ path: '/tmp/ref-journal2-replay.png' });
  const gb2 = await page.locator('.dv-groupview:has(.dv-tab:has-text("Journal"))').boundingBox();
  if (gb2) { await page.mouse.move(gb2.x + gb2.width / 2, gb2.y - 1); await page.mouse.down(); await page.mouse.move(gb2.x + gb2.width / 2, 200, { steps: 8 }); await page.mouse.up(); await page.waitForTimeout(300); }
}

// ----- missed trade -----------------------------------------------------------------------------
await page.click('.journal .tabs button:has-text("Missed")');
await page.waitForSelector('.jx-missed');
const bars = await call('/bars?account_id=paper&symbol=XAUUSD&timeframe=1&limit=300');
const b0 = bars.at(-200);
const hi = Math.max(...bars.slice(-199).map((b) => b.high));
const d = new Date(b0.time + 60_000); // the minute after the bar opened, in Dhaka time
const local = new Date(d.getTime() + 6 * 3_600_000).toISOString().slice(0, 16);
await page.click('.jx-missed button:has-text("Log a missed trade")');
await page.fill('.jx-missed-form label:has-text("Symbol") input', 'XAUUSD');
await page.fill('.jx-missed-form input[type=datetime-local]', local);
await page.fill('.jx-missed-form label:has-text("Stop loss") input', (b0.low - 400).toFixed(2));
await page.fill('.jx-missed-form label:has-text("Take profit") input', hi.toFixed(2));
await page.selectOption('.jx-missed-form label:has-text("Why not taken") select', 'hesitated');
await page.fill('.jx-missed-form textarea', `UI test ${stamp}`);
await page.screenshot({ path: '/tmp/ref-journal2-missed-form.png' });
await page.click('.jx-missed-form button[type=submit]');
await page.waitForSelector('.jx-result');
const res = await page.textContent('.jx-result b');
check('missed trade outcome from bars', /TP first/.test(res), res);
await page.click('.jr-modal button:has-text("Done")');
await page.waitForSelector('.jx-missed-table tbody tr[data-id]');
const row = await page.locator('.jx-missed-table tbody tr[data-id]').first().innerText();
check('missed trade listed with its outcome', row.includes('XAUUSD') && row.includes('TP first'), row);
// a wrong level is refused in the form
await page.click('.jx-missed button:has-text("Log a missed trade")');
await page.fill('.jx-missed-form label:has-text("Planned entry") input', '2650');
await page.fill('.jx-missed-form label:has-text("Stop loss") input', '2660');
await page.click('.jx-missed-form button[type=submit]');
const err = await page.textContent('.jx-missed-form [role=alert]');
check('missed form refuses a stop above a buy entry', /below the entry/.test(err), err);
await page.click('.jr-modal button:has-text("Cancel")');
await page.locator('.journal').screenshot({ path: '/tmp/ref-journal2-missed.png' });

// ----- weekly review ----------------------------------------------------------------------------
await page.click('.journal .tabs button:has-text("Weekly review")');
await page.waitForSelector('.jx-week .jx-notes li');
const weeks = await page.$$eval('.jx-weeks li[role=option]', (l) => l.map((x) => x.textContent));
check('weeks listed with the running week', weeks.some((w) => w.includes('running')), weeks);
// the running week holds this test's trades
await page.locator('.jx-weeks li[role=option]', { hasText: 'running' }).click();
await page.waitForTimeout(600);
const notes = await page.$$eval('.jx-notes li', (l) => l.map((x) => x.textContent));
check('weekly review notes from the numbers', notes.some((n) => /trades, win rate/.test(n)) && notes.some((n) => /missed setup/.test(n)), notes);
check('tilt by day bars', (await page.$$('.jx-tiltbars > div')).length >= 1, 'none');
await page.locator('.journal').screenshot({ path: '/tmp/ref-journal2-review-dark.png' });
// light theme through the app's own menu
await page.click('button[aria-label="Menu"]');
await page.click('.menu-item:has-text("Theme")');
await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
await page.mouse.click(5, 500);
await page.waitForTimeout(300);
await page.locator('.journal').screenshot({ path: '/tmp/ref-journal2-review-light.png' });
await page.click('.journal .tabs button:has-text("Missed")');
await page.waitForSelector('.jx-missed-table tbody tr[data-id]');
await page.locator('.journal').screenshot({ path: '/tmp/ref-journal2-missed-light.png' });
await page.click('.journal .tabs button:has-text("Trades")');
await page.locator('.jr-trades tbody tr.clickable', { hasText: 'XAUUSD' }).first().click();
await page.waitForSelector('.jr-modal .jx-shots img');
await page.waitForTimeout(500);
await page.locator('.jr-modal').screenshot({ path: '/tmp/ref-journal2-editor-light.png' });
await page.keyboard.press('Escape');
await page.click('button[aria-label="Menu"]');
await page.click('.menu-item:has-text("Theme")');

check('no page errors', errors.length === 0, errors);
console.log(JSON.stringify(out, null, 1));
await browser.close();
if (fail.length) { console.error('FAILED:', fail.join(', ')); process.exit(1); }
console.log('ui_journal2: all checks passed');
