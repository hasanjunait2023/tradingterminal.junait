// Trade management, OCO, guard bar, notifications, backups and the start-up check, against a paper engine.
// Run: cd /tmp/pw && CHROME_PATH=... node ui_manage.mjs   (engine on PORT, default 8768; Vite on 5173)
// Never restores a backup: the restore form is opened and cancelled only.
import { chromium } from 'playwright';
const PORT = process.env.PORT || '8768';
const BASE = `http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`;
const ENGINE = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
page.on('dialog', (d) => d.accept());
await page.addInitScript(() => { if (!sessionStorage.getItem('init')) { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); sessionStorage.setItem('init', '1'); } });
const out = {};
const fail = (msg) => { throw new Error(msg); };
const shot = (n) => page.screenshot({ path: `/tmp/ref-ui3-${n}.png` });
const ready = async () => {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(2000);
};
const openPositions = async () => { await page.click('.dv-tab:has-text("Positions")').catch(() => {}); await page.click('.tabs button:has-text("Open")'); };

try {
  await ready();
  // guard bar in the top bar
  await page.waitForSelector('.guard-bar .guard-meter', { timeout: 15000 });
  out.guard = await page.$$eval('.guard-meter', (e) => e.map((x) => ({ label: x.querySelector('.g-label')?.textContent, room: x.querySelector('.g-room')?.textContent, tip: x.getAttribute('title')?.split('\n')[1] })));
  if (out.guard.length < 2) fail('guard bar has fewer than 2 meters');

  // 1) paper market order with SL in pips from the order ticket
  await page.click('.dv-tab:has-text("Order")');
  await page.click('.ticket button:has-text("Fixed lots")');
  await page.selectOption('.ticket select[aria-label="Stop loss unit"]', 'pips');
  await page.fill('.ticket label.field:has-text("Stop loss") input', '50');
  await page.waitForTimeout(800);
  const before = await page.$$eval('.table-panel tbody tr .row-actions button:has-text("Manage")', (b) => b.length).catch(() => 0);
  await page.click('.ticket .send');
  await openPositions();
  await page.waitForFunction((n) => document.querySelectorAll('.table-panel tbody tr .row-actions button').length && [...document.querySelectorAll('.row-actions button')].filter((b) => b.textContent === 'Manage').length > n, before, { timeout: 15000 });
  const row = page.locator('.table-panel tbody tr', { has: page.locator('button:has-text("Manage")') }).last();
  out.position = (await row.textContent())?.slice(0, 80);

  // 2) Manage: break-even + trailing + two TP levels; validation first
  await row.locator('button:has-text("Manage")').click();
  await page.waitForSelector('.modal-card.manage');
  out.note = await page.$eval('.manage-note', (e) => e.textContent);
  await page.click('.modal-card.manage button:has-text("Save rules")');
  await page.waitForSelector('.modal-card.manage .form-err', { timeout: 5000 });
  out.emptyError = await page.$eval('.modal-card.manage .form-err', (e) => e.textContent);
  const sec = (n) => page.locator('.modal-card.manage .manage-sec').nth(n);
  await sec(0).locator('input[type=checkbox]').check();
  await sec(0).locator('label:has-text("At R") input').fill('1');
  await sec(1).locator('input[type=checkbox]').check();
  await sec(1).locator('label:has-text("Distance") input').fill('0');
  await page.click('.modal-card.manage button:has-text("+ Level")');
  await page.click('.modal-card.manage button:has-text("+ Level")');
  await page.fill('input[aria-label="TP1 percent"]', '70');
  await page.fill('input[aria-label="TP2 percent"]', '40');
  await page.click('.modal-card.manage button:has-text("Save rules")');
  await page.waitForTimeout(300);
  out.fieldErrors = await page.$$eval('.modal-card.manage .field-err', (e) => e.map((x) => x.textContent));
  if (out.fieldErrors.length < 2) fail('expected field errors for distance 0 and 110% total');
  await shot('manage-errors-dark');
  await sec(1).locator('label:has-text("Distance") input').fill('20');
  await page.fill('input[aria-label="TP2 percent"]', '30');
  await page.click('.modal-card.manage button:has-text("Save rules")');
  await page.waitForSelector('.modal-card.manage .chip.good:has-text("Active")', { timeout: 10000 });
  await shot('manage-dark');
  await page.click('.modal-card.manage button:has-text("Close")');
  await page.waitForSelector('.mng-badge', { timeout: 10000 });
  out.badgeTitle = await page.$eval('.mng-badge', (e) => e.getAttribute('title'));

  // 3) reload: rules kept
  await ready();
  await openPositions();
  await page.waitForSelector('.mng-badge', { timeout: 15000 });
  await page.locator('.table-panel tbody tr', { has: page.locator('.mng-badge') }).first().locator('button:has-text("Manage")').click();
  await page.waitForSelector('.modal-card.manage .chip.good:has-text("Active")', { timeout: 10000 });
  out.kept = { be: await sec(0).locator('input[type=checkbox]').isChecked(), trailing: await sec(1).locator('input[type=checkbox]').isChecked(),
    tps: await page.$$eval('.tp-row', (r) => r.length), tp1: await page.inputValue('input[aria-label="TP1 percent"]') };
  if (!out.kept.be || !out.kept.trailing || out.kept.tps !== 2 || out.kept.tp1 !== '70') fail('rules not kept after reload ' + JSON.stringify(out.kept));
  // 4) remove rules
  await page.click('.modal-card.manage button:has-text("Stop managing")');
  await page.waitForSelector('.modal-card.manage .chip:has-text("Not managed")', { timeout: 10000 });
  await page.click('.modal-card.manage button:has-text("Close")');
  await page.waitForFunction(() => !document.querySelector('.mng-badge'), null, { timeout: 10000 });
  out.badgeGone = true;
  await shot('chart-dark');

  // 5) OCO on two pending orders (placed through the engine; linked in the UI)
  const price = await page.evaluate(async () => (await import('/src/lib/store.ts')).getState().quotes['paper|' + (await import('/src/lib/store.ts')).getState().activeSymbol]?.bid);
  const sym = await page.evaluate(async () => (await import('/src/lib/store.ts')).getState().activeSymbol);
  if (!price) fail('no quote for ' + sym);
  for (const [side, k] of [['buy', 0.97], ['sell', 1.03]]) {
    const p = +(price * k).toFixed(2);
    const r = await fetch(`${ENGINE}/orders`, { method: 'POST', headers: H, body: JSON.stringify({ client_order_id: `ocotest-${side}-${Date.now()}`, account_id: 'paper', symbol: sym, side, type: 'limit', volume: 0.01, price: side === 'buy' ? p : +(price * 1.03).toFixed(2), sl: side === 'buy' ? +(p * 0.99).toFixed(2) : +(price * 1.04).toFixed(2) }) }).then((x) => x.json());
    if (r.ok === false) fail('pending order refused: ' + JSON.stringify(r));
  }
  await page.click('.tabs button:has-text("Pending")');
  await page.waitForFunction(() => document.querySelectorAll('.pick-col input[type=checkbox]').length >= 2, null, { timeout: 15000 });
  const boxes = page.locator('td.pick-col input[type=checkbox]:not([disabled])');
  await boxes.nth(0).check(); await boxes.nth(1).check();
  await page.click('.oco-bar button:has-text("Link as OCO")');
  await page.waitForSelector('.chip:has-text("OCO #")', { timeout: 10000 });
  out.oco = await page.$$eval('.chip:has-text("OCO #")', (e) => e.map((x) => x.textContent));
  await shot('pending-oco-dark');
  await page.locator('button:has-text("Unlink")').first().click();
  await page.waitForFunction(() => !document.querySelector('td .chip.accent'), null, { timeout: 10000 });
  out.ocoUnlinked = true;

  // 6) Settings: notifications + backups
  await page.click('button[title="Accounts and AI keys"]');
  await page.waitForSelector('#notify-h', { timeout: 10000 });
  const ns = page.locator('section[aria-labelledby="notify-h"]');
  await ns.locator('label:has-text("Telegram chat id") input').fill('hello world');
  await ns.locator('button:has-text("Save notifications")').click();
  await page.waitForSelector('section[aria-labelledby="notify-h"] .field-err', { timeout: 5000 });
  await ns.locator('label:has-text("Telegram chat id") input').fill('123456789');
  await ns.locator('label:has-text("Repeat the same alert") input').fill('15');
  await ns.locator('label.inline:has-text("Margin level") input').uncheck();
  await ns.locator('button:has-text("Save notifications")').click();
  await page.waitForTimeout(800);
  out.notify = await fetch(`${ENGINE}/settings/notify`, { headers: H }).then((r) => r.json());
  if (out.notify.telegram_chat_id !== '123456789' || out.notify.cooldown_min !== 15 || out.notify.kinds.margin !== false) fail('notify not saved ' + JSON.stringify(out.notify));
  await ns.scrollIntoViewIfNeeded();
  await shot('settings-notify-dark');
  const bs = page.locator('section[aria-labelledby="backups-h"]');
  const n0 = await bs.locator('tbody tr td:has-text("manual")').count();
  await bs.locator('button:has-text("Back up now")').click();
  await page.waitForFunction((n) => document.querySelectorAll('section[aria-labelledby="backups-h"] tbody tr td').length && [...document.querySelectorAll('section[aria-labelledby="backups-h"] tbody td')].filter((t) => t.textContent === 'manual').length > n, n0, { timeout: 20000 });
  out.backups = await bs.locator('tbody tr').first().textContent();
  await bs.locator('button:has-text("Restore…")').first().click();
  out.restoreDisabled = await bs.locator('button:has-text("Restore backup")').isDisabled();
  await bs.locator('input[aria-label="Type RESTORE to confirm"]').fill('RESTORE');
  out.restoreEnabledAfterWord = await bs.locator('button:has-text("Restore backup")').isEnabled();
  await bs.scrollIntoViewIfNeeded();
  await shot('settings-backups-dark');
  await bs.locator('.restore-confirm button:has-text("Cancel")').click(); // never restore in this test
  if (!out.restoreDisabled || !out.restoreEnabledAfterWord) fail('restore confirm gate wrong');
  await page.click('.modal-card .modal-actions button:has-text("Close") >> nth=-1');

  // 7) start-up check (a sample report) and the bell
  await page.evaluate(async () => {
    const m = await import('/src/lib/store.ts');
    m.setState({ startupSeen: 0, startupReport: { time_ms: Date.now(), ok: false, issues: ['Paper: EURUSD buy 0.1 #9 has no stop loss'], accounts: [
      { account_id: 'paper', name: 'Paper (simulator)', status: 'connected', issues: ['EURUSD buy 0.1 #9 has no stop loss', '1 trade(s) closed while the app was off (journal re-synced)'],
        positions_without_sl: [{ ticket: 9, symbol: 'EURUSD', side: 'buy', volume: 0.1 }], closed_while_away: [4], unknown_orders: [], opened_outside_app: [], locked: false }] } });
  });
  await page.waitForSelector('.modal-card.startup', { timeout: 5000 });
  await shot('startup-dark');
  await page.click('.modal-card.startup button:has-text("Got it")');
  await page.click('.bell > button');
  await page.waitForSelector('.startup-row', { timeout: 5000 });
  out.bellStartup = await page.$eval('.startup-row', (e) => e.textContent);
  await page.click('.bell-panel .tabs button:has-text("System")');
  await shot('bell-dark');
  await page.click('.bell > button');
  // the real report from this engine is back on the next load (sample was only in this window)

  // 8) light theme pass
  await page.click('.appmenu > button');
  await page.click('.menu-item:has-text("Theme")');
  await page.waitForTimeout(600);
  await page.click('.tabs button:has-text("Open")');
  const row2 = page.locator('.table-panel tbody tr', { has: page.locator('button:has-text("Manage")') }).last();
  await row2.locator('button:has-text("Manage")').click();
  await page.waitForSelector('.modal-card.manage');
  await sec(0).locator('input[type=checkbox]').check();
  await page.click('.modal-card.manage button:has-text("+ Level")');
  await shot('manage-light');
  await page.click('.modal-card.manage button:has-text("Close")');
  await shot('chart-light');
  await page.click('button[title="Accounts and AI keys"]');
  await page.locator('section[aria-labelledby="notify-h"]').scrollIntoViewIfNeeded();
  await shot('settings-notify-light');
  await page.locator('section[aria-labelledby="backups-h"]').scrollIntoViewIfNeeded();
  await shot('settings-backups-light');
  await page.click('.modal-card .modal-actions button:has-text("Close") >> nth=-1');
  await page.evaluate(async () => { const m = await import('/src/lib/store.ts'); m.setState({ startupSeen: 0, startupReport: { ...m.getState().startupReport, ok: false, time_ms: Date.now() + 1, issues: ['x'], accounts: [{ account_id: 'paper', name: 'Paper (simulator)', status: 'connected', issues: ['x'], positions_without_sl: [{ ticket: 9, symbol: 'EURUSD', side: 'buy', volume: 0.1 }] }] } }); });
  await page.waitForSelector('.modal-card.startup', { timeout: 5000 });
  await shot('startup-light');
  await page.keyboard.press('Escape');
  out.guardLight = await page.$$eval('.guard-meter', (e) => e.length);
} catch (e) {
  errors.push('FAILED: ' + e.message);
  await shot('failure').catch(() => {});
}
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? 'ERRORS ' + errors.join(' | ') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0);
