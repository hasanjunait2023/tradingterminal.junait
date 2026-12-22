// Pure ticket rules: stop-limit / expiry / deviation validation and order presets (UX-11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DEVIATION_POINTS, SL_TP_PRESETS, applySlTpPreset, parsePresets, removePreset,
  serializePresets, upsertPreset, validateTicketExtras, type OrderPreset,
} from '../src/panels/ticketRules.ts';

const base = { side: 'buy' as const, type: 'market' as const, price: '', stopLimitPrice: '', expiry: 'gtc' as const, deviation: '20' };

test('validateTicketExtras: market with sane deviation passes; bad deviation refused', () => {
  assert.equal(validateTicketExtras(base), null);
  assert.equal(validateTicketExtras({ ...base, deviation: '0' }), null);
  assert.equal(validateTicketExtras({ ...base, deviation: String(MAX_DEVIATION_POINTS) }), null);
  assert.match(validateTicketExtras({ ...base, deviation: '-1' })!, /deviation/);
  assert.match(validateTicketExtras({ ...base, deviation: '2.5' })!, /deviation/);
  assert.match(validateTicketExtras({ ...base, deviation: String(MAX_DEVIATION_POINTS + 1) })!, /deviation/);
  assert.match(validateTicketExtras({ ...base, deviation: '' })!, /deviation/);
});

test('validateTicketExtras: stop-limit needs both prices, limit on the fill side of the stop', () => {
  const sl = { ...base, type: 'stop_limit' as const, price: '2660', stopLimitPrice: '2659' };
  assert.equal(validateTicketExtras(sl), null); // buy: limit at or below the stop trigger
  assert.equal(validateTicketExtras({ ...sl, stopLimitPrice: '2660' }), null);
  assert.match(validateTicketExtras({ ...sl, stopLimitPrice: '2661' })!, /limit price/);
  assert.match(validateTicketExtras({ ...sl, stopLimitPrice: '' })!, /limit price/);
  assert.match(validateTicketExtras({ ...sl, price: '' })!, /stop price/);
  const sell = { ...sl, side: 'sell' as const, price: '2640', stopLimitPrice: '2641' };
  assert.equal(validateTicketExtras(sell), null); // sell: limit at or above the stop trigger
  assert.match(validateTicketExtras({ ...sell, stopLimitPrice: '2639' })!, /limit price/);
});

test('validateTicketExtras: day expiry is pending-only; stray limit price refused', () => {
  assert.equal(validateTicketExtras({ ...base, type: 'limit', price: '2640', expiry: 'day' }), null);
  assert.match(validateTicketExtras({ ...base, expiry: 'day' })!, /expiry/);
  assert.match(validateTicketExtras({ ...base, stopLimitPrice: '2640' })!, /stop-limit/);
  assert.match(validateTicketExtras({ ...base, type: 'limit', price: '' })!, /price/);
});

test('SL/TP preset chips fill pips in one click', () => {
  assert.ok(SL_TP_PRESETS.length >= 3);
  const p = SL_TP_PRESETS.find((x) => x.slPips === 30)!;
  assert.deepEqual(applySlTpPreset(p), { sl: '30', slUnit: 'pips', tp: String(p.tpPips), tpUnit: 'pips' });
});

const preset: OrderPreset = {
  name: 'scalp', side: 'sell', type: 'stop_limit', sizeBy: 'lots', lots: '0.05', riskPct: '0.5',
  sl: '30', slUnit: 'pips', tp: '2', tpUnit: 'r', expiry: 'day', deviation: '10',
};

test('order presets round-trip, upsert by name, and drop junk / arming fields', () => {
  const list = upsertPreset([], preset);
  assert.deepEqual(parsePresets(serializePresets(list)), [preset]);
  const replaced = upsertPreset(list, { ...preset, lots: '0.1' });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0]!.lots, '0.1');
  assert.deepEqual(removePreset(replaced, 'scalp'), []);
  assert.deepEqual(parsePresets('not json'), []);
  assert.deepEqual(parsePresets(JSON.stringify([{ name: 'x', type: 'bogus' }, { ...preset, on: true, allowLive: true }])), [preset]);
  assert.deepEqual(parsePresets(JSON.stringify([{ ...preset, deviation: '99999' }])), []); // invalid deviation drops the preset
});
