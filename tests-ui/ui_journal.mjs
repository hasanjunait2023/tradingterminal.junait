// Journal: import an MT5 statement (UTF-16 HTML), calendar, breakdown, playbooks, trade review editor
// with a ticked playbook rule that survives a reload, in dark and light theme.
// Run from /tmp/pw:  CHROME_PATH=... TT_PORT=8765 node ui_journal.mjs
import { chromium } from 'playwright';

const PORT = process.env.TT_PORT || '8765';
const APP = `http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`;
const REPORT = `<html><body><table>
<tr><th colspan="14"><div><b>Trade History Report</b></div></th></tr>
<tr align="center"><th colspan="14"><div><b>Positions</b></div></th></tr>
<tr align="center"><td><b>Time</b></td><td><b>Position</b></td><td><b>Symbol</b></td><td><b>Type</b></td><td><b>Volume</b></td>
<td><b>Price</b></td><td><b>S / L</b></td><td><b>T / P</b></td><td><b>Time</b></td><td><b>Price</b></td><td><b>Commission</b></td>
<td><b>Swap</b></td><td colspan="2"><b>Profit</b></td></tr>
<tr align="right"><td>2026.12.01 08:00:00</td><td>1001</td><td>XAUUSDm</td><td>buy</td><td class="hidden" colspan="8"></td><td>0.10</td>
<td>2650.00</td><td>2645.00</td><td>2660.00</td><td>2026.12.01 09:30:00</td><td>2660.00</td><td>-0.70</td><td>0.00</td><td colspan="2">100.00</td></tr>
<tr align="right"><td>2026.12.02 14:00:00</td><td>1002</td><td>EURUSDm</td><td>sell</td><td>0.50</td>
<td>1.10500</td><td>1.10700</td><td></td><td>2026.12.03 10:00:00</td><td>1.10600</td><td>-3.50</td><td>-1.20</td><td colspan="2">-50.00</td></tr>
<tr align="right"><td>2026.12.04 10:00:00</td><td>1003</td><td>XAUUSDm</td><td>balance</td><td>1</td><td>1</td><td></td><td></td><td>2026.12.04 10:00:00</td><td>1</td><td>0</td><td>0</td><td>5</td></tr>
<tr align="center"><th colspan="14"><div><b>Orders</b></div></th></tr>
<tr><td>Open Time</td><td>Order</td><td>Symbol</td></tr>
</table></body></html>`;
// MT5 saves reports as UTF-16 LE with a byte-order mark
const FILE = { name: 'ReportHistory-1234.html', mimeType: 'text/html', buffer: Buffer.from('\ufeff' + REPORT, 'utf16le') };

const stamp = Date.now().toString(36);
const LABEL = `UI test ${stamp}`;
const BOOK = `London sweep ${stamp}`;
const out = {};
const fail = [];
const check = (name, ok, got) => { out[name] = ok ? 'ok' : `FAIL (${JSON.stringify(got)})`; if (!ok) fail.push(name); };

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, timezoneId: 'Asia/Dhaka', locale: 'en-GB' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('dialog', (d) => d.accept());
await page.addInitScript(() => { if (!sessionStorage.getItem('jr-keep')) (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); });

async function open() {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.click('.dv-tab:has-text("Journal")');
  await page.waitForSelector('.journal .jr-head');
  // drag the sash above the bottom dock up, so the journal gets most of the window
  const g = await page.locator('.dv-groupview:has(.dv-tab:has-text("Journal"))').boundingBox();
  if (g && g.y > 400) {
    await page.mouse.move(g.x + g.width / 2, g.y - 1);
    await page.mouse.down();
    await page.mouse.move(g.x + g.width / 2, 260, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
  }
}
async function tab(name) { await page.click(`.journal .tabs button:has-text("${name}")`); await page.waitForTimeout(250); }
const shot = (n) => page.locator('.journal').screenshot({ path: `/tmp/ref-journal-${n}.png` });

await open();

// ----- import ------------------------------------------------------------------------------------
await page.click('.journal button:has-text("Import statement")');
await page.fill('.jr-import label:has-text("Label") input', LABEL);
await page.fill('.jr-import input[type=number]', '0');
await page.setInputFiles('.jr-import input[type=file]', FILE);
await page.screenshot({ path: '/tmp/ref-journal-import-form.png' });
await page.click('.jr-import button[type=submit]');
await page.waitForSelector('.jr-import-res', { timeout: 20000 });
const counts = await page.$$eval('.jr-import-res b[data-k]', (b) => Object.fromEntries(b.map((x) => [x.dataset.k, Number(x.textContent)])));
check('import counts 2/2/0', counts.found === 2 && counts.added === 2 && counts.skipped === 0, counts);
await page.screenshot({ path: '/tmp/ref-journal-import-result.png' });
await page.click('.jr-modal button:has-text("Done")');
const src = await page.$eval('.journal select[aria-label="Journal source"]', (s) => s.value);
check('source switched to import', src.startsWith('import:'), src);
await page.waitForSelector('.jr-trades tbody tr.clickable');
const syms = await page.$$eval('.jr-trades tbody tr.clickable td:nth-child(2)', (t) => t.map((x) => x.textContent).sort());
check('imported trades listed', JSON.stringify(syms.map((s) => s.toUpperCase())) === JSON.stringify(['EURUSDM', 'XAUUSDM']), syms);
out.stats = (await page.innerText('.jr-stats')).replace(/\s+/g, ' ').trim();

// importing the same file again adds nothing twice
await page.click('.journal button:has-text("Import statement")');
await page.fill('.jr-import label:has-text("Label") input', LABEL);
await page.setInputFiles('.jr-import input[type=file]', FILE);
await page.click('.jr-import button[type=submit]');
await page.waitForSelector('.jr-import-res');
const again = await page.$$eval('.jr-import-res b[data-k]', (b) => Object.fromEntries(b.map((x) => [x.dataset.k, Number(x.textContent)])));
check('re-import skips existing', again.added === 0 && again.skipped === 2, again);
await page.keyboard.press('Escape');
check('Escape closes the dialog', !(await page.$('.jr-modal')), 'still open');

// a bad file is refused with the engine's reason, inside the dialog
await page.click('.journal button:has-text("Import statement")');
await page.fill('.jr-import label:has-text("Label") input', `${LABEL} bad`);
await page.setInputFiles('.jr-import input[type=file]', { name: 'x.csv', mimeType: 'text/csv', buffer: Buffer.from('hello,world\n1,2\n') });
await page.click('.jr-import button[type=submit]');
await page.waitForSelector('.jr-import [role=alert]');
out.badFile = await page.textContent('.jr-import [role=alert]');
await page.click('.jr-modal button:has-text("Cancel")');
await shot('trades-dark');

// ----- calendar ----------------------------------------------------------------------------------
await tab('Calendar');
await page.waitForSelector('.jr-day.has');
const month = await page.textContent('.jr-month');
const days = await page.$$eval('.jr-day.has', (b) => b.map((x) => x.dataset.date));
check('calendar shows the two trading days', JSON.stringify(days) === JSON.stringify(['2026-12-01', '2026-12-03']), { month, days });
const cards = await page.$$eval('.jr-cards div', (d) => Object.fromEntries(d.map((x) => [x.querySelector('span').textContent, x.querySelector('b').textContent])));
check('month net and best/worst day', cards['Month net'] === '+44.60' && cards['Best day'] === '+99.30' && cards['Worst day'] === '-54.70' && cards['Green / red days'] === '1 / 1', cards);
const week = await page.$$eval('.jr-week b', (b) => b.map((x) => x.textContent));
check('weekly total column', week.includes('+44.60'), week);
await shot('calendar-dark');
await page.click('.jr-day[data-date="2026-12-01"]');
await page.waitForSelector('.jr-stats .jr-chip');
const dayRows = await page.$$eval('.jr-trades tbody tr.clickable', (r) => r.length);
check('day click filters trades', dayRows === 1, dayRows);
await page.click('.jr-stats .jr-chip');
check('day filter clears', (await page.$$eval('.jr-trades tbody tr.clickable', (r) => r.length)) === 2, 'rows');

// ----- breakdown ---------------------------------------------------------------------------------
await tab('Breakdown');
await page.click('.jr-seg button:has-text("Symbol")');
await page.waitForSelector('.jr-break tbody tr .jr-bar');
const br = await page.$$eval('.jr-break tbody tr', (r) => r.map((x) => [x.cells[0].textContent, x.cells[3].textContent]));
check('breakdown by symbol', br.length === 2 && br.some(([k, n]) => k === 'XAUUSDM' && n === '+99.30'), br);
await page.click('.jr-seg button:has-text("Weekday")');
await page.waitForTimeout(150);
out.weekday = await page.$$eval('.jr-break tbody tr', (r) => r.map((x) => x.cells[0].textContent).join(','));
await shot('breakdown-dark');

// ----- playbooks ---------------------------------------------------------------------------------
await tab('Playbooks');
await page.click('.jr-book-actions button:has-text("New playbook")');
await page.fill('.jr-book-edit label:has-text("Name") input', BOOK);
for (const r of ['Asian high or low swept', 'Displacement candle closes back inside', 'SL beyond the sweep wick']) {
  await page.fill('.jr-addrule input', r);
  await page.keyboard.press('Enter');
}
await page.fill('.jr-book-edit textarea', 'London open only, skip red-folder news.');
await page.click('.jr-book-actions button:has-text("Save playbooks")');
await page.waitForSelector('.toast:has-text("Playbooks saved")');
check('playbook saved with 3 rules', (await page.$$eval('.jr-rules li', (l) => l.length)) === 3, 'rules');
await shot('playbooks-dark');

// ----- trade review editor -----------------------------------------------------------------------
await tab('Trades');
await page.click('.jr-trades tbody tr.clickable:has-text("XAUUSDm")');
await page.waitForSelector('.jr-modal .jr-facts');
await page.fill('.jr-form label:has-text("Setup") input', 'London sweep');
await page.selectOption('.jr-form label:has-text("Playbook") select', BOOK);
await page.locator('.jr-check .jr-checkrow input').nth(1).check();
await page.click('.jr-field [role=radiogroup] button:has-text("Yes")');
await page.selectOption('.jr-form label:has-text("Emotion") select', 'calm');
await page.click('.jr-form .jr-chip:has-text("early exit")');
await page.click('.jr-rating button[aria-label="4 of 5"]');
await page.fill('.jr-form label:has-text("Notes") textarea', 'Clean sweep of the Asian high; took profit a little early.');
await page.screenshot({ path: '/tmp/ref-journal-editor-dark.png' });
await page.click('.jr-modal button.primary:has-text("Save")');
await page.waitForSelector('.toast:has-text("Journal saved")');
const rowStars = await page.$$eval('.jr-trades tbody tr.clickable:has-text("XAUUSDm") .jr-stars .jr-star', (s) => s.length);
const rowSetup = await page.textContent('.jr-trades tbody tr.clickable:has-text("XAUUSDm")');
check('row shows setup, playbook and rating', rowStars === 4 && rowSetup.includes('London sweep') && rowSetup.includes(BOOK), { rowStars, rowSetup });

// ----- reload: the review is kept ----------------------------------------------------------------
await page.evaluate(() => sessionStorage.setItem('jr-keep', '1'));
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1500);
await page.click('.dv-tab:has-text("Journal")');
await page.selectOption('.journal select[aria-label="Journal source"]', src);
await page.click('.jr-trades tbody tr.clickable:has-text("XAUUSDm")');
await page.waitForSelector('.jr-modal .jr-check');
const kept = await page.evaluate(() => {
  const m = document.querySelector('.jr-modal');
  const q = (s) => m.querySelector(s);
  return {
    playbook: [...m.querySelectorAll('.jr-form label')].find((l) => l.textContent.startsWith('Playbook'))?.querySelector('select').value,
    ticks: [...m.querySelectorAll('.jr-checkrow input')].map((i) => i.checked),
    plan: q('.jr-field [aria-checked=true]')?.textContent,
    mistakes: [...m.querySelectorAll('.jr-chip[aria-pressed=true]')].map((b) => b.textContent),
    rating: m.querySelectorAll('.jr-rating button.on').length,
    notes: q('textarea').value,
  };
});
check('review kept after reload', kept.playbook === BOOK && JSON.stringify(kept.ticks) === '[false,true,false]' && kept.plan === 'Yes'
  && kept.mistakes.join() === 'early exit' && kept.rating === 4 && kept.notes.startsWith('Clean sweep'), kept);
await page.keyboard.press('Escape');

// ----- light theme -------------------------------------------------------------------------------
await page.click('button[aria-label="Menu"]');
await page.click('.menu-item:has-text("Theme")');
await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
await page.mouse.click(5, 500);
await shot('trades-light');
await tab('Calendar');
await page.waitForSelector('.jr-day.has');
await shot('calendar-light');
await tab('Breakdown');
await page.waitForSelector('.jr-break tbody tr');
await shot('breakdown-light');
await tab('Playbooks');
await shot('playbooks-light');
await tab('Trades');
await page.click('.jr-trades tbody tr.clickable:has-text("XAUUSDm")');
await page.waitForSelector('.jr-modal .jr-check');
await page.screenshot({ path: '/tmp/ref-journal-editor-light.png' });
await page.keyboard.press('Escape');

// ----- phone layout (PWA): the same panel in one column ------------------------------------------
const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Asia/Dhaka' });
phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
await phone.addInitScript(() => localStorage.setItem('tt.startupSeen', '9999999999999')); // its own context: skip the start-up check modal
await phone.goto(`http://localhost:5173/?port=${PORT}&token=dev`, { waitUntil: 'domcontentloaded' });
await phone.waitForSelector('.mobile-tabs', { timeout: 30000 });
await phone.click('.mobile-tabs button:has-text("Journal")');
await phone.selectOption('.journal select[aria-label="Journal source"]', src);
await phone.waitForSelector('.jr-trades tbody tr.clickable');
await phone.screenshot({ path: '/tmp/ref-journal-phone-trades.png' });
await phone.click('.journal .tabs button:has-text("Calendar")');
await phone.waitForSelector('.jr-day.has');
await phone.screenshot({ path: '/tmp/ref-journal-phone-calendar.png' });
await phone.click('.journal .tabs button:has-text("Trades")');
await phone.click('.jr-trades tbody tr.clickable:has-text("XAUUSDm")');
await phone.waitForSelector('.jr-modal .jr-check');
await phone.screenshot({ path: '/tmp/ref-journal-phone-editor.png' });

console.log(JSON.stringify(out, null, 1));
console.log(fail.length ? `FAILED: ${fail.join(', ')}` : 'ALL CHECKS PASSED');
console.log(errors.length ? 'ERRORS ' + errors.join(' | ') : 'NO ERRORS');
await browser.close();
process.exit(fail.length || errors.length ? 1 : 0);
