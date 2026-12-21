// Auto-drawn studies built from pivots: fib retracement/extension, key levels, trendlines, pitchfork.
import { C, bool, num, type Level, type Seg, type Spec } from './spec.ts';
import { highs, lows, pivots, type Bar } from './math.ts';

/** The latest swing (pivot high/low pair) of the last `depth` bars: from = older pivot, to = newer. */
export function lastSwing(b: readonly Bar[], depth: number, lookback: number) {
  const start = Math.max(0, b.length - lookback);
  const win = b.slice(start);
  const ph = pivots(highs(win), depth, depth, true).map((k) => k + start);
  const pl = pivots(lows(win), depth, depth, false).map((k) => k + start);
  const all = [...ph.map((k) => ({ k, hi: true })), ...pl.map((k) => ({ k, hi: false }))].sort((x, y) => x.k - y.k);
  // collapse runs of same-type pivots to their extreme so highs and lows alternate
  const alt: { k: number; hi: boolean }[] = [];
  for (const p of all) {
    const last = alt[alt.length - 1];
    if (last && last.hi === p.hi) {
      const better = p.hi ? b[p.k]!.high >= b[last.k]!.high : b[p.k]!.low <= b[last.k]!.low;
      if (better) alt[alt.length - 1] = p;
    } else alt.push(p);
  }
  if (alt.length < 2) return null;
  const a = alt[alt.length - 2]!, z = alt[alt.length - 1]!;
  return { from: a.k, fromPrice: a.hi ? b[a.k]!.high : b[a.k]!.low, to: z.k, toPrice: z.hi ? b[z.k]!.high : b[z.k]!.low, up: !a.hi, pivots: alt };
}

const FIB_COLORS: Record<string, string> = { '0': C.gray, '0.236': C.red, '0.382': C.orange, '0.5': C.green, '0.618': C.teal, '0.786': C.blue, '1': C.gray, '1.272': C.purple, '1.618': C.pink, '2.618': C.red };

export const autoFibRetracement: Spec = {
  type: 'tt.auto-fib-retracement', title: 'Auto Fib Retracement', short: 'Auto Fib', overlay: true, multi: true,
  inputs: [
    { key: 'depth', title: 'Depth (pivot bars)', type: 'int', defval: 10, min: 2, max: 100 },
    { key: 'lookback', title: 'Lookback bars', type: 'int', defval: 300, min: 20 },
    { key: 'reverse', title: 'Reverse', type: 'bool', defval: false },
  ],
  compute: (b, i) => {
    const sw = lastSwing(b, num(i.depth, 10), num(i.lookback, 300));
    if (!sw) return {};
    const rev = bool(i.reverse, false);
    const startP = rev ? sw.fromPrice : sw.toPrice, endP = rev ? sw.toPrice : sw.fromPrice;
    const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
    const segs: Seg[] = ratios.map((r) => {
      const p = startP + (endP - startP) * r;
      return { x1: sw.from, y1: p, x2: b.length - 1, y2: p, color: FIB_COLORS[String(r)] ?? C.gray, extend: 'right' };
    });
    return {
      segs: [...segs, { x1: sw.from, y1: sw.fromPrice, x2: sw.to, y2: sw.toPrice, color: C.gray, style: 'dashed' }],
      labels: ratios.map((r) => ({ index: b.length - 1, price: startP + (endP - startP) * r, text: `${r} (${(startP + (endP - startP) * r).toFixed(5).replace(/\.?0+$/, '')})`, color: 'rgba(0,0,0,0)', textColor: FIB_COLORS[String(r)] ?? C.gray, style: 'label_left' as const })),
    };
  },
};

export const autoFibExtension: Spec = {
  type: 'tt.auto-fib-extension', title: 'Auto Fib Extension', short: 'Auto Fib Ext', overlay: true, multi: true,
  inputs: [
    { key: 'depth', title: 'Depth (pivot bars)', type: 'int', defval: 10, min: 2, max: 100 },
    { key: 'lookback', title: 'Lookback bars', type: 'int', defval: 300, min: 20 },
  ],
  compute: (b, i) => {
    const sw = lastSwing(b, num(i.depth, 10), num(i.lookback, 300));
    if (!sw || sw.pivots.length < 3) return {};
    // A-B-C from the last three alternating pivots; levels project AB from C
    const pv = sw.pivots.slice(-3);
    const px = (p: { k: number; hi: boolean }) => (p.hi ? b[p.k]!.high : b[p.k]!.low);
    const A = px(pv[0]!), B = px(pv[1]!), Cp = px(pv[2]!);
    const ratios = [0, 0.618, 1, 1.272, 1.618, 2.618];
    return {
      segs: [
        { x1: pv[0]!.k, y1: A, x2: pv[1]!.k, y2: B, color: C.gray, style: 'dashed' },
        { x1: pv[1]!.k, y1: B, x2: pv[2]!.k, y2: Cp, color: C.gray, style: 'dashed' },
        ...ratios.map((r) => ({ x1: pv[2]!.k, y1: Cp + (B - A) * r, x2: b.length - 1, y2: Cp + (B - A) * r, color: FIB_COLORS[String(r)] ?? C.gray, extend: 'right' as const })),
      ],
      labels: ratios.map((r) => ({ index: b.length - 1, price: Cp + (B - A) * r, text: String(r), color: 'rgba(0,0,0,0)', textColor: FIB_COLORS[String(r)] ?? C.gray, style: 'label_left' as const })),
    };
  },
};

/** Cluster pivot prices within `tol` (fraction of ATR-ish range) and rank by touches. */
export function keyLevels(b: readonly Bar[], depth: number, lookback: number, maxLevels: number): Array<{ price: number; touches: number; support: boolean }> {
  const start = Math.max(0, b.length - lookback);
  const win = b.slice(start);
  if (win.length < depth * 2 + 1) return [];
  const rng = Math.max(...win.map((x) => x.high)) - Math.min(...win.map((x) => x.low));
  const tol = rng * 0.006;
  const pts = [
    ...pivots(highs(win), depth, depth, true).map((k) => win[k]!.high),
    ...pivots(lows(win), depth, depth, false).map((k) => win[k]!.low),
  ].sort((x, y) => x - y);
  const clusters: { sum: number; n: number }[] = [];
  for (const p of pts) {
    const c = clusters[clusters.length - 1];
    if (c && p - c.sum / c.n <= tol) { c.sum += p; c.n++; } else clusters.push({ sum: p, n: 1 });
  }
  const last = win[win.length - 1]!.close;
  return clusters
    .map((c) => ({ price: c.sum / c.n, touches: c.n, support: c.sum / c.n < last }))
    .sort((x, y) => y.touches - x.touches || Math.abs(x.price - last) - Math.abs(y.price - last))
    .slice(0, maxLevels)
    .sort((x, y) => x.price - y.price);
}

export const autoKeyLevels: Spec = {
  type: 'tt.auto-key-levels', title: 'Auto Key Levels', short: 'Key Levels', overlay: true,
  inputs: [
    { key: 'depth', title: 'Pivot bars', type: 'int', defval: 5, min: 2 },
    { key: 'lookback', title: 'Lookback bars', type: 'int', defval: 500, min: 50 },
    { key: 'count', title: 'Levels', type: 'int', defval: 8, min: 1, max: 30 },
  ],
  compute: (b, i) => {
    const lv = keyLevels(b, num(i.depth, 5), num(i.lookback, 500), num(i.count, 8));
    const levels: Level[] = lv.map((l) => ({ price: l.price, title: `${l.support ? 'S' : 'R'} ×${l.touches}`, color: l.support ? C.green : C.red, style: l.touches > 2 ? 'solid' : 'dashed' }));
    return { levels };
  },
};

export const autoTrendlines: Spec = {
  type: 'tt.auto-trendlines', title: 'Auto Trendlines', overlay: true, multi: true,
  inputs: [
    { key: 'depth', title: 'Pivot bars', type: 'int', defval: 10, min: 2 },
    { key: 'lookback', title: 'Lookback bars', type: 'int', defval: 400, min: 30 },
  ],
  compute: (b, i) => {
    const depth = num(i.depth, 10), start = Math.max(0, b.length - num(i.lookback, 400));
    const win = b.slice(start);
    const segs: Seg[] = [];
    const add = (idx: number[], high: boolean) => {
      // newest pair whose line is not broken by closes after the first point
      for (let j = idx.length - 1; j >= 1; j--) {
        const a = idx[j - 1]! + start, z = idx[j]! + start;
        const ya = high ? b[a]!.high : b[a]!.low, yz = high ? b[z]!.high : b[z]!.low;
        if (high ? yz >= ya : yz <= ya) continue; // need falling highs / rising lows
        const slope = (yz - ya) / (z - a);
        let broken = false;
        for (let k = a + 1; k < b.length && !broken; k++) {
          const lineY = ya + slope * (k - a);
          if (high ? b[k]!.close > lineY : b[k]!.close < lineY) broken = k > z;
        }
        if (broken) continue;
        segs.push({ x1: a, y1: ya, x2: z, y2: yz, color: high ? C.red : C.green, width: 2, extend: 'right' });
        return;
      }
    };
    add(pivots(highs(win), depth, depth, true), true);
    add(pivots(lows(win), depth, depth, false), false);
    return { segs };
  },
};

export const autoPitchfork: Spec = {
  type: 'tt.auto-pitchfork', title: 'Auto Pitchfork', overlay: true, multi: true,
  inputs: [
    { key: 'depth', title: 'Pivot bars', type: 'int', defval: 10, min: 2 },
    { key: 'lookback', title: 'Lookback bars', type: 'int', defval: 400, min: 30 },
  ],
  compute: (b, i) => {
    const sw = lastSwing(b, num(i.depth, 10), num(i.lookback, 400));
    if (!sw || sw.pivots.length < 3) return {};
    const [p0, p1, p2] = sw.pivots.slice(-3) as [{ k: number; hi: boolean }, { k: number; hi: boolean }, { k: number; hi: boolean }];
    const y = (p: { k: number; hi: boolean }) => (p.hi ? b[p.k]!.high : b[p.k]!.low);
    const mx = (p1.k + p2.k) / 2, my = (y(p1) + y(p2)) / 2;
    const slope = (my - y(p0)) / (mx - p0.k || 1);
    const end = b.length - 1 + 20;
    return {
      segs: [
        { x1: p0.k, y1: y(p0), x2: end, y2: y(p0) + slope * (end - p0.k), color: C.red, width: 2 },
        { x1: p1.k, y1: y(p1), x2: end, y2: y(p1) + slope * (end - p1.k), color: C.blue },
        { x1: p2.k, y1: y(p2), x2: end, y2: y(p2) + slope * (end - p2.k), color: C.blue },
        { x1: p1.k, y1: y(p1), x2: p2.k, y2: y(p2), color: C.gray, style: 'dashed' },
      ],
    };
  },
};

export const AUTO_SPECS: Spec[] = [autoFibRetracement, autoFibExtension, autoKeyLevels, autoTrendlines, autoPitchfork];
