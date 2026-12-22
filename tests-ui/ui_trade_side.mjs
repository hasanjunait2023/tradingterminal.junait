// Prop firm desk (tracker, presets, cost ledger), trade copier and the exposure caps in Settings, against a paper engine
// with two simulator accounts ("paper" and the prop "paper2" with allow_copy_trading).
// Setup: start the engine on a new data folder holding fixtures/trade_side_settings.json as settings.json.
// Run: cd /tmp/pw && CHROME_PATH=... PORT=8771 node ui_trade_side.mjs   (Vite on 5173)
import { chromium } from 'playwright';
const PORT = process.env.PORT || '8771';
const BASE = `http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`;
const ENGINE = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const eng = async (path, init = {}) => {
  const r = await fetch(ENGINE + path, { ...init, headers: H, body: init.json !== undefined ? JSON.stringify(init.json) : undefined, method: init.method || (init.json !== undefined ? 'POST' : 'GET') });
  const t = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
};
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text()); });
page.on('dialog', (d) => d.accept());
await page.addInitScript(() => { if (!sessionStorage.getItem('init')) { localStorage.clear(); localStorage.setItem('tt.startupSeen', '9999999999999'); sessionStorage.setItem('init', '1'); } });
const out = {};
const fail = (msg) => { throw new Error(msg); };
const shot = (n) => page.screenshot({ path: `/tmp/ttui-a1/ui-trade-side-${n}.png` });

try {
  await eng('/copier', { method: 'PUT', json: { enabled: false, master: '', followers: [] } });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(1500);

  // 1) Prop firm panel: tracker for the prop account
  await page.click('.dv-tab:has-text("Prop firm")');
  await page.waitForSelector('.prop-panel select[aria-label="Prop account"]');
  await page.selectOption('.prop-panel select[aria-label="Prop account"]', 'paper2');
  await page.waitForSelector('.prop-panel .prop-target', { timeout: 10000 });
  out.target = (await page.textContent('.prop-panel .prop-target'))?.trim().slice(0, 80);
  if (!/1,000|1000/.test(out.target)) fail('tracker target is not 10% of 10,000: ' + out.target);

  // 2) Rules & presets: E8 Classic fills the form; Save makes it live
  await page.click('.prop-panel .tabs button:has-text("Rules")');
  await page.waitForSelector('.prop-panel select[aria-label="Firm preset"] option[value="e8-classic"]', { state: 'attached', timeout: 10000 });
  await page.selectOption('.prop-panel select[aria-label="Firm preset"]', 'e8-classic');
  await page.waitForSelector('.prop-panel .preset-note');
  out.presetNote = (await page.textContent('.prop-panel .preset-note'))?.slice(0, 90);
  const before = (await eng('/settings')).accounts.find((a) => a.id === 'paper2').prop;
  if (before.max_loss_pct === 4) fail('preset was saved before Save was pressed');
  await page.click('.prop-panel button:has-text("Save prop rules")');
  await page.waitForTimeout(800);
  const after = (await eng('/settings')).accounts.find((a) => a.id === 'paper2').prop;
  out.savedPreset = { id: after.preset_id, max_loss: after.max_loss_pct, daily: after.daily_loss_pct, init: after.initial_balance, copy: after.allow_copy_trading };
  if (after.max_loss_pct !== 4 || after.preset_id !== 'e8-classic' || after.initial_balance !== 10000 || !after.allow_copy_trading) fail('preset save wrong: ' + JSON.stringify(out.savedPreset));
  await shot('rules');

  // 3) Cost ledger
  await page.click('.prop-panel .tabs button:has-text("Cost ledger")');
  await page.fill('.prop-panel input[aria-label="Ledger amount"]', '155');
  await page.click('.prop-panel button:has-text("Add entry")');
  await page.waitForSelector('.prop-panel .ledger-rows tr', { timeout: 5000 });
  await page.selectOption('.prop-panel select[aria-label="Ledger kind"]', 'payout');
  await page.fill('.prop-panel input[aria-label="Ledger amount"]', '400');
  await page.click('.prop-panel button:has-text("Add entry")');
  await page.waitForFunction(() => document.querySelectorAll('.prop-panel .ledger-rows tr').length >= 2, null, { timeout: 5000 });
  out.ledger = (await page.textContent('.prop-panel .ledger-sum tbody tr.on'))?.trim();
  const sum = (await eng('/prop/ledger?account_id=paper2')).summary.accounts[0];
  if (sum.net !== 245) fail('ledger net is not 245: ' + JSON.stringify(sum));
  for (const e of (await eng('/prop/ledger?account_id=paper2')).entries) await eng(`/prop/ledger/${e.id}`, { method: 'DELETE' });

  // 4) Copier: turn on paper -> paper2, then a paper order is copied
  await page.click('.dv-tab:has-text("Copier")');
  await page.waitForSelector('.copier-panel select[aria-label="Master account"]');
  if ((await page.textContent('.copier-panel .pill')) !== 'OFF') fail('copier is not OFF by default');
  await page.selectOption('.copier-panel select[aria-label="Master account"]', 'paper');
  await page.selectOption('.copier-panel select[aria-label="Add follower"]', 'paper2');
  await page.fill('.copier-panel input[aria-label="Risk paper2"]', '0.3');
  await page.check('.copier-panel input[aria-label="Copier on"]');
  await page.click('.copier-panel button:has-text("Save copier")');
  await page.waitForFunction(() => document.querySelector('.copier-panel .pill')?.textContent === 'ON', null, { timeout: 8000 });
  const cfg = (await eng('/copier')).config;
  if (!cfg.enabled || cfg.master !== 'paper' || cfg.followers[0]?.risk_pct !== 0.3) fail('copier config not saved: ' + JSON.stringify(cfg));
  const bar = (await eng('/bars?account_id=paper&symbol=XAUUSD&timeframe=1&limit=2')).at(-1);
  const sl = Math.round((bar.close - 8) * 100) / 100;
  const placed = await eng('/orders', { json: { client_order_id: `ui-copy-${Date.now()}`, account_id: 'paper', symbol: 'XAUUSD', side: 'buy', risk_pct: 0.5, sl } });
  if (!placed.ok) fail('master order refused: ' + JSON.stringify(placed.decision?.reasons));
  await page.waitForFunction(() => [...document.querySelectorAll('.copier-panel .copier-links tbody tr')].some((r) => r.textContent.includes('paper2') && r.textContent.includes('open')), null, { timeout: 15000 });
  out.copy = (await page.textContent('.copier-panel .copier-links tbody tr'))?.trim();
  const fpos = (await eng('/accounts/paper2/positions')).positions;
  if (fpos.length !== 1) fail('follower has ' + fpos.length + ' positions');
  out.followerLots = fpos[0].volume;
  await shot('copier');
  // master closes: the follower follows
  await eng('/accounts/paper/close_all', { json: {} });
  await page.waitForFunction(() => ![...document.querySelectorAll('.copier-panel .copier-links tbody tr')].some((r) => r.textContent.includes('open')), null, { timeout: 15000 });
  if ((await eng('/accounts/paper2/positions')).positions.length) fail('follower still open after the master closed');
  await page.uncheck('.copier-panel input[aria-label="Copier on"]');
  await page.click('.copier-panel button:has-text("Save copier")');
  await page.waitForFunction(() => document.querySelector('.copier-panel .pill')?.textContent === 'OFF', null, { timeout: 8000 });

  // 5) Settings: exposure caps
  await page.click('button[title="Accounts and AI keys"]');
  await page.waitForSelector('.exposure-caps');
  await page.fill('input[aria-label="Max trades per day"]', '7');
  await page.fill('input[aria-label="Max net risk per currency, %"]', '2');
  await page.fill('input[aria-label="Max crypto risk"]', '1');
  await page.click('button:has-text("Save risk rules")');
  await page.waitForTimeout(800);
  const risk = (await eng('/accounts')).find((a) => a.id === 'paper').risk;
  out.caps = { trades: risk.max_trades_per_day, cur: risk.max_currency_risk_pct, cls: risk.asset_class_risk_pct };
  if (risk.max_trades_per_day !== 7 || risk.max_currency_risk_pct !== 2 || risk.asset_class_risk_pct.crypto !== 1) fail('caps not saved: ' + JSON.stringify(out.caps));
  await shot('settings');
  // put the caps back off
  await eng('/settings/accounts/paper/risk', { method: 'PUT', json: { ...risk, max_trades_per_day: 0, max_currency_risk_pct: 0, asset_class_risk_pct: {} } });
  await page.keyboard.press('Escape');

  if (errors.length) fail('page errors: ' + errors.join(' | '));
  console.log(JSON.stringify({ ok: true, ...out }, null, 1));
} catch (e) {
  await shot('fail').catch(() => {});
  console.log(JSON.stringify({ ok: false, error: String(e.message || e), errors, ...out }, null, 1));
  process.exitCode = 1;
} finally {
  await eng('/copier', { method: 'PUT', json: { enabled: false, master: '', followers: [] } }).catch(() => {});
  await browser.close();
}
