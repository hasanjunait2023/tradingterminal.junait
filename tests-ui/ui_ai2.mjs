// AI chat, second build: per-figure source marks (hover text, click opens the tool result from the audit log), prompt
// cache line in the cost, the morning brief (schedule in AI settings, run now, history, the chat's bell), the proposal
// hit rate (a rejected proposal becomes a shadow trade), the audit chain check, and the routing settings for context
// compaction and the news reader. Dark and light screenshots; zero page errors.
//
// It starts its own scripted OpenAI-compatible model on MOCK_PORT (default 8786). Run it from /tmp/pw with CHROME_PATH
// set, against the Vite dev server on :5173 and an engine on ENGINE_PORT (default 8775) whose settings.json has the
// paper simulator account and these AI providers, with "default_provider": "mock":
//   {"id": "mock", "kind": "openai_compatible", "label": "Mock paid", "base_url": "http://127.0.0.1:8786/paid/v1",
//    "model": "mock-big", "price_in_per_mtok": 3.0, "price_out_per_mtok": 15.0}
//   {"id": "ollama-mock", "kind": "openai_compatible", "label": "Ollama mock (local)",
//    "base_url": "http://127.0.0.1:8786/ollama/v1", "model": "qwen", "native_tools": false}
import http from 'node:http';
import { chromium } from 'playwright';

const PORT = process.env.ENGINE_PORT || '8775';
const MOCK_PORT = Number(process.env.MOCK_PORT || 8786);
const API = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };

// ----- the scripted model ---------------------------------------------------------------------------
const textOf = (c) => (Array.isArray(c) ? c.map((p) => p.text || '').join(' ') : c || '');
const call = (name, args) => ({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [
  { id: `c${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1800, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 1536 } } });
const say = (t) => ({ choices: [{ finish_reason: 'stop', message: { content: t } }],
  usage: { prompt_tokens: 2100, completion_tokens: 140, prompt_tokens_details: { cached_tokens: 1536 } } });
function reply(path, body) {
  const msgs = body.messages;
  const users = msgs.map((m, i) => [m, i]).filter(([m]) => m.role === 'user' && !/^\[(Automatic|tool result|Summary)/.test(textOf(m.content))).map(([, i]) => i);
  const last = users.length ? users[users.length - 1] : -1;
  const q = last >= 0 ? textOf(msgs[last].content) : '';
  const tools = msgs.slice(last + 1).filter((m) => m.role === 'tool');
  if (path.startsWith('/ollama')) return say('Local model answered.');
  if (/Scheduled morning brief/.test(q)) {
    if (!tools.length) return call('load_skill', { name: 'morning-brief' });
    if (tools.length === 1) return call('get_quote', { symbol: 'XAUUSD' });
    const r = JSON.parse(tools[1].content);
    return say(`আজকের morning brief: XAUUSD bid ${r.bid}। London open এর আগে level দেখে নিন।`);
  }
  if (/quote/.test(q)) {
    if (!tools.length) return call('get_quote', { symbol: 'XAUUSD' });
    const r = JSON.parse(tools[0].content);
    return say(`XAUUSD bid ${r.bid}, ask ${r.ask}। আপনার 1% rule মানলে lot ছোট রাখুন।`);
  }
  if (/setup/.test(q)) {
    if (!tools.length) return call('get_quote', { symbol: 'XAUUSD' });
    if (tools.length === 1) {
      const r = JSON.parse(tools[0].content);
      return call('propose_trade', { symbol: 'XAUUSD', side: 'buy', order_type: 'market', sl: +(r.bid - 5).toFixed(2), tp: +(r.bid + 10).toFixed(2), rationale: 'ui test proposal' });
    }
    return say('একটা proposal card দেখানো হয়েছে।');
  }
  return say('ঠিক আছে।');
}
const seenPaths = [];
const mock = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    seenPaths.push(req.url);
    const out = JSON.stringify(reply(req.url || '', JSON.parse(data || '{}')));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) }); res.end(out);
  });
});
await new Promise((ok) => mock.listen(MOCK_PORT, '127.0.0.1', ok));
// a known start: routing defaults, brief off (the engine keeps them between runs)
await fetch(`${API}/ai/routing`, { method: 'PUT', headers: H, body: JSON.stringify({ fallback: [], auto_ollama: true, daily_budget_usd: 0, context_budget_tokens: 24000, news_reader: '' }) });
await fetch(`${API}/ai/brief/settings`, { method: 'PUT', headers: H, body: JSON.stringify({ enabled: false, time: '08:00', watchlist: ['XAUUSD'] }) });

// ----- the browser -----------------------------------------------------------------------------------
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
const askAI = async (q) => { await page.fill('.ai-input textarea', q); await page.click('.ai-input button.primary'); };
const idle = () => page.waitForSelector('.ai-input button.primary:not([disabled])', { timeout: 30000 });

await page.locator('.dv-tabs-container .dv-tab', { hasText: /^AI$/ }).first().click({ position: { x: 8, y: 12 } });
await page.waitForSelector('.ai select[aria-label="AI provider"]');
await page.waitForFunction(() => document.querySelectorAll('.ai select[aria-label="AI provider"] option').length >= 2);
await page.selectOption('.ai select[aria-label="AI provider"]', 'mock');

// 1. source marks: hover names the tool, click opens the tool result from the audit log; his own 1% is marked too
await askAI('XAUUSD quote দাও, আমার 1% rule মনে রেখে');
await page.waitForSelector('.ai-log .msg.ai .ai-src-num', { timeout: 20000 });
await idle();
const marks = await page.$$eval('.ai-log .msg.ai .ai-src-num', (m) => m.map((x) => ({ t: x.textContent, title: x.getAttribute('title'), btn: x.getAttribute('role') })));
const toolMark = marks.find((m) => /get_quote/.test(m.title || ''));
const msgMark = marks.find((m) => /your own message/.test(m.title || ''));
check('source_marks', !!toolMark && toolMark.btn === 'button' && !!msgMark && msgMark.btn === null, JSON.stringify(marks));
const usage = await page.locator('.ai-log .msg.ai').last().locator('.ai-usage').textContent();
check('cache_in_usage', /3,072 cached/.test(usage) && /cache saved \$/.test(usage), usage);
await page.locator('.ai-log .msg.ai .ai-src-num[role=button]').first().hover();
await page.screenshot({ path: '/tmp/ref-ai2-source-hover-dark.png' });
await page.locator('.ai-log .msg.ai .ai-src-num[role=button]').first().click();
await page.waitForSelector('.ai-source pre', { timeout: 10000 });
const src = await page.textContent('.ai-source');
check('source_view', /get_quote/.test(src) && /audit row #\d+/.test(src) && /"bid"/.test(src), src.slice(0, 200));
await page.screenshot({ path: '/tmp/ref-ai2-source-dark.png' });
await page.click('.ai-source button:has-text("Close")');

// 2. a proposal he rejects becomes a shadow trade in the hit rate
await askAI('gold setup দাও');
await page.waitForSelector('.ai-log .proposal', { timeout: 20000 });
await idle();
await page.click('.ai-log .proposal button:has-text("Reject")');
await page.waitForTimeout(400);

// 3. AI settings: routing (compaction budget, news reader), morning brief, audit chain
await page.click('.ai-settings-btn');
await page.waitForSelector('.ais-card');
await page.click('.ais-tabs button:has-text("Instructions")');
await page.waitForSelector('section[aria-label="Morning brief"]');
await page.fill('input[aria-label="Brief watchlist"]', 'XAUUSD, EURUSD');
await page.fill('input[aria-label="Brief time"]', '13:30');
await page.check('section[aria-label="Morning brief"] label.ais-inline:has-text("On") input');
await page.click('section[aria-label="Morning brief"] button:has-text("Save schedule")');
await page.waitForTimeout(400);
const bs = await (await fetch(`${API}/ai/brief`, { headers: H })).json();
check('brief_saved', bs.settings.enabled && bs.settings.time === '13:30' && bs.settings.watchlist.join() === 'XAUUSD,EURUSD', JSON.stringify(bs.settings));
const remotePut = await fetch(`${API}/ai/brief/settings`, { method: 'PUT', headers: { ...H, 'X-TT-Remote': '1' }, body: JSON.stringify({ enabled: false, time: '10:00', watchlist: ['EURUSD'] }) });
check('brief_pc_only', remotePut.status === 403, String(remotePut.status));
await page.click('section[aria-label="Morning brief"] button:has-text("Run now")');
await page.waitForSelector('section[aria-label="Morning brief"] table tbody tr', { timeout: 30000 });
const row = await page.textContent('section[aria-label="Morning brief"] table tbody tr');
check('brief_history', /manual/.test(row) && /ok/.test(row) && /XAUUSD,EURUSD/.test(row), row);
await page.click('section[aria-label="Morning brief"] table tbody tr button:has-text("Open")');
await page.waitForSelector('.ais-brief-text');
check('brief_text', /morning brief: XAUUSD bid/.test(await page.textContent('.ais-brief-text')));
const memCount = (await (await fetch(`${API}/ai/memory`, { headers: H })).json()).length;
check('brief_read_only', memCount === 0, String(memCount));

await page.fill('section[aria-label="Model routing and budget"] input[type=number] >> nth=1', '30000');
await page.selectOption('select[aria-label="News reader provider"]', 'ollama-mock');
await page.click('section[aria-label="Model routing and budget"] button:has-text("Save routing")');
await page.waitForTimeout(400);
const rt = await (await fetch(`${API}/ai/routing`, { headers: H })).json();
check('routing_saved', rt.context_budget_tokens === 30000 && (rt.routes?.news?.provider_id === 'ollama-mock' || rt.news_reader === 'ollama-mock'), JSON.stringify(rt));
check('cache_month', /Prompt cache this month: [\d,]+ tokens/.test(await page.textContent('[aria-label="Prompt cache"]')));
await page.click('section[aria-label="Audit log"] button:has-text("Verify chain")');
await page.waitForSelector('section[aria-label="Audit log"] [role=status]');
check('audit_intact', /Intact: \d+ chained rows/.test(await page.textContent('section[aria-label="Audit log"] [role=status]')));
await page.locator('section[aria-label="Morning brief"]').scrollIntoViewIfNeeded();
await page.screenshot({ path: '/tmp/ref-ai2-brief-settings-dark.png' });

// 4. Analyses tab: the proposal hit rate with the rejected proposal as a shadow trade
await page.click('.ais-tabs button:has-text("Analyses")');
await page.waitForSelector('section[aria-label="Proposal hit rate"] .ais-hit-grid');
await page.waitForSelector('section[aria-label="Proposal hit rate"] table tbody tr', { timeout: 15000 });
const hit = await page.textContent('section[aria-label="Proposal hit rate"]');
check('proposal_hit_rate', /You passed on \(shadow\)/.test(hit) && /rejected/.test(hit) && /shadow/.test(hit) && /Your filter edge/.test(hit), hit.slice(0, 300));
await page.screenshot({ path: '/tmp/ref-ai2-hitrate-dark.png' });
await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
await page.waitForTimeout(300);
await page.screenshot({ path: '/tmp/ref-ai2-hitrate-light.png' });
await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
await page.click('.ais-card .ais-close');

// 5. the chat's bell lists the brief (and a brief event bumps its badge)
await page.click('.ai-brief-btn');
await page.waitForSelector('.ai-briefs li', { timeout: 10000 });
await page.click('.ai-briefs li button.ai-link');
await page.waitForSelector('.ai-brief-text');
check('bell_brief', /morning brief: XAUUSD bid/.test(await page.textContent('.ai-brief-text')));
await page.screenshot({ path: '/tmp/ref-ai2-bell-dark.png' });
await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
await page.waitForTimeout(300);
await page.screenshot({ path: '/tmp/ref-ai2-bell-light.png' });

// put the schedule back off
await fetch(`${API}/ai/brief/settings`, { method: 'PUT', headers: H, body: JSON.stringify({ enabled: false, time: '13:30', watchlist: ['XAUUSD'] }) });

console.log(JSON.stringify(out, null, 1));
const failed = Object.entries(out).filter(([, v]) => v !== 'ok');
console.log(errors.length ? 'ERRORS ' + errors.join(' | ') : 'NO ERRORS');
console.log(failed.length ? `FAILED ${failed.length}` : 'ALL OK');
await browser.close();
mock.close();
process.exit(failed.length || errors.length ? 1 : 0);
