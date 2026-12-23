// Remote gateway end to end: login with TOTP, approve on the "PC" (engine API), app loads, trading blocked.
import { chromium } from 'playwright';
import crypto from 'node:crypto';
// Env: REMOTE_URL (the gateway, default http://localhost:8790), ENGINE_PORT (default 8766), TOKEN (default dev2).
const REMOTE = (process.env.REMOTE_URL || 'http://localhost:8790').replace(/\/$/, '');
const ENGINE = `http://127.0.0.1:${process.env.ENGINE_PORT || '8766'}`;
const TOKEN = process.env.TOKEN || 'dev2';
function totp(secretAscii, t = Date.now() / 1000) {
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(Math.floor(t / 30)));
  const h = crypto.createHmac('sha1', Buffer.from(secretAscii)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource') && !m.text().includes('403')) errors.push('console: ' + m.text()); });
await page.goto(`${REMOTE}/`);
const out = { loginUrl: page.url() };
await page.fill('#c', totp('12345678901234567890'));
await page.click('button');
await page.waitForTimeout(1200);
out.pendingMsg = await page.textContent('#m');
const devices = await (await fetch(`${ENGINE}/remote/status`, { headers: { 'X-TT-Token': TOKEN } })).json();
const id = devices.devices[0].id;
await fetch(`${ENGINE}/remote/devices/${id}/approve`, { method: 'POST', headers: { 'X-TT-Token': TOKEN } });
await page.waitForURL(`${REMOTE}/`, { timeout: 10000 });
await page.waitForSelector('.topbar', { timeout: 20000 });
await page.waitForTimeout(5000);
out.topbar = (await page.textContent('.topbar')).slice(0, 60);
out.order = await page.evaluate(async () => {
  const r = await fetch('/api/orders', { method: 'POST', headers: { 'X-TT-Remote': '1', 'Content-Type': 'application/json' }, body: '{}' });
  return [r.status, (await r.json()).detail];
});
out.secrets = await page.evaluate(async () => (await fetch('/api/secrets', { method: 'POST', headers: { 'X-TT-Remote': '1' }, body: '{}' })).status);
out.sw = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return !!r; });
await page.screenshot({ path: '/tmp/remote-phone.png' });
console.log(JSON.stringify(out, null, 1));
console.log(errors.length ? errors.join('\n') : 'NO ERRORS');
await browser.close();
process.exit(errors.length ? 1 : 0); // CI gate: page errors must fail the run
