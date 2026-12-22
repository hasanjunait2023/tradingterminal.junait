// Named bracket templates on the order ticket (create, pick, buy on paper, managed rules appear) and dragging a
// pending order's entry line on the chart (Escape snaps back, Confirm moves it), against a paper engine.
// Run: cd /tmp/pw && CHROME_PATH=... PORT=8813 node ui_brackets.mjs   (Vite on 5173, engine --token dev)
// Only the paper (simulator) account is used.
import { chromium } from 'playwright';
const PORT = process.env.PORT || '8813';
const BASE = `http://127.0.0.1:5173/?port=${PORT}&token=dev`;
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
const shot = (n) => page.screenshot({ path: `/tmp/ui-brackets-${n}.png` });
const eng = async (path, init) => { const r = await fetch(ENGINE + path, { headers: H, ...init }); return r.json(); };
const waitFor = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await new Promise((r) => setTimeout(r, 300)); } };

try {
  // a flat paper account and no templates left from an earlier run
  await eng('/accounts/paper/close_all', { method: 'POST', body: JSON.stringify({ which: 'all' }) });
  for (const t of (await eng('/brackets')).templates) await eng(`/brackets/${t.id}`, { method: 'DELETE' });
  await page.goto(`${BASE}&workspace=chart`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(2000);

  // ---- 1. bracket template: create in the dialog, it is picked, SL / TP fill from it ----------------------
  await page.click('.dv-tab:has-text("Order")');
  await page.click('.ticket .seg button:has-text("Regular form")');
  await page.waitForSelector('select[aria-label="Bracket template (ticket)"]');
  out.defaultNone = await page.$eval('select[aria-label="Bracket template (ticket)"]', (e) => e.value === '');
  if (!out.defaultNone) fail('the ticket must start with no bracket');
  await page.click('button[aria-label="New bracket template"]');
  await page.waitForSelector('.modal-card.bracket-edit');
  await page.fill('input[aria-label="Template name"]', 'UI scalp');
  await page.fill('input[aria-label="Stop loss pips"]', '');
  await page.click('.bracket-edit button.primary');
  out.slRequired = await page.$eval('.bracket-edit', (e) => /stop loss is required/.test(e.textContent));
  if (!out.slRequired) fail('saving without a stop loss must be refused in the form');
  await page.fill('input[aria-label="Stop loss pips"]', '30');
  await page.fill('input[aria-label="Target 1 percent"]', '40');
  await page.click('.bracket-edit button.primary');
  out.sumChecked = await page.$eval('.bracket-edit', (e) => /must add up to 100/.test(e.textContent));
  if (!out.sumChecked) fail('targets not adding up to 100% must be refused');
  await page.fill('input[aria-label="Target 1 percent"]', '50');
  await page.check('input[aria-label="Break-even on"]');
  await shot('editor');
  await page.click('.bracket-edit button.primary');
  await page.waitForSelector('.modal-card.bracket-edit', { state: 'detached', timeout: 8000 });
  out.picked = await page.$eval('select[aria-label="Bracket template (ticket)"]', (e) => e.options[e.selectedIndex].text);
  if (!/UI scalp/.test(out.picked)) fail(`new template not picked: ${out.picked}`);
  out.summary = await page.$eval('.bracket-sum', (e) => e.textContent);
  const slOk = await waitFor(() => page.$eval('select[aria-label="Stop loss unit"]', (e) => e.value === 'pips').catch(() => false), 5000);
  out.slField = await page.$eval('.ticket label.field:has-text("Stop loss") input', (e) => e.value);
  out.tpUnit = await page.$eval('select[aria-label="Take profit unit"]', (e) => e.value);
  if (!slOk || out.slField !== '30' || out.tpUnit !== 'r') fail(`ticket not filled from the template: ${out.slField} ${out.tpUnit}`);
  // the preview still sizes by risk % (1% default) with the template on
  const sendBtn = page.locator('.ticket button.send.buy');
  await waitFor(async () => !(await sendBtn.isDisabled()), 10000);
  out.sendLabel = await sendBtn.textContent();
  await shot('ticket');
  // a market entry with SL in pips is re-converted when the quote moves (the simulator walks): press again then
  let pos = null;
  for (let i = 0; i < 6 && !pos; i++) {
    await waitFor(async () => !(await sendBtn.isDisabled()), 10000);
    await sendBtn.click();
    pos = await waitFor(async () => (await eng('/accounts/paper/positions')).positions[0], 2500);
  }
  if (!pos) fail('the bracket order did not open a position');
  const link = await waitFor(async () => (await eng('/brackets/links?account=paper')).links.find((l) => l.status === 'attached' && l.position_ticket === pos.ticket), 20000);
  if (!link) fail('the template rules were not attached on fill');
  const mng = await eng(`/positions/paper/${pos.ticket}/manage`);
  out.rules = { tps: mng.rules.take_profits.map((t) => t.r), be: !!mng.rules.break_even };
  if (out.rules.tps.join(',') !== '1,2' || !out.rules.be) fail(`wrong rules attached: ${JSON.stringify(out.rules)}`);
  await page.click('.dv-tab:has-text("Positions")').catch(() => {});
  await page.click('.tabs button:has-text("Open")').catch(() => {});
  await page.waitForSelector('.mng-badge', { timeout: 15000 });
  out.badge = await page.$eval('.mng-badge', (e) => e.getAttribute('title'));
  if (!/2 take-profits/.test(out.badge) || !/Break-even/.test(out.badge)) fail(`managed badge: ${out.badge}`);
  await shot('managed');
  await eng('/accounts/paper/close_all', { method: 'POST', body: JSON.stringify({ which: 'all' }) });

  // ---- 2. drag a pending order's entry line ------------------------------------------------------------
  const q = await eng('/instrument/paper/XAUUSD');
  const lim = +(q.bid - 6).toFixed(2);
  const placed = await eng('/orders', { method: 'POST', body: JSON.stringify({ client_order_id: `uib-${Date.now()}`, account_id: 'paper', symbol: 'XAUUSD', side: 'buy', type: 'limit', price: lim, sl: +(lim - 5).toFixed(2), tp: +(lim + 10).toFixed(2), risk_pct: 0.5 }) });
  if (!placed.ok) fail(`pending not placed: ${JSON.stringify(placed)}`);
  const ticket = placed.result.order_ticket;
  await page.waitForFunction((t) => window.__ttWorkspace.chart.drawings.all().some((d) => /drag to move/.test(d.text?.value || '')), ticket, { timeout: 15000 });
  out.lineUnlocked = await page.evaluate(() => { const d = window.__ttWorkspace.chart.drawings.all().find((x) => /drag to move/.test(x.text?.value || '')); return d && !d.locked; });

  // map price -> screen y from the crosshair at two points of the plot
  const box = await page.locator('.chart-host').first().boundingBox();
  await page.evaluate(() => { window.__xh = null; window.__xhOff = window.__ttWorkspace.chart.renderer.onCrosshairMove((e) => { window.__xh = e; }); });
  const priceAt = async (y) => { await page.mouse.move(box.x + box.width * 0.4, y); await page.waitForTimeout(120); return page.evaluate(() => window.__xh?.price ?? null); };
  const yA = box.y + box.height * 0.3; const yB = box.y + box.height * 0.6;
  const yOf = async (price) => { const pA = await priceAt(yA); const pB = await priceAt(yB); return (pA == null || pB == null || pA === pB) ? null : yA + (price - pA) * (yB - yA) / (pB - pA); };
  let dragged = false;
  const drag = async (fromPrice, toPrice) => {
    const y0 = await yOf(fromPrice); const y1 = await yOf(toPrice);
    if (y0 == null || y1 == null || y0 < box.y || y0 > box.y + box.height) return false;
    const x = box.x + box.width * 0.4;
    await page.mouse.move(x, y0); await page.mouse.down(); await page.mouse.move(x, (y0 + y1) / 2, { steps: 4 }); await page.mouse.move(x, y1, { steps: 4 }); await page.mouse.up();
    return !!(await page.waitForSelector('.move-pop', { timeout: 2500 }).catch(() => null));
  };
  // keep the line in view: the chart autoscale must show the pending price
  dragged = await drag(lim, lim - 1.5);
  out.realMouseDrag = dragged;
  if (!dragged) {
    // headless Vela drag not hit (line under 2px tolerance or autoscale moved): open the same confirm through the
    // bridge function the drag calls (requestPendingMove), and say so in the report
    await page.evaluate(([t, p]) => window.__ttPendingMove(t, p), [ticket, +(lim - 1.5).toFixed(2)]);
    await page.waitForSelector('.move-pop', { timeout: 5000 });
  }
  await page.waitForFunction(() => /Risk/.test(document.querySelector('.move-pop')?.textContent || ''), null, { timeout: 8000 });
  out.popover = await page.$eval('.move-pop', (e) => e.textContent);
  await shot('move-pop');
  // Escape cancels: nothing moves, the line goes back
  await page.keyboard.press('Escape');
  await page.waitForSelector('.move-pop', { state: 'detached', timeout: 3000 });
  const still = (await eng('/accounts/paper/positions')).pendings.find((o) => o.ticket === ticket);
  if (!still || Math.abs(still.price - lim) > 1e-6) fail('Escape must not move the order');
  out.snapBack = await page.waitForFunction((p) => { const d = window.__ttWorkspace.chart.drawings.all().find((x) => /drag to move/.test(x.text?.value || '')); return d && Math.abs(d.anchors[0].price - p) < 1e-6; }, lim, { timeout: 5000 }).then(() => true).catch(() => false);
  if (!out.snapBack) fail('the line did not snap back after Escape');

  // a move into the market is refused in the confirm (the limit would fill at once)
  await page.evaluate(([t, p]) => window.__ttPendingMove(t, p), [ticket, +(q.ask + 3).toFixed(2)]);
  await page.waitForFunction(() => /fill at once/.test(document.querySelector('.move-pop')?.textContent || ''), null, { timeout: 8000 });
  out.marketableRefused = await page.$eval('.move-pop button.send', (b) => b.disabled);
  if (!out.marketableRefused) fail('a marketable move must not be confirmable');
  await page.click('.move-pop button:has-text("Cancel")');

  // Confirm moves it (SL / TP move with it)
  const target = +(lim - 1.5).toFixed(2);
  if (!(dragged && await drag(lim, target))) await page.evaluate(([t, p]) => window.__ttPendingMove(t, p), [ticket, target]);
  await page.waitForFunction(() => { const b = document.querySelector('.move-pop button.send'); return b && !b.disabled; }, null, { timeout: 8000 });
  const shown = await page.$eval('.move-pop', (e) => e.textContent);
  await page.click('.move-pop button.send');
  const moved = await waitFor(async () => (await eng('/accounts/paper/positions')).pendings.find((o) => o.ticket === ticket && Math.abs(o.price - lim) > 0.05));
  if (!moved) fail('Confirm did not move the order');
  out.moved = { from: lim, to: moved.price, sl: moved.sl, tp: moved.tp, slDistKept: Math.abs((moved.price - moved.sl) - 5) < 0.02, shown: /→/.test(shown) };
  if (!out.moved.slDistKept) fail(`SL did not move with the entry: ${JSON.stringify(out.moved)}`);
  await page.waitForFunction((p) => window.__ttWorkspace.chart.drawings.all().some((x) => /drag to move/.test(x.text?.value || '') && Math.abs(x.anchors[0].price - p) < 0.011), moved.price, { timeout: 8000 });
  out.lineFollows = true;
  await shot('moved');
  await eng(`/orders/paper/${ticket}/cancel`, { method: 'POST' });
  for (const t of (await eng('/brackets')).templates) await eng(`/brackets/${t.id}`, { method: 'DELETE' });
  out.errors = errors;
  if (errors.length) fail(`page errors: ${errors.join(' | ')}`);
  console.log(JSON.stringify({ ok: true, ...out }, null, 1));
} catch (e) {
  await shot('fail').catch(() => {});
  console.log(JSON.stringify({ ok: false, error: String(e?.message || e), ...out, errors }, null, 1));
  process.exitCode = 1;
} finally {
  await browser.close();
}
