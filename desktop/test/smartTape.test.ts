import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SmartTape, parseTapeSettings, tapeLabel, TAPE_DEFAULT } from '../src/orderflow/smartTape.ts';
import { OrderFlowModel } from '../src/orderflow/model.ts';

const tape = (big = 10, step = 1) => {
  const t = new SmartTape();
  t.reset(big, step);
  return t;
};

test('clustering merges same-side same-row prints inside the window only', () => {
  const t = tape();
  t.ingest([[1000, 100.2, 4, 1], [1100, 100.6, 6, 1], [1200, 100.4, 5, 0], [2000, 100.4, 5, 0], [2100, 101.2, 5, 0]]);
  assert.equal(t.entries.length, 4);
  const [a, b, c] = t.entries;
  assert.equal(a.qty, 10); assert.equal(a.n, 2); assert.ok(a.big && !a.huge);
  assert.ok(Math.abs(a.price - (100.2 * 4 + 100.6 * 6) / 10) < 1e-9);
  assert.equal(b.qty, 5); // sell does not merge into the buy cluster
  assert.equal(c.qty, 5); // 800ms later: outside the 250ms cluster window
  const noCluster = tape();
  noCluster.settings = { ...TAPE_DEFAULT, clusterMs: 0 };
  noCluster.ingest([[1000, 100.2, 4, 1], [1001, 100.2, 4, 1]]);
  assert.equal(noCluster.entries.length, 2);
});

test('big/huge classification and the min-multiple filter', () => {
  const t = tape(10);
  t.ingest([[1000, 100, 9, 1], [2000, 101, 10, 1], [3000, 102, 35, 0], [4000, 103, 100, 1]]);
  assert.deepEqual(t.entries.map((e) => [e.big, e.huge]), [[false, false], [true, false], [true, true], [true, true]]);
  assert.deepEqual(t.visible().map((e) => e.qty), [100, 35, 10]); // newest first, >=1x big
  t.settings = { ...t.settings, minMult: 3 };
  assert.deepEqual(t.visible().map((e) => e.qty), [100, 35]);
  t.settings = { ...t.settings, minMult: 0, side: 'sell' };
  assert.deepEqual(t.visible().map((e) => e.qty), [35]);
  t.settings = { ...t.settings, side: 'all', minQty: 50 };
  assert.deepEqual(t.visible().map((e) => e.qty), [100]);
});

test('without a big-trade size nothing is silently hidden', () => {
  const t = tape(0);
  t.ingest([[1000, 100, 0.001, 1], [2000, 101, 5, 0]]);
  assert.equal(t.visible().length, 2);
  assert.ok(t.entries.every((e) => e.mult === 0 && !e.big));
});

test('absorption: heavy aggressive volume at a held row fires once per cooldown', () => {
  const t = tape(10, 1); // absMult 4 -> 40 qty of buys at row 100 inside 3s, price held
  t.ingest([[1000, 100.5, 15, 1], [1500, 100.8, 15, 1], [2000, 100.6, 15, 1]]);
  const flagged = t.entries.filter((e) => e.absorption);
  assert.equal(flagged.length, 1);
  // more buying at the same row inside the cooldown does not re-fire
  t.ingest([[6000, 100.7, 50, 1]]);
  assert.equal(t.entries.filter((e) => e.absorption).length, 1);
  // after the cooldown it can fire again
  t.ingest([[20000, 100.7, 50, 1]]);
  assert.equal(t.entries.filter((e) => e.absorption).length, 2);
  // absorption prints pass even a strict size filter, and absorptionOnly isolates them
  t.settings = { ...t.settings, minMult: 100 };
  assert.ok(t.visible().every((e) => e.absorption));
  t.settings = { ...t.settings, minMult: 0, absorptionOnly: true };
  assert.equal(t.visible().length, 2);
});

test('absorption does not fire when price progresses through the row', () => {
  const t = tape(10, 1);
  // 45 of buys but price already traded two rows up: momentum, not absorption
  t.ingest([[1000, 100.5, 15, 1], [1200, 101.5, 15, 1], [1400, 102.5, 15, 1]]);
  assert.equal(t.entries.filter((e) => e.absorption).length, 0);
  const s = tape(10, 1); // sell side mirror
  s.ingest([[1000, 100.5, 45, 0]]);
  assert.equal(s.entries.filter((e) => e.absorption).length, 1);
});

test('speed windows, ratio and burst', () => {
  const t = tape();
  const quiet: number[][] = [];
  for (let i = 0; i < 30; i++) quiet.push([i * 1000, 100, 1, 1]); // 1/s for 30s
  t.ingest(quiet);
  let sp = t.speed(29_500);
  assert.equal(sp.tps1, 1);
  assert.ok(sp.ratio > 0 && sp.ratio < 1.5 && !sp.burst);
  const burst: number[][] = [];
  for (let i = 0; i < 60; i++) burst.push([30_000 + i * 10, 100, 2, 1]); // 60 prints in 0.6s
  t.ingest(burst);
  sp = t.speed(30_600);
  assert.ok(sp.tps1 >= 60 && sp.burst, `tps1=${sp.tps1} ratio=${sp.ratio}`);
  assert.ok(sp.qps5 > 0);
  sp = t.speed(120_000); // long after: windows empty, no stale burst
  assert.equal(sp.tps1, 0); assert.equal(sp.burst, false);
});

test('buffers stay bounded under a flood', () => {
  const t = tape(1);
  const flood: number[][] = [];
  for (let i = 0; i < 50_000; i++) flood.push([i, 100 + (i % 50), 1, i % 2]);
  t.ingest(flood);
  assert.ok(t.entries.length <= 600);
  assert.ok(t.visible(10).length === 10);
});

test('settings parse clamps junk', () => {
  assert.deepEqual(parseTapeSettings(null), TAPE_DEFAULT);
  assert.deepEqual(parseTapeSettings('{bad'), TAPE_DEFAULT);
  const s = parseTapeSettings(JSON.stringify({ minMult: -5, side: 'up', clusterMs: 99999, absorptionOnly: 'yes' }));
  assert.equal(s.minMult, 0);
  assert.equal(s.side, 'all');
  assert.equal(s.clusterMs, 5000);
  assert.equal(s.absorptionOnly, false);
});

test('provenance label: real crypto proxy named, never broker flow', () => {
  assert.match(tapeLabel('binance-futures', 'BTCUSDT', 'BTCUSD'), /REAL trades · BTCUSDT on binance-futures — proxy for BTCUSD, not your broker price/);
  assert.match(tapeLabel('binance-spot', 'ETHUSDT', null), /REAL trades · ETHUSDT on binance-spot — venue price, not your broker price/);
  assert.match(tapeLabel('rithmic', 'GC', 'XAUUSD'), /REAL trades · GC via rithmic — proxy for XAUUSD/);
  assert.match(tapeLabel('replay', 'BTCUSDT', null), /REPLAY/);
  assert.match(tapeLabel('sim', 'BTCUSDT', null), /SIMULATED/);
  assert.match(tapeLabel('mystery-feed', 'BTCUSDT', null), /UNVERIFIED source/); // unknown is never 'REAL'
});

test('model feeds the tape from trade pushes and resets on load', () => {
  const m = new OrderFlowModel();
  m.load({
    key: 'k', status: 'live', heat_every_ms: 500, big_trade: 2,
    footprint: { step: 1, bar_ms: 60000, cvd: 0, bars: [], cvd_points: [], profile: [] },
    heatmap: [], book: { bids: [], asks: [] },
  });
  m.apply({ key: 'k', trades: [[70000, 100.5, 3, 1], [70100, 100.6, 3, 1], [70200, 99.5, 1, 0]] });
  assert.equal(m.tape.entries.length, 2); // two buys clustered, sell separate
  assert.equal(m.tape.entries[0].qty, 6);
  assert.ok(m.tape.entries[0].huge); // 6 >= 3 x big(2)
  m.apply({ key: 'other', trades: [[70300, 100, 99, 1]] });
  assert.equal(m.tape.entries.length, 2); // foreign stream never reaches the tape
  m.load({ key: 'k2', status: 'live', big_trade: 5, footprint: { step: 0.5, bar_ms: 60000, cvd: 0, bars: [], cvd_points: [], profile: [] }, heatmap: [], book: { bids: [], asks: [] } });
  assert.equal(m.tape.entries.length, 0);
  assert.equal(m.tape.bigTrade, 5);
  assert.equal(m.tape.step, 0.5);
});
