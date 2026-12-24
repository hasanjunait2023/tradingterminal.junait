import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  contextChip, mergeMessages, messageTick, optimisticMessage, parseHistory,
  proposalPrepare, serializeHistory, statusLabel, type SaraMessage,
} from '../src/panels/saraBridge.ts';

const boss = (id: string, status = 'queued', at = 1000): SaraMessage =>
  ({ client_id: id, role: 'boss', text: 'hi', status, created_ms: at });

test('optimistic bubble is instant + queued; ticks follow status', () => {
  const m = optimisticMessage('XAUUSD?', 'boss-1', 123, { symbol: 'XAUUSD', timeframe: '15' });
  assert.equal(m.status, 'queued');
  assert.equal(messageTick(m), '◷');
  assert.equal(messageTick({ ...m, status: 'sent' }), '✓✓');
  assert.equal(messageTick({ ...m, role: 'sara', status: 'received' }), '');
});

test('merge dedupes by client_id, newer status wins, local-only bubble kept, ordered', () => {
  const local = [boss('b2', 'queued', 2000), boss('b1', 'queued', 1000)];
  const incoming: SaraMessage[] = [
    { ...boss('b1', 'sent', 1000), id: 1 },
    { client_id: 's1', role: 'sara', text: 'Boss, wait', status: 'received', created_ms: 3000, id: 2 },
  ];
  const out = mergeMessages(local, incoming);
  assert.deepEqual(out.map((m) => m.client_id), ['b1', 'b2', 's1']);
  assert.equal(out[0].status, 'sent');
  assert.equal(out[1].status, 'queued'); // not yet acked: still visible, never dropped
});

test('history persist round-trip strips screenshot data, corrupt falls back', () => {
  const msgs: SaraMessage[] = [{ ...boss('b1', 'sent'),
    attachments: [{ name: 'shot.png', kind: 'screenshot', data_url: 'data:image/png;base64,AAAA' }] }];
  const back = parseHistory(serializeHistory(msgs));
  assert.equal(back.length, 1);
  assert.equal(back[0].attachments?.[0].data_url, undefined);
  assert.deepEqual(parseHistory('{broken'), []);
  assert.deepEqual(parseHistory('[{"x":1}]'), []);
});

test('status words: unconfigured, queued offline, typing, online', () => {
  const base = { relay_configured: true, has_token: true, queued: 0, online: true, typing: false, last_error: '' };
  assert.match(statusLabel({ ...base, relay_configured: false }, 0).text, /Settings > Sara/);
  assert.match(statusLabel({ ...base, has_token: false }, 0).text, /token missing/);
  assert.match(statusLabel({ ...base, online: false, queued: 2 }, 0).text, /offline — 2 queued/);
  assert.equal(statusLabel({ ...base, typing: true }, 0).text, 'Sara is typing…');
  assert.equal(statusLabel(base, 0).text, 'online');
  assert.equal(statusLabel(null, 0).tone, 'warn');
});

test('context chip + propose-only Prepare payload', () => {
  assert.equal(contextChip('xauusd', '15'), 'XAUUSD · 15m');
  assert.equal(contextChip('EURUSD', 'D'), 'EURUSD · 1D');
  assert.deepEqual(proposalPrepare({ symbol: 'xauusd', side: 'buy', sl: 2600 }),
    { symbol: 'XAUUSD', side: 'buy' });
  assert.equal(proposalPrepare({ symbol: 'XAUUSD', side: 'hold' as any }), null);
  assert.equal(proposalPrepare(null), null);
});
