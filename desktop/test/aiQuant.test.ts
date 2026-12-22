import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUANT_DEFAULT, chatTitle, greeting, parseQuant, preparePayload, searchChats,
  serializeQuant, setupContext, slashMatches, upsertChat, type QuantChat,
} from '../src/panels/aiQuant.ts';

const chat = (id: string, title: string, updated: number, text = ''): QuantChat => ({
  id, title, folder: '', accountId: 'a1', sessionId: null, provider: '', updated,
  msgs: text ? [{ role: 'user', text }] : [],
});

test('greeting is time-aware and addresses Boss', () => {
  assert.equal(greeting(9), 'Good morning, Boss');
  assert.equal(greeting(14), 'Good afternoon, Boss');
  assert.equal(greeting(20), 'Good evening, Boss');
  assert.equal(greeting(2), 'Good night, Boss');
});

test('persist round-trip; corrupt falls back, caps applied', () => {
  const s = { ...QUANT_DEFAULT, chats: [chat('1', 'XAUUSD plan', 5, 'hi')], folders: ['Gold'] };
  assert.deepEqual(parseQuant(serializeQuant(s)), s);
  assert.deepEqual(parseQuant('{broken'), QUANT_DEFAULT);
  assert.equal(parseQuant('{"chats":[{"id":1},{"id":"x","msgs":[{"text":3}]}]}').chats.length, 1);
});

test('upsert keeps newest first, no duplicates; search hits title/folder/body', () => {
  let s = upsertChat(QUANT_DEFAULT, chat('1', 'Gold', 1));
  s = upsertChat(s, chat('2', 'Oil', 2, 'WTI breakout'));
  s = upsertChat(s, chat('1', 'Gold v2', 3));
  assert.deepEqual(s.chats.map((c) => c.id), ['1', '2']);
  assert.equal(searchChats(s.chats, 'wti').length, 1);
  assert.equal(searchChats(s.chats, 'gold').length, 1);
  assert.equal(searchChats(s.chats, '').length, 2);
});

test('slash commands filter and template with chart context', () => {
  assert.deepEqual(slashMatches('/ch').map((c) => c.cmd), ['chart']);
  assert.equal(slashMatches('/chart now').length, 0);
  assert.equal(slashMatches('hello').length, 0);
  const t = slashMatches('/chart')[0].template({ symbol: 'XAUUSD', tf: '15' });
  assert.match(t, /XAUUSD 15/); assert.match(t, /Propose only/);
});

test('setup context only after done; title truncates; prepare payload validates side', () => {
  assert.equal(setupContext({ riskStyle: 'scalp', sessions: '', pairs: '', dismissed: false, done: false }), '');
  assert.match(setupContext({ riskStyle: 'scalp', sessions: 'London', pairs: 'XAUUSD', dismissed: false, done: true }), /scalp/);
  assert.equal(chatTitle('  hello   world '), 'hello world');
  assert.deepEqual(preparePayload({ symbol: 'xauusd', side: 'BUY' }), { symbol: 'XAUUSD', side: 'buy' });
  assert.equal(preparePayload({ symbol: 'XAUUSD', side: 'hold' }), null);
});

import { quantPrompt } from '../src/panels/aiQuant.ts';
test('quant flows carry freeze fence and context', () => {
  assert.match(quantPrompt('strategy', { symbol: 'XAUUSD', tf: '15' }, 'fib'), /Backtest\/shadow only/);
  assert.match(quantPrompt('backtest', { symbol: 'GBPUSD', tf: '60' }), /never live or demo/);
  assert.match(quantPrompt('fix', { symbol: 'X', tf: '1' }, 'code()'), /whole file/);
  assert.match(quantPrompt('indicator', { symbol: 'X', tf: '1' }), /No repaint/);
});
import { parseChartCommand, quantPrompt2 } from '../src/panels/aiQuant.ts';
test('chart commands and vela gap flows', () => {
  assert.deepEqual(parseChartCommand('/go XAUUSD 15'), { symbol: 'XAUUSD', timeframe: '15' });
  assert.deepEqual(parseChartCommand('/tf 60'), { timeframe: '60' });
  assert.equal(parseChartCommand('hello'), null);
  assert.match(quantPrompt2('loop', { symbol: 'X', tf: '1' }, '', 7), /7 improvement rounds/);
  assert.match(quantPrompt2('alerts-auto', { symbol: 'X', tf: '1' }), /stay OFF/);
});
