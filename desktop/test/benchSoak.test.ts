import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore -- plain .mjs bench helpers, same pattern as benchStats.test.ts
import { linearSlope, parseDurationMs, parseSoakArgs, summarizeSoak } from '../../tests-ui/bench_stats.mjs';

test('parseDurationMs: units, bare seconds, fractions; junk is a loud error', () => {
  assert.equal(parseDurationMs('8h'), 8 * 3600000);
  assert.equal(parseDurationMs('30m'), 1800000);
  assert.equal(parseDurationMs('45s'), 45000);
  assert.equal(parseDurationMs('500ms'), 500);
  assert.equal(parseDurationMs('90'), 90000); // bare number = seconds
  assert.equal(parseDurationMs('1.5h'), 5400000);
  assert.equal(parseDurationMs(' 15M '), 900000);
  for (const bad of ['', 'banana', '8 hours', '-5m', '0s', 'h', '1.2.3h', undefined, null])
    assert.throws(() => parseDurationMs(bad), /must be a duration/, String(bad));
});

test('parseSoakArgs: 8h defaults, CLI over env, = form, smoke clamp', () => {
  assert.deepEqual(parseSoakArgs([], {}),
    { help: false, durationMs: 8 * 3600000, sampleEveryMs: 60000, tickMs: 250, bars: 2000, out: null });
  assert.deepEqual(parseSoakArgs(['--help']), { help: true });
  const fromEnv = parseSoakArgs([], { SOAK_DURATION: '2h', SAMPLE_EVERY: '30s', TICK_MS: '100', BARS: '5000', SOAK_OUT: 'x.json' });
  assert.deepEqual(fromEnv,
    { help: false, durationMs: 7200000, sampleEveryMs: 30000, tickMs: 100, bars: 5000, out: 'x.json' });
  const cli = parseSoakArgs(['--duration=30m', '--tick-ms', '500'], { SOAK_DURATION: '2h' });
  assert.equal(cli.durationMs, 1800000); // CLI beats env
  assert.equal(cli.tickMs, 500);
  // short smoke run: default 60s sampling clamps to the 30s duration
  assert.equal(parseSoakArgs(['--duration', '30s'], {}).sampleEveryMs, 30000);
});

test('parseSoakArgs: unknown/positional/out-of-range refused, values not echoed', () => {
  assert.throws(() => parseSoakArgs(['--bogus', '1'], {}), /unknown argument "--bogus"/);
  assert.throws(() => parseSoakArgs(['secret-token-value'], {}), /unknown argument "\(positional\)"/);
  assert.throws(() => parseSoakArgs(['--duration'], {}), /--duration needs a value/);
  assert.throws(() => parseSoakArgs(['--duration', '1s'], {}), /between 5s and 24h/);
  assert.throws(() => parseSoakArgs(['--duration', '25h'], {}), /between 5s and 24h/);
  assert.throws(() => parseSoakArgs(['--sample-every', '500ms'], {}), /at least 1s/);
  assert.throws(() => parseSoakArgs(['--tick-ms', '1'], {}), /--tick-ms must be an integer/);
  assert.throws(() => parseSoakArgs(['--bars', '100000'], {}), /--bars must be an integer in \[100, 20000\]/);
});

test('linearSlope: exact line, flat line, insufficient/degenerate points', () => {
  const up = linearSlope([{ x: 0, y: 100 }, { x: 1, y: 120 }, { x: 2, y: 140 }]);
  assert.equal(up.slope, 20);
  assert.equal(up.intercept, 100);
  assert.equal(up.r2, 1);
  const flat = linearSlope([{ x: 0, y: 50 }, { x: 8, y: 50 }]);
  assert.equal(flat.slope, 0);
  assert.equal(flat.r2, 1);
  assert.deepEqual(linearSlope([]), { n: 0, slope: null, intercept: null, r2: null });
  assert.deepEqual(linearSlope([{ x: 0, y: 1 }]), { n: 1, slope: null, intercept: null, r2: null });
  assert.equal(linearSlope([{ x: 1, y: 1 }, { x: 1, y: 9 }]).slope, null); // zero x-variance
  assert.throws(() => linearSlope([{ x: 0, y: Number.NaN }]), /non-finite/);
});

const sample = (h: number, heapMb: number | null, extra: object = {}) => ({
  elapsedMs: h * 3600000, heapMb, fps: 60, tickPaintP95Ms: 20, ticks: h * 14400, hidden: false, ...extra,
});

test('summarizeSoak: rising heap gives slope/growth and trips the leak heuristic', () => {
  const s = summarizeSoak([sample(0, 100), sample(4, 180), sample(8, 260)]);
  assert.equal(s.samples, 3);
  assert.equal(s.elapsed_ms, 8 * 3600000);
  assert.equal(s.ticks_total, 8 * 14400);
  assert.deepEqual(s.heap_mb,
    { first: 100, last: 260, min: 100, max: 260, growth_mb: 160, slope_mb_per_hour: 20, slope_r2: 1 });
  assert.equal(s.suspected_leak, true);
  assert.equal(s.fps.p50, 60);
  assert.equal(s.tick_paint_p95_ms.p50, 20);
  assert.equal(s.hidden_samples, 0);
});

test('summarizeSoak: flat/sawtooth heap does not trip the heuristic', () => {
  const flat = summarizeSoak([sample(0, 100), sample(4, 102), sample(8, 101)]);
  assert.equal(flat.suspected_leak, false);
  assert.ok(Math.abs(flat.heap_mb.slope_mb_per_hour) < 1);
  // GC sawtooth: big swings, no trend — slope near zero despite max >> first
  const saw = summarizeSoak([sample(0, 100), sample(2, 220), sample(4, 105), sample(6, 225), sample(8, 108)]);
  assert.equal(saw.suspected_leak, false);
  assert.equal(saw.heap_mb.max, 225);
});

test('summarizeSoak: empty/single/null-heap runs report honestly, never NaN', () => {
  const empty = summarizeSoak([]);
  assert.deepEqual(
    { samples: empty.samples, heap: empty.heap_mb, fps: empty.fps, leak: empty.suspected_leak },
    { samples: 0, heap: null, fps: null, leak: false });
  const one = summarizeSoak([sample(0, 100)]);
  assert.equal(one.heap_mb.slope_mb_per_hour, null);
  assert.equal(one.heap_mb.growth_mb, null);
  assert.equal(one.suspected_leak, false);
  const noHeap = summarizeSoak([sample(0, null), sample(1, null, { hidden: true, fps: null, tickPaintP95Ms: null })]);
  assert.equal(noHeap.heap_mb, null);
  assert.equal(noHeap.hidden_samples, 1);
  assert.equal(noHeap.fps.p50, 60); // null interval excluded, not averaged as 0
  assert.throws(() => summarizeSoak([{ elapsedMs: Number.NaN }]), /elapsedMs/);
});
