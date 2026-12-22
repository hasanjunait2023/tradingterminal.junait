// The engine client's response reading: an error page that is not JSON (a 500 "Internal Server Error",
// a proxy's HTML page) must give a readable message, never a JSON parse error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBody } from '../src/lib/api.ts';

test('JSON success and JSON errors keep their detail', () => {
  assert.deepEqual(readBody(200, '{"ok":true}'), { ok: true, data: { ok: true } });
  assert.deepEqual(readBody(200, ''), { ok: true, data: null });
  assert.deepEqual(readBody(400, '{"detail":"unknown symbol NOPE"}'), { ok: false, error: 'unknown symbol NOPE' });
  assert.deepEqual(readBody(422, '{"detail":[{"loc":["body","symbols"],"msg":"Field required"}]}'),
    { ok: false, error: 'symbols: Field required' });
  assert.deepEqual(readBody(500, '{}'), { ok: false, error: 'Engine error (HTTP 500) — retry' });
});

test('a plain-text/HTML error page gives one plain retry line, never the raw page', () => {
  assert.deepEqual(readBody(500, 'Internal Server Error'), { ok: false, error: 'Engine error (HTTP 500) — retry' });
  const r = readBody(502, '<html>https://n8n.example/seating-relay/hi ' + 'x'.repeat(500) + '</html>');
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.error === 'Engine error (HTTP 502) — retry' && !r.error.includes('http'));
});

test('a success body that is not JSON is an error, said plainly', () => {
  const r = readBody(200, 'not json');
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.error.includes('could not read') && !r.error.includes('not json'));
});
