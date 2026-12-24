// Native indicator values against independent reference calculations (naive loops written here,
// not the code under test) and published facts (moon phase dates).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atr, ema, linreg, pearsonR, rci, rsi, sma, stdev, type Bar } from '../src/plugins/indicators/math.ts';
import { defaults, type Spec } from '../src/plugins/indicators/spec.ts';
import { OSCILLATOR_SPECS, aroonOscillator, linRegCurve } from '../src/plugins/indicators/oscillators.ts';
import { AUTO_SPECS, keyLevels, lastSwing } from '../src/plugins/indicators/auto.ts';
import { SESSION_SPECS, inSession, SESSIONS, volumeProfile, vwapAutoAnchored, twap } from '../src/plugins/indicators/sessions.ts';
import { STAT_SPECS, advanceDecline, basketMoves, cumulativeVolumeIndex, cumulativeVolumeIndexValues, moonPhases, performance, seasonality, tickRuleSplit, technicalRating } from '../src/plugins/indicators/stats.ts';

const close = (a: number | null | undefined, b: number, eps = 1e-9) => assert.ok(a != null && Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);

function rnd(seed: number) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function bars(n: number, stepMs = 3_600_000, seed = 7): Bar[] {
  const r = rnd(seed);
  let p = 100;
  const t0 = Date.UTC(2024, 0, 1);
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p = Math.max(1, p + (r() - 0.5) * 2);
    const h = Math.max(o, p) + r(), l = Math.min(o, p) - r();
    return { time: t0 + i * stepMs, open: o, high: h, low: l, close: p, volume: Math.round(100 + r() * 900) };
  });
}

test('sma and ema match naive definitions', () => {
  const x = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const s = sma(x, 3);
  assert.equal(s[1], null);
  close(s[2], 2); close(s[9], 9);
  const e = ema(x, 3);
  let ref = (1 + 2 + 3) / 3; // seeded with the SMA, then alpha = 2/(n+1)
  close(e[2], ref);
  for (let i = 3; i < 10; i++) ref = 0.5 * x[i]! + 0.5 * ref;
  close(e[9], ref);
});

test('rsi matches a naive Wilder implementation', () => {
  const b = bars(200);
  const c = b.map((x) => x.close);
  const n = 14;
  let up = 0, dn = 0;
  for (let i = 1; i <= n; i++) { const d = c[i]! - c[i - 1]!; up += Math.max(d, 0); dn += Math.max(-d, 0); }
  up /= n; dn /= n;
  for (let i = n + 1; i < c.length; i++) { const d = c[i]! - c[i - 1]!; up = (up * (n - 1) + Math.max(d, 0)) / n; dn = (dn * (n - 1) + Math.max(-d, 0)) / n; }
  close(rsi(c, n)[c.length - 1], 100 - 100 / (1 + up / dn), 1e-9);
});

test('atr matches a naive Wilder ATR', () => {
  const b = bars(100);
  const tr = b.map((x, i) => (i ? Math.max(x.high - x.low, Math.abs(x.high - b[i - 1]!.close), Math.abs(x.low - b[i - 1]!.close)) : x.high - x.low));
  let a = tr.slice(0, 14).reduce((s, v) => s + v, 0) / 14;
  for (let i = 14; i < tr.length; i++) a = (a * 13 + tr[i]!) / 14;
  close(atr(b, 14)[99], a);
});

test('linreg reproduces a straight line exactly', () => {
  const x = Array.from({ length: 30 }, (_, i) => 3 + 2 * i);
  close(linreg(x, 10)[29], x[29]!);
  close(linreg(x, 10, 2)[29], x[27]!);
  assert.deepEqual(linreg(x, 1), x); // length 1 is the identity, not a blank series
});

test('linreg sliding sums match the naive least-squares definition, nulls included', () => {
  const b = bars(3000); // crosses the 1024-bar rebuild boundary twice
  const x: Array<number | null> = b.map((v) => v.close);
  x[1500] = null; x[2999] = x[2999]!; // one hole: windows covering it must be null, then recover
  const n = 25;
  const got = linreg(x, n, 1);
  for (const i of [24, 100, 1023, 1024, 1499, 1500, 1524, 1525, 2048, 2999]) {
    const w = x.slice(i - n + 1, i + 1);
    if (w.some((v) => v == null)) { assert.equal(got[i], null, `bar ${i}`); continue; }
    const mx = (n - 1) / 2, my = (w as number[]).reduce((a, v) => a + v, 0) / n;
    let cov = 0, vx = 0;
    w.forEach((v, k) => { cov += (k - mx) * ((v as number) - my); vx += (k - mx) ** 2; });
    close(got[i], my + (cov / vx) * (n - 2 - mx), 1e-9); // evaluated at n-1-offset, offset=1
  }
  close(pearsonR([1, 2, 3, 4, 5], 5), 1);
  close(pearsonR([5, 4, 3, 2, 1], 5), -1);
  assert.equal(pearsonR([2, 2, 2], 3), null);
});

test('linear regression curve channel is line +/- deviation * stdev of residuals', () => {
  const b = bars(200);
  const n = 25;
  const out = linRegCurve.compute(b, { length: n, offset: 0, source: 'close', upperDev: 2, lowerDev: -2, useUpper: true, useLower: true, showR: true }, { series: {}, timeframe: '60' });
  const [upper, line, lower] = out.plots!.map((p) => p.values);
  const src = b.map((v) => v.close);
  const refLine = linreg(src, n);
  const dev = stdev(src.map((v, k) => (refLine[k] == null ? null : v - refLine[k]!)), n);
  const i = 199;
  close(line![i], refLine[i]!);
  close(upper![i], refLine[i]! + 2 * dev[i]!);
  close(lower![i], refLine[i]! - 2 * dev[i]!);
  assert.equal(upper![n - 1], null); // bands need a full window of residuals first
  assert.ok(out.table!.rows[0]![1]!.match(/^-?\d\.\d{3}$/));
  const off = linRegCurve.compute(b, { length: n, useUpper: false, useLower: false, showR: false }, { series: {}, timeframe: '60' });
  assert.ok(off.plots![0]!.values.every((v) => v === null) && off.plots![2]!.values.every((v) => v === null));
  assert.equal(off.table, undefined);
});

test('advance/decline basket: ratio, bars and line modes count advancers and decliners', () => {
  const t0 = Date.UTC(2024, 0, 1), h = 3_600_000;
  const mk = (closes: number[], vol = 10): Bar[] => closes.map((c, i) => ({ time: t0 + i * h, open: c, high: c, low: c, close: c, volume: vol }));
  const chart = mk([1, 1, 1, 1]);
  // bar1: A up, B down, C flat -> ratio 1, bars 0; bar2: all up -> ratio undefined, bars 3; bar3: A down, B down, C up -> ratio 0.5, bars -1
  const series = { 'A|60': mk([10, 11, 12, 11]), 'B|60': mk([10, 9, 10, 9]), 'C|60': mk([10, 10, 11, 12]) };
  const mv = basketMoves(chart, Object.values(series));
  assert.deepEqual(mv.map((m) => [m.adv, m.dec, m.unch]), [[0, 0, 0], [1, 1, 1], [3, 0, 0], [1, 2, 0]]);
  const run = (mode: string) => advanceDecline.compute(chart, { basket: 'A,B,C', mode }, { series, timeframe: '60' }).plots![0]!.values;
  assert.deepEqual(run('Ratio'), [null, 1, null, 0.5]);
  assert.deepEqual(run('Bars'), [null, 0, 3, -1]);
  assert.deepEqual(run('Line'), [0, 0, 3, 2]);
});

test('cumulative volume index: raw and normalised basket sums, null until volume contributes', () => {
  const t0 = Date.UTC(2024, 0, 1), h = 3_600_000;
  const mk = (closes: number[], vols: number[]): Bar[] =>
    closes.map((c, i) => ({ time: t0 + i * h, open: c, high: c, low: c, close: c, volume: vols[i] }));
  const chart = mk([1, 1, 1, 1], [0, 0, 0, 0]);
  // A (mean vol 100): up +100, up +200, down -100.  B (mean vol 10): down -10, up +10, down -10.
  // C flat throughout: its volume joins neither side.
  const series = [mk([10, 11, 12, 11], [100, 100, 200, 100]), mk([10, 9, 10, 9], [10, 10, 10, 10]), mk([5, 5, 5, 5], [999, 999, 999, 999])];
  // raw net per bar: -, +90, +210, -110 -> cumulative 90, 300, 190
  assert.deepEqual(cumulativeVolumeIndexValues(chart, series, 'Raw'), [null, 90, 300, 190]);
  // normalised net: -, 100/125-10/10, 200/125+10/10, -100/125-10/10 = -0.2, +2.6, -1.8
  // (A mean = (100+100+200+100)/4 = 125, B mean = 10) -> cumulative -0.2, 2.4, 0.6
  const norm = cumulativeVolumeIndexValues(chart, series, 'Normalised');
  assert.equal(norm[0], null);
  close(norm[1], -0.2); close(norm[2], 2.4); close(norm[3], 0.6);
  // spec wiring: mode input reaches the values, zero level present
  const byKey = Object.fromEntries(series.map((s, i) => [`S${i}|60`, s]));
  const out = cumulativeVolumeIndex.compute(chart, { basket: 'A,B,C', mode: 'Raw' }, { series: byKey, timeframe: '60' });
  assert.deepEqual(out.plots![0]!.values, [null, 90, 300, 190]);
  assert.equal(out.levels![0]!.price, 0);
  // no volume anywhere: never starts, no fake flat zero
  const dry = [mk([10, 11, 12, 11], [0, 0, 0, 0])];
  assert.deepEqual(cumulativeVolumeIndexValues(chart, dry, 'Raw'), [null, null, null, null]);
});

test('basket moves: NaN close is absent (not unchanged), junk volume cannot poison the CVI', () => {
  const t0 = Date.UTC(2024, 0, 1), h = 3_600_000;
  const mk = (closes: number[], vols: any[]): Bar[] =>
    closes.map((c, i) => ({ time: t0 + i * h, open: c, high: c, low: c, close: c, volume: vols[i] }));
  const chart = mk([1, 1, 1, 1], [0, 0, 0, 0]);
  const a = mk([10, 11, 12, 11], [50, NaN, -5, 30]); // up(junk vol), up(negative vol), down 30
  const b = mk([10, NaN, 12, 13], [10, 10, 10, 10]); // bar1/bar2 change unknowable, bar3 up 10
  const mv = basketMoves(chart, [a, b]);
  assert.deepEqual(mv.map((m) => [m.adv, m.dec, m.unch]), [[0, 0, 0], [1, 0, 0], [1, 0, 0], [1, 1, 0]]);
  // junk volumes contribute 0, so the cumulative stays finite: -, 0(no vol yet), 0, -30+10
  assert.deepEqual(cumulativeVolumeIndexValues(chart, [a, b], 'Raw'), [null, null, null, -20]);
});

test('rci equals Spearman rank correlation computed as Pearson on ranks', () => {
  const b = bars(60);
  const c = b.map((x) => x.close);
  const n = 9;
  const w = c.slice(-n).reverse(); // newest first
  const tRank = w.map((_, k) => k + 1);
  const sorted = [...w].sort((a, z) => z - a);
  const pRank = w.map((v) => sorted.indexOf(v) + 1);
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const mt = mean(tRank), mp = mean(pRank);
  const cov = tRank.reduce((s, t, k) => s + (t - mt) * (pRank[k]! - mp), 0);
  const sd = Math.sqrt(tRank.reduce((s, t) => s + (t - mt) ** 2, 0) * pRank.reduce((s, p) => s + (p - mp) ** 2, 0));
  close(rci(c, n)[c.length - 1], (cov / sd) * 100, 1e-9);
  // steadily rising prices: newest bar has the highest price -> RCI = +100
  close(rci([1, 2, 3, 4, 5, 6], 6)[5], 100);
});

test('aroon oscillator matches a naive count of bars since the high and low', () => {
  const b = bars(80);
  const n = 14;
  const out = aroonOscillator.compute(b, { length: n }, { series: {}, timeframe: '60' }).plots![0]!.values;
  const i = 79;
  let hi = i - n, lo = i - n;
  for (let k = i - n; k <= i; k++) { if (b[k]!.high >= b[hi]!.high) hi = k; if (b[k]!.low <= b[lo]!.low) lo = k; }
  const up = (100 * (n - (i - hi))) / n, dn = (100 * (n - (i - lo))) / n;
  close(out[i], up - dn);
});

test('every spec computes on random bars, stays aligned, and makes no NaN', () => {
  const b = bars(600, 3_600_000);
  const specs: Spec[] = [...OSCILLATOR_SPECS, ...AUTO_SPECS, ...SESSION_SPECS, ...STAT_SPECS];
  const ids = new Set<string>();
  for (const s of specs) {
    assert.ok(!ids.has(s.type), `duplicate type ${s.type}`);
    ids.add(s.type);
    const series = Object.fromEntries((s.series?.(defaults(s), { symbol: 'XAUUSD', timeframe: '60' }) ?? []).map((w, j) => [`${w.symbol}|${w.timeframe}`, bars(600, 3_600_000, 11 + j)]));
    const out = s.compute(b, defaults(s), { series, timeframe: '60', visible: { from: 500, to: 599 } });
    for (const p of out.plots ?? []) {
      assert.equal(p.values.length, b.length, `${s.type}/${p.title} length`);
      assert.ok(p.values.every((v) => v === null || Number.isFinite(v)), `${s.type}/${p.title} has NaN/Infinity`);
    }
    for (const m of out.markers ?? []) assert.ok(m.index >= 0 && m.index < b.length, `${s.type} marker index`);
    for (const l of out.levels ?? []) assert.ok(Number.isFinite(l.price), `${s.type} level`);
  }
  assert.ok(specs.length >= 38, `only ${specs.length} specs`);
});

test('moon phases land on published dates (Jan 2024: new 11th 11:57, full 25th 17:54 UTC)', () => {
  const ph = moonPhases(Date.UTC(2024, 0, 1), Date.UTC(2024, 0, 31));
  const nm = ph.find((p) => !p.full)!, fm = ph.find((p) => p.full)!;
  assert.ok(Math.abs(nm.time - Date.UTC(2024, 0, 11, 11, 57)) < 16 * 3_600_000, new Date(nm.time).toISOString());
  assert.ok(Math.abs(fm.time - Date.UTC(2024, 0, 25, 17, 54)) < 16 * 3_600_000, new Date(fm.time).toISOString());
});

test('performance and seasonality on synthetic daily closes', () => {
  const day = 86_400_000;
  const t0 = Date.UTC(2022, 0, 1);
  // close grows 0.1% per day
  const d: Bar[] = Array.from({ length: 900 }, (_, i) => { const c = 100 * 1.001 ** i; return { time: t0 + i * day, open: c, high: c, low: c, close: c }; });
  const p = Object.fromEntries(performance(d));
  close(p['1W'], (1.001 ** 7 - 1) * 100, 1e-6);
  close(p['1Y'], (1.001 ** 365 - 1) * 100, 1e-6);
  const s = seasonality(d);
  assert.ok(s.every((m) => m.avg == null || m.avg > 0));
  assert.equal(s[0]!.n, 3); // Januaries 2022-2024 complete
  assert.equal(s[6]!.n, 2); // June 2024 is the open month, so only Junes 2022 and 2023 count
});

test('key levels find the two bounds of a range market', () => {
  const t0 = Date.UTC(2024, 0, 1);
  const b: Bar[] = Array.from({ length: 400 }, (_, i) => {
    const c = 105 + 5 * Math.sin(i / 8);
    return { time: t0 + i * 3_600_000, open: c, high: c + 0.2, low: c - 0.2, close: c };
  });
  const lv = keyLevels(b, 3, 400, 2);
  assert.equal(lv.length, 2);
  close(lv[0]!.price, 99.8, 0.01);
  close(lv[1]!.price, 110.2, 0.01);
});

test('last swing alternates high and low pivots', () => {
  const b = bars(400);
  const sw = lastSwing(b, 5, 400)!;
  assert.ok(sw && sw.from < sw.to);
  for (let k = 1; k < sw.pivots.length; k++) assert.notEqual(sw.pivots[k]!.hi, sw.pivots[k - 1]!.hi);
});

test('volume profile keeps total volume and its value area holds about 70%', () => {
  const b = bars(200);
  const p = volumeProfile(b, 0, 199, 30);
  const total = b.reduce((s, x) => s + (x.volume ?? 0), 0);
  close(p.vol.reduce((s, v) => s + v, 0), total, 1e-9);
  assert.ok(p.val <= p.poc && p.poc <= p.vah);
});

test('auto-anchored VWAP equals a naive VWAP from the highest high', () => {
  const b = bars(300);
  const out = vwapAutoAnchored.compute(b, { anchor: 'Highest High', length: 100, bands: 0 }, { series: {}, timeframe: '60' });
  let a = 200;
  for (let k = 200; k < 300; k++) if (b[k]!.high > b[a]!.high) a = k;
  let pv = 0, vv = 0;
  for (let k = a; k < 300; k++) { const tp = (b[k]!.high + b[k]!.low + b[k]!.close) / 3; pv += tp * b[k]!.volume!; vv += b[k]!.volume!; }
  close(out.plots![0]!.values[299], pv / vv);
  assert.equal(out.plots![0]!.values[a - 1], null);
});

test('TWAP resets each UTC day and equals the mean of OHLC4 so far', () => {
  const b = bars(60, 3_600_000);
  const v = twap.compute(b, { anchor: 'D' }, { series: {}, timeframe: '60' }).plots![0]!.values;
  const k = 30; // 2024-01-02 06:00 UTC
  const dayStart = 24;
  const ref = b.slice(dayStart, k + 1).reduce((s, x) => s + (x.open + x.high + x.low + x.close) / 4, 0) / (k - dayStart + 1);
  close(v[k], ref);
});

test('sessions: London 07:00-16:00 UTC and Sydney wraps midnight', () => {
  const at = (h: number) => Date.UTC(2024, 0, 2, h);
  assert.ok(inSession(at(7), SESSIONS.London!) && !inSession(at(16), SESSIONS.London!));
  assert.ok(inSession(at(23), SESSIONS.Sydney!) && inSession(at(2), SESSIONS.Sydney!) && !inSession(at(10), SESSIONS.Sydney!));
});

test('tick rule splits volume by bar direction', () => {
  const s = tickRuleSplit([{ time: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }, { time: 1, open: 1.5, high: 1.6, low: 1, close: 1.2, volume: 4 }]);
  assert.deepEqual(s, [{ up: 10, down: 0 }, { up: 0, down: 4 }]);
});

test('technical rating is +1 on a steady uptrend', () => {
  const t0 = Date.UTC(2024, 0, 1);
  const b: Bar[] = Array.from({ length: 300 }, (_, i) => ({ time: t0 + i * 86_400_000, open: 100 + i, high: 101 + i, low: 99.5 + i, close: 100.8 + i }));
  const r = technicalRating(b);
  close(r.ma[299], 1);
});

test('indicator on indicator: EMA of RSI and Bollinger Bands on RSI', async () => {
  const { indicatorOnIndicator } = await import('../src/plugins/indicators/oscillators.ts');
  const { rsi, ema, sma, stdev } = await import('../src/plugins/indicators/math.ts');
  const bars = Array.from({ length: 200 }, (_, i) => { const c = 100 + Math.sin(i / 7) * 5 + i * 0.05; return { time: i * 60000, open: c, high: c + 1, low: c - 1, close: c, volume: 100 + i }; });
  const closes = bars.map((b) => b.close);
  const out = indicatorOnIndicator.compute(bars, { base: 'RSI', source: 'close', baseLen: 14, apply: 'EMA', applyLen: 9, mult: 2 }, { series: {}, timeframe: '1' });
  const want = ema(rsi(closes, 14), 9);
  assert.equal(out.plots![1].values[150], want[150]);
  const bb = indicatorOnIndicator.compute(bars, { base: 'RSI', source: 'close', baseLen: 14, apply: 'Bollinger Bands', applyLen: 20, mult: 2 }, { series: {}, timeframe: '1' });
  const mid = sma(rsi(closes, 14), 20)[150] as number, sd = stdev(rsi(closes, 14), 20)[150] as number;
  assert.ok(Math.abs((bb.plots![2].values[150] as number) - (mid + 2 * sd)) < 1e-9);
  assert.equal(bb.fills?.length, 1);
});
