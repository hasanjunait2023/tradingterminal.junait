// Boss's Pravex indicators: registration, defaults (alerts OFF), proxy labelling, and the
// logic that must match the Pravex sources (HVN profile, C1-C4 stages, EMA/FX/MTF board).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar } from '../src/plugins/indicators/math.ts';
import { defaults } from '../src/plugins/indicators/spec.ts';
import {
  PRAVEX_SPECS, autoHtfFrame, c1c4Stage, isCryptoSymbol, pravexEmaFxMtf, pravexHeavyAbsorption,
  pravexHtfC1C4, pravexHtfCandles, pravexHvn, pravexLiquidityAllInOne, pravexLiquidityZones,
  pravexSessions, prevPeriod, sessionInstances, PRAVEX_SESSIONS, strengthTier,
} from '../src/plugins/indicators/pravex.ts';
import { ALL_SPECS } from '../src/plugins/indicators/register.ts';
import { FX_PAIRS } from '../src/plugins/indicators/trader.ts';

const T0 = Date.UTC(2024, 0, 1); // Monday
function bars(n: number, stepMs = 900_000, seed = 7, vol = 100): Bar[] {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  let p = 100;
  return Array.from({ length: n }, (_, k) => {
    const o = p;
    p = Math.max(1, p + (rnd() - 0.48) * 1.5);
    return { time: T0 + k * stepMs, open: o, high: Math.max(o, p) + rnd() * 0.5, low: Math.min(o, p) - rnd() * 0.5, close: p, volume: Math.round(vol + rnd() * vol) };
  });
}
const env = (series: Record<string, Bar[]> = {}, timeframe = '15', symbol = 'XAUUSD') => ({ series, timeframe, symbol });

test('all 8 Pravex indicators register in ALL_SPECS with unique types and alerts default OFF', () => {
  const types = ALL_SPECS.map((s) => s.type);
  assert.equal(new Set(types).size, types.length, 'duplicate indicator type');
  assert.deepEqual(PRAVEX_SPECS.map((s) => s.type), [
    'tt.pravex-hvn-visual', 'tt.pravex-liquidity-all-in-one', 'tt.pravex-liquidity-zones',
    'tt.pravex-sessions', 'tt.pravex-heavy-absorption', 'tt.pravex-htf-candles',
    'tt.pravex-htf-c1c4-advanced', 'tt.pravex-ema-fx-mtf',
  ]);
  for (const s of PRAVEX_SPECS) {
    assert.ok(types.includes(s.type), `${s.type} not registered (Indicators menu)`);
    for (const inp of s.inputs) {
      if (/alert/i.test(inp.key) || /alert/i.test(inp.title)) assert.equal(inp.defval, false, `${s.type}/${inp.key} must default OFF`);
    }
  }
});

test('every Pravex spec computes on plain bars without NaN plots', () => {
  const b = bars(600);
  for (const s of PRAVEX_SPECS) {
    const series = Object.fromEntries((s.series?.(defaults(s), { symbol: 'XAUUSD', timeframe: '15' }) ?? [])
      .map((w, j) => [`${w.symbol}|${w.timeframe}`, bars(400, 3_600_000, 11 + j)]));
    const out = s.compute(b, defaults(s), env(series));
    for (const p of out.plots ?? []) {
      assert.equal(p.values.length, b.length, `${s.type}/${p.title}`);
      assert.ok(p.values.every((v) => v === null || Number.isFinite(v)), `${s.type}/${p.title} NaN`);
    }
    for (const m of out.markers ?? []) assert.ok(m.index >= 0 && m.index < b.length, `${s.type} marker`);
  }
});

test('HVN: POC sits in the heaviest bin, VA brackets it, FX/gold labelled tick-vol, crypto buy% est', () => {
  // price spends most bars near 100 with heavy volume, brief excursion to 110
  const b: Bar[] = [];
  for (let k = 0; k < 100; k++) {
    const near = k < 80;
    const c = near ? 100 + (k % 3) * 0.1 : 110;
    b.push({ time: T0 + k * 900_000, open: c, high: c + 0.2, low: c - 0.2, close: c + 0.05, volume: near ? 1000 : 10 });
  }
  const out = pravexHvn.compute(b, defaults(pravexHvn), env({}, '15', 'XAUUSD'));
  const poc = out.labels!.find((l) => l.text.startsWith('POC'))!;
  assert.ok(poc.price > 99 && poc.price < 102, `POC ${poc.price} near the heavy shelf`);
  assert.match(poc.text, /tick-vol/);
  assert.ok(!/B\d+%/.test(poc.text), 'no buy% on gold');
  const vah = out.labels!.find((l) => l.text === 'VAH')!, val = out.labels!.find((l) => l.text === 'VAL')!;
  assert.ok(val.price <= poc.price && poc.price <= vah.price, 'value area brackets POC');
  assert.ok(out.boxes!.length >= 2, 'VA box + at least one HVN zone');
  const crypto = pravexHvn.compute(b, defaults(pravexHvn), env({}, '15', 'BTCUSDT'));
  assert.match(crypto.labels!.find((l) => l.text.startsWith('POC'))!.text, /B\d+% est/);
  assert.equal(isCryptoSymbol('XAUUSD'), false);
  assert.equal(isCryptoSymbol('EURUSD'), false);
  assert.equal(isCryptoSymbol('BINANCE:BTCUSDT'), true);
});

test('heavy absorption marks a heavy-volume rejection wick and stays quiet on normal volume', () => {
  const b = bars(200, 900_000, 3, 100);
  b[150] = { ...b[150]!, open: 100, close: 100.1, high: 103, low: 99.9, volume: 100_000 };
  const out = pravexHeavyAbsorption.compute(b, { ...defaults(pravexHeavyAbsorption), lookback: 50 }, env());
  assert.ok(out.markers!.some((m) => m.index === 150 && m.position === 'aboveBar'), 'top absorption marked');
  assert.equal(out.labels!.length, 0, 'alerts OFF by default: no alert label');
  const on = pravexHeavyAbsorption.compute(b, { ...defaults(pravexHeavyAbsorption), lookback: 50, alerts: true }, env());
  assert.ok(on.labels!.some((l) => /Heavy Absorption TOP/.test(l.text) && /tick-vol proxy/.test(l.text)));
});

test('liquidity: sweep marker on wick-through-and-close-back; zones mitigate and stop', () => {
  const b = bars(300, 900_000, 5);
  // carve a clear swing high at 100 (price 120), then sweep it later
  for (let k = 90; k <= 110; k++) b[k] = { ...b[k]!, open: 100, close: 100, high: 100.5, low: 99.5 };
  b[100] = { ...b[100]!, high: 120 };
  for (let k = 111; k < 300; k++) b[k] = { ...b[k]!, open: 100, close: 100, high: 100.5, low: 99.5 };
  b[200] = { ...b[200]!, high: 121, close: 119 }; // wick above 120, close back below
  const aio = pravexLiquidityAllInOne.compute(b, defaults(pravexLiquidityAllInOne), env());
  assert.ok(aio.markers!.some((m) => m.index === 200 && m.text === 'SWEEP'), `sweep at 200, got ${JSON.stringify(aio.markers!.filter((m) => m.text === 'SWEEP').map((m) => m.index))}`);
  const zones = pravexLiquidityZones.compute(b, defaults(pravexLiquidityZones), env());
  const supply = zones.boxes!.filter((z) => z.top > 119 && z.bottom < 121);
  assert.ok(supply.length >= 1, 'supply zone at the swing high');
  assert.ok(supply.some((z) => z.right <= 200), 'zone stops at mitigation bar');
});

test('prevPeriod reads the previous UTC day/week from chart bars', () => {
  const b = bars(96 * 3, 900_000); // 3 days of 15m from Mon 2024-01-01
  const pd = prevPeriod(b, 'D')!;
  const day2 = b.slice(96, 192);
  assert.equal(pd.high, Math.max(...day2.map((x) => x.high)));
  assert.equal(pd.low, Math.min(...day2.map((x) => x.low)));
});

test('sessions use Pravex UTC windows and dashboard reports status', () => {
  const b = bars(96 * 2, 900_000);
  const london = PRAVEX_SESSIONS.find((s) => s.key === 'ld')!;
  const inst = sessionInstances(b, london);
  assert.equal(inst.length, 2);
  assert.equal(new Date(b[inst[0]!.a]!.time).getUTCHours(), 7);
  assert.equal(new Date(b[inst[0]!.z]!.time).getUTCHours(), 15);
  const out = pravexSessions.compute(b, { ...defaults(pravexSessions), showDashboard: true, advancedDashboard: true }, env());
  assert.ok(out.boxes!.length >= 4, 'range boxes drawn');
  assert.deepEqual(out.table!.rows[0], ['Session', 'Status', 'Trend', 'Volume (tick)', 'Range']);
  assert.equal(out.table!.rows.length, 5);
});

test('HTF candles: Combined chart candles + static panel; Fixed mode anchors close at price', () => {
  const b = bars(200, 300_000);
  const series = { 'XAUUSD|15': bars(50, 900_000, 21), 'XAUUSD|60': bars(50, 3_600_000, 22), 'XAUUSD|240': bars(50, 14_400_000, 23) };
  const out = pravexHtfCandles.compute(b, defaults(pravexHtfCandles), env(series, '5'));
  assert.equal(out.boxes!.length, 3, '15m/1H/4H candles');
  assert.equal(out.table!.position, 'middle_right');
  assert.deepEqual(out.table!.rows[0], ['15m', '1H', '4H']);
  assert.equal(out.table!.rows.length, 1 + 9 + 3, 'header + 9 mini rows + info rows');
  const fixed = pravexHtfCandles.compute(b, { ...defaults(pravexHtfCandles), heightMode: 'Fixed (x ATR)', offset: 150 }, env(series, '5'));
  assert.ok(fixed.boxes!.every((z) => z.left > b.length + 100), 'FarRight offset honoured');
});

test('C1-C4 stage logic matches the Pravex source (C2 sweep, C3, C4, XC4)', () => {
  const bar = (o: number, h: number, l: number, c: number): Bar => ({ time: 0, open: o, high: h, low: l, close: c, volume: 10 });
  const flat = bar(100, 101, 99, 100);
  // C1 = closed[5] (100..110), C2 = closed[6] sweeps low to 98, closes back at 105
  const c2 = [flat, flat, flat, flat, flat, bar(105, 110, 100, 106), bar(104, 108, 98, 105)];
  assert.deepEqual(c1c4Stage(c2, bar(105, 107, 103, 106), true, false), { stage: 'C2', dir: 'Bullish', at: 6 });
  assert.equal(c1c4Stage(c2, bar(105, 107, 103, 106), false, false).stage, '', 'C2 needs CISD or close above C1 high');
  // previous C2 (closed[5] swept closed[4]), last closed inside -> C3; above C2 high -> C4; live through C3 low -> XC4
  const c3 = [flat, flat, flat, flat, bar(105, 110, 100, 106), bar(104, 108, 98, 105), bar(105, 107, 102, 106)];
  assert.equal(c1c4Stage(c3, bar(106, 108, 104, 107), false, false).stage, 'C3');
  const c4 = [...c3.slice(0, 6), bar(105, 112, 102, 111)];
  assert.equal(c1c4Stage(c4, bar(111, 113, 109, 112), false, false).stage, 'C4');
  assert.equal(c1c4Stage(c4, bar(111, 113, 101, 112), false, false).stage, 'XC4');
  assert.equal(autoHtfFrame('1'), '15'); assert.equal(autoHtfFrame('3'), '30');
  assert.equal(autoHtfFrame('5'), '60'); assert.equal(autoHtfFrame('15'), '240');
  assert.equal(autoHtfFrame('60'), '1D'); assert.equal(autoHtfFrame('240'), '1W');
});

test('C1-C4 Advanced renders candles, info table with confluence/score/session', () => {
  const b = bars(300, 300_000);
  const series = { 'XAUUSD|60': bars(60, 3_600_000, 31), 'XAUUSD|15': bars(60, 900_000, 32), 'XAUUSD|240': bars(60, 14_400_000, 33) };
  const out = pravexHtfC1C4.compute(b, defaults(pravexHtfC1C4), env(series, '5'));
  assert.equal(out.boxes!.length, 4);
  const rows = Object.fromEntries(out.table!.rows.map((r) => [r[0], r[1]]));
  assert.equal(rows['HTF C1-C4'], 'H1');
  assert.match(rows['Confluence']!, /\/3/);
  assert.ok('Sweep score' in rows && 'Session' in rows && 'R:R' in rows);
});

test('EMA+FX+MTF: 8-currency board from 28 pairs, M1/M3/M15/H1/H4 panel, BUY rule', () => {
  const up = (n: number, step: number): Bar[] => Array.from({ length: n }, (_, k) => {
    const c = 100 + k * 0.5;
    return { time: T0 + k * step, open: c - 0.4, high: c + 0.2, low: c - 0.6, close: c, volume: 100 };
  });
  const series: Record<string, Bar[]> = {};
  for (const p of FX_PAIRS) series[`${p}|60`] = up(300, 3_600_000); // every pair above EMA200: base strong
  for (const tf of ['1', '3', '15', '60', '240']) series[`XAUUSD|${tf}`] = up(400, 900_000);
  const out = pravexEmaFxMtf.compute(up(400, 300_000), defaults(pravexEmaFxMtf), env(series, '5'));
  assert.deepEqual(out.plots!.map((p) => p.title), ['EMA 9', 'EMA 15', 'EMA 100', 'EMA 200']);
  assert.equal(out.tables!.length, 2, 'board + mini panel');
  const board = out.tables![0]!;
  assert.equal(board.rows.length, 3 + 8, 'header rows + 8 currencies');
  assert.equal(board.rows[3]![3], '#1');
  assert.equal(board.rows[10]![3], '#8');
  // USD is quote in EURUSD/GBPUSD/AUDUSD/NZDUSD (loses) and base in USDJPY/CAD/CHF (wins): net -1
  const usd = board.rows.find((r) => r[0]!.includes('USD'))!;
  assert.equal(usd[1], '-1');
  const mini = out.tables![1]!;
  assert.deepEqual(mini.rows.slice(1, 6).map((r) => r[0]), ['M1', 'M3', 'M15', 'H1', 'H4']);
  assert.equal(mini.rows.find((r) => r[0] === 'SCORE')![1], '+5');
  assert.equal(mini.rows.find((r) => r[0] === 'SIGNAL')![1], 'BUY');
  assert.equal(strengthTier(5), '🟢 STRONG');
  assert.equal(strengthTier(-5), '🔴 WEAK');
  assert.equal(strengthTier(0), '🟡 NEUTRAL');
  // series request covers all 28 pairs at 1H plus the 5 mini timeframes
  const want = pravexEmaFxMtf.series!(defaults(pravexEmaFxMtf), { symbol: 'XAUUSD', timeframe: '5' });
  assert.equal(want.filter((w) => FX_PAIRS.includes(w.symbol)).length, 28);
  assert.deepEqual(want.filter((w) => w.symbol === 'XAUUSD').map((w) => w.timeframe), ['1', '3', '15', '60', '240']);
});
