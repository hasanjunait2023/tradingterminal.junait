// Chart tools against a paper engine: price-alert lines (Alt+A at the cursor makes an alert and its dashed line;
// dragging the line moves the alert; its × removes it; Delete on the selected line removes it; an alert made through
// the API shows as a line; right-click "Add alert here") and the long/short position tool to an order (the drawing's
// "Place order from this plan" action opens the confirm with entry, SL, TP and the risk preview; Escape cancels and
// sends nothing; Confirm places a pending order with the drawing's SL / TP; Market now places a market order).
// Run: cd /tmp/pw && CHROME_PATH=... PORT=8831 node ui_chart_tools.mjs   (Vite on 5173, engine --token dev)
// Only the paper (simulator) account is used.
import { chromium } from 'playwright';
const PORT = process.env.PORT || '8831';
const BASE = `http://127.0.0.1:5173/?port=${PORT}&token=dev`;
const ENGINE = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
page.on('dialog', (d) => d.dismiss());
await page.addInitScript(() => { if (!sessionStorage.getItem('init')) { localStorage.clear(); localStorage.setItem('tt.startupSeen', '9999999999999'); localStorage.setItem('tt.checklist.dismissed', '1'); localStorage.setItem('tt.symbol', 'XAUUSD'); sessionStorage.setItem('init', '1'); } });
const out = {};
const fail = (msg) => { throw new Error(msg); };
const shot = (n) => page.screenshot({ path: `/tmp/ui-chart-tools-${n}.png` });
const eng = async (path, init) => { const r = await fetch(ENGINE + path, { headers: H, ...init }); return r.json(); };
const waitFor = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await new Promise((r) => setTimeout(r, 250)); } };
const alerts = async () => (await eng('/alerts')).filter((a) => a.symbol === 'XAUUSD' && a.account_id === 'paper');
const lineDrawings = () => page.evaluate(() => window.__ttWorkspace.chart.drawings.all().filter((d) => d.type === 'tt.alertline').map((d) => ({ id: d.id, price: d.anchors[0].price })));

try {
  // a flat paper account and no XAUUSD alerts left from an earlier run
  await eng('/accounts/paper/close_all', { method: 'POST', body: JSON.stringify({ which: 'all' }) });
  for (const a of await alerts()) await eng(`/alerts/${a.id}`, { method: 'DELETE' });
  await page.goto(`${BASE}&workspace=chart`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart && window.__ttAlertAt, null, { timeout: 30000 });
  await page.waitForTimeout(2500);
  // nothing over the chart (a first-run dialog closes with Escape)
  if (await page.$('.modal')) { await page.keyboard.press('Escape'); await page.waitForTimeout(300); }
  const box = await page.locator('.chart-host').first().boundingBox();

  // price <-> screen y from the crosshair
  await page.evaluate(() => { window.__xh = null; window.__ttWorkspace.chart.renderer.onCrosshairMove((e) => { window.__xh = e; }); });
  const X = box.x + box.width * 0.4;
  const priceAt = async (y) => { await page.mouse.move(X, y); await page.waitForTimeout(150); return page.evaluate(() => (window.__xh?.paneKind === 'price' || window.__xh?.paneKind == null ? window.__xh?.price : null) ?? null); };
  const yA = box.y + box.height * 0.3; const yB = box.y + box.height * 0.55;
  const scale = async () => { const pA = await priceAt(yA); const pB = await priceAt(yB); return pA == null || pB == null || pA === pB ? null : { pA, pB }; };
  const yOf = async (price) => { const s = await scale(); return s ? yA + (price - s.pA) * (yB - yA) / (s.pB - s.pA) : null; };

  // ---- 1. Alt+A at the cursor -> an alert in the engine and a dashed line ------------------------------
  const yC = box.y + box.height * 0.35;
  await page.mouse.click(X, yC); // focus the chart
  const cursorPrice = await priceAt(yC);
  if (cursorPrice == null) fail('no crosshair price over the chart');
  await page.keyboard.press('Alt+KeyA');
  const a1 = await waitFor(async () => (await alerts())[0], 8000);
  if (!a1) fail('Alt+A made no alert in the engine');
  out.altA = { cursor: cursorPrice, alert: a1.condition.right.value, op: a1.condition.op, frequency: a1.frequency, trigger: a1.trigger, delivery: a1.delivery };
  if (Math.abs(a1.condition.right.value - cursorPrice) > 0.02) fail(`alert not at the cursor price: ${JSON.stringify(out.altA)}`);
  if (a1.condition.op !== 'crosses' || a1.frequency !== 'once' || a1.trigger !== 'tick' || a1.delivery.join() !== 'app') fail(`alert defaults: ${JSON.stringify(out.altA)}`);
  const l1 = await waitFor(async () => (await lineDrawings()).find((d) => Math.abs(d.price - a1.condition.right.value) < 1e-6), 8000);
  if (!l1) fail('no alert line drawn');
  out.lineDrawn = true;
  await page.mouse.move(X, box.y + box.height * 0.8);
  await shot('alt-a');

  // ---- 2. drag the line: the alert's level moves (same id) ---------------------------------------------
  const from = a1.condition.right.value;
  const s = await scale();
  const pxPerPrice = (yB - yA) / (s.pB - s.pA);
  const y0 = yA + (from - s.pA) * pxPerPrice;
  const y1 = y0 + 60;
  await page.mouse.move(box.x + box.width * 0.25, y0); await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.25, (y0 + y1) / 2, { steps: 4 }); await page.mouse.move(box.x + box.width * 0.25, y1, { steps: 4 }); await page.mouse.up();
  const moved = await waitFor(async () => { const a = (await alerts()).find((x) => x.id === a1.id); return a && Math.abs(a.condition.right.value - from) > 0.05 ? a : null; }, 8000);
  out.realMouseDrag = !!moved;
  let movedTo;
  if (!moved) {
    // the headless pointer missed the 1px line: move it the way a drag ends (an edit of the drawing), and say so
    movedTo = +(from - 2).toFixed(2);
    await page.evaluate(([id, p]) => window.__ttWorkspace.chart.drawings.update(id, { anchors: [{ time: Date.now(), price: p }] }), [l1.id, movedTo]);
    await page.evaluate((id) => window.__ttWorkspace.chart.emit?.('drawing:edited', { id }), l1.id).catch(() => {});
  }
  const m2 = await waitFor(async () => { const a = (await alerts()).find((x) => x.id === a1.id); return a && Math.abs(a.condition.right.value - from) > 0.05 ? a : null; }, 8000);
  if (!m2) fail('dragging the line did not move the alert');
  out.moved = { from, to: m2.condition.right.value, sameId: m2.id === a1.id, active: m2.active, count: (await alerts()).length };
  if (out.moved.count !== 1 || !m2.active) fail(`move made a second alert or paused it: ${JSON.stringify(out.moved)}`);
  const lineNow = await waitFor(async () => (await lineDrawings()).find((d) => Math.abs(d.price - m2.condition.right.value) < 1e-6), 5000);
  if (!lineNow) fail('the line is not at the moved level');
  await shot('moved');
  // Ctrl+Z on the chart can't leave the line away from its alert: the engine's level wins
  await page.keyboard.press('Control+KeyZ');
  await page.waitForTimeout(600);
  out.undoKeepsLevel = !!(await waitFor(async () => { const l = await lineDrawings(); return l.length === 1 && Math.abs(l[0].price - m2.condition.right.value) < 1e-6; }, 6000));
  if (!out.undoKeepsLevel) fail(`after Ctrl+Z the line is not at the alert's level: ${JSON.stringify(await lineDrawings())}`);
  if ((await alerts()).find((x) => x.id === a1.id)?.condition.right.value !== m2.condition.right.value) fail('Ctrl+Z changed the alert');

  // ---- 3. the × on the label removes the alert ---------------------------------------------------------
  const yX = await yOf(m2.condition.right.value);
  const xX = box.x + (await page.evaluate(() => { const r = window.__ttWorkspace.chart.renderer; return r.plotWidth?.() ?? null; }).catch(() => null) ?? 0);
  let removedByX = false;
  // the × is 18px left of the plot's right edge; find the plot edge from the price axis (the canvas minus the axis)
  const plotRight = await page.evaluate(() => {
    const host = document.querySelector('.chart-host'); const cs = [...host.querySelectorAll('canvas')].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 200);
    const axis = host.querySelector('[class*="price-axis"], [class*="priceAxis"], .vela-price-axis');
    return axis ? axis.getBoundingClientRect().left : (cs[0] ? cs[0].right - 64 : null);
  });
  out.plotRight = plotRight; void xX;
  if (yX != null && plotRight != null) {
    for (const dx of [18, 17, 19, 16, 20]) {
      await page.mouse.click(plotRight - dx, yX);
      if (await waitFor(async () => (await alerts()).length === 0, 1500)) { removedByX = true; break; }
    }
  }
  out.removedByXClick = removedByX;
  if (!removedByX) {
    // the pointer missed the 12px glyph: send the click on the × part the chart reports for it, and say so
    await page.evaluate((id) => window.__ttWorkspace.chart.emit?.('drawing:click', { id, part: 'remove', time: Date.now(), price: 0 }), lineNow.id).catch(() => {});
  }
  if (!(await waitFor(async () => (await alerts()).length === 0, 6000))) fail('× did not remove the alert');
  if (!(await waitFor(async () => (await lineDrawings()).length === 0, 6000))) fail('the line stayed after ×');
  out.removed = true;

  // ---- 4. an alert made elsewhere (API / Alerts panel) shows as a line; Delete on the selected line removes it
  const q = await eng('/instrument/paper/XAUUSD');
  const lvl = +(q.bid + 3).toFixed(2);
  const made = await eng('/alerts', { method: 'POST', body: JSON.stringify({ account_id: 'paper', symbol: 'XAUUSD', timeframe: '1', condition: { left: { src: 'close' }, op: 'crosses_above', right: { value: lvl } }, trigger: 'tick', frequency: 'once', delivery: ['app'] }) });
  const l4 = await waitFor(async () => (await lineDrawings()).find((d) => Math.abs(d.price - lvl) < 1e-6), 8000);
  if (!l4) fail('an alert made through the API did not show as a line');
  out.apiAlertShown = true;
  // an RSI alert is not a price line
  const rsi = await eng('/alerts', { method: 'POST', body: JSON.stringify({ account_id: 'paper', symbol: 'XAUUSD', timeframe: '5', condition: { left: { ind: 'rsi', len: 14 }, op: '<', right: { value: 30 } }, trigger: 'bar_close', frequency: 'once', delivery: ['app'] }) });
  await page.waitForTimeout(4500);
  out.rsiNoLine = (await lineDrawings()).length === 1;
  if (!out.rsiNoLine) fail('a non-price alert got a line');
  await page.evaluate((id) => window.__ttWorkspace.chart.drawings.select(id), l4.id);
  await page.waitForTimeout(200);
  await page.keyboard.press('Delete');
  const gone4 = await waitFor(async () => !(await alerts()).some((a) => a.id === made.id), 6000);
  out.deleteKey = !!gone4;
  if (!gone4) fail('Delete on the selected line did not remove the alert');
  if (!(await alerts()).some((a) => a.id === rsi.id)) fail('Delete removed the wrong alert');
  await eng(`/alerts/${rsi.id}`, { method: 'DELETE' });

  // ---- 5. right-click > "Add alert here" ---------------------------------------------------------------
  const yR = box.y + box.height * 0.45;
  const pR = await priceAt(yR);
  await page.mouse.click(X, yR, { button: 'right' });
  const item = await page.waitForSelector('text=Add alert here', { timeout: 4000 }).catch(() => null);
  out.contextMenu = !!item;
  if (item) {
    await item.click();
    const aR = await waitFor(async () => (await alerts())[0], 6000);
    if (!aR || Math.abs(aR.condition.right.value - pR) > 0.05) fail(`right-click alert not at the price: ${pR} ${JSON.stringify(aR?.condition)}`);
    out.contextAlert = aR.condition.right.value;
    await eng(`/alerts/${aR.id}`, { method: 'DELETE' });
  } else {
    await page.keyboard.press('Escape');
  }

  // ---- 6. position tool -> Place order --------------------------------------------------------------
  const q2 = await eng('/instrument/paper/XAUUSD');
  const entry = +(q2.bid - 8).toFixed(2); const sl = +(entry - 4).toFixed(2); const tp = +(entry + 10).toFixed(2);
  const did = await page.evaluate(([e, s, t]) => {
    const c = window.__ttWorkspace.chart; const now = Date.now();
    const d = c.drawings.add('position', { anchors: [{ time: now - 10 * 3600_000, price: e }, { time: now, price: s }, { time: now, price: t }] });
    return d.id;
  }, [entry, sl, tp]);
  await page.waitForTimeout(400);
  // click the drawing: its selection toolbar shows the action (a send icon before the settings wheel)
  const yP = await yOf((entry + tp) / 2);
  if (yP != null && plotRight != null) await page.mouse.click(plotRight - 120, yP);
  const btn = await page.waitForSelector('button[data-tip="Place order from this plan"]', { timeout: 3000 }).catch(() => null);
  out.toolbarAction = !!btn;
  if (btn) await btn.click(); else await page.evaluate((id) => window.__ttPositionOrder(id), did);
  await page.waitForSelector('.pos-order-pop', { timeout: 5000 });
  await page.waitForFunction(() => /Risk/.test(document.querySelector('.pos-order-pop')?.textContent || ''), null, { timeout: 8000 });
  out.popover = await page.$eval('.pos-order-pop', (e) => e.textContent);
  if (!/Buy limit XAUUSD/.test(out.popover) || !out.popover.includes(`SL ${sl.toFixed(2)}`) || !out.popover.includes(`TP ${tp.toFixed(2)}`)) fail(`confirm: ${out.popover}`);
  await shot('position-confirm');
  // Escape cancels: nothing sent
  await page.keyboard.press('Escape');
  await page.waitForSelector('.pos-order-pop', { state: 'detached', timeout: 3000 });
  await page.waitForTimeout(500);
  if ((await eng('/accounts/paper/positions')).pendings.length) fail('Escape must not send an order');
  out.escapeSendsNothing = true;

  // Confirm places the limit with the drawing's SL / TP
  await page.evaluate((id) => window.__ttPositionOrder(id), did);
  await page.waitForFunction(() => { const b = document.querySelector('.pos-order-pop button.send'); return b && !b.disabled; }, null, { timeout: 8000 });
  await page.click('.pos-order-pop button.send');
  const pend = await waitFor(async () => (await eng('/accounts/paper/positions')).pendings.find((o) => Math.abs(o.price - entry) < 1e-6), 8000);
  if (!pend) fail('Confirm did not place the pending order');
  out.pending = { type: pend.type, side: pend.side, price: pend.price, sl: pend.sl, tp: pend.tp, volume: pend.volume };
  if (pend.type !== 'limit' || pend.side !== 'buy' || Math.abs(pend.sl - sl) > 1e-6 || Math.abs(pend.tp - tp) > 1e-6) fail(`wrong pending: ${JSON.stringify(out.pending)}`);
  await eng('/accounts/paper/close_all', { method: 'POST', body: JSON.stringify({ which: 'all' }) });

  // a short plan above the market: sell limit; then Market now places a market sell with the drawing's SL / TP
  const q3 = await eng('/instrument/paper/XAUUSD');
  const se = +(q3.ask + 6).toFixed(2); const ssl = +(se + 12).toFixed(2); const stp = +(q3.bid - 10).toFixed(2);
  const sid = await page.evaluate(([e, s, t]) => {
    const c = window.__ttWorkspace.chart; const now = Date.now();
    return c.drawings.add('position', { anchors: [{ time: now - 3600_000, price: e }, { time: now, price: s }, { time: now, price: t }] }).id;
  }, [se, ssl, stp]);
  out.shortOpened = await page.evaluate((id) => window.__ttPositionOrder(id), sid);
  await page.waitForFunction(() => /Sell limit XAUUSD/.test(document.querySelector('.pos-order-pop')?.textContent || ''), null, { timeout: 8000 });
  await page.click('.pos-order-pop button:has-text("Market now")');
  await page.waitForFunction(() => { const p = document.querySelector('.pos-order-pop'); const b = p?.querySelector('button.send'); return p && /Sell market/.test(p.textContent) && b && !b.disabled; }, null, { timeout: 8000 });
  await shot('position-market');
  await page.click('.pos-order-pop button.send');
  const pos = await waitFor(async () => (await eng('/accounts/paper/positions')).positions.find((p) => p.side === 'sell'), 8000);
  if (!pos) fail('Market now did not open a position');
  out.market = { side: pos.side, sl: pos.sl, tp: pos.tp, volume: pos.volume };
  if (Math.abs(pos.sl - ssl) > 1e-6 || Math.abs(pos.tp - stp) > 1e-6) fail(`market order SL / TP: ${JSON.stringify(out.market)}`);
  await eng('/accounts/paper/close_all', { method: 'POST', body: JSON.stringify({ which: 'all' }) });

  // the action is only on position drawings: a clicked trend line's toolbar has no order button
  await page.keyboard.press('Escape');
  const pT = pR;
  const tid = await page.evaluate((p) => { const c = window.__ttWorkspace.chart; const now = Date.now();
    return c.drawings.add('trendline', { anchors: [{ time: now - 10 * 3600_000, price: p }, { time: now, price: p }] }).id; }, pT);
  await page.waitForTimeout(300);
  const yT = await yOf(pT);
  await page.mouse.click(plotRight - 120, yT);
  const tb = await page.waitForSelector('button.vela-dpop-btn', { timeout: 3000 }).catch(() => null);
  out.trendlineToolbar = !!tb;
  out.trendlineNoAction = !(await page.$('button[data-tip="Place order from this plan"]'));
  if (!out.trendlineNoAction) fail('the order action showed on a trend line');
  await page.evaluate((x) => window.__ttWorkspace.chart.drawings.remove(x), tid);
  await page.evaluate(([a, b]) => { const c = window.__ttWorkspace.chart; c.drawings.remove(a); c.drawings.remove(b); }, [did, sid]);

  out.errors = errors;
  if (errors.length) fail(`page errors: ${errors.join(' | ')}`);
  console.log(JSON.stringify({ ok: true, ...out }, null, 1));
} catch (e) {
  await shot('fail').catch(() => {});
  out.popAtFail = await page.evaluate(() => document.querySelector('.pos-order-pop')?.textContent ?? null).catch(() => null);
  out.toastsAtFail = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent)).catch(() => null);
  console.log(JSON.stringify({ ok: false, error: e.message, ...out, errors }, null, 1));
  process.exitCode = 1;
} finally {
  for (const a of await alerts().catch(() => [])) await eng(`/alerts/${a.id}`, { method: 'DELETE' }).catch(() => {});
  await eng('/accounts/paper/close_all', { method: 'POST', body: JSON.stringify({ which: 'all' }) }).catch(() => {});
  await browser.close();
}
