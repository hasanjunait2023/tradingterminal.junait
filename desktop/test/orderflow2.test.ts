import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderFlowModel } from '../src/orderflow/model.ts';
import { FX_DEFAULT, analyticsQuery, anyOverlay, barIndexAt, barIndexFloor, parseFx, spanX, visibleZones, type Zone } from '../src/orderflow/analytics.ts';
import { planSounds } from '../src/orderflow/sounds.ts';
import { MultiVenueModel, cvdSplit, cvdSummary, rowBreakdown, sumColumn } from '../src/orderflow/venues.ts';
import { fmtBytes, fmtDuration, fromSlider, nextSpeed, parseRange, sessionLabel, toSlider } from '../src/orderflow/replayUtil.ts';

test('fx settings parse and fall back', () => {
  assert.deepEqual(parseFx(null), FX_DEFAULT);
  assert.deepEqual(parseFx('not json'), FX_DEFAULT);
  const f = parseFx(JSON.stringify({ ratio: 99, count: 1.4, npoc: 'weird', sounds: 'yes', walls: false, wallMult: 6 }));
  assert.equal(f.ratio, 20); assert.equal(f.count, 2); assert.equal(f.npoc, 'both');
  assert.equal(f.sounds, false, 'sounds stay off unless explicitly true');
  assert.equal(f.walls, false); assert.equal(f.wallMult, 6);
  assert.equal(FX_DEFAULT.sounds, false);
  assert.ok(anyOverlay(FX_DEFAULT));
  assert.ok(!anyOverlay({ ...FX_DEFAULT, stacked: false, npoc: 'none', unfinished: false, walls: false, absorption: false }));
  const q = analyticsQuery('sim:SIMBTC:15000:auto', { ...FX_DEFAULT, wallPersistS: 2.5 });
  assert.ok(q.startsWith('/orderflow/analytics?key=sim%3ASIMBTC%3A15000%3Aauto&'));
  assert.ok(q.includes('wall_persist_ms=2500') && q.includes('ratio=3') && q.includes('npoc=both'));
});

test('bar lookup and spans', () => {
  const bars = [{ t: 0 }, { t: 60 }, { t: 120 }, { t: 180 }];
  assert.equal(barIndexAt(bars, 120), 2); assert.equal(barIndexAt(bars, 100), -1);
  assert.equal(barIndexFloor(bars, 100), 1); assert.equal(barIndexFloor(bars, -5), -1); assert.equal(barIndexFloor(bars, 999), 3);
  const xOf = (i: number) => 100 + i * 50;
  assert.deepEqual(spanX(bars, 60, null, xOf, 50, 600), [150, 600]);   // open zone runs to the right edge
  assert.deepEqual(spanX(bars, 60, 180, xOf, 50, 600), [150, 300]);    // ended zone stops at its ending bar
  assert.equal(spanX(bars, -10, null, xOf, 50, 600), null);
});

test('zones: newest open ones first, capped', () => {
  const z = (t: number, ended: number | null): Zone => ({ t, side: 'buy', lo: 1, hi: 2, rows: 3, ended_t: ended });
  const zones = [...Array.from({ length: 20 }, (_, i) => z(i, null)), ...Array.from({ length: 12 }, (_, i) => z(100 + i, 200))];
  const v = visibleZones(zones);
  assert.equal(v.filter((x) => x.ended_t == null).length, 15);
  assert.equal(v.filter((x) => x.ended_t != null).length, 10);
  assert.equal(v[v.length - 1].ended_t, null, 'open zones draw last, on top');
  assert.ok(v.filter((x) => x.ended_t == null).every((x) => x.t >= 5), 'the oldest open zones are dropped');
});

test('sounds: threshold, loudness and rate limit', () => {
  const st = { windowStart: 0, played: 0 };
  const trades = [[1, 100, 0.5, 1], [2, 100, 5, 1], [3, 100, 50, 0], [4, 100, 1, 0]];
  const n = planSounds(trades, 1, st, 1000);
  assert.equal(n.length, 3); // 0.5 is under the threshold
  assert.equal(n[0].qty, 50); assert.equal(n[0].buy, false); assert.ok(n[0].freq < 330);
  assert.ok(n[0].gain > n[1].gain && n[1].gain > n[2].gain);
  assert.ok(n.find((x) => x.buy)!.freq > 880);
  const many = Array.from({ length: 20 }, (_, i) => [i, 1, 10, i % 2]);
  assert.equal(planSounds(many, 1, st, 1200, 6).length, 3); // 3 already played in this second
  assert.equal(planSounds(many, 1, st, 2300, 6).length, 6); // new second
  assert.deepEqual(planSounds(many, 0, st, 9999), []);
});

test('model: replay clock, reset and batched columns', () => {
  const m = new OrderFlowModel();
  assert.equal(m.nowMs(5000), 5000); // live: wall time
  m.clock = { now: 1_000_000, at: 10_000, speed: 10, paused: false };
  assert.equal(m.nowMs(11_000), 1_010_000);
  m.clock.paused = true;
  assert.equal(m.nowMs(99_000), 1_000_000);
  m.load({ key: 'k', status: 'live', heatmap: [], book: { bids: [], asks: [] }, footprint: { step: 1, bar_ms: 1000, cvd: 0, bars: [], cvd_points: [], profile: [] } });
  assert.ok(m.apply({ key: 'k', cols: [[1, 90, 1, [1, 2]], [2, 90, 1, [3, 4]]] }));
  assert.equal(m.heat.length, 2);
  m.apply({ key: 'k', cvd: 5 });
  assert.equal(m.cvdLine[m.cvdLine.length - 1][0], 1_000_000, 'CVD points take the replay time');
  const v = m.version;
  assert.ok(m.apply({ key: 'k', reset: { key: 'k', status: 'live', heatmap: [[7, 90, 1, [1]]], book: { bids: [99, 1], asks: [101, 1] },
    footprint: { step: 1, bar_ms: 1000, cvd: 2, bars: [{ t: 0, o: 100, h: 100, l: 100, c: 100, volume: 1, delta: 1, trades: 1, max_delta: 1, min_delta: 0, poc: 100, rows: [100, 0, 1] }], cvd_points: [], profile: [] } } }));
  assert.equal(m.heat.length, 1); assert.equal(m.bars.length, 1); assert.equal(m.cvd, 2); assert.ok(m.version > v);
  assert.equal(m.apply({ key: 'other', reset: {} }), false);
});

test('multi-venue: sums, breakdown and spot vs perp CVD', () => {
  const col = { t: 0, base: 100, step: 1, sizes: { a: [1, 2, 3], b: [10, 0, 5], c: [100, 100, 100] } };
  assert.deepEqual(sumColumn(col, new Set(['a', 'b'])), [11, 2, 8]);
  assert.deepEqual(sumColumn(col, new Set()), []);
  assert.deepEqual(rowBreakdown(col, 0, new Set(['a', 'b'])), [{ venue: 'b', size: 10 }, { venue: 'a', size: 1 }]);
  const kinds = { a: 'perp', b: 'spot', c: 'spot' } as const;
  const pts = [{ t: 0, v: { a: 100, b: 50 } }, { t: 1, v: { a: 110, b: 45 } }, { t: 2, v: { a: 120, b: 40, c: 7 } }, { t: 3, v: { a: 125, b: 40, c: 9 } }];
  const s = cvdSplit(pts, new Set(['a', 'b', 'c']), kinds);
  assert.deepEqual(s.map((p) => [p.spot, p.perp]), [[0, 0], [-5, 10], [-10, 20], [-8, 25]]); // c joins at 0
  assert.deepEqual(cvdSplit(pts, new Set(['a']), kinds, 2).map((p) => p.perp), [0, 5]);
  const sum = cvdSummary(s);
  assert.equal(sum.lead, 'perp'); assert.equal(sum.diverging, true);
  assert.equal(cvdSummary([]).lead, 'even');
  const mv = new MultiVenueModel();
  mv.load({ key: 'mv', symbol: 'BTCUSDT', step: 5, rows: 1, venues: [{ id: 'a', kind: 'perp' }], cols: [[0, 95, 5, { a: [1, 2, 3] }]], cvd: [] });
  assert.equal(mv.mid, 95 + 1.5 * 5);
  assert.ok(mv.apply({ key: 'mv', col: [1, 100, 5, { a: [0, 1, 0] }], cvd: [1, { a: 3 }], mid: 102 }));
  assert.equal(mv.cols.length, 2); assert.equal(mv.mid, 102); assert.equal(mv.cvd[0].v.a, 3);
  assert.equal(mv.apply({ key: 'x' }), false);
  assert.deepEqual(mv.kinds(), { a: 'perp' });
});

test('replay helpers', () => {
  assert.equal(fmtBytes(512), '512 B'); assert.equal(fmtBytes(2.5 * 1024 * 1024), '2.5 MB'); assert.equal(fmtBytes(3 * 1024 ** 3), '3.00 GB');
  assert.equal(fmtDuration(65_000), '1m 05s'); assert.equal(fmtDuration(3_720_000), '1h 02m'); assert.equal(fmtDuration(-1), '0s');
  assert.equal(toSlider(150, 100, 200), 500); assert.equal(toSlider(999, 100, 200), 1000); assert.equal(toSlider(5, 5, 5), 0);
  assert.equal(fromSlider(250, 1000, 2000), 1250); assert.equal(fromSlider(-5, 1000, 2000), 1000);
  assert.equal(nextSpeed(1, 1), 2); assert.equal(nextSpeed(60, 1), 60); assert.equal(nextSpeed(0.25, -1), 0.25); assert.equal(nextSpeed(3, -1), 2);
  const now = Date.parse('2026-12-22T12:00');
  assert.deepEqual(parseRange('2026-12-22T10:00', '2026-12-22T11:00', now), { start: Date.parse('2026-12-22T10:00'), end: Date.parse('2026-12-22T11:00') });
  assert.equal(parseRange('2026-12-22T11:00', '2026-12-22T10:00', now), null);
  assert.equal(parseRange('2026-12-01T00:00', '2026-12-22T10:00', now), null); // over 7 days
  assert.equal(parseRange('2026-12-22T11:30', '2026-12-23T10:00', now)!.end, now); // clipped to now
  assert.equal(parseRange('x', 'y', now), null);
  assert.ok(sessionLabel({ id: 'X', symbol: 'BTCUSDT', source: 'binance-futures', start_ms: 0, end_ms: 90_000, kind: 'backfill' }).includes('backfill'));
});
