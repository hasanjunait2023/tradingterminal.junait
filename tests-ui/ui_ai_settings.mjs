// AI settings: knowledge base add + search, skill edit + revert, memory add + delete, instructions, routing/budget and
// the MT5 safety check, offline evals,
// analyses tab; screenshots in dark and light theme. Run from /tmp/pw with CHROME_PATH set, against an engine on
// ENGINE_PORT (default 8766) and the Vite dev server on :5173.
import { chromium } from 'playwright';
const PORT = process.env.ENGINE_PORT || '8766';
const API = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|calendar|news/i.test(m.text())) errors.push(m.text()); });
page.on('dialog', (d) => { errors.push('unexpected dialog: ' + d.message()); d.dismiss(); });
await page.addInitScript(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); localStorage.setItem('tt.theme', 'dark'); });
await page.goto(`http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
await page.waitForTimeout(1500);
const out = {};
const check = (name, ok, detail = '') => { out[name] = ok ? 'ok' : `FAIL ${detail}`; };

// click the AI tab on its label (the centre of a narrow tab is its close button)
await page.locator('.dv-tabs-container .dv-tab', { hasText: /^AI$/ }).first().click({ position: { x: 8, y: 12 } });
await page.waitForSelector('button.ai-settings-btn', { state: 'visible' });
await page.click('button.ai-settings-btn');
await page.waitForSelector('.ais-card [role=tablist]');
check('opens', await page.isVisible('#ais-title'));

// ----- knowledge: add a document and find it by search
const marker = `zebra${Date.now() % 100000}`;
await page.waitForSelector('.ais-list .ais-item');
check('seeded_docs', (await page.$$('.ais-list .ais-item')).length >= 6);
await page.click('button:has-text("+ New")');
await page.fill('.ais-edit-col input[placeholder^="e.g. London"]', `UI test London plan ${marker}`);
await page.selectOption('.ais-edit-col select', 'strategy');
await page.fill('.ais-edit-col input[placeholder="gold, london"]', 'gold, london');
await page.fill('.ais-edit-col textarea', `Wait for the Asia high sweep, then a London CHoCH. ${marker}`);
await page.click('button:has-text("Add document")');
await page.waitForSelector(`.ais-list .ais-item-title:has-text("${marker}")`);
await page.fill('input[type=search]', marker);
await page.click('form[role=search] button[type=submit]');
await page.waitForSelector('.ais-note:has-text("1 result")');
check('kb_search', (await page.textContent('.ais-list')).includes(marker));
await page.fill('input[type=search]', 'triple swap wednesday');
await page.click('form[role=search] button[type=submit]');
await page.waitForSelector('.ais-note:has-text("result")');
check('kb_search_seed', ((await page.textContent('.ais-list .ais-item-title')) || '').includes('Exness'));
await page.click('.ais-list .ais-item >> nth=0');
await page.waitForSelector('.ais-edit-col textarea');
await page.screenshot({ path: '/tmp/ref-ai-knowledge-dark.png' });

// ----- skills: edit and revert
await page.click('[role=tab]:has-text("Skills")');
await page.click('.ais-item:has-text("risk-check")');
await page.waitForSelector('.ais-edit-col textarea');
const original = await page.inputValue('.ais-edit-col textarea');
await page.fill('.ais-edit-col textarea', original + '\n7. UI test step');
await page.click('button:has-text("Save new version")');
// On a fresh data folder the built-in v0 already shows as current, so wait for the saved version.
await page.waitForFunction(() => /^v[1-9]\d* \(current\)/.test(document.querySelector('.ais-versions tbody tr:first-child td')?.textContent || ''));
const cur = await page.textContent('.ais-versions tbody tr:first-child');
check('skill_saved', /v\d+ \(current\)/.test(cur || ''), cur);
await page.screenshot({ path: '/tmp/ref-ai-skills-dark.png' });
const firstUser = await page.$$eval('.ais-versions tbody tr', (rows) => rows.map((r) => r.textContent));
await page.click('.ais-versions tbody tr:last-child button:has-text("Revert")');
await page.waitForTimeout(500);
const reverted = await page.inputValue('.ais-edit-col textarea');
check('skill_reverted', reverted === original && !reverted.includes('UI test step'), `${firstUser.length} versions`);
const sk = await (await fetch(`${API}/ai/skills/risk-check`, { headers: H })).json();
check('skill_api_after_revert', sk.modified === false && sk.text === original);

// ----- memory: add and delete
await page.click('[role=tab]:has-text("Memory")');
const memText = `UI test memory ${marker}: give the H4 bias first`;
await page.fill('input[aria-label="Memory text"]', memText);
await page.click('button:has-text("Add memory")');
await page.waitForSelector(`.ais-table td:has-text("${marker}")`);
check('memory_added', true);
await page.screenshot({ path: '/tmp/ref-ai-memory-dark.png' });
const row = page.locator('.ais-table tr', { hasText: marker });
await row.locator('button:has-text("Delete")').click();
await row.locator('button:has-text("Click again to confirm")').click();
await page.waitForSelector(`.ais-table td:has-text("${marker}")`, { state: 'detached' });
check('memory_deleted', true);

// ----- instructions
await page.click('[role=tab]:has-text("Instructions")');
await page.fill('.ais-instr textarea', `Keep answers short. (${marker})`);
await page.click('.ais-col button.primary:has-text("Save")');
await page.waitForTimeout(400);
const ins = await (await fetch(`${API}/ai/instructions`, { headers: H })).json();
check('instructions_saved', ins.text.includes(marker), ins.text);
await page.click('button:has-text("Preview system prompt")');
await page.waitForSelector('.ais-pre');
check('prompt_preview', (await page.textContent('.ais-pre')).includes(marker));
await page.screenshot({ path: '/tmp/ref-ai-instructions-dark.png' });

// ----- routing: fallback chain and daily budget; MT5 safety check (Instructions tab)
const routingBefore = await (await fetch(`${API}/ai/routing`, { headers: H })).json();
const mt5Before = await (await fetch(`${API}/ai/mt5-safety`, { headers: H })).json();
const routing = page.locator('section[aria-label="Model routing and budget"]');
await routing.waitFor();
check('routing_box', /Chain now:/.test(await routing.textContent()) && /Today \$/.test(await routing.textContent()));
const addable = await routing.locator('select[aria-label="Add a fallback provider"] option').evaluateAll((o) => o.map((x) => x.value).filter(Boolean));
if (addable.length) {
  await routing.locator('select[aria-label="Add a fallback provider"]').selectOption(addable[0]);
  await routing.locator('button:has-text("Add")').click();
}
await routing.locator('input[type=number]').first().fill('1.5'); // the daily budget (the second number is the compaction budget)
await routing.locator('button:has-text("Save routing")').click();
await page.waitForTimeout(400);
const routingAfter = await (await fetch(`${API}/ai/routing`, { headers: H })).json();
check('routing_saved', routingAfter.daily_budget_usd === 1.5 && (!addable.length || routingAfter.fallback.includes(addable[0])), JSON.stringify(routingAfter));
const safety = page.locator('section[aria-label="MT5 safety"]');
const safetyText = await safety.textContent();
check('mt5_safety_steps', /Enable internal server/.test(safetyText) && /no trading/.test(safetyText) && /never connects/.test(safetyText), safetyText);
await safety.locator('input[type=checkbox]').click(); // saved on change; the box follows the saved state
await safety.locator(`.ais-chip.${mt5Before.done ? 'warn' : 'ok'}`).waitFor();
const mt5After = await (await fetch(`${API}/ai/mt5-safety`, { headers: H })).json();
check('mt5_safety_saved', mt5After.done === !mt5Before.done);
await safety.scrollIntoViewIfNeeded();
await page.screenshot({ path: '/tmp/ref-ai-routing-dark.png' });
// restore what was there
await fetch(`${API}/ai/routing`, { method: 'PUT', headers: H, body: JSON.stringify({ fallback: routingBefore.fallback, auto_ollama: routingBefore.auto_ollama, daily_budget_usd: routingBefore.daily_budget_usd }) });
await fetch(`${API}/ai/mt5-safety`, { method: 'PUT', headers: H, body: JSON.stringify({ done: mt5Before.done }) });

// ----- evals: offline run
await page.click('[role=tab]:has-text("Evals")');
await page.selectOption('select[aria-label="Eval provider"]', 'offline');
await page.click('button:has-text("offline cases")');
await page.waitForSelector('.ais-score', { timeout: 60000 });
const score = await page.textContent('.ais-score');
check('evals_offline', /100%/.test(score) , score);
await page.click('.ais-table button:has-text("Details") >> nth=0');
await page.waitForSelector('.ais-grades li');
await page.screenshot({ path: '/tmp/ref-ai-evals-dark.png' });

// ----- analyses tab renders
await page.click('[role=tab]:has-text("Analyses")');
await page.waitForSelector('.ais-metrics');
check('analyses_tab', (await page.textContent('.ais-metrics')).includes('Brier'));
await page.screenshot({ path: '/tmp/ref-ai-analyses-dark.png' });

// ----- light theme
await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
for (const [tab, file] of [['Knowledge', 'knowledge'], ['Skills', 'skills'], ['Memory', 'memory'], ['Analyses', 'analyses'], ['Evals', 'evals'], ['Instructions', 'instructions']]) {
  await page.click(`[role=tab]:has-text("${tab}")`);
  await page.waitForTimeout(350);
  if (tab === 'Instructions') { await page.locator('section[aria-label="MT5 safety"]').scrollIntoViewIfNeeded(); await page.screenshot({ path: '/tmp/ref-ai-routing-light.png' }); await page.locator('.ais-instr textarea').scrollIntoViewIfNeeded(); }
  if (tab === 'Skills') { await page.click('.ais-item:has-text("market-analysis")'); await page.waitForSelector('.ais-edit-col textarea'); }
  if (tab === 'Knowledge') { await page.click('.ais-list .ais-item >> nth=0'); }
  await page.screenshot({ path: `/tmp/ref-ai-${file}-light.png` });
}
// keyboard: Escape closes the dialog
await page.keyboard.press('Escape');
await page.waitForSelector('.ais-card', { state: 'detached' });
await page.screenshot({ path: '/tmp/ref-ai-chat-light.png' });
check('escape_closes', true);

// clean up what this test added
const docs = (await (await fetch(`${API}/ai/knowledge`, { headers: H })).json()).items.filter((d) => d.title.includes(marker));
for (const d of docs) await fetch(`${API}/ai/knowledge/${d.id}`, { method: 'DELETE', headers: H });
await fetch(`${API}/ai/instructions`, { method: 'PUT', headers: H, body: JSON.stringify({ text: '' }) });

console.log(JSON.stringify(out, null, 1));
const failed = Object.entries(out).filter(([, v]) => v !== 'ok');
console.log(errors.length ? 'ERRORS ' + errors.join(' | ') : 'NO ERRORS');
console.log(failed.length ? `FAILED ${failed.length}` : 'ALL OK');
await browser.close();
process.exit(failed.length || errors.length ? 1 : 0);
