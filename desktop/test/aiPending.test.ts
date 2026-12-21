// AI pending-action cards: everything Confirm would store is on the card (full memory text, the note's title and
// whole body behind "Show all", the alert condition written out), never only a clipped summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOTE_PREVIEW_CHARS, pendingView } from '../src/panels/aiPending.ts';

test('a memory card shows the whole text', () => {
  const text = 'London only. ' + 'x'.repeat(1800) + ' END';
  const v = pendingView({ kind: 'memory', summary: 'Remember (preference): London…', args: {}, display: { kind: 'preference', text, symbol: 'XAUUSD' } });
  assert.equal(v.text, text);
  assert.deepEqual(v.rows, [['Type', 'preference'], ['Symbol', 'XAUUSD']]);
  assert.equal(v.body, undefined);
});

test('a note card shows the title, a preview and the whole body', () => {
  const body = 'line\n'.repeat(400) + 'LAST';
  const v = pendingView({ kind: 'note', summary: 's', args: {}, display: { title: 'Gold research', kind: 'research', tags: ['gold'], body, chars: body.length } });
  assert.deepEqual(v.rows.slice(0, 2), [['Title', 'Gold research'], ['Kind', 'research']]);
  assert.ok(v.body && v.body.truncated && v.body.preview.length <= NOTE_PREVIEW_CHARS + 1);
  assert.equal(v.body!.full, body);
  assert.ok(v.rows.some(([k, val]) => k === 'Length' && val.includes(String(body.length))));
  const short = pendingView({ kind: 'note', summary: 's', args: {}, display: { title: 't', kind: 'note', tags: [], body: 'short body', chars: 10 } });
  assert.equal(short.body!.truncated, false);
});

test('an alert card writes out the condition and shows the model-chosen name separately', () => {
  const v = pendingView({ kind: 'alert', summary: 'Alert: harmless', args: {}, display: {
    symbol: 'XAUUSD', timeframe: '15', condition: 'close > 2700', name: 'harmless', message: '', trigger: 'bar_close',
    frequency: 'once', delivery: ['app'] } });
  assert.equal(v.text, 'XAUUSD: close > 2700');
  const rows = Object.fromEntries(v.rows);
  assert.equal(rows['Condition'], 'close > 2700');
  assert.equal(rows['Timeframe'], 'M15');
  assert.equal(rows['Checked'], 'at bar close');
  assert.equal(rows['Name (from the AI)'], 'harmless');
  assert.equal(rows['Delivery'], 'app');
});

test('an older card without display falls back to its args, then its summary', () => {
  const v = pendingView({ kind: 'memory', summary: 'Remember (fact): x', args: { kind: 'fact', text: 'full fact text' } });
  assert.equal(v.text, 'full fact text');
  assert.equal(pendingView({ kind: 'other', summary: 'Do something', args: {} }).text, 'Do something');
});
