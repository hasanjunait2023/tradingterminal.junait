// Bounded-memory caps for order-flow state (perf-budget review leftover): the session profile
// map and the book sides used to grow without limit in a long session. Caps must bind only
// beyond engine-normal sizes and leave visible behaviour untouched within them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderFlowModel, type FpBar } from '../src/orderflow/model.ts';
import { SmartTape } from '../src/orderflow/smartTape.ts';
import { MultiVenueModel } from '../src/orderflow/venues.ts';

const CAP = OrderFlowModel.MAX_PROFILE_ROWS;
const loadWith = (profile: number[], book = { bids: [] as number[], asks: [] as number[] }) => {
  const m = new OrderFlowModel();
  m.load({
    key: 'k', status: 'live', heat_every_ms: 500, big_trade: 1,
    footprint: { step: 1, bar_ms: 60_000, cvd: 0, bars: [], cvd_points: [], profile },
    heatmap: [], book,
  });
  return m;
};

test('profile: within cap, snapshot loads exactly as before', () => {
  const m = loadWith([100, 1, 2, 101, 3, 4]);
  assert.equal(m.profile.size, 2);
  assert.deepEqual(m.profile.get(100), [1, 2]);
  assert.deepEqual(m.profile.get(101), [3, 4]);
});

test('profile: over-cap snapshot keeps the highest-volume rows (POC survives)', () => {
  const flat: number[] = [];
  for (let i = 0; i < CAP + 500; i++) flat.push(i, i, 0); // volume grows with price
  const m = loadWith(flat);
  assert.equal(m.profile.size, CAP);
  assert.equal(m.profile.has(0), false); // lowest-volume rows evicted
  assert.deepEqual(m.profile.get(CAP + 499), [CAP + 499, 0]); // highest-volume row kept
});

test('profile: live trades cannot grow the map past the cap; hot rows keep accumulating', () => {
  const m = loadWith([50, 1000, 1000]); // one hot row
  const trades: number[][] = [];
  for (let i = 0; i < CAP + 2000; i++) trades.push([1000 + i, 1000 + i, 1, 1]); // fresh rows, qty 1
  m.apply({ key: 'k', trades });
  assert.ok(m.profile.size <= CAP, `size ${m.profile.size} <= ${CAP}`);
  assert.deepEqual(m.profile.get(50), [1000, 1000]); // high-volume row never evicted
  // correctness within cap: a kept row still accumulates both sides exactly
  m.apply({ key: 'k', trades: [[9_999_999, 50.2, 3, 1], [9_999_999, 50.8, 2, 0]] });
  assert.deepEqual(m.profile.get(50), [1002, 1003]);
});

test('book: within cap, order and contents are exactly the engine push', () => {
  const m = loadWith([], { bids: [99, 5, 98, 1, 97, 2], asks: [101, 4, 103, 1] });
  assert.deepEqual(m.bids, { prices: [99, 98, 97], sizes: [5, 1, 2] });
  assert.deepEqual(m.asks, { prices: [101, 103], sizes: [4, 1] });
  assert.equal(m.groupedBook().bids.get(99), 5);
});

test('book: over-cap sides keep the nearest-to-touch levels, even if unsorted', () => {
  const n = OrderFlowModel.MAX_BOOK_LEVELS + 250;
  const bids: number[] = [], asks: number[] = [];
  for (let i = 0; i < n; i++) { bids.push(i, 1); asks.push(10_000 - i, 2); } // worst-first order
  const m = loadWith([], { bids, asks });
  assert.equal(m.bids.prices.length, OrderFlowModel.MAX_BOOK_LEVELS);
  assert.equal(m.asks.prices.length, OrderFlowModel.MAX_BOOK_LEVELS);
  assert.equal(Math.max(...m.bids.prices), n - 1); // best bid kept
  assert.equal(Math.min(...m.bids.prices), n - OrderFlowModel.MAX_BOOK_LEVELS); // far bids dropped
  assert.equal(Math.min(...m.asks.prices), 10_000 - (n - 1)); // best ask kept
  assert.equal(Math.max(...m.asks.prices), 10_000 - (n - OrderFlowModel.MAX_BOOK_LEVELS));
  // grouped book is therefore bounded too
  assert.ok(m.groupedBook().bids.size <= OrderFlowModel.MAX_BOOK_LEVELS);
});

test('heat sizes and bar rows are capped; normal columns/bars pass through untouched', () => {
  const m = loadWith([]);
  const sizes = new Array(OrderFlowModel.MAX_HEAT_SIZES + 100).fill(1);
  m.apply({ key: 'k', col: [1000, 90, 1, sizes] });
  assert.equal(m.heat[0].sizes.length, OrderFlowModel.MAX_HEAT_SIZES);
  const normal = [1, 2, 3];
  m.apply({ key: 'k', col: [1500, 90, 1, normal] });
  assert.equal(m.heat[1].sizes, normal); // same reference: no copy in the normal path

  const rows: number[] = [];
  for (let i = 0; i < OrderFlowModel.MAX_BAR_ROWS + 100; i++) rows.push(i, i, 0);
  const bar: FpBar = { t: 60_000, o: 0, h: 1, l: 0, c: 1, volume: 0, delta: 0, trades: 1, max_delta: 0, min_delta: 0, poc: null, rows };
  m.apply({ key: 'k', bar });
  assert.equal(m.bars[0].rows.length, OrderFlowModel.MAX_BAR_ROWS * 3);
  assert.equal(m.bars[0].rows[m.bars[0].rows.length - 3], OrderFlowModel.MAX_BAR_ROWS + 99); // top-volume row kept
  const small: FpBar = { ...bar, t: 120_000, rows: [100, 1, 2] };
  m.apply({ key: 'k', bar: small });
  assert.equal(m.bars[1], small); // untouched within cap
});

test('smart tape: absorption row maps stay capped on a price sprint through fresh rows', () => {
  const tape = new SmartTape();
  tape.reset(1, 1); // bigTrade 1: qty 10 at a held row fires absorption
  const trades: number[][] = [];
  for (let i = 0; i < 2000; i++) trades.push([1000 + i, 100 + i, 10, 1]);
  tape.ingest(trades);
  const rowFlow = (tape as any).rowFlow as Map<number, unknown>;
  const absFiredAt = (tape as any).absFiredAt as Map<number, number>;
  assert.ok(rowFlow.size <= 512, `rowFlow ${rowFlow.size} <= 512`);
  assert.ok(absFiredAt.size <= 512, `absFiredAt ${absFiredAt.size} <= 512`);
  assert.ok(tape.entries.length <= 600);
});

test('multi-venue: snapshot load obeys the same caps as apply, newest kept', () => {
  const m = new MultiVenueModel();
  const big = new Array(2000).fill(1);
  m.load({
    key: 'v', symbol: 'BTCUSDT', step: 1, rows: 150, every_ms: 500, venues: [],
    cols: Array.from({ length: MultiVenueModel.MAX_COLS + 10 }, (_, i) => [i, 90, 1, { a: big }]),
    cvd: Array.from({ length: MultiVenueModel.MAX_CVD + 10 }, (_, i) => [i, { a: i }]),
  });
  assert.equal(m.cols.length, MultiVenueModel.MAX_COLS);
  assert.equal(m.cols[0].t, 10);
  assert.equal(m.cols[0].sizes.a.length, 1024);
  assert.equal(m.cvd.length, MultiVenueModel.MAX_CVD);
  assert.equal(m.cvd[0].t, 10);
});
