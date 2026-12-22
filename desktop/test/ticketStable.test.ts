import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLevels, sendGate, ticketInputKey, volumeCap, type TicketInputs } from '../src/panels/ticketStable.ts';
import type { PreviewSpecs } from '../src/panels/ticketPreview.ts';

// XAUUSD-ish specs (3 digits, pip 0.1)
const specs: PreviewSpecs = { digits: 3, tick_size: 0.001, tick_value: 0.1, contract_size: 100, min_lot: 0.01, lot_step: 0.01, max_lot: 50, pip_size: 0.1 };
const base: TicketInputs = {
  accountId: 'exness-demo-1', symbol: 'XAUUSD', side: 'buy', type: 'market', price: '',
  sizeBy: 'risk', lots: '0.01', riskPct: '1', sl: '3570', slUnit: 'price', tp: '3592.43', tpUnit: 'price',
};

test('input key ignores the quote: ticks cannot invalidate inputs/preview/Send', () => {
  // the key is built from typed inputs only — there is no quote field to change
  assert.equal(ticketInputKey(base), ticketInputKey({ ...base }));
  assert.notEqual(ticketInputKey({ ...base, sl: '3569' }), ticketInputKey(base));
  assert.notEqual(ticketInputKey({ ...base, riskPct: '2' }), ticketInputKey(base));
});

test('price-unit SL/TP are anchored: same price at any entry tick', () => {
  for (const entry of [3575.012, 3580.5, 3560.1, 3400]) {
    const r = resolveLevels({ side: 'buy', entry, sl: '3570', slUnit: 'price', tp: '3592.43', tpUnit: 'price', lots: 0.01, equity: 1000, specs, digits: 3 });
    assert.equal(r.sl, 3570);
    assert.equal(r.tp, 3592.43);
    assert.equal(r.err, null);
  }
});

test('pips SL/TP resolve locally as distances from the entry given', () => {
  const r = resolveLevels({ side: 'buy', entry: 3575.0, sl: '50', slUnit: 'pips', tp: '100', tpUnit: 'pips', lots: 0.01, equity: 1000, specs, digits: 3 });
  assert.equal(r.sl, 3570); // 50 pips * 0.1 below
  assert.equal(r.tp, 3585);
  const s = resolveLevels({ side: 'sell', entry: 3574.8, sl: '50', slUnit: 'pips', tp: '', tpUnit: 'price', lots: 0.01, equity: 1000, specs, digits: 3 });
  assert.equal(s.sl, 3579.8);
});

test('R take-profit anchors off the typed SL price', () => {
  const r = resolveLevels({ side: 'buy', entry: 3575, sl: '3570', slUnit: 'price', tp: '2', tpUnit: 'r', lots: 0.01, equity: 1000, specs, digits: 3 });
  assert.equal(r.tp, 3585);
  const noSl = resolveLevels({ side: 'buy', entry: 3575, sl: '', slUnit: 'price', tp: '2', tpUnit: 'r', lots: 0.01, equity: 1000, specs, digits: 3 });
  assert.equal(noSl.tp, null);
  assert.match(noSl.err || '', /needs a stop loss/);
});

test('send gate: pending server preview does not block a sane local preview', () => {
  assert.deepEqual(sendGate({ busy: false, localOk: true, localProblem: null, serverForInputs: null }), { canSend: true, reason: null });
});

test('send gate: server refusal for these inputs blocks stably with its reason', () => {
  const g = sendGate({ busy: false, localOk: true, localProblem: null, serverForInputs: { allowed: false, reasons: ['daily loss limit'] } });
  assert.equal(g.canSend, false);
  assert.equal(g.reason, 'daily loss limit');
});

test('send gate: no SL blocks; busy blocks; server-allowed overrides local problem', () => {
  assert.equal(sendGate({ busy: false, localOk: false, localProblem: 'enter a stop loss', serverForInputs: null }).canSend, false);
  assert.equal(sendGate({ busy: true, localOk: true, localProblem: null, serverForInputs: null }).canSend, false);
  assert.equal(sendGate({ busy: false, localOk: false, localProblem: 'specs', serverForInputs: { allowed: true, reasons: [] } }).canSend, true);
});

test('volume cap never exceeds what Boss saw', () => {
  assert.equal(volumeCap(0.14, 0.1), 0.1);
  assert.equal(volumeCap(0.14, null), 0.14);
  assert.equal(volumeCap(null, 0.1), 0.1);
  assert.equal(volumeCap(null, null), undefined);
  assert.equal(volumeCap(0, 0), undefined);
});

test('compactReason: MCP lock text becomes one warning line; dedupe kills repeats', async () => {
  const { compactReason, dedupeReasons } = await import('../src/panels/ticketStable.ts');
  const long = "MT5's internal MCP/AI server looks ON (127.0.0.1:22346); it can trade around this app's risk engine. Warning only — orders are allowed. In every MT5 terminal: Tools > Options > MCP tab: untick Enable internal server";
  assert.equal(compactReason(long), '⚠ MT5 MCP/AI ON — warning only, orders allowed');
  assert.deepEqual(dedupeReasons([long, long, ' other ', 'other']), [long, 'other']);
  assert.ok(compactReason('x'.repeat(200)).length <= 110);
});
