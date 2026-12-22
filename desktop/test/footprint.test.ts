import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  barDerived, barValueArea, deltaPct, imbalanceMinVol, parseClusterMode, sourceLabel, unfinishedEdges,
} from '../src/orderflow/footprint.ts';
import type { FpBar } from '../src/orderflow/model.ts';

const bar = (rows: number[], extra: Partial<FpBar> = {}): FpBar => ({
  t: 0, o: 100, h: 104, l: 100, c: 102, volume: 0, delta: 0, trades: 10,
  max_delta: 0, min_delta: 0, poc: null, rows, ...extra,
});

test('cluster modes parse with bidask fallback', () => {
  assert.equal(parseClusterMode('delta'), 'delta');
  assert.equal(parseClusterMode('profile'), 'profile');
  assert.equal(parseClusterMode('junk'), 'bidask');
  assert.equal(parseClusterMode(null), 'bidask');
});

test('per-bar value area: 70% of volume around the POC', () => {
  // totals: 100:2, 101:4, 102:40 (POC), 103:30, 104:24 -> total 100, VA must hold >=70
  const b = bar([100, 1, 1, 101, 2, 2, 102, 10, 30, 103, 10, 20, 104, 12, 12]);
  const va = barValueArea(b)!;
  assert.equal(va.poc, 102);
  assert.equal(va.total, 100);
  assert.ok(va.vaVol >= 70, `vaVol ${va.vaVol}`);
  assert.ok(va.val <= va.poc && va.poc <= va.vah);
  // heavier pair is above the POC (30+24) so expansion goes up first: VA = 102..104 = 94
  assert.equal(va.val, 102); assert.equal(va.vah, 104);
  assert.equal(barValueArea(bar([])), null);
  const one = barValueArea(bar([100, 3, 7]))!;
  assert.deepEqual([one.poc, one.vah, one.val], [100, 100, 100]);
});

test('delta % and imbalance minimum volume', () => {
  assert.equal(deltaPct(bar([], { volume: 200, delta: 50 })), 25);
  assert.equal(deltaPct(bar([], { volume: 0, delta: 0 })), 0);
  const b = bar([100, 0, 100, 101, 1, 0]); // heaviest row 100 -> min 5 at 5%
  assert.equal(imbalanceMinVol(b), 5);
  // the 1-lot sell print at 101 vs empty row above is NOT an imbalance any more (noise filter),
  // while the 100-lot ask at 100 vs empty row below still is
  const d = barDerived(b, 1, 3);
  assert.ok(d.buyImb.has(100));
  assert.ok(!d.sellImb.has(101));
});

test('derived cache: same bar object reuses, ratio change recomputes', () => {
  const b = bar([100, 10, 2, 101, 3, 40]);
  const a = barDerived(b, 1, 3);
  assert.equal(barDerived(b, 1, 3), a);
  assert.notEqual(barDerived(b, 1, 5), a);
  assert.equal(a.maxRow, 43);
  assert.equal(a.maxAbsDelta, 37);
});

test('unfinished auction edges: both sides traded at the extreme', () => {
  const b = bar([100, 5, 5, 101, 10, 10, 102, 0, 8], { h: 102.4, l: 100.1 });
  assert.deepEqual(unfinishedEdges(b, 1), ['low']); // high row ask-only = finished
  const both = bar([100, 5, 5, 102, 3, 3], { h: 102.4, l: 100.1 });
  assert.deepEqual(unfinishedEdges(both, 1).sort(), ['high', 'low']);
  assert.deepEqual(unfinishedEdges(bar([], { trades: 0 }), 1), []);
});

test('honest source label: Binance real tick, FX/gold futures proxy, sim/replay named', () => {
  const bin = sourceLabel('binance-futures', 'BTCUSDT');
  assert.equal(bin.kind, 'real');
  assert.match(bin.text, /Real tick · Binance Futures BTCUSDT/);
  const gold = sourceLabel('rithmic', 'GC');
  assert.equal(gold.kind, 'proxy');
  assert.match(gold.text, /Proxy flow/);
  assert.match(gold.title, /not XAUUSD spot/);
  const eur = sourceLabel('rithmic', '6E');
  assert.equal(eur.kind, 'proxy');
  assert.match(eur.title, /not EURUSD spot/);
  assert.equal(sourceLabel('sim', 'BTCUSDT').kind, 'sim');
  assert.equal(sourceLabel('replay', 'x').kind, 'replay');
  assert.equal(sourceLabel('bybit-spot', 'ETHUSDT').kind, 'real');
  assert.equal(sourceLabel('mystery-feed', 'BTCUSDT').kind, 'unknown'); // never label an unknown source real
});
