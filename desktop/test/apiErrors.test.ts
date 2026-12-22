// The engine client's response reading: an error page that is not JSON (a 500 "Internal Server Error",
// a proxy's HTML page) must give a readable message, never a JSON parse error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBody } from '../src/lib/api.ts';

test('JSON success and JSON errors keep their detail', () => {
  assert.deepEqual(readBody(200, '{"ok":true}'), { ok: true, data: { ok: true } });
  assert.deepEqual(readBody(200, ''), { ok: true, data: null });
  assert.deepEqual(readBody(400, '{"detail":"unknown symbol NOPE"}'), { ok: false, error: 'unknown symbol NOPE' });
  assert.deepEqual(readBody(422, '{"detail":[{"loc":["q"],"msg":"bad"}]}'), { ok: false, error: '[{"loc":["q"],"msg":"bad"}]' });
  assert.deepEqual(readBody(500, '{}'), { ok: false, error: 'HTTP 500' });
});

test('a plain-text error page gives the status and the text, not a parse error', () => {
  assert.deepEqual(readBody(500, 'Internal Server Error'), { ok: false, error: 'HTTP 500: Internal Server Error' });
  const r = readBody(502, '<html>' + 'x'.repeat(500) + '</html>');
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.error.startsWith('HTTP 502: <html>') && r.error.length <= 220);
});

test('a success body that is not JSON is an error, said plainly', () => {
  const r = readBody(200, 'not json');
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.error.includes('not JSON'));
});
