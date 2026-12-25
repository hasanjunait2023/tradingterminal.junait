import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderFlowModel } from '../src/orderflow/model.ts';
import { classifyBook, heatCellAt, heatHoverLines } from '../src/orderflow/bookmap.ts';

// Depth-history preload: recorded columns primed at open are marked preloaded
// (real book, not live-sampled); live columns never carry the mark; the
// real/proxy kind label is never replaced by the preload label.

const col = (t: number) => [t, 97, 1, [0, 0, 5, 0, 3], [100, 5, 3]];
const state = (extra: object = {}) => ({
  key: 'k', status: 'live', heat_every_ms: 500,
  heatmap: [col(1000), col(1500), col(2000), col(2500)],
  book: { bids: [], asks: [] },
  footprint: { step: 1, bar_ms: 1000, cvd: 0, bars: [], cvd_points: [], profile: [] },
  ...extra,
});

test('preload: snapshot columns at/before the horizon are marked, newer are live', () => {
  const m = new OrderFlowModel();
  const gen = m.generation, rev = m.heatRev;
  m.load(state({ heat_preload: { kind: 'recorded', session: 'S1', cols: 2, from_ms: 1000, to_ms: 1500 } }));
  assert.deepEqual(m.heat.map((c) => !!c.pre), [true, true, false, false]);
  assert.equal(m.preload?.session, 'S1');
  assert.ok(m.generation > gen && m.heatRev > rev); // raster/scale caches invalidate on load
  // a live push is never marked preloaded
  m.apply({ key: 'k', col: col(3000) });
  assert.equal(m.heat[m.heat.length - 1].pre, undefined);
});

test('preload: no heat_preload in state = live-only, nothing marked', () => {
  const m = new OrderFlowModel();
  m.load(state());
  assert.equal(m.preload, null);
  assert.ok(m.heat.every((c) => !c.pre));
  // malformed preload info is ignored, never guessed
  m.load(state({ heat_preload: { kind: 'recorded', to_ms: 'x' } }));
  assert.equal(m.preload, null);
});

test('preload: hover distinguishes preloaded from live and keeps the kind label', () => {
  const m = new OrderFlowModel();
  m.load(state({ heat_preload: { kind: 'recorded', session: 'S1', cols: 2, from_ms: 1000, to_ms: 1500 } }));
  const real = classifyBook('binance-futures', 'BTCUSDT');
  const preCell = heatCellAt(m.heat, 1100, 99, 500);
  assert.equal(preCell?.pre, true);
  const preLines = heatHoverLines(preCell, real, 2, 0);
  assert.match(preLines[1], /REAL BOOK/);
  assert.match(preLines[1], /preloaded recorded book/);
  const liveCell = heatCellAt(m.heat, 2100, 99, 500);
  assert.equal(liveCell?.pre, undefined);
  assert.doesNotMatch(heatHoverLines(liveCell, real, 2, 0)[1], /preloaded/);
  // a proxy book keeps its PROXY label even on a preloaded column
  const proxy = classifyBook('rithmic', 'GC', { chart: 'XAUUSD', proxy: true });
  assert.match(heatHoverLines(preCell, proxy, 2, 0)[1], /PROXY BOOK.*preloaded recorded book/);
});

test('preload: snapshot cap still bounds held columns', () => {
  const m = new OrderFlowModel();
  const many = Array.from({ length: 4000 }, (_, i) => col(1000 + i * 500));
  m.load(state({ heatmap: many, heat_preload: { kind: 'recorded', session: 'S1', cols: 4000, from_ms: 1000, to_ms: 1000 + 3999 * 500 } }));
  assert.equal(m.heat.length, OrderFlowModel.MAX_HEAT);
});

test('preload: Rithmic proxy prime is labelled proxy end to end, never spot', () => {
  const m = new OrderFlowModel();
  m.load(state({ heat_preload: { kind: 'recorded-proxy', proxy: true, source: 'rithmic', symbol: 'GC',
    label: 'GC futures via Rithmic — recorded proxy book, not an FX/gold spot book',
    session: 'R1', cols: 2, from_ms: 1000, to_ms: 1500 } }));
  assert.equal(m.preload?.proxy, true);
  assert.equal(m.preload?.symbol, 'GC');
  assert.deepEqual(m.heat.map((c) => !!c.preProxy), [true, true, false, false]);
  const proxy = classifyBook('rithmic', 'GC', { chart: 'XAUUSD', proxy: true });
  const lines = heatHoverLines(heatCellAt(m.heat, 1100, 99, 500), proxy, 2, 0);
  assert.match(lines[1], /PROXY BOOK/);
  assert.match(lines[1], /preloaded recorded PROXY book \(futures proxy, not spot\/FX/);
  // live columns after the horizon carry no preload mark at all
  assert.doesNotMatch(heatHoverLines(heatCellAt(m.heat, 2100, 99, 500), proxy, 2, 0)[1], /preloaded/);
  // a plain recorded (crypto) prime is not proxy
  m.load(state({ heat_preload: { kind: 'recorded', session: 'S1', cols: 2, from_ms: 1000, to_ms: 1500 } }));
  assert.equal(m.preload?.proxy, false);
  assert.ok(m.heat.every((c) => !c.preProxy));
});

test('preload badge: proxy prime keeps futures wording as columns age out', async () => {
  const { preloadBadgeLabel } = await import('../src/orderflow/model.ts');
  const hp = { kind: 'recorded-proxy', session: 'R1', cols: 2, fromMs: 1000, toMs: 1500, proxy: true, source: 'rithmic', symbol: 'GC', label: 'x' };
  assert.equal(preloadBadgeLabel(2, hp), '+2 preloaded recorded proxy cols (GC futures)');
  assert.equal(preloadBadgeLabel(0, hp), null);
});

test('preload badge: count is held preloaded columns, ageing out as live columns splice in', async () => {
  const { preloadBadgeLabel } = await import('../src/orderflow/model.ts');
  const m = new OrderFlowModel();
  // Snapshot fills the heat window: first 3 columns preloaded, rest live.
  // Engine-reported cols (999) deliberately disagrees with what is held.
  const many = Array.from({ length: OrderFlowModel.MAX_HEAT }, (_, i) => col(1000 + i * 500));
  m.load(state({ heatmap: many, heat_preload: { kind: 'recorded', session: 'S1', cols: 999, from_ms: 1000, to_ms: 2000 } }));
  assert.equal(m.preloadColsLeft, 3);
  assert.equal(preloadBadgeLabel(m.preloadColsLeft), '+3 preloaded recorded cols');
  const next = 1000 + OrderFlowModel.MAX_HEAT * 500;
  m.apply({ key: 'k', col: col(next) }); // splices out the oldest preloaded column
  assert.equal(m.preloadColsLeft, 2);
  m.apply({ key: 'k', col: col(next + 500) });
  m.apply({ key: 'k', col: col(next + 1000) });
  assert.equal(m.preloadColsLeft, 0);
  assert.equal(preloadBadgeLabel(m.preloadColsLeft), null); // badge clears, never "+999" forever
  m.apply({ key: 'k', col: col(next + 1500) }); // live columns ageing out never go negative
  assert.equal(m.preloadColsLeft, 0);
});

test('preload badge: duplicate-time live resend of a preloaded column drops the count', () => {
  const m = new OrderFlowModel();
  m.load(state({ heatmap: [col(1000), col(1500)], heat_preload: { kind: 'recorded', session: 'S1', cols: 2, from_ms: 1000, to_ms: 1500 } }));
  assert.equal(m.preloadColsLeft, 2);
  m.ingestCol({ t: 1500, base: 97, step: 1, sizes: [0, 0, 9, 0, 3] }); // duplicate-time resend replaces newest, unmarked
  assert.equal(m.preloadColsLeft, 1);
  // a reload without preload resets the count with the columns
  m.load(state());
  assert.equal(m.preloadColsLeft, 0);
});
