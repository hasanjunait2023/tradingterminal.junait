import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpBanner, parseMcpGuard } from '../src/panels/mcpGuard.ts';

const ON = {
  detected: true,
  reasons: ['127.0.0.1:22346 in use (terminal MCP server)'],
  checked_ms: 1766400000000,
  config_files: 2,
  fix_steps: 'In every MT5 terminal: Tools > Options > MCP tab: untick "Enable internal server"',
  orders_locked: false,
};

test('banner shows while MCP detected, with reason and fix steps', () => {
  const b = mcpBanner(parseMcpGuard(ON));
  assert.ok(b);
  assert.match(b.title, /MCP\/AI server looks ON/);
  assert.match(b.title, /warning only, orders allowed/);
  assert.match(b.detail, /22346/);
  assert.match(b.detail, /Orders here still work/);
  assert.match(b.fix, /Enable internal server/);
});

test('no banner when clean or status unknown', () => {
  assert.equal(mcpBanner(parseMcpGuard({ ...ON, detected: false, reasons: [], orders_locked: false })), null);
  assert.equal(mcpBanner(null), null);
  assert.equal(parseMcpGuard(null), null);
  assert.equal(parseMcpGuard('nope'), null);
  assert.equal(parseMcpGuard({ reasons: [] }), null); // detected missing: never guess
});

test('parse tolerates partial payloads', () => {
  const s = parseMcpGuard({ detected: true });
  assert.deepEqual(s?.reasons, []);
  assert.equal(s?.orders_locked, false);
  const b = mcpBanner(s);
  assert.ok(b && /probe positive/.test(b.detail));
});
