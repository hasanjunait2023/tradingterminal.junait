// AI settings > Instructions: text typed while the saved instructions are still loading must not be
// overwritten when they arrive (it was: the late answer replaced the typed text and Save stayed disabled).
// The answer of GET /ai/instructions is held back 1.5 s to make the race certain.
// Run from /tmp/pw with CHROME_PATH set:  ENGINE_PORT=<engine, token dev> node ui_ai_instructions_race.mjs   (Vite on 5173)
import { chromium } from 'playwright';
const PORT = process.env.ENGINE_PORT || process.env.TT_PORT || process.env.PORT || '8766';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); });
await page.goto(`http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1000);
await page.locator('.dv-tabs-container .dv-tab', { hasText: /^AI$/ }).first().click({ position: { x: 8, y: 12 } });
await page.click('button.ai-settings-btn');
await page.waitForSelector('.ais-card [role=tablist]');
// hold the instructions answer back
await page.route(`http://127.0.0.1:${PORT}/ai/instructions`, async (route) => {
  if (route.request().method() !== 'GET') return route.continue();
  await new Promise((r) => setTimeout(r, 1500));
  await route.continue();
});
await page.click('[role=tab]:has-text("Instructions")');
const typed = `Typed while loading ${Date.now() % 100000}`;
await page.fill('.ais-instr textarea', typed);   // waits until the box can be edited
await page.waitForTimeout(2500);                  // the held-back answer has arrived by now
const value = await page.inputValue('.ais-instr textarea');
const saveEnabled = await page.isEnabled('.ais-col button.primary:has-text("Save")');
const out = { kept: value === typed, saveEnabled, value: value.slice(0, 80), errors };
console.log(JSON.stringify(out, null, 1));
await browser.close();
if (!out.kept || !out.saveEnabled || errors.length) { console.log('FAIL'); process.exit(1); }
console.log('ALL OK');
