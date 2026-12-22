// AI provider presets in the app: grouping, detection lines, the add form (checks, model prices) and its payload,
// which never carries the API key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPayload, detectedLine, formErrors, formFor, groupPresets, move, pickModel, priceLine, type Preset } from '../src/panels/aiProviderPresets.ts';

const base = { base_url: '', model: '', models: [], needs_key: false, key_url: '', install_url: '', install_cmd: '', login_cmd: '',
  cli_kind: '', url_mode: 'fixed', native_tools: true, price_note: '', steps_en: ['a'], steps_bn: ['ক'], extra: {},
  price_checked_on: '2026-12-22', detected: {}, entries: [] } as const;
const cli: Preset = { ...base, id: 'claude-code', group: 'subscription', label: 'Claude', kind: 'cli', cli_kind: 'claude_code',
  native_tools: false, model: 'sonnet', models: [{ id: 'sonnet', label: 'sonnet', price_in: 0, price_out: 0, note: '' }],
  detected: { installed: true }, entries: [], extra: {} } as any;
const openai: Preset = { ...base, id: 'openai', group: 'api', label: 'OpenAI', kind: 'openai_compatible', needs_key: true,
  base_url: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', models: [
    { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol', price_in: 2, price_out: 10, note: '' },
    { id: 'gpt-6-luna', label: 'gpt-6-luna', price_in: 0.1, price_out: 0.5, note: '' }], entries: [], detected: {}, extra: {} } as any;
const ollama: Preset = { ...base, id: 'ollama', group: 'local', label: 'Ollama', kind: 'openai_compatible', url_mode: 'local',
  base_url: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', detected: { running: false }, entries: [], extra: {} } as any;
const azure: Preset = { ...base, id: 'azure-openai', group: 'api', label: 'Azure', kind: 'openai_compatible', url_mode: 'azure',
  needs_key: true, extra: { api_version: '2024-10-21' }, entries: [], detected: {} } as any;

test('presets group as Subscriptions, API, Local', () => {
  assert.deepEqual(groupPresets([ollama, openai, cli]).map(([g, l]) => [g, l.map((p) => p.id)]),
    [['subscription', ['claude-code']], ['api', ['openai']], ['local', ['ollama']]]);
});

test('detection lines', () => {
  assert.deepEqual(detectedLine(cli), { text: 'CLI found on this PC', tone: 'ok' });
  assert.equal(detectedLine({ ...cli, detected: { installed: false } }).tone, 'warn');
  assert.equal(detectedLine(ollama).text, 'Server not running');
  assert.equal(detectedLine({ ...openai, entries: [{ id: 'openai', label: 'x', model: 'm', has_key: false }] }).tone, 'warn');
  assert.equal(detectedLine(openai).text, 'Needs an API key');
});

test('the add form: model prices follow the picked model, checks before the request', () => {
  let f = formFor(openai);
  assert.equal(f.base_url, '');
  assert.deepEqual([f.model, f.price_in, f.price_out], ['gpt-6.2-sol', '2', '10']);
  f = pickModel(openai, f, 'gpt-6-luna');
  assert.deepEqual([f.price_in, f.price_out], ['0.1', '0.5']);
  f = pickModel(openai, f, 'my-fine-tune');
  assert.deepEqual([f.model, f.price_in], ['my-fine-tune', '0.1']);
  assert.deepEqual(formErrors(openai, { ...f, model: 'bad model' }).model, 'Letters, digits and . : / @ + ~ - only');
  assert.ok(formErrors(openai, { ...f, key: 'has space key' }).key);
  assert.ok(formErrors(ollama, { ...formFor(ollama), base_url: 'http://192.168.1.2:11434/v1' }).base_url);
  assert.deepEqual(formErrors(ollama, formFor(ollama)), {});
  const az = formFor(azure);
  assert.deepEqual(Object.keys(formErrors(azure, az)).sort(), ['azure_deployment', 'base_url']);
  assert.deepEqual(formErrors(azure, { ...az, base_url: 'https://res.openai.azure.com', azure_deployment: 'prod' }), {});
  assert.deepEqual(formErrors(cli, formFor(cli)), {});
});

test('the payload never carries the key, and a fixed URL is not sent', () => {
  const f = { ...formFor(openai), key: 'sk-secret-123456' };
  const p = addPayload(openai, f);
  assert.equal(JSON.stringify(p).includes('sk-secret'), false);
  assert.equal('base_url' in p, false);
  assert.equal(p.price_in_per_mtok, 2);
  const c = addPayload(cli, formFor(cli));
  assert.equal('price_in_per_mtok' in c, false);
  assert.equal(addPayload(ollama, formFor(ollama)).base_url, 'http://127.0.0.1:11434/v1');
});

test('fallback moves and price lines', () => {
  assert.deepEqual(move(['a', 'b', 'c'], 2, -1), ['a', 'c', 'b']);
  assert.deepEqual(move(['a', 'b'], 0, -1), ['a', 'b']);
  assert.equal(priceLine({ free: true, unpriced_api: true, price_in_per_mtok: 0, price_out_per_mtok: 0, kind: 'openai_compatible' }),
    'No price set: the budget cap does not count it');
  assert.equal(priceLine({ free: false, unpriced_api: false, price_in_per_mtok: 2, price_out_per_mtok: 10, kind: 'anthropic' }),
    '$2 in / $10 out per 1M tokens');
});

// ----- 2026-12-22: the free-tier router (FreeLLMAPI) and the Antigravity CLI -------------------------------------------
import { keyHint, presetWarning, servedByNote } from '../src/panels/aiProviderPresets.ts';

const router: Preset = { ...base, id: 'freellmapi', group: 'router', label: 'FreeLLMAPI', kind: 'openai_compatible', url_mode: 'local',
  needs_key: true, base_url: 'http://127.0.0.1:31415/v1', model: 'auto',
  models: [{ id: 'auto', label: 'auto', price_in: 0, price_out: 0, note: '' }, { id: 'auto:fast', label: 'auto:fast', price_in: 0, price_out: 0, note: '' }],
  extra: { free: true, key_prefix: 'freellmapi-', badge: 'Sends prompts to third parties', warning_en: 'Forwards every prompt.', warning_bn: 'প্রতিটা prompt পাঠায়।' },
  detected: { running: false, url: '', key_ok: null }, entries: [] } as any;

test('the router group comes after Local', () => {
  assert.deepEqual(groupPresets([router, ollama, cli, openai]).map(([g]) => g), ['subscription', 'api', 'local', 'router']);
});

test('router detection: running on a port, key accepted or refused', () => {
  assert.deepEqual(detectedLine(router), { text: 'Not running: open the FreeLLMAPI app', tone: 'warn' });
  const up = { ...router, detected: { running: true, url: 'http://127.0.0.1:3001/v1', key_ok: null } } as Preset;
  assert.deepEqual(detectedLine(up), { text: 'Running on port 3001', tone: 'ok' });
  assert.deepEqual(detectedLine({ ...up, detected: { ...up.detected, key_ok: true } } as Preset), { text: 'Running on port 3001 · key accepted', tone: 'ok' });
  assert.deepEqual(detectedLine({ ...up, detected: { ...up.detected, key_ok: false } } as Preset), { text: 'Running on port 3001 · key refused', tone: 'warn' });
  // the add form starts at the address where it was found
  assert.equal(formFor(up).base_url, 'http://127.0.0.1:3001/v1');
  assert.equal(formFor(router).base_url, 'http://127.0.0.1:31415/v1');
  assert.deepEqual(formErrors(router, formFor(router)), {});
  assert.ok(formErrors(router, { ...formFor(router), base_url: 'http://10.0.0.3:3001/v1' }).base_url);
  assert.equal(addPayload(router, formFor(up)).base_url, 'http://127.0.0.1:3001/v1');
});

test('a free router is not an unpriced API', () => {
  assert.equal(priceLine({ free: true, unpriced_api: false, price_in_per_mtok: 0, price_out_per_mtok: 0, kind: 'openai_compatible' }), 'Free');
});

test('key hint: the unified key prefix, never blocking', () => {
  assert.equal(keyHint(router, ''), '');
  assert.equal(keyHint(router, 'freellmapi-abc123456'), '');
  assert.equal(keyHint(router, 'sk-abc123456789'), 'FreeLLMAPI keys start with freellmapi-');
  assert.equal(keyHint(openai, 'anything-123456'), '');
  assert.deepEqual(formErrors(router, { ...formFor(router), key: 'sk-abc123456789' }), {});
});

test('warnings: badge and both languages, none for a plain preset', () => {
  assert.deepEqual(presetWarning(router, false), { badge: 'Sends prompts to third parties', text: 'প্রতিটা prompt পাঠায়।' });
  assert.equal(presetWarning(router, true)?.text, 'Forwards every prompt.');
  assert.equal(presetWarning(openai, false), null);
  assert.equal(presetWarning(undefined, false), null);
});

test('the chat note names the model a router used', () => {
  assert.equal(servedByNote({ served_by: [{ provider: 'freellmapi', label: 'FreeLLMAPI', via: 'groq/llama-3.3-70b' }] }),
    'FreeLLMAPI answered with groq/llama-3.3-70b');
  assert.equal(servedByNote({ served_by: [{ provider: 'a', label: 'A', via: 'x/1' }, { provider: 'a', label: 'A', via: 'y/2' }] }),
    'A answered with x/1, y/2');
  assert.equal(servedByNote({}), '');
  assert.equal(servedByNote({ served_by: [{ provider: 'a', label: 'A', via: '<b>x</b>' }] }), '');
});
