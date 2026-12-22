// Armed trading hotkeys, click-to-place on the chart, the Pine editor's light theme and resolving an
// "outcome unknown" order, against a paper engine.
// Run: cd /tmp/pw && CHROME_PATH=... PORT=8772 DB=/tmp/ttui-a2/terminal.db node ui_hotkeys.mjs   (Vite on 5173)
// Only the paper (simulator) account is used.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
const PORT = process.env.PORT || '8772';
const DB = process.env.DB || '/tmp/ttui-a2/terminal.db';
const BASE = `http://localhost:5173/?port=${PORT}&token=dev`;
const ENGINE = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
page.on('dialog', (d) => d.accept());
await page.addInitScript(() => { if (!sessionStorage.getItem('init')) { localStorage.clear(); localStorage.setItem('tt.startupSeen', '9999999999999'); localStorage.setItem('tt.symbol', 'XAUUSD'); sessionStorage.setItem('init', '1'); } });
const out = {};
const fail = (msg) => { throw new Error(msg); };
const shot = (n) => page.screenshot({ path: `/tmp/ui-hotkeys-${n}.png` });
const eng = async (path) => (await fetch(ENGINE + path, { headers: H })).json();
const counts = async () => { const r = await eng('/accounts/paper/positions'); return { pos: r.positions.length, pend: r.pendings.length, pendings: r.pendings }; };
const ready = async (ws = 'chart') => {
  await page.goto(`${BASE}&workspace=${ws}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(2000);
};
const focusChart = async () => {
  const box = await page.locator('.chart-host').first().boundingBox();
  await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.8); // a plain click: no mode, no Alt
  await page.waitForTimeout(200);
};
const waitFor = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await new Promise((r) => setTimeout(r, 250)); } };
const BUY_KEY = 'Key for Buy market (one-click lots and SL / TP)';

try {
  // start from a flat paper (simulator) account so the 3% open-risk cap does not carry over between runs
  await fetch(`${ENGINE}/accounts/paper/close_all`, { method: 'POST', headers: H, body: JSON.stringify({ which: 'all' }) });
  await ready();
  // one-click settings give the hotkeys their lots and stop loss
  await page.click('.dv-tab:has-text("Order")');
  await page.click('.ticket .seg button:has-text("One-click")');
  await page.fill('input[aria-label="One-click stop loss pips"]', '20');
  await page.click('.ticket .seg button:has-text("Hotkeys")');
  await page.waitForSelector('.hk-settings');
  out.unboundByDefault = await page.$$eval('.hk-key', (e) => e.every((x) => x.value === ''));
  if (!out.unboundByDefault) fail('hotkeys must start unbound');

  // conflicts are refused, a free combo is saved
  await page.click(`input[aria-label="${BUY_KEY}"]`);
  await page.keyboard.press('Control+KeyK');
  await page.waitForSelector('.hk-err', { timeout: 3000 });
  out.conflict = await page.$eval('.hk-err', (e) => e.textContent);
  await page.keyboard.press('KeyB');
  out.plainLetter = await page.$eval('.hk-err', (e) => e.textContent);
  if (!/Ctrl or Alt/.test(out.plainLetter)) fail('a plain letter must be refused');
  await page.keyboard.press('Alt+Shift+KeyB');
  out.bound = await page.$eval(`input[aria-label="${BUY_KEY}"]`, (e) => e.value);
  if (out.bound !== 'Alt+Shift+B') fail(`binding not saved: ${out.bound}`);
  out.cmdBarStayedShut = !(await page.$('.cmdbar'));

  // disarmed: the key does nothing
  const c0 = await counts();
  await focusChart();
  await page.keyboard.press('Alt+Shift+KeyB');
  await page.waitForTimeout(2000);
  if ((await counts()).pos !== c0.pos) fail('a disarmed hotkey sent an order');
  out.disarmedNoOrder = true;
  if (await page.$('.hotkeys-armed')) fail('armed indicator shown while disarmed');

  // arm on the paper account: the indicator shows, the key sends a market order with a stop loss
  await page.check('.hk-settings label:has-text("Arm trading hotkeys") input');
  await page.waitForSelector('.hotkeys-armed', { timeout: 3000 });
  out.indicator = await page.$eval('.hotkeys-armed', (e) => e.textContent);
  await shot('armed');
  await focusChart();
  await page.keyboard.press('Alt+Shift+KeyB');
  const c1 = await waitFor(async () => { const c = await counts(); return c.pos > c0.pos ? c : null; });
  if (!c1) fail('armed hotkey did not open a position');
  const pos = (await eng('/accounts/paper/positions')).positions;
  out.hotkeyPosition = pos.map((p) => `${p.side} ${p.volume} ${p.symbol} sl=${p.sl}`);
  if (!pos.every((p) => p.sl)) fail('a hotkey position has no stop loss');

  // auto-repeat never fires twice; holding the key is one press
  await page.keyboard.down('Alt'); await page.keyboard.down('Shift');
  await page.keyboard.down('KeyB'); await page.waitForTimeout(700); await page.keyboard.up('KeyB');
  await page.keyboard.up('Shift'); await page.keyboard.up('Alt');
  await page.waitForTimeout(2500);
  out.afterHold = (await counts()).pos - c1.pos;
  if (out.afterHold > 1) fail(`holding the key sent ${out.afterHold} orders`);
  const c2 = await counts();

  // typing in a field: the key goes to the field, no order (shortcuts sheet search box)
  await page.keyboard.press('Control+Slash');
  await page.waitForSelector('.modal-card.shortcuts input');
  out.sheetGroup = await page.$eval('.modal-card.shortcuts', (e) => [...e.querySelectorAll('section')].find((s) => s.textContent.includes('Trading hotkeys'))?.textContent.slice(0, 160));
  if (!out.sheetGroup?.includes('Alt+Shift+B')) fail('shortcuts sheet does not list the hotkey');
  await page.focus('.modal-card.shortcuts input');
  await page.keyboard.press('Alt+Shift+KeyB');
  await page.waitForTimeout(2000);
  if ((await counts()).pos !== c2.pos) fail('a hotkey fired while typing');
  out.typingNoOrder = true;
  await page.keyboard.press('Escape');

  // disarm from the indicator: the key does nothing again
  await page.click('.hotkeys-armed button:has-text("Disarm")');
  if (await page.$('.hotkeys-armed')) fail('indicator still shown after disarm');
  await focusChart();
  await page.keyboard.press('Alt+Shift+KeyB');
  await page.waitForTimeout(2000);
  if ((await counts()).pos !== c2.pos) fail('hotkey sent an order after disarm');
  out.afterDisarmNoOrder = true;

  // click-to-place: the mode toggle, a click on the chart, the risk preview, then Place
  await page.click('.ticket .seg button:has-text("Regular form")');
  const p0 = await counts();
  await page.click('.click-place-toggle');
  const box = await page.locator('.chart-host').first().boundingBox();
  await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.72);
  let viaClick = true;
  const fallbackPx = Math.round((pos[0].open_price - 5) * 100) / 100;
  if (!(await page.waitForSelector('.click-place-pop', { timeout: 4000 }).catch(() => null))) {
    viaClick = false; // the headless renderer gave no click event: open it the way the click handler does
    await page.evaluate((px) => window.__ttClickPlace(px), fallbackPx);
    await page.waitForSelector('.click-place-pop', { timeout: 3000 });
  }
  out.clickPlaceViaRealClick = viaClick;
  await page.waitForSelector('.click-place-pop .cp-preview :text("Lot")', { timeout: 10000 });
  out.popover = await page.$eval('.click-place-pop', (e) => e.textContent.replace(/\s+/g, ' ').slice(0, 220));
  await shot('click-place');
  if ((await counts()).pend !== p0.pend) fail('something was sent before Place was pressed');
  // Cancel sends nothing
  await page.click('.click-place-pop button:has-text("Cancel")');
  await page.waitForTimeout(800);
  if ((await counts()).pend !== p0.pend) fail('Cancel placed an order');
  // again, and Place
  if (viaClick) await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.72);
  else await page.evaluate((px) => window.__ttClickPlace(px), fallbackPx);
  await page.waitForSelector('.click-place-pop .cp-preview :text("Lot")', { timeout: 10000 });
  const placeBtn = page.locator('.click-place-pop button.send');
  if (await placeBtn.isDisabled()) fail('Place disabled: ' + (await page.$eval('.click-place-pop', (e) => e.textContent)));
  await placeBtn.click();
  const p1 = await waitFor(async () => { const c = await counts(); return c.pend > p0.pend ? c : null; });
  if (!p1) fail('click-to-place did not place a pending order');
  out.pending = p1.pendings.map((o) => `${o.side} ${o.type} ${o.volume} @ ${o.price} sl=${o.sl}`);
  if (!p1.pendings.every((o) => o.sl)) fail('pending order without a stop loss');
  await page.click('.click-place-toggle'); // mode off

  // an order with an unknown outcome: the Positions panel offers to resolve it by hand
  const cid = `ui-unknown-${Date.now()}`;
  execFileSync('python3', ['-c', `import sqlite3,sys,time;c=sqlite3.connect(sys.argv[1]);c.execute("INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,price,sl,status,source,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",(sys.argv[2],'paper','XAUUSD','XAUUSD','buy','market',0.01,2650.0,2640.0,'unknown','manual',int(time.time()*1000)));c.commit()`, DB, cid]);
  const blocked = await (await fetch(`${ENGINE}/orders/preview`, { method: 'POST', headers: H, body: JSON.stringify({ client_order_id: 'preview-00000000', account_id: 'paper', symbol: 'XAUUSD', side: 'buy', type: 'market', volume: 0.01, sl: 1000 }) })).json();
  out.blockedWhileUnknown = !blocked.allowed && blocked.reasons.some((r) => r.includes('unknown'));
  await ready();
  await page.click('.dv-tab:has-text("Positions")').catch(() => {});
  await page.waitForSelector('.unknown-orders', { timeout: 20000 });
  out.unknownBanner = await page.$eval('.unknown-orders', (e) => e.textContent.slice(0, 140));
  await shot('unknown');
  await page.click('.unknown-orders button:has-text("It was not executed")');
  await page.click('.unknown-orders button:has-text("Confirm")');
  await page.waitForSelector('.unknown-orders', { state: 'detached', timeout: 10000 });
  const left = await eng('/orders/unknown?account_id=paper');
  out.unknownLeft = left.orders.length;
  if (left.orders.length) fail('unknown order still listed after resolve');

  // Pine editor follows the app theme, live
  await page.evaluate(() => localStorage.setItem('tt.bt.tab', 'pine'));
  await ready('quant');
  await page.click('button:has-text("Pine editor")').catch(() => {});
  await page.waitForSelector('.pine-editor .cm-editor', { timeout: 10000 });
  const bg = () => page.$eval('.pine-editor .cm-editor', (e) => getComputedStyle(e).backgroundColor);
  out.pineDark = await bg();
  await page.keyboard.press('Alt+KeyT'); // switch to light
  await page.waitForTimeout(500);
  out.pineLight = await bg();
  out.htmlTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.locator('.pine-wrap').first().screenshot({ path: '/tmp/ui-hotkeys-pine-light.png' });
  await shot('quant-light');
  if (out.pineLight !== 'rgb(255, 255, 255)') fail(`Pine editor not light in light mode: ${out.pineLight}`);
  await page.keyboard.press('Alt+KeyT');
  await page.waitForTimeout(500);
  out.pineBackToDark = await bg();
  if (out.pineBackToDark === 'rgb(255, 255, 255)') fail('Pine editor did not go back to dark');

  // hotkeys are not armed after a reload (session only)
  await ready();
  out.armedAfterReload = !!(await page.$('.hotkeys-armed'));
  if (out.armedAfterReload) fail('hotkeys armed after a reload');

  // AI settings: the remote embeddings switch goes with the save and warns that text leaves the PC
  await page.locator('.dv-tabs-container .dv-tab', { hasText: /^AI$/ }).first().click({ position: { x: 8, y: 12 } });
  await page.waitForSelector('button.ai-settings-btn', { state: 'visible' });
  await page.click('button.ai-settings-btn');
  await page.waitForSelector('.ais-card [role=tablist]');
  await page.click('button.ais-link:has-text("Semantic search")');
  const remoteBox = page.locator('.ais-box label:has-text("remote embeddings server") input');
  await remoteBox.check();
  out.remoteWarning = await page.$eval('.ais-box .warn', (e) => e.textContent);
  if (!/leaves this PC/.test(out.remoteWarning)) fail('no warning for remote embeddings');
  await page.fill('.ais-box label:has-text("Ollama URL") input', 'http://192.168.50.7:11434');
  await page.click('.ais-box button:has-text("Save")');
  const emb = await waitFor(async () => { const r = await eng('/ai/embeddings'); return r.remote ? r : null; }, 5000);
  out.remoteSaved = !!emb;
  if (!emb) fail('remote embeddings not saved with the flag');
  // back to this PC, switch off
  await remoteBox.uncheck();
  await page.fill('.ais-box label:has-text("Ollama URL") input', 'http://127.0.0.1:11434');
  await page.click('.ais-box button:has-text("Save")');
  const back = await waitFor(async () => { const r = await eng('/ai/embeddings'); return !r.remote && r.base_url.includes('127.0.0.1') ? r : null; }, 5000);
  out.localAgain = !!back;
  await page.keyboard.press('Escape');
} catch (e) {
  out.FAILED = e.message;
  await shot('fail').catch(() => {});
}
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? 'ERRORS:\n' + errors.slice(0, 15).join('\n') : 'NO ERRORS');
await browser.close();
process.exit(out.FAILED || errors.length ? 1 : 0);
