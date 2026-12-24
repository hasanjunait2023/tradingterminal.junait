import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BARS_DEADLINE_MS, attemptBudget, barsCacheKey, isEmptyBars, parseBarsCache,
  planBarsFetch, putBarsCache, refreshAdvanced, staleDecision,
} from '../src/lib/barsGuard.ts';

const bar = (time: number) => ({ time, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 });

describe('blank-chart guard: last-good bars paint instantly', () => {
  it('cached series serves cache (no network wait), refresh behind when stale', () => {
    const cached = { at: 1_000, bars: [bar(1), bar(2)] };
    assert.deepEqual(planBarsFetch(cached, 5_000, false), { kind: 'serve-cache', refreshBehind: false });
    assert.deepEqual(planBarsFetch(cached, 60_000, false), { kind: 'serve-cache', refreshBehind: true });
  });
  it('cold series loads with a hard deadline; range scroll bypasses cache', () => {
    assert.deepEqual(planBarsFetch(undefined, 0, false), { kind: 'load', deadlineMs: BARS_DEADLINE_MS });
    assert.equal(planBarsFetch({ at: 0, bars: [bar(1)] }, 0, true).kind, 'load');
  });
  it('cache key ignores limit/range so a different window still hits', () => {
    assert.equal(barsCacheKey('acc', 'xauusd', '15'), 'acc|XAUUSD|15');
  });
});

describe('blank-chart guard: stall simulation (Boss screenshot regression)', () => {
  it('a stalled pipe can never spin dots past the deadline', () => {
    // simulate: every attempt hangs until its budget expires
    let now = 0;
    const startedAt = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      const budget = attemptBudget(startedAt, now, attempt);
      if (budget <= 0) break;
      now += budget; // attempt hung the full budget
    }
    assert.ok(now <= BARS_DEADLINE_MS, `dots stopped at ${now}ms, deadline ${BARS_DEADLINE_MS}ms`);
    assert.ok(BARS_DEADLINE_MS <= 20_000, 'deadline is seconds, not the old ~150s');
  });
  it('empty bars answer is transient failure, never blank success', () => {
    assert.equal(isEmptyBars([]), true);
    assert.equal(isEmptyBars(null), true);
    assert.equal(isEmptyBars([bar(1)]), false);
  });
  it('stale ticks reseed once, then throttle; closed-market boot never fires', () => {
    assert.equal(staleDecision({ now: 100_000, lastTickAt: null, lastReseedAt: 0 }), 'ok');
    assert.equal(staleDecision({ now: 100_000, lastTickAt: 90_000, lastReseedAt: 0 }), 'ok');
    assert.equal(staleDecision({ now: 200_000, lastTickAt: 100_000, lastReseedAt: 0 }), 'warn-reseed');
    assert.equal(staleDecision({ now: 200_000, lastTickAt: 100_000, lastReseedAt: 180_000 }), 'wait-throttle');
    // quiet/closed market (>10m no tick): never a reseed/warn loop
    assert.equal(staleDecision({ now: 2_000_000, lastTickAt: 100_000, lastReseedAt: 0 }), 'ok');
  });
});

describe('blank-chart guard: persisted cache survives renderer restart', () => {
  it('parse drops junk, put caps bars and series LRU', () => {
    assert.deepEqual(parseBarsCache('not json'), {});
    assert.deepEqual(parseBarsCache(null), {});
    const parsed = parseBarsCache(JSON.stringify({
      'a|X|15': { at: 5, bars: [bar(1), { time: 'x' }] },
      junk: { at: 'no', bars: [] },
    }));
    assert.equal(parsed['a|X|15'].bars.length, 1);
    assert.equal(parsed.junk, undefined);
    let store = {};
    for (let i = 0; i < 30; i++) store = putBarsCache(store, `s${i}`, [bar(i)], i);
    assert.equal(Object.keys(store).length, 24);
    assert.ok(store.s29 && !store.s0);
  });
  it('background refresh reseeds only when the series advanced (no loop)', () => {
    assert.equal(refreshAdvanced([bar(1), bar(2)], [bar(1), bar(2)]), false);
    assert.equal(refreshAdvanced([bar(1), bar(2)], [bar(1), bar(2), bar(3)]), true);
    assert.equal(refreshAdvanced([], [bar(1)]), true);
    assert.equal(refreshAdvanced([bar(1)], []), false);
  });
});

test('live-edge stall: ticks flowing, bar frozen (BTCUSD 1m freeze)', async () => {
  const { liveEdgeStalled } = await import('../src/lib/barsGuard.ts');
  const now = 1_700_000_000_000;
  assert.equal(liveEdgeStalled({ now, barTime: now - 5 * 60_000, lastTickAt: now - 2_000, tfMs: 60_000 }), true);
  assert.equal(liveEdgeStalled({ now, barTime: now - 60_000, lastTickAt: now - 2_000, tfMs: 60_000 }), false);
  assert.equal(liveEdgeStalled({ now, barTime: now - 5 * 60_000, lastTickAt: now - 5 * 60_000, tfMs: 60_000 }), false); // quiet
  assert.equal(liveEdgeStalled({ now, barTime: null, lastTickAt: now, tfMs: 60_000 }), false);
});
