import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowStaleness, heatCacheKey, heatScaleKey, staleThresholdMs } from '../src/orderflow/heatStaleModel.ts';
import { OrderFlowModel } from '../src/orderflow/model.ts';
import { visibleRange } from '../src/orderflow/bookmap.ts';

// Overload-flush audit (Bookmap 8.0.0 build 14 class): after a burst/flush/reconnect
// the heatmap must never silently freeze or stale while looking live, and must
// recover on the next good frame with no latch to clear.

const base = {
  status: 'live', replay: false, nowWallMs: 100_000, lastPushWallMs: 99_900,
  nowAxisMs: 100_000, lastColT: 99_500, heatEveryMs: 500,
};

test('staleness: fresh live data is not stale; threshold is 6 missed columns / 2.5s floor', () => {
  assert.equal(staleThresholdMs(500), 3000);
  assert.equal(staleThresholdMs(100), 2500);
  assert.equal(flowStaleness(base).stale, false);
  // exactly at the limit: jitter, not stale
  assert.equal(flowStaleness({ ...base, nowWallMs: 102_900, nowAxisMs: 102_900 }).stale, false);
});

test('staleness: silent stall (no pushes) labels STALE while status still says live, then recovers', () => {
  const stalled = flowStaleness({ ...base, nowWallMs: 110_000, nowAxisMs: 110_000 });
  assert.equal(stalled.stale, true);
  assert.match(stalled.label, /^STALE — no pushes for 10s · feed may be down · not live$/);
  // next good push + column: ages reset, badge clears itself (no latch)
  const recovered = flowStaleness({ ...base, nowWallMs: 110_100, lastPushWallMs: 110_050, nowAxisMs: 110_100, lastColT: 109_500 });
  assert.equal(recovered.stale, false);
  assert.equal(recovered.label, '');
});

test('staleness: columns stop but pushes continue = QUIET, claiming neither dead feed nor quiet market', () => {
  const s = flowStaleness({ ...base, nowWallMs: 120_000, lastPushWallMs: 119_950, nowAxisMs: 120_000, lastColT: 99_500 });
  assert.equal(s.stale, true); // badge still shows: the heatmap itself is frozen
  assert.equal(s.kind, 'quiet');
  // Observed fact only (pushes arriving); cause is ambiguous — quiet/empty book and
  // a stalled column producer are indistinguishable here, so both are named and
  // neither "feed live/dead" nor "quiet market" is asserted as the diagnosis.
  assert.match(s.label, /^QUIET — pushes arriving, no new book column for 20s · quiet\/empty book or column stall$/);
  assert.doesNotMatch(s.label, /feed (live|dead|down)|STALE/);
});

test('staleness: pushes stop too = dead feed, and dead wins when both silences are old', () => {
  const dead = flowStaleness({ ...base, nowWallMs: 120_000, nowAxisMs: 120_000 }); // push age 20.1s, column age 20s
  assert.equal(dead.kind, 'dead');
  assert.match(dead.label, /^STALE — no pushes for 20s · feed may be down · not live$/);
  assert.doesNotMatch(dead.label, /QUIET|quiet market/); // vice versa: no quiet claim when pushes stopped
  assert.equal(flowStaleness(base).kind, null);
});

test('staleness: already-labelled states never double-label (reconnecting, replay, pre-load)', () => {
  const old = { ...base, nowWallMs: 999_000, nowAxisMs: 999_000 };
  assert.equal(flowStaleness({ ...old, status: 'reconnecting' }).stale, false);
  assert.equal(flowStaleness({ ...old, status: 'resync' }).stale, false);
  assert.equal(flowStaleness({ ...old, status: 'error' }).stale, false);
  assert.equal(flowStaleness({ ...old, replay: true }).stale, false); // paused replay is frozen on purpose
  assert.equal(flowStaleness({ ...old, lastPushWallMs: 0 }).stale, false); // nothing loaded yet
  assert.equal(flowStaleness({ ...base, lastColT: null }).stale, false); // live, first column pending
});

const keyBase = {
  streamKey: 'binance-futures:BTCUSDT:60000:auto', generation: 3, heatRev: 42,
  heatEveryMs: 500, firstT: 1000, lastT: 6000, count: 11, topRow: 100, step: 1,
  nRows: 91, scale: 10, smoothSigma: 0,
};

test('cache key: flush/reset/switch/cadence changes invalidate even with identical geometry', () => {
  const k = heatCacheKey(keyBase);
  assert.equal(heatCacheKey({ ...keyBase }), k); // pure time-scroll frame reuses the raster
  assert.notEqual(heatCacheKey({ ...keyBase, generation: 4 }), k); // snapshot load / reset / reconnect
  assert.notEqual(heatCacheKey({ ...keyBase, heatRev: 43 }), k); // duplicate-time column replaced in place
  assert.notEqual(heatCacheKey({ ...keyBase, streamKey: 'binance-futures:ETHUSDT:60000:auto' }), k);
  assert.notEqual(heatCacheKey({ ...keyBase, heatEveryMs: 250 }), k); // run/stride splitting derives from cadence
  assert.notEqual(heatScaleKey(keyBase.streamKey, 4, 42, 6000), heatScaleKey(keyBase.streamKey, 3, 42, 6000));
});

function loaded(wallMs = 1000): OrderFlowModel {
  const m = new OrderFlowModel();
  m.load({
    key: 'k', status: 'live', heat_every_ms: 500,
    heatmap: [[1000, 90, 1, [1]], [1500, 90, 1, [2]], [2000, 90, 1, [3]]],
    book: { bids: [99, 1], asks: [101, 1] },
    footprint: { step: 1, bar_ms: 60000, cvd: 0, bars: [], cvd_points: [], profile: [] },
  }, wallMs);
  return m;
}

test('model: load/apply stamp push age and bump generation/revision for cache invalidation', () => {
  const m = loaded(1000);
  assert.equal(m.lastPushWallMs, 1000);
  const g = m.generation, r = m.heatRev;
  m.apply({ key: 'k', col: [2500, 90, 1, [4]] }, 1600);
  assert.equal(m.lastPushWallMs, 1600);
  assert.ok(m.heatRev > r);
  assert.equal(m.generation, g); // a push is not a flush
  m.apply({ key: 'other', col: [3000, 90, 1, [9]] }, 9999); // foreign stream: no stamp, no column
  assert.equal(m.lastPushWallMs, 1600);
  assert.equal(m.heat.at(-1)!.t, 2500);
  // reset (replay seek / reconnect snapshot) is a new generation even with same columns
  m.apply({ key: 'k', reset: { key: 'k', status: 'live', heatmap: [[1000, 90, 1, [9]], [1500, 90, 1, [9]], [2000, 90, 1, [9]]], book: { bids: [], asks: [] } } }, 2000);
  assert.equal(m.generation, g + 1);
  assert.equal(m.heat[0].sizes[0], 9);
});

test('model: out-of-order flush column cannot corrupt the sorted heat window', () => {
  const m = loaded();
  // a resent older column after an overload flush: dropped, window stays sorted
  assert.equal(m.ingestCol({ t: 1200, base: 90, step: 1, sizes: [99] }), false);
  assert.deepEqual(m.heat.map((c) => c.t), [1000, 1500, 2000]);
  assert.deepEqual(visibleRange(m.heat, 1400, 2100), [1, 3]); // binary search still exact
  // duplicate-time resend replaces in place (newest sizes) and bumps the revision
  const r = m.heatRev;
  m.apply({ key: 'k', col: [2000, 90, 1, [77]] }, 2100);
  assert.deepEqual(m.heat.map((c) => c.t), [1000, 1500, 2000]);
  assert.equal(m.heat.at(-1)!.sizes[0], 77);
  assert.ok(m.heatRev > r);
  // recovery: the next in-order column lands normally
  m.apply({ key: 'k', col: [2500, 90, 1, [5]] }, 2600);
  assert.deepEqual(m.heat.map((c) => c.t), [1000, 1500, 2000, 2500]);
});

test('model: snapshot with duplicate/out-of-order columns loads strictly sorted', () => {
  const m = new OrderFlowModel();
  m.load({
    key: 'k', status: 'live',
    heatmap: [[1000, 90, 1, [1]], [2000, 90, 1, [2]], [1500, 90, 1, [99]], [2000, 90, 1, [7]]],
    book: { bids: [], asks: [] },
  }, 5000);
  assert.deepEqual(m.heat.map((c) => [c.t, c.sizes[0]]), [[1000, 1], [2000, 7]]);
});
