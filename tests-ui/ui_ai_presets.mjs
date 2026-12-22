// AI settings > Providers: preset cards grouped Subscriptions / API key / Local with what was found on the PC, add an
// OpenAI-compatible endpoint with its key (the key goes to the credential store and never shows again), add a CLI
// subscription (a fake `claude` on the engine's PATH), Test connection (ok and a clear failure in Bangla and English),
// change a model, fallback order up/down/save, remove; dark and light screenshots; zero page errors.
// 2026-12-22: the FreeLLMAPI card (free-tier router: warning badge and note, the key hint, add against the mock with its
// unified key, Test shows the X-Routed-Via model, detection then finds it with the key accepted) and the Antigravity CLI
// card (a fake `agy` that checks the stream-json stdin and the deny-all settings file; Connected).
//
// Setup (Linux test machine; nothing here runs on Junait's PC):
//   - this script starts its own OpenAI-compatible mock on MOCK_PORT (default 8793): model "mock-1" answers "OK",
//     model "auto" (the FreeLLMAPI preset) answers "OK" only with the bearer ROUTER_KEY (else 401), every OK carries
//     X-Routed-Via: groq/llama-mock, any other model gets HTTP 404 "model not found".
//   - an engine on ENGINE_PORT (default 8800), token "dev", data dir /tmp/presets-eng, started with PATH including a
//     fake `claude` script (/tmp/presets-bin/claude, prints Claude Code's JSON result) and a test-only keyring
//     backend (PYTHONPATH=/tmp/presets-kr PYTHON_KEYRING_BACKEND=ttmemkr.FileKeyring):
//       PATH=/tmp/presets-bin:$PATH PYTHONPATH=/tmp/presets-kr PYTHON_KEYRING_BACKEND=ttmemkr.FileKeyring \
//         python3 -m tt_engine --port 8800 --data-dir /tmp/presets-eng --token dev
//     with a settings.json holding only the paper simulator account and one hand-written provider
//     {"id": "fake", "label": "Hand-written", "base_url": "http://127.0.0.1:8793/v1", "model": "mock-1"}.
//   - the 2026-12-22 run used ENGINE_PORT=8801 MOCK_PORT=8794 DATA_DIR=/tmp/presets2-eng, the engine's PATH starting with
//     /tmp/presets2-bin (fake `claude` and fake `agy`) and TT_TEST_KEYRING=/tmp/presets2-kr/keys.json.
//   - Vite on :5173. Run from /tmp/pw with CHROME_PATH set.
import http from 'node:http';
import fs from 'node:fs';
import { chromium } from 'playwright';

const PORT = process.env.ENGINE_PORT || '8800';
const MOCK_PORT = Number(process.env.MOCK_PORT || 8793);
const DATA = process.env.DATA_DIR || '/tmp/presets-eng';
const API = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };
const KEY = 'sk-test-presets-1234567890';
const ROUTER_KEY = 'freellmapi-ui-test-key-123';
const ROUTER = 'FreeLLMAPI (free-tier router on this PC)';
const AGY = 'Antigravity CLI (Google sign-in)';

const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.method === 'GET' && req.url.endsWith('/models')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"data":[]}'); return; }
    const b = body ? JSON.parse(body) : {};
    if (b.model === 'auto' && req.headers.authorization !== `Bearer ${ROUTER_KEY}`) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"Invalid API key"}}'); return; }
    if (b.model !== 'mock-1' && b.model !== 'auto') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: `The model ${b.model} does not exist`, code: 'model_not_found' } })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Routed-Via': 'groq/llama-mock' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }], usage: { prompt_tokens: 20, completion_tokens: 1 } }));
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

const out = {};
const check = (name, ok, detail = '') => { out[name] = ok ? 'ok' : `FAIL ${detail}`; };
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|calendar|news/i.test(m.text())) errors.push(m.text()); });
page.on('dialog', (d) => { errors.push('unexpected dialog: ' + d.message()); d.dismiss(); });
await page.addInitScript(() => { (localStorage.clear(), localStorage.setItem('tt.startupSeen', '9999999999999')); localStorage.setItem('tt.theme', 'dark'); });
try {
  await page.goto(`http://localhost:5173/?port=${PORT}&token=dev&workspace=chart`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.locator('.dv-tabs-container .dv-tab', { hasText: /^AI$/ }).first().click({ position: { x: 8, y: 12 } });
  await page.waitForSelector('button.ai-settings-btn', { state: 'visible' });
  await page.click('button.ai-settings-btn');
  await page.click('[role=tab]:has-text("Providers")');
  await page.waitForSelector('[aria-label="Your AI providers"]');

  // ----- cards grouped, detection shown, Bangla steps by default
  const groups = await page.$$eval('.aip-group', (els) => els.map((e) => e.getAttribute('aria-label')));
  check('groups', groups.join('|') === 'Subscriptions (official CLI login)|API key|Local (this PC)|Free router (this PC, third-party free tiers)', groups.join('|'));
  const cc = page.locator('[aria-label="Preset Claude (Pro / Max) via Claude Code"]');
  check('cli_detected', (await cc.locator('.ais-chip').innerText()) === 'CLI found on this PC');
  check('codex_not_found', (await page.locator('[aria-label="Preset ChatGPT (Plus / Pro) via OpenAI Codex CLI"] .ais-chip').innerText()).includes('not found'));
  check('bangla_steps', /[\u0980-\u09ff]/.test(await cc.locator('.ais-steps').innerText()));
  check('hand_written_listed', await page.isVisible('[aria-label="Provider Hand-written"]'));

  // ----- add an OpenAI-compatible endpoint with a key, then it is tested
  const custom = page.locator('[aria-label="Preset Other OpenAI-compatible endpoint or your own proxy"]');
  await custom.locator('button:has-text("Add")').click();
  const form = page.locator('[aria-label="Add Other OpenAI-compatible endpoint or your own proxy"]');
  await form.locator('input[aria-label="Base URL"]').fill('http://192.168.0.9:1/v1');
  const alerts = await form.locator('[role=alert]').allInnerTexts();
  check('bad_url_refused', alerts.some((t) => t.includes('Use https')), alerts.join(' | '));
  check('add_disabled_while_invalid', await form.locator('button.primary').isDisabled());
  await form.locator('input[aria-label="Base URL"]').fill(`http://127.0.0.1:${MOCK_PORT}/v1`);
  await form.locator('input[aria-label="Model name"]').fill('mock-1');
  await form.locator('input[aria-label="Input price"]').fill('1');
  await form.locator('input[aria-label="Output price"]').fill('2');
  await form.locator('input[aria-label="API key"]').fill(KEY);
  check('key_is_password_field', (await form.locator('input[aria-label="API key"]').getAttribute('type')) === 'password');
  await form.locator('button:has-text("Add and test")').click();
  const row = page.locator('[aria-label="Provider Other OpenAI-compatible endpoint or your own proxy"]');
  await row.locator('[aria-label="Test result"]').waitFor({ timeout: 15000 });
  check('custom_test_ok', (await row.locator('[aria-label="Test result"] .ais-chip').innerText()) === 'Connected');
  check('key_saved_chip', (await row.locator('.aip-key .ais-chip').innerText()) === 'Key saved');
  const settingsText = fs.readFileSync(`${DATA}/settings.json`, 'utf8');
  check('key_not_in_settings', !settingsText.includes(KEY) && settingsText.includes('"key_ref": "ai:custom"'));
  check('key_not_in_page', !(await page.content()).includes(KEY));
  const api = await (await fetch(`${API}/ai/presets`, { headers: H })).text();
  check('key_not_in_api', !api.includes(KEY));

  // ----- a model the server doesn't know: a clear failure, in Bangla and English
  await row.locator('select[aria-label="Other OpenAI-compatible endpoint or your own proxy model"]').count().then(async (n) => {
    if (n) await row.locator('select').first().selectOption('__other__');
  });
  const modelInput = row.locator('input[aria-label="Other OpenAI-compatible endpoint or your own proxy model name"]');
  await modelInput.fill('missing-model');
  await modelInput.press('Enter');
  await page.waitForFunction(() => document.querySelector('[aria-label="Provider Other OpenAI-compatible endpoint or your own proxy"] [aria-label="Test result"]') === null, null, { timeout: 5000 });
  await row.locator('button[aria-label^="Test"]').click();
  await row.locator('[aria-label="Test result"]').waitFor({ timeout: 15000 });
  const fail = await row.locator('[aria-label="Test result"]').innerText();
  check('model_not_found_explained', fail.includes('Failed') && /model/.test(fail) && /[\u0980-\u09ff]/.test(fail), fail.slice(0, 200));
  await modelInput.fill('mock-1');
  await modelInput.press('Enter');

  // ----- a CLI subscription: the fake claude answers in Claude Code's JSON format
  await cc.locator('button:has-text("Add")').click();
  const ccForm = page.locator('[aria-label="Add Claude (Pro / Max) via Claude Code"]');
  check('cli_has_no_key_field', (await ccForm.locator('input[aria-label="API key"]').count()) === 0);
  await ccForm.locator('input[type=checkbox]').last().check();  // add to the fallback order
  await ccForm.locator('button:has-text("Add and test")').click();
  const ccRow = page.locator('[aria-label="Provider Claude (Pro / Max) via Claude Code"]');
  await ccRow.locator('[aria-label="Test result"]').waitFor({ timeout: 20000 });
  check('cli_test_ok', (await ccRow.locator('[aria-label="Test result"] .ais-chip').innerText()) === 'Connected',
    await ccRow.locator('[aria-label="Test result"]').innerText());

  // ----- FreeLLMAPI: its own group, a warning badge and note before anything is added
  const groups2 = await page.$$eval('.aip-group', (els) => els.map((e) => e.getAttribute('aria-label')));
  check('router_group_last', groups2[groups2.length - 1] === 'Free router (this PC, third-party free tiers)', groups2.join('|'));
  const rc = page.locator(`[aria-label="Preset ${ROUTER}"]`);
  check('router_badge_visible', await rc.locator(`[aria-label="Warning badge ${ROUTER}"]`).isVisible());
  check('router_badge_text', (await rc.locator(`[aria-label="Warning badge ${ROUTER}"]`).innerText()) === 'Sends prompts to third parties');
  const rnote = await rc.locator('.aip-warning').innerText();
  check('router_note_bangla', /third-party/.test(rnote) && /[\u0980-\u09ff]/.test(rnote), rnote.slice(0, 160));
  check('router_not_running', (await rc.locator('.aip-card-head .ais-chip').last().innerText()).startsWith('Not running'));
  await rc.screenshot({ path: '/tmp/pw/ui_ai_presets_router_card.png' });
  await rc.locator('button:has-text("Add")').click();
  const rf = page.locator(`[aria-label="Add ${ROUTER}"]`);
  check('router_form_warning', await rf.locator('.aip-warning').isVisible());
  check('router_links', (await rc.locator('a').allInnerTexts()).join('|') === 'Official page|Docs');
  check('router_default_port', (await rf.locator('input[aria-label="Base URL"]').inputValue()) === 'http://127.0.0.1:31415/v1');
  await rf.locator('input[aria-label="Base URL"]').fill('http://192.168.0.9:3001/v1');
  check('router_lan_refused', (await rf.locator('[role=alert]').allInnerTexts()).some((t) => t.includes('this PC')));
  await rf.locator('input[aria-label="Base URL"]').fill(`http://127.0.0.1:${MOCK_PORT}/v1`);
  await rf.locator('input[aria-label="API key"]').fill('sk-not-the-router-key');
  check('router_key_hint', (await rf.locator('[role=status]').innerText()).includes('start with freellmapi-'));
  await rf.locator('input[aria-label="API key"]').fill(ROUTER_KEY);
  check('router_hint_gone', (await rf.locator('[role=status]').count()) === 0);
  check('router_model_auto', (await rf.locator('select[aria-label="Model"]').inputValue()) === 'auto');
  await rf.locator('button:has-text("Add and test")').click();
  const rrow = page.locator(`[aria-label="Provider ${ROUTER}"]`);
  await rrow.locator('[aria-label="Test result"]').waitFor({ timeout: 15000 });
  const rtest = await rrow.locator('[aria-label="Test result"]').innerText();
  check('router_test_ok', rtest.includes('Connected') && rtest.includes('groq/llama-mock'), rtest.slice(0, 200));
  check('router_row_free', (await rrow.innerText()).includes('Free') && !(await rrow.innerText()).includes('No price set'));
  check('router_row_badge', await rrow.locator('.aip-warning .ais-chip').isVisible());
  check('router_key_not_in_settings', !fs.readFileSync(`${DATA}/settings.json`, 'utf8').includes(ROUTER_KEY));
  const det = (await (await fetch(`${API}/ai/presets`, { headers: H })).json()).presets.find((p) => p.id === 'freellmapi').detected;
  check('router_detected_with_key', det.running === true && det.key_ok === true && det.url.includes(String(MOCK_PORT)), JSON.stringify(det));
  check('router_key_not_in_api', !JSON.stringify(det).includes(ROUTER_KEY));

  // ----- Antigravity CLI: found on PATH (never run by the list), its terms badge, added and tested with the fake agy
  const ag = page.locator(`[aria-label="Preset ${AGY}"]`);
  check('agy_detected', (await ag.locator('.aip-card-head .ais-chip').last().innerText()) === 'CLI found on this PC');
  check('agy_badge', (await ag.locator(`[aria-label="Warning badge ${AGY}"]`).innerText()) === "Read Google's terms");
  check('agy_gemini_hint', (await ag.locator('.ais-steps').innerText()).includes('Gemini CLI'));
  check('gemini_agy_hint', (await page.locator('[aria-label="Preset Google Gemini via Gemini CLI (free with Google login)"] .ais-steps').innerText()).includes('Antigravity'));
  await ag.locator('button:has-text("Add")').click();
  const agForm = page.locator(`[aria-label="Add ${AGY}"]`);
  check('agy_no_key_field', (await agForm.locator('input[aria-label="API key"]').count()) === 0);
  await agForm.locator('button:has-text("Add and test")').click();
  const agRow = page.locator(`[aria-label="Provider ${AGY}"]`);
  await agRow.locator('[aria-label="Test result"]').waitFor({ timeout: 20000 });
  check('agy_test_ok', (await agRow.locator('[aria-label="Test result"] .ais-chip').innerText()) === 'Connected',
    await agRow.locator('[aria-label="Test result"]').innerText());
  await page.locator('[aria-label="Your AI providers"]').screenshot({ path: '/tmp/pw/ui_ai_presets_providers_new.png' });

  // ----- fallback order: add, move, save
  await page.selectOption('select[aria-label="Add a provider to the fallback order"]', 'custom');
  await page.click('[aria-label="Fallback order"] button:has-text("Add")');
  await page.click('button[aria-label="Move Other OpenAI-compatible endpoint or your own proxy up"]');
  await page.click('button:has-text("Save order")');
  await page.waitForTimeout(500);
  const routing = await (await fetch(`${API}/ai/routing`, { headers: H })).json();
  check('fallback_saved', JSON.stringify(routing.fallback) === JSON.stringify(['custom', 'claude-code']), JSON.stringify(routing.fallback));

  await page.screenshot({ path: '/tmp/pw/ui_ai_presets_dark.png' });

  // ----- remove (two clicks), gone from the list and the fallback order
  await page.click('button[aria-label="Remove Hand-written"]');
  await page.click('button[aria-label="Confirm: remove Hand-written"]');
  await page.waitForSelector('[aria-label="Provider Hand-written"]', { state: 'detached' });
  const after = await (await fetch(`${API}/ai/providers`, { headers: H })).json();
  check('removed', !after.providers.some((p) => p.id === 'fake'));

  // ----- remote access can look but not change (the engine refuses with 403)
  const r403 = await fetch(`${API}/ai/providers`, { method: 'POST', headers: { ...H, 'X-TT-Remote': '1' }, body: JSON.stringify({ preset_id: 'ollama' }) });
  check('remote_refused', r403.status === 403);

  // ----- light theme screenshot of the Add form
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.locator('[aria-label="Preset Azure OpenAI (your resource)"] button:has-text("Add")').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: '/tmp/pw/ui_ai_presets_light.png' });
  check('azure_form_fields', await page.isVisible('input[aria-label="Azure deployment"]') && await page.isVisible('input[aria-label="Azure API version"]'));
} catch (e) {
  check('script', false, String(e?.message || e).slice(0, 400));
} finally {
  check('no_page_errors', errors.length === 0, errors.join(' | ').slice(0, 400));
  console.log(JSON.stringify(out, null, 1));
  await browser.close();
  mock.close();
  process.exit(Object.values(out).every((v) => v === 'ok') ? 0 : 1);
}
