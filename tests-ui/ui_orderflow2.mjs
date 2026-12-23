// Order flow, part 2, on the simulator source: footprint analytics overlay, record a session, replay it
// (speed, seek, pause, heatmap in session time), exit replay, then the multi-venue panel.
// Run from /tmp/pw:  CHROME_PATH=... TT_PORT=8774 node ui_orderflow2.mjs
import { chromium } from 'playwright';
const PORT = process.env.TT_PORT || '8774';
const OUT = process.env.OUT_DIR || '/tmp';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1700, height: 1000 } });
const errors = [];
const log = (...a) => console.log(...a);
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
await page.addInitScript(() => {
  if (sessionStorage.getItem('init')) return;
  localStorage.clear();
  localStorage.setItem('tt.startupSeen', '9999999999999');
  localStorage.setItem('tt.of.src', 'sim'); localStorage.setItem('tt.of.sym', 'SIMBTC'); localStorage.setItem('tt.of.tf', '15000');
  localStorage.setItem('tt.of.mode', 'footprint');
  localStorage.setItem('tt.of.fx', JSON.stringify({ stacked: true, ratio: 2.5, count: 2, npoc: 'both', unfinished: true, walls: true, wallMult: 4, wallPersistS: 0, absorption: true }));
  localStorage.setItem('tt.mv.venues', 'sim-perp,sim-spot');
  sessionStorage.setItem('init', '1');
});
const api = (path, init = {}) => page.evaluate(async ([p, i, port]) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...i, headers: { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' } });
  return r.json();
}, [path, init, PORT]);

await page.goto(`http://localhost:5173/?port=${PORT}&token=dev&workspace=flow`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.of-panel .of-canvas canvas', { timeout: 20000 });
await page.waitForTimeout(6000);

// 1. analytics overlay on the footprint
const canvas = await page.$('.of-panel .of-canvas canvas');
const box = await canvas.boundingBox();
await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -120);
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/of2-footprint-analytics.png` });
await page.click('.of-panel button:has-text("Analytics")');
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/of2-analytics-menu.png`, clip: { x: box.x, y: box.y - 80, width: 900, height: 420 } });
await page.click('.of-panel button:has-text("Analytics")');

// 2. record ~10 s of the simulator
await page.click('.of-replay button:has-text("Record")');
await page.waitForSelector('.of-replay .rec-info', { timeout: 5000 });
await page.waitForTimeout(10000);
const recText = await page.$eval('.of-replay .rec-info', (e) => e.textContent);
log('recording:', recText);
await page.screenshot({ path: `${OUT}/of2-recording.png`, clip: { x: box.x, y: box.y - 80, width: 1100, height: 120 } });
await page.click('.of-replay button:has-text("Stop")');
await page.waitForTimeout(800);

// 3. replay it
await page.click('.of-replay button:has-text("Replay…")');
await page.waitForSelector('.rp-menu .rp-row', { timeout: 5000 });
await page.screenshot({ path: `${OUT}/of2-sessions.png`, clip: { x: box.x, y: box.y - 80, width: 900, height: 300 } });
await page.click('.rp-menu .rp-row button:has-text("Replay")');
await page.waitForSelector('.of-replay.replay-on', { timeout: 10000 });
await page.waitForTimeout(1500);
await page.selectOption('.of-replay select', '5');
await page.waitForTimeout(1500);
const st1 = await page.$eval('.of-replay .rp-time', (e) => e.textContent);
// seek to 70% with the slider
const seek = await page.$('.of-replay .rp-seek');
const sb = await seek.boundingBox();
await page.mouse.click(sb.x + sb.width * 0.7, sb.y + sb.height / 2);
await page.waitForTimeout(700);
const afterSeek = await page.$eval('.of-replay .rp-time', (e) => e.textContent);
log('after seek to 70%:', afterSeek);
if ((await page.$eval('.of-replay .rp-play', (e) => e.textContent)) === '⏸') await page.click('.of-replay .rp-play'); // pause
await page.waitForTimeout(800);
const st2 = await page.$eval('.of-replay .rp-time', (e) => e.textContent);
await page.waitForTimeout(800);
const st3 = await page.$eval('.of-replay .rp-time', (e) => e.textContent);
log('replay time:', st1, '->', st2, '(paused, then)', st3);
await page.screenshot({ path: `${OUT}/of2-replay-footprint.png` });
await page.click('.of-panel button:has-text("Heatmap")');
await page.click('.of-replay .rp-play'); // play
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/of2-replay-heatmap.png` });
const replayStatus = await page.$eval('.of-panel .panel-bar', (e) => e.textContent);

// the engine side of the same replay
const recs = await api('/orderflow/recordings');
log('sessions:', recs.sessions.map((s) => `${s.id} ${s.trades}t ${s.book_records}b ${s.bytes}B ${s.status}`).join(' | '), 'replaying:', recs.replaying.join(','));

await page.click('.of-replay button:has-text("Exit replay")');
await page.waitForTimeout(2000);
const afterExit = await page.$eval('.of-panel .panel-bar select', (e) => e.value);

// 4. multi-venue panel (two simulated venues)
await page.getByText('Multi-venue', { exact: true }).first().click();
await page.waitForSelector('.mv-panel .of-canvas canvas', { timeout: 10000 });
// give the panel room: drag the split between the order-flow group and this one upwards
const sash = await page.evaluate(() => {
  const mv = document.querySelector('.mv-panel').getBoundingClientRect();
  const s = [...document.querySelectorAll('.dv-sash')].map((e) => e.getBoundingClientRect())
    .filter((r) => r.width > r.height && Math.abs(r.top - (mv.top - 70)) < 60 && r.left < mv.left + 50);
  return s.length ? { x: s[0].left + s[0].width / 2, y: s[0].top + s[0].height / 2 } : null;
});
if (sash) { await page.mouse.move(sash.x, sash.y); await page.mouse.down(); await page.mouse.move(sash.x, 260, { steps: 8 }); await page.mouse.up(); }
await page.waitForTimeout(6000);
const mvCanvas = await page.$('.mv-panel .of-canvas canvas');
const mb = await mvCanvas.boundingBox();
await page.mouse.move(mb.x + mb.width * 0.6, mb.y + mb.height * 0.35);
await page.waitForTimeout(400);
await page.screenshot({ path: `${OUT}/of2-multivenue.png` });
const mvBar = await page.$eval('.mv-panel .panel-bar', (e) => e.textContent);
// switch one venue off: the heatmap re-sums instantly
await page.click('.mv-panel .mv-venue:has-text("sim-spot") input');
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/of2-multivenue-perp-only.png` });

const perf = await page.evaluate(() => new Promise((res) => {
  let n = 0, worst = 0, last = performance.now();
  const f = (t) => { worst = Math.max(worst, t - last); last = t; if (++n < 120) requestAnimationFrame(f); else res({ frames: n, worstFrameMs: Math.round(worst) }); };
  requestAnimationFrame(f);
}));
console.log(JSON.stringify({ recText, st1, st2, st3, sash: !!sash, replayStatus, afterExit, mvBar, perf }, null, 1));
console.log(errors.length ? errors.join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
