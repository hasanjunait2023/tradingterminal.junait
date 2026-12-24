import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseProfileScope, profileFromBars, profileFromMap, sessionSeparatorBars, sessionWindow,
} from '../src/orderflow/atasLayout.ts';

const H = 3_600_000;
const day = Date.UTC(2026, 11, 24); // 2026-12-24 UTC

describe('atas layout: session windows', () => {
  it('London scope is 07:00-16:00 UTC; before open it is yesterday', () => {
    const w = sessionWindow('london', day + 14 * H)!;
    assert.equal(w.name, 'London');
    assert.equal(w.startMs, day + 7 * H);
    assert.equal(w.endMs, day + 16 * H);
    const early = sessionWindow('london', day + 5 * H)!;
    assert.equal(early.startMs, day - 24 * H + 7 * H);
  });
  it('session scope picks the latest started session; off/day behave', () => {
    assert.equal(sessionWindow('session', day + 8 * H)!.name, 'London');
    assert.equal(sessionWindow('session', day + 13 * H)!.name, 'New York');
    assert.equal(sessionWindow('session', day + 2 * H)!.name, 'Tokyo');
    assert.equal(sessionWindow('off', day), null);
    assert.equal(sessionWindow('day', day + 5 * H)!.startMs, day);
  });
  it('scope parsing defaults to London', () => {
    assert.equal(parseProfileScope(null), 'london');
    assert.equal(parseProfileScope('bogus'), 'london');
    assert.equal(parseProfileScope('day'), 'day');
  });
});

describe('atas layout: volume profile POC/VAH/VAL', () => {
  const bars = [
    { t: day + 8 * H, delta: 10, volume: 100, rows: [100, 10, 10, 101, 30, 30, 102, 5, 5, 103, 2, 3] },
    { t: day + 9 * H, delta: -5, volume: 50, rows: [101, 10, 5, 102, 10, 10] },
    { t: day + 20 * H, delta: 0, volume: 999, rows: [110, 500, 499] }, // outside London
  ];
  it('aggregates only bars inside the window, POC at heaviest row', () => {
    const w = sessionWindow('london', day + 14 * H)!;
    const prof = profileFromBars(bars, w.startMs, w.endMs);
    assert.equal(prof.poc, 101);
    assert.equal(prof.total, 20 + 75 + 30 + 5);
    assert.ok(prof.vah! >= prof.poc! && prof.val! <= prof.poc!);
    assert.equal(prof.rows.find((r) => r.price === 101)!.bid, 40);
    assert.equal(prof.rows.find((r) => r.price === 101)!.ask, 35);
  });
  it('empty profile is honest nulls, map profile works', () => {
    const empty = profileFromBars([], 0, 1);
    assert.equal(empty.poc, null);
    const fromMap = profileFromMap(new Map([[100, [5, 5]], [101, [40, 40]]]));
    assert.equal(fromMap.poc, 101);
  });
});

describe('atas layout: session separators', () => {
  it('marks the first bar at/after each session open', () => {
    const bars = [6, 7, 8, 11, 12, 13].map((h) => ({ t: day + h * H }));
    const seps = sessionSeparatorBars(bars);
    assert.deepEqual(seps, [
      { index: 1, name: 'London' },
      { index: 4, name: 'New York' },
    ]);
  });
});
