// Inline SL/TP edit in the positions table: a typed level is parsed (comma or dot decimals), refused when it is not a
// usable price, and never turned into a null that would remove the stop or the target.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLevel, slTpPatch } from '../src/panels/slTpEdit.ts';

const pos = { sl: 1.0812, tp: 1.0905, open_price: 1.085 };
const gold = { sl: 2640, tp: 2680, open_price: 2650.2 };

test('parseLevel accepts comma or dot decimals and refuses everything else', () => {
  assert.deepEqual(parseLevel('1,085', 1.085), { ok: true, value: 1.085 });
  assert.deepEqual(parseLevel(' 1.0905 ', 1.085), { ok: true, value: 1.0905 });
  assert.deepEqual(parseLevel('2655.5', 2650.2), { ok: true, value: 2655.5 });
  for (const bad of ['abc', '-1', '0', '0.0', 'NaN', 'Infinity', '1e3', '1.2.3', '2,655.50', '1 085']) {
    const r = parseLevel(bad, 1.085);
    assert.equal(r.ok, false, bad);
  }
});

test('a level far from the entry is refused (thousands separator typed as a decimal comma)', () => {
  const r = parseLevel('2,655', 2650.2); // reads as 2.655 on gold
  assert.equal(r.ok, false);
  assert.match((r as any).error, /far from the entry/);
  assert.equal(parseLevel('26550', 2650.2).ok, false);
});

test('unchanged fields are left out, a cleared field is an explicit removal, a typed one is a number', () => {
  assert.deepEqual(slTpPatch(String(pos.sl), String(pos.tp), pos), { ok: true, body: {} });
  assert.deepEqual(slTpPatch('1,0820', String(pos.tp), pos), { ok: true, body: { sl: 1.082 } });
  assert.deepEqual(slTpPatch(String(pos.sl), '1,095', pos), { ok: true, body: { tp: 1.095 } });
  assert.deepEqual(slTpPatch(String(pos.sl), '  ', pos), { ok: true, body: { tp: null } });
  assert.deepEqual(slTpPatch('', '', { sl: null, tp: null, open_price: 1.085 }), { ok: true, body: {} });
  assert.deepEqual(slTpPatch('2645', '2690', gold), { ok: true, body: { sl: 2645, tp: 2690 } });
});

test('an invalid typed field refuses the whole save and never sends null for it', () => {
  for (const [sl, tp] of [['1,0820', 'abc'], ['x', '1.0905'], ['1.0820', '0'], ['1.0820', '-1.09']]) {
    const r = slTpPatch(sl, tp, pos);
    assert.equal(r.ok, false, `${sl} ${tp}`);
    assert.ok(/stop loss|take profit/i.test((r as any).error));
  }
  const r = slTpPatch('2640', '2,690', gold);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /Take profit/);
});
