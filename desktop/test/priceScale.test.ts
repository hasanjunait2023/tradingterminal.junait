import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SharedPriceScale, clampRowH, makePriceScale, rowOfPrice, snapCenter, syncScaleView, type ScaleView,
} from '../src/orderflow/priceScale.ts';
import { OrderFlowModel } from '../src/orderflow/model.ts';

const view = (rowH: number, center: number, follow = true): ScaleView =>
  ({ rowH, center, follow, scaleVer: 0, scaleKey: '', scaleSymbol: '' });

test('rowOfPrice matches the model row maths, snapCenter lands mid-row', () => {
  const m = new OrderFlowModel(); m.step = 0.25;
  for (const p of [100, 100.24, 100.25, 99.9, 0, -3.7]) assert.equal(rowOfPrice(p, 0.25), m.rowOf(p));
  assert.equal(snapCenter(100.1, 0.25), 100.125);
  assert.equal(snapCenter(67000.4, 10), 67005);
});

test('one scale: heatmap/footprint/DOM rows share rowY, axis and hover invert it', () => {
  const s = makePriceScale(600, 14, 10, snapCenter(67003, 10));
  // consecutive rows are exactly rowH apart and rowPrice walks down by step
  for (let i = 0; i + 1 < s.nRows; i++) {
    assert.equal(s.rowPrice(i) - s.rowPrice(i + 1), 10);
    assert.ok(Math.abs((s.rowY(s.rowPrice(i + 1)) - s.rowY(s.rowPrice(i))) - 14) < 1e-9);
  }
  // the centre row straddles the middle of the pane
  assert.ok(s.rowY(67000) < 300 && s.rowY(67000) + 14 > 300);
  // hover priceAtY inverts rowY for every visible row
  for (let i = 0; i < s.nRows; i++) {
    const p = s.rowPrice(i);
    assert.equal(s.priceAtY(s.rowY(p) + 7), p);
  }
  assert.equal(s.visibleTop, s.topRow + 10);
  assert.equal(s.visibleBottom, s.rowPrice(s.nRows - 1));
  assert.ok(s.visibleBottom < 67003 && s.visibleTop > 67003);
});

test('clampRowH bounds both panels to the same zoom range', () => {
  assert.equal(clampRowH(1), 3);
  assert.equal(clampRowH(100), 48);
  assert.equal(clampRowH(14), 14);
  assert.equal(clampRowH(NaN), 14);
});

test('shared store: no-change publish bumps nothing, listeners fire once per change', () => {
  const store = new SharedPriceScale();
  let heard = 0;
  const off = store.subscribe(() => { heard++; });
  const v1 = store.publish({ symbol: 'BTCUSDT', step: 10, rowH: 14, center: 67005, follow: true, origin: 'a' });
  assert.equal(store.publish({ symbol: 'BTCUSDT', step: 10, rowH: 14, center: 67005, follow: true, origin: 'b' }), v1);
  assert.equal(heard, 1);
  store.publish({ symbol: 'BTCUSDT', step: 10, rowH: 16, center: 67005, follow: true, origin: 'a' });
  assert.equal(heard, 2);
  off();
  store.publish({ symbol: 'BTCUSDT', step: 10, rowH: 18, center: 67005, follow: true, origin: 'a' });
  assert.equal(heard, 2);
  // invalid publishes are ignored
  assert.equal(store.publish({ symbol: '', step: 10, rowH: 14, center: 1, follow: true, origin: 'a' }), 3);
  assert.equal(store.publish({ symbol: 'BTCUSDT', step: 0, rowH: 14, center: 1, follow: true, origin: 'a' }), 3);
});

test('two views of one symbol+step converge on identical rows; no echo loop', () => {
  const store = new SharedPriceScale();
  const of = view(14, snapCenter(67003, 10)); // Order flow panel
  const mv = view(8, NaN); // Multi-venue panel, own default zoom
  assert.equal(syncScaleView(of, store, 'BTCUSDT', 10, 'orderflow'), false); // publishes
  assert.equal(syncScaleView(mv, store, 'BTCUSDT', 10, 'multivenue'), true); // adopts
  assert.equal(mv.rowH, 14);
  assert.equal(mv.center, of.center);
  // same height -> a price row sits at the exact same y in both views
  const a = makePriceScale(600, of.rowH, 10, of.center);
  const b = makePriceScale(600, mv.rowH, 10, mv.center);
  for (const p of [66900, 67000, 67150]) assert.equal(a.rowY(p), b.rowY(p));
  assert.equal(a.visibleTop, b.visibleTop);
  assert.equal(a.visibleBottom, b.visibleBottom);
  // settling again changes nothing and bumps no version
  const ver = store.current()!.version;
  assert.equal(syncScaleView(mv, store, 'BTCUSDT', 10, 'multivenue'), false);
  assert.equal(syncScaleView(of, store, 'BTCUSDT', 10, 'orderflow'), false);
  assert.equal(store.current()!.version, ver);
  // pan in one view (follow off) is adopted by the other
  of.center = 66505; of.follow = false;
  syncScaleView(of, store, 'BTCUSDT', 10, 'orderflow');
  assert.equal(syncScaleView(mv, store, 'BTCUSDT', 10, 'multivenue'), true);
  assert.equal(mv.center, 66505);
  assert.equal(mv.follow, false);
  // double-click reset in the other view propagates back
  mv.center = NaN; mv.follow = true;
  syncScaleView(mv, store, 'BTCUSDT', 10, 'multivenue');
  assert.equal(syncScaleView(of, store, 'BTCUSDT', 10, 'orderflow'), true);
  assert.ok(Number.isNaN(of.center));
  assert.equal(of.follow, true);
});

test('different symbol or step never adopts (proxy flow stays its own scale)', () => {
  const store = new SharedPriceScale();
  const of = view(14, snapCenter(2650.4, 0.5)); // GC futures proxy for XAUUSD
  syncScaleView(of, store, 'GC', 0.5, 'orderflow');
  const mv = view(8, snapCenter(67003, 10));
  assert.equal(syncScaleView(mv, store, 'BTCUSDT', 10, 'multivenue'), false);
  assert.equal(mv.rowH, 8); // untouched; it publishes its own scale instead
  assert.equal(store.current()!.symbol, 'BTCUSDT');
  const otherStep = view(12, snapCenter(67003, 25));
  assert.equal(syncScaleView(otherStep, store, 'BTCUSDT', 25, 'orderflow'), false);
  assert.equal(otherStep.rowH, 12);
});

test('symbol switch never publishes the old centre under the new symbol', () => {
  const store = new SharedPriceScale();
  const v = view(14, 67005);
  syncScaleView(v, store, 'BTCUSDT', 10, 'orderflow');
  v.center = 67005; // stale centre, panel has not reset yet
  syncScaleView(v, store, 'ETHUSDT', 1, 'orderflow');
  assert.equal(store.current()!.symbol, 'BTCUSDT'); // nothing published
  v.center = NaN; // panel reset lands
  syncScaleView(v, store, 'ETHUSDT', 1, 'orderflow');
  assert.equal(store.current()!.symbol, 'ETHUSDT');
  assert.ok(Number.isNaN(store.current()!.center));
});
