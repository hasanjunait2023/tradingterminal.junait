// AI chat: numeric grounding (revise round, warning marks), analysis card, pending-action card (capability rule),
// cost per answer, provider fallback and deep analysis (estimate first, then bull/bear/risk/judge); dark and light
// screenshots; zero page errors.
//
// This script starts its own scripted OpenAI-compatible model on MOCK_PORT (default 8782). Run it from /tmp/pw with
// CHROME_PATH set, against the Vite dev server on :5173 and an engine on ENGINE_PORT (default 8766) whose
// settings.json has these two AI providers (and the paper simulator account):
//   {"id": "mock", "kind": "openai_compatible", "label": "Mock paid", "base_url": "http://127.0.0.1:8782/paid/v1",
//    "model": "mock-big", "price_in_per_mtok": 3.0, "price_out_per_mtok": 15.0}
//   {"id": "ollama-mock", "kind": "openai_compatible", "label": "Ollama mock (local)",
//    "base_url": "http://127.0.0.1:8782/ollama/v1", "model": "qwen", "native_tools": false}
// with "default_provider": "mock".
import http from 'node:http';
import { chromium } from 'playwright';

const PORT = process.env.ENGINE_PORT || '8766';
const MOCK_PORT = Number(process.env.MOCK_PORT || 8782);
const API = `http://127.0.0.1:${PORT}`;
const H = { 'X-TT-Token': 'dev', 'Content-Type': 'application/json' };

// ----- the scripted model ---------------------------------------------------------------------------
const textOf = (c) => (Array.isArray(c) ? c.map((p) => p.text || '').join(' ') : c || '');
const call = (name, args) => ({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [
  { id: `c${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1800, completion_tokens: 60 } });
const say = (t) => ({ choices: [{ finish_reason: 'stop', message: { content: t } }], usage: { prompt_tokens: 2100, completion_tokens: 140 } });
function reply(path, body) {
  const msgs = body.messages;
  const system = msgs[0]?.role === 'system' ? textOf(msgs[0].content) : '';
  const users = msgs.map((m, i) => [m, i]).filter(([m]) => m.role === 'user' && !/^\[(Automatic|tool result)/.test(textOf(m.content))).map(([, i]) => i);
  const last = users.length ? users[users.length - 1] : -1;
  const q = last >= 0 ? textOf(msgs[last].content) : '';
  const after = msgs.slice(last + 1);
  const tools = after.filter((m) => m.role === 'tool');
  const revised = after.some((m) => m.role === 'user' && textOf(m.content).startsWith('[Automatic number check'));
  if (path.startsWith('/ollama')) return say('Local model (Ollama) answered: the primary provider was down.');
  if (/fallback/.test(q)) return null; // HTTP 503
  if (system.includes('JUDGE')) {
    if (!tools.length) return call('save_analysis', { symbol: 'XAUUSD', timeframe: 'H4', bias: 'bearish', levels: [], horizon_bars: 6, confidence: 0.4, summary: 'Deep plan: wait for London; the bear case is slightly stronger' });
    return say('Final plan: bias bearish, probability 0.4। London open পর্যন্ত wait করুন; risk pass অনুযায়ী আজ room আছে।');
  }
  for (const role of ['BULL', 'BEAR', 'RISK']) {
    if (system.includes(`${role} pass`)) {
      if (!tools.length) return call(role === 'RISK' ? 'get_risk_rules' : 'analyze', role === 'RISK' ? {} : { symbol: 'XAUUSD', timeframe: '240', kind: 'structure' });
      return say(`${role[0]}${role.slice(1).toLowerCase()} report: structure read from the tools. Strength 5/10`);
    }
  }
  if (/alert/.test(q)) {
    if (!tools.length) return call('create_alert', { symbol: 'XAUUSD', name: 'ui test', condition: { left: { src: 'close' }, op: '>', right: { value: 99999 } } });
    return say('Alert-টা আপনার confirm-এর অপেক্ষায় আছে।');
  }
  if (/levels/.test(q)) return say('Resistance 4321.55 আর support 4300.10 দেখছি।');
  if (/bias/.test(q)) {
    if (!tools.length) return call('analyze', { symbol: 'XAUUSD', timeframe: '60', kind: 'atr' });
    const r = JSON.parse(tools[0].content); const atr = r.atr || 0; const close = r.last_close || 0;
    if (tools.length === 1) return call('save_analysis', { symbol: 'XAUUSD', timeframe: 'H1', bias: 'bullish', horizon_bars: 12, confidence: 0.62,
      levels: [+(close - atr).toFixed(2), +(close + 2 * atr).toFixed(2)], invalidation: +(close - 3 * atr).toFixed(2), summary: 'H1 structure up; ATR from the tools' });
    if (!revised) return say(`Bias bullish. Last close ${close.toFixed(2)}, ATR ${atr.toFixed(2)}, target 9999.99।`);
    return say(`Bias bullish. Last close ${close.toFixed(2)}, ATR ${atr.toFixed(2)}।`);
  }
  return say('ঠিক আছে।');
}
const mock = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    const r = reply(req.url || '', JSON.parse(data || '{}'));
    if (!r) { res.writeHead(503); res.end('{"error":"overloaded"}'); return; }
    const out = JSON.stringify(r);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) }); res.end(out);
  });
});
await new Promise((ok) => mock.listen(MOCK_PORT, '127.0.0.1', ok));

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
const askAI = async (q) => {
  await page.fill('.ai-input textarea', q);
  await page.click('.ai-input button.primary');
};
const idle = () => page.waitForSelector('.ai-input button.primary:not([disabled])', { timeout: 30000 });

await page.locator('.dv-tabs-container .dv-tab', { hasText: /^AI$/ }).first().click({ position: { x: 8, y: 12 } });
await page.waitForSelector('.ai select[aria-label="AI provider"]');
await page.waitForFunction(() => document.querySelectorAll('.ai select[aria-label="AI provider"] option').length >= 2);
await page.selectOption('.ai select[aria-label="AI provider"]', 'mock');

// 1+3+5: grounding revise round, analysis card, cost line
const alertsBefore = (await (await fetch(`${API}/alerts`, { headers: H })).json()).length;
await askAI('gold bias কী?');
await page.waitForSelector('.ai-analysis', { timeout: 20000 });
await idle();
const card = await page.textContent('.ai-analysis');
check('analysis_card', /bullish/.test(card) && /Confidence62%/.test(card.replace(/\s/g, '')) && /12 bars/.test(card) && /Invalidation/.test(card), card);
const notes = await page.$$eval('.ai-log .msg.note', (n) => n.map((x) => x.textContent));
check('revise_note', notes.some((t) => /Number check: 1 number/.test(t) && t.includes('9999.99')), notes.join(' | '));
const lastAi = page.locator('.ai-log .msg.ai').last();
check('revised_answer_clean', !(await lastAi.textContent()).includes('9999.99') && (await lastAi.locator('.ai-unverified').count()) === 0);
const usage = await lastAi.locator('.ai-usage').textContent();
check('usage_line', /7,800 in · 400 out · \$0\.029/.test(usage), usage);
await page.screenshot({ path: '/tmp/ref-ai-chat-card-dark.png' });

// 1: numbers that stay unverified are marked
await askAI('levels দেখাও');
await page.waitForSelector('.ai-unverified', { timeout: 20000 });
await idle();
const warn = await page.locator('.ai-unverified').last().textContent();
const marks = await page.$$eval('.ai-log .msg.ai mark.ai-unverified-num', (m) => m.map((x) => x.textContent));
check('unverified_marks', warn.includes('4321.55') && warn.includes('4300.10') && marks.includes('4321.55') && marks.includes('4300.10'), `${warn} / ${marks}`);
await page.locator('.ai-unverified').last().scrollIntoViewIfNeeded();
await page.screenshot({ path: '/tmp/ref-ai-chat-unverified-dark.png' });

// 4: an alert the model asked for without his words waits for a click
await askAI('একটা alert বানাও');
await page.waitForSelector('.ai-pending', { timeout: 20000 });
await idle();
const midAlerts = (await (await fetch(`${API}/alerts`, { headers: H })).json()).length;
check('pending_not_created', midAlerts === alertsBefore, `${alertsBefore} -> ${midAlerts}`);
await page.screenshot({ path: '/tmp/ref-ai-chat-pending-dark.png' });
await page.click('.ai-pending button.primary:has-text("Confirm")');
await page.waitForSelector('.ai-pending.done');
const alertsAfter = await (await fetch(`${API}/alerts`, { headers: H })).json();
check('pending_confirmed', alertsAfter.length === alertsBefore + 1, `${alertsAfter.length}`);
for (const a of alertsAfter.filter((x) => x.name === 'ui test')) await fetch(`${API}/alerts/${a.id}`, { method: 'DELETE', headers: H });

// 5: fallback to the local model
await page.click('.ai .panel-bar button:has-text("New chat")');
await askAI('fallback test');
await page.waitForSelector('.ai-log .msg.ai:has-text("Local model")', { timeout: 20000 });
await idle();
const fbNote = await page.$$eval('.ai-log .msg.note', (n) => n.map((x) => x.textContent).join(' | '));
check('fallback_note', /mock did not answer .*Using Ollama mock \(local\) instead/.test(fbNote), fbNote);
check('fallback_free_usage', /no cost/.test(await page.locator('.ai-log .msg.ai').last().locator('.ai-usage').textContent()));

// 7: deep analysis: off by default, estimate first, then four stages
check('deep_off_by_default', (await page.getAttribute('.ai-deep-toggle', 'aria-pressed')) === 'false');
await page.click('.ai .panel-bar button:has-text("New chat")');
await page.click('.ai-deep-toggle');
await askAI('XAUUSD deep analysis');
await page.waitForSelector('.ai-deep-confirm');
const est = await page.textContent('.ai-deep-confirm');
check('deep_estimate', /About 15 model calls/.test(est) && /estimated \$\d+\.\d{3}/.test(est), est);
const callsBefore = await page.$$eval('.ai-log .msg', (m) => m.length);
check('deep_waits_for_run', callsBefore <= 1);
await page.screenshot({ path: '/tmp/ref-ai-chat-deep-estimate-dark.png' });
await page.click('.ai-deep-confirm button.primary');
await page.waitForSelector('.ai-log .msg.ai:has-text("Final plan")', { timeout: 30000 });
await idle();
const reports = await page.$$eval('.ai-deep-report summary', (s) => s.map((x) => x.textContent));
check('deep_reports', reports.length === 3 && reports[0].startsWith('Bull case') && reports[2].startsWith('Risk check'), reports.join(','));
check('deep_card', (await page.locator('.ai-analysis.bearish').count()) === 1);
const deepUsage = await page.locator('.ai-log .msg.ai').last().locator('.ai-usage').textContent();
check('deep_usage', /^Deep analysis · .* \$/.test(deepUsage), deepUsage);
await page.click('.ai-deep-report summary >> nth=0');
await page.screenshot({ path: '/tmp/ref-ai-chat-deep-dark.png' });

// light theme
await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
await page.waitForTimeout(300);
await page.screenshot({ path: '/tmp/ref-ai-chat-deep-light.png' });
await page.locator('.ai-analysis').last().scrollIntoViewIfNeeded();
await page.screenshot({ path: '/tmp/ref-ai-chat-card-light.png' });

console.log(JSON.stringify(out, null, 1));
const failed = Object.entries(out).filter(([, v]) => v !== 'ok');
console.log(errors.length ? 'ERRORS ' + errors.join(' | ') : 'NO ERRORS');
console.log(failed.length ? `FAILED ${failed.length}` : 'ALL OK');
await browser.close();
mock.close();
process.exit(failed.length || errors.length ? 1 : 0);
