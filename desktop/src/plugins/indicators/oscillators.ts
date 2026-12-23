// Price-series and oscillator indicators missing from Vela's built-in set (TradingView names).
import { bool, C, num, str, type Marker, type Spec } from './spec.ts';
import {
  atr, cci, closes, ema, extremeOffset, highest, highs, hl2, hlc3, lowest, lows, ma, ohlc4, pivots, rci, roc, rsi,
  sma, source, stdev, linreg, pearsonR, type Num,
} from './math.ts';
import { vols } from './math.ts';

const SRC = { key: 'source', title: 'Source', type: 'source' as const, defval: 'close', options: ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'] };
const MA_TYPES = ['SMA', 'EMA', 'WMA', 'RMA'];

const priceLine = (type: string, title: string, f: (b: Parameters<typeof hl2>[0]) => number[], color: string): Spec => ({
  type, title, overlay: true, inputs: [],
  compute: (b) => ({ plots: [{ title, values: f(b), color }] }),
});

export const averagePrice = priceLine('tt.average-price', 'Average Price', ohlc4, C.orange);
export const medianPrice = priceLine('tt.median-price', 'Median Price', hl2, C.teal);
export const typicalPrice = priceLine('tt.typical-price', 'Typical Price', hlc3, C.purple);

export const aroonOscillator: Spec = {
  type: 'tt.aroon-oscillator', title: 'Aroon Oscillator', short: 'Aroon Osc', overlay: false, multi: true,
  inputs: [{ key: 'length', title: 'Length', type: 'int', defval: 14, min: 1, max: 500 }],
  compute: (b, i) => {
    const n = num(i.length, 14);
    const up = extremeOffset(highs(b), n, true).map((o) => (o == null ? null : (100 * (o + n)) / n));
    const dn = extremeOffset(lows(b), n, false).map((o) => (o == null ? null : (100 * (o + n)) / n));
    const osc = up.map((u, k) => (u == null || dn[k] == null ? null : u - (dn[k] as number)));
    return {
      plots: [{ title: 'Aroon Osc', values: osc, color: C.blue, kind: 'histogram', colors: osc.map((v) => (v == null ? null : v >= 0 ? C.green : C.red)) }],
      levels: [{ price: 90, style: 'dashed' }, { price: 0 }, { price: -90, style: 'dashed' }],
    };
  },
};

export const bbTrend: Spec = {
  type: 'tt.bbtrend', title: 'BBTrend', overlay: false, multi: true,
  inputs: [
    { key: 'short', title: 'Short BB length', type: 'int', defval: 20, min: 2 },
    { key: 'long', title: 'Long BB length', type: 'int', defval: 50, min: 2 },
    { key: 'mult', title: 'StdDev', type: 'float', defval: 2, min: 0.1, step: 0.1 },
  ],
  compute: (b, i) => {
    const c = closes(b);
    const s = num(i.short, 20), l = num(i.long, 50), m = num(i.mult, 2);
    const ms = sma(c, s), ml = sma(c, l), ds = stdev(c, s), dl = stdev(c, l);
    const v = c.map((_, k) => {
      if (ms[k] == null || ml[k] == null || ds[k] == null || dl[k] == null) return null;
      const lowS = ms[k]! - m * ds[k]!, lowL = ml[k]! - m * dl[k]!, upS = ms[k]! + m * ds[k]!, upL = ml[k]! + m * dl[k]!;
      return ((Math.abs(lowS - lowL) - Math.abs(upS - upL)) / ms[k]!) * 100;
    });
    return {
      plots: [{ title: 'BBTrend', values: v, color: C.green, kind: 'columns', colors: v.map((x, k) => (x == null ? null : x >= 0 ? (k > 0 && (v[k - 1] ?? 0) > x ? '#b2dfdb' : C.green) : (k > 0 && (v[k - 1] ?? 0) < x ? '#ffcdd2' : C.red))) }],
      levels: [{ price: 0 }],
    };
  },
};

function crossMarkers(a: Num[], b: Num[], up: string, dn: string): Marker[] {
  const out: Marker[] = [];
  for (let k = 1; k < a.length; k++) {
    const p = a[k - 1], q = b[k - 1], x = a[k], y = b[k];
    if (p == null || q == null || x == null || y == null) continue;
    if (p <= q && x > y) out.push({ index: k, position: 'belowBar', shape: 'arrowUp', color: up });
    else if (p >= q && x < y) out.push({ index: k, position: 'aboveBar', shape: 'arrowDown', color: dn });
  }
  return out;
}

export const maEmaCross: Spec = {
  type: 'tt.ma-ema-cross', title: 'MA with EMA Cross', overlay: true, multi: true,
  inputs: [
    { key: 'lenMA', title: 'MA length', type: 'int', defval: 10, min: 1 },
    { key: 'lenEMA', title: 'EMA length', type: 'int', defval: 10, min: 1 },
    SRC,
  ],
  compute: (b, i) => {
    const s = source(b, str(i.source, 'close'));
    const m = sma(s, num(i.lenMA, 10)), e = ema(s, num(i.lenEMA, 10));
    return { plots: [{ title: 'MA', values: m, color: C.red }, { title: 'EMA', values: e, color: C.blue }], markers: crossMarkers(m, e, C.green, C.red) };
  },
};

export const ma2LineCross: Spec = {
  type: 'tt.ma-2line-cross', title: 'MovingAvg2Line Cross', overlay: true, multi: true,
  inputs: [
    { key: 'fast', title: 'Fast length', type: 'int', defval: 9, min: 1 },
    { key: 'slow', title: 'Slow length', type: 'int', defval: 18, min: 1 },
    { key: 'maType', title: 'Type', type: 'string', defval: 'SMA', options: MA_TYPES },
    SRC,
  ],
  compute: (b, i) => {
    const s = source(b, str(i.source, 'close'));
    const t = str(i.maType, 'SMA');
    const f = ma(t, s, num(i.fast, 9)), w = ma(t, s, num(i.slow, 18));
    return { plots: [{ title: 'Fast', values: f, color: C.green }, { title: 'Slow', values: w, color: C.red }], markers: crossMarkers(f, w, C.green, C.red) };
  },
};

export const maRibbon: Spec = {
  type: 'tt.ma-ribbon', title: 'Moving Average Ribbon', short: 'MA Ribbon', overlay: true, multi: true,
  inputs: [
    { key: 'maType', title: 'Type', type: 'string', defval: 'EMA', options: MA_TYPES },
    { key: 'l1', title: 'MA 1', type: 'int', defval: 20, min: 1 },
    { key: 'l2', title: 'MA 2', type: 'int', defval: 50, min: 1 },
    { key: 'l3', title: 'MA 3', type: 'int', defval: 100, min: 1 },
    { key: 'l4', title: 'MA 4', type: 'int', defval: 200, min: 1 },
    SRC,
  ],
  compute: (b, i) => {
    const s = source(b, str(i.source, 'close'));
    const t = str(i.maType, 'EMA');
    const cols = ['#f5eb5d', '#f5b771', '#f5b056', '#f57b4e'];
    return { plots: (['l1', 'l2', 'l3', 'l4'] as const).map((k, j) => ({ title: `MA ${j + 1}`, values: ma(t, s, num(i[k], [20, 50, 100, 200][j]!)), color: cols[j]! })) };
  },
};

/** DecisionPoint Price Momentum Oscillator: custom-smoothed ROC(1). */
function csf(src: readonly Num[], len: number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  let sm: number | null = null;
  for (let k = 0; k < src.length; k++) {
    const v = src[k];
    if (v == null) { out[k] = sm; continue; }
    sm = sm == null ? v : (v - sm) * (2 / len) + sm;
    out[k] = sm;
  }
  return out;
}
export const priceMomentumOscillator: Spec = {
  type: 'tt.pmo', title: 'Price Momentum Oscillator', short: 'PMO', overlay: false, multi: true,
  inputs: [
    { key: 'l1', title: '1st smoothing', type: 'int', defval: 35, min: 1 },
    { key: 'l2', title: '2nd smoothing', type: 'int', defval: 20, min: 1 },
    { key: 'sig', title: 'Signal', type: 'int', defval: 10, min: 1 },
  ],
  compute: (b, i) => {
    const r = roc(closes(b), 1);
    const pmo = csf(csf(r, num(i.l1, 35)).map((v) => (v == null ? null : v * 10)), num(i.l2, 20));
    return { plots: [{ title: 'PMO', values: pmo, color: C.blue }, { title: 'Signal', values: ema(pmo, num(i.sig, 10)), color: C.orange }], levels: [{ price: 0 }] };
  },
};

export const pringsSpecialK: Spec = {
  type: 'tt.prings-special-k', title: "Pring's Special K", short: 'Special K', overlay: false,
  inputs: [{ key: 'sig', title: 'Signal', type: 'int', defval: 100, min: 1 }],
  compute: (b, i) => {
    const c = closes(b);
    const parts: Array<[number, number, number]> = [
      [10, 10, 1], [15, 10, 2], [20, 10, 3], [30, 15, 4], [40, 50, 1], [65, 65, 2], [75, 75, 3], [100, 100, 4],
      [195, 130, 1], [265, 130, 2], [390, 130, 3], [530, 195, 4],
    ];
    const comps = parts.map(([r, s, w]) => sma(roc(c, r), s).map((v) => (v == null ? null : v * w)));
    const k = c.map((_, j) => {
      let s = 0;
      for (const p of comps) { const v = p[j]; if (v == null) return null; s += v; }
      return s;
    });
    return { plots: [{ title: 'Special K', values: k, color: C.blue }, { title: 'Signal', values: sma(k, num(i.sig, 100)), color: C.red }], levels: [{ price: 0 }] };
  },
};

export const rciRibbon: Spec = {
  type: 'tt.rci-ribbon', title: 'RCI Ribbon', overlay: false,
  inputs: [
    { key: 'l1', title: 'Short', type: 'int', defval: 10, min: 2 },
    { key: 'l2', title: 'Middle', type: 'int', defval: 30, min: 2 },
    { key: 'l3', title: 'Long', type: 'int', defval: 50, min: 2 },
  ],
  compute: (b, i) => {
    const c = closes(b);
    return {
      plots: [
        { title: 'Short', values: rci(c, num(i.l1, 10)), color: C.red },
        { title: 'Middle', values: rci(c, num(i.l2, 30)), color: C.blue },
        { title: 'Long', values: rci(c, num(i.l3, 50)), color: C.green },
      ],
      levels: [{ price: 80, style: 'dashed' }, { price: 0 }, { price: -80, style: 'dashed' }],
    };
  },
};

export const rsiDivergence: Spec = {
  type: 'tt.rsi-divergence', title: 'RSI Divergence', short: 'RSI Div', overlay: false, multi: true,
  inputs: [
    { key: 'length', title: 'RSI length', type: 'int', defval: 14, min: 2 },
    { key: 'left', title: 'Pivot lookback left', type: 'int', defval: 5, min: 1 },
    { key: 'right', title: 'Pivot lookback right', type: 'int', defval: 5, min: 1 },
    { key: 'maxGap', title: 'Max bars between pivots', type: 'int', defval: 60, min: 5 },
  ],
  compute: (b, i) => {
    const r = rsi(closes(b), num(i.length, 14));
    const left = num(i.left, 5), right = num(i.right, 5), gap = num(i.maxGap, 60);
    const rv = r.map((v) => v ?? 50);
    const markers: Marker[] = [];
    const segs: { x1: number; y1: number; x2: number; y2: number; color: string }[] = [];
    const scan = (high: boolean) => {
      const piv = pivots(rv, left, right, high).filter((k) => r[k] != null);
      for (let j = 1; j < piv.length; j++) {
        const a = piv[j - 1]!, z = piv[j]!;
        if (z - a > gap || z - a < 3) continue;
        const pa = high ? b[a]!.high : b[a]!.low, pz = high ? b[z]!.high : b[z]!.low;
        const ra = r[a] as number, rz = r[z] as number;
        const bear = high && pz > pa && rz < ra; // higher high in price, lower high in RSI
        const bull = !high && pz < pa && rz > ra; // lower low in price, higher low in RSI
        if (bear || bull) {
          const col = bull ? C.green : C.red;
          segs.push({ x1: a, y1: ra, x2: z, y2: rz, color: col });
          markers.push({ index: z, position: bull ? 'belowBar' : 'aboveBar', shape: bull ? 'arrowUp' : 'arrowDown', color: col, text: bull ? 'Bull' : 'Bear' });
        }
      }
    };
    scan(true); scan(false);
    return { plots: [{ title: 'RSI', values: r, color: '#7e57c2' }], levels: [{ price: 70, style: 'dashed' }, { price: 50, style: 'dotted' }, { price: 30, style: 'dashed' }], segs, markers };
  },
};

export const stochMomentumIndex: Spec = {
  type: 'tt.smi', title: 'Stochastic Momentum Index', short: 'SMI', overlay: false, multi: true,
  inputs: [
    { key: 'k', title: '%K length', type: 'int', defval: 10, min: 1 },
    { key: 'd', title: '%D length', type: 'int', defval: 3, min: 1 },
    { key: 'e', title: 'EMA length', type: 'int', defval: 3, min: 1 },
  ],
  compute: (b, i) => {
    const k = num(i.k, 10), d = num(i.d, 3), e = num(i.e, 3);
    const hh = highest(highs(b), k), ll = lowest(lows(b), k);
    const rel = b.map((x, j) => (hh[j] == null ? null : x.close - (hh[j]! + ll[j]!) / 2));
    const rng = hh.map((h, j) => (h == null ? null : h - ll[j]!));
    const num2 = ema(ema(rel, d), d), den = ema(ema(rng, d), d);
    const smi = num2.map((n, j) => (n == null || den[j] == null || den[j] === 0 ? null : (200 * n) / (den[j] as number)));
    return { plots: [{ title: 'SMI', values: smi, color: C.blue }, { title: 'SMI EMA', values: ema(smi, e), color: C.orange }], levels: [{ price: 40, style: 'dashed' }, { price: 0 }, { price: -40, style: 'dashed' }] };
  },
};

export const volatilityStop: Spec = {
  type: 'tt.volatility-stop', title: 'Volatility Stop', short: 'VStop', overlay: true, multi: true,
  inputs: [
    { key: 'length', title: 'Length', type: 'int', defval: 20, min: 2 },
    { key: 'mult', title: 'ATR multiplier', type: 'float', defval: 2, min: 0.1, step: 0.1 },
    SRC,
  ],
  compute: (b, i) => {
    const n = num(i.length, 20), m = num(i.mult, 2);
    const s = source(b, str(i.source, 'close'));
    const a = atr(b, n);
    const out: Num[] = new Array(b.length).fill(null);
    const colors: Array<string | null> = new Array(b.length).fill(null);
    let up = true, maxV = s[0]!, minV = s[0]!, stop = 0, started = false;
    for (let k = 0; k < b.length; k++) {
      const av = a[k];
      if (av == null) continue;
      const v = s[k]!;
      if (!started) { started = true; maxV = minV = v; stop = v - m * av; }
      maxV = Math.max(maxV, v); minV = Math.min(minV, v);
      stop = up ? Math.max(stop, maxV - m * av) : Math.min(stop, minV + m * av);
      const flip = up ? v < stop : v > stop;
      if (flip) { up = !up; maxV = minV = v; stop = up ? v - m * av : v + m * av; }
      out[k] = stop;
      colors[k] = up ? C.green : C.red;
    }
    return { plots: [{ title: 'VStop', values: out, color: C.green, kind: 'cross', colors }] };
  },
};

export const woodiesCci: Spec = {
  type: 'tt.woodies-cci', title: 'Woodies CCI', overlay: false,
  inputs: [
    { key: 'cci', title: 'CCI length', type: 'int', defval: 14, min: 2 },
    { key: 'turbo', title: 'Turbo length', type: 'int', defval: 6, min: 2 },
  ],
  compute: (b, i) => {
    const t = hlc3(b);
    const c = cci(t, num(i.cci, 14)), tc = cci(t, num(i.turbo, 6));
    // bars colored by trend: 6 bars on one side of zero = trend
    const colors = c.map((v, k) => {
      if (v == null) return null;
      let up = 0, dn = 0;
      for (let j = Math.max(0, k - 5); j <= k; j++) { const x = c[j]; if (x == null) continue; if (x > 0) up++; else if (x < 0) dn++; }
      return up === 6 ? C.green : dn === 6 ? C.red : C.gray;
    });
    return {
      plots: [
        { title: 'CCI', values: c, color: C.gray, kind: 'histogram', colors },
        { title: 'CCI line', values: c, color: '#5d606b' },
        { title: 'Turbo CCI', values: tc, color: C.yellow },
      ],
      levels: [{ price: 200, style: 'dotted' }, { price: 100, style: 'dashed' }, { price: 0 }, { price: -100, style: 'dashed' }, { price: -200, style: 'dotted' }],
    };
  },
};

/** TradingView's Linear Regression Curve: the regression line plus a deviation channel
 *  (upper/lower = line + deviation * stdev(source - line) over the same length), each band
 *  switchable, and Pearson's R for the current window. Defaults match TradingView (+2 / -2, on). */
export const linRegCurve: Spec = {
  type: 'tt.linreg-curve', title: 'Linear Regression Curve', short: 'LinReg', overlay: true, multi: true,
  inputs: [
    { key: 'length', title: 'Length', type: 'int', defval: 25, min: 2 },
    { key: 'offset', title: 'Offset', type: 'int', defval: 0, min: 0 },
    SRC,
    { key: 'upperDev', title: 'Upper deviation', type: 'float', defval: 2, step: 0.1 },
    { key: 'lowerDev', title: 'Lower deviation', type: 'float', defval: -2, step: 0.1 },
    { key: 'useUpper', title: 'Use upper deviation', type: 'bool', defval: true },
    { key: 'useLower', title: 'Use lower deviation', type: 'bool', defval: true },
    { key: 'showR', title: "Show Pearson's R", type: 'bool', defval: true },
  ],
  compute: (b, i) => {
    const src = source(b, str(i.source, 'close'));
    const n = Math.max(2, Math.round(num(i.length, 25)));
    const line = linreg(src, n, num(i.offset, 0));
    const dev = stdev(src.map((v, k) => (line[k] == null ? null : v - (line[k] as number))), n);
    const band = (mult: number, on: boolean) =>
      line.map((v, k) => (!on || v == null || dev[k] == null ? null : v + mult * (dev[k] as number)));
    const out: ReturnType<Spec['compute']> = {
      plots: [
        { title: 'Upper', values: band(num(i.upperDev, 2), bool(i.useUpper, true)), color: C.blue },
        { title: 'LinReg', values: line, color: C.blue, width: 2 },
        { title: 'Lower', values: band(num(i.lowerDev, -2), bool(i.useLower, true)), color: C.blue },
      ],
      fills: [{ a: 0, b: 2, color: 'rgba(41,98,255,0.05)' }],
    };
    if (bool(i.showR, true)) {
      const r = pearsonR(src, n);
      if (r != null) out.table = { position: 'top_right', rows: [['Pearson R', r.toFixed(3)]] };
    }
    return out;
  },
};

export const bollingerBars: Spec = {
  type: 'tt.bollinger-bars', title: 'Bollinger Bars', overlay: true, multi: true,
  inputs: [{ key: 'length', title: 'Length', type: 'int', defval: 20, min: 2 }, { key: 'mult', title: 'StdDev', type: 'float', defval: 2, min: 0.1, step: 0.1 }],
  compute: (b, i) => {
    const c = closes(b);
    const n = num(i.length, 20), m = num(i.mult, 2);
    const mid = sma(c, n), sd = stdev(c, n);
    const up = mid.map((v, k) => (v == null || sd[k] == null ? null : v + m * sd[k]!));
    const dn = mid.map((v, k) => (v == null || sd[k] == null ? null : v - m * sd[k]!));
    const colors = b.map((x, k) => (up[k] == null ? null : x.close > up[k]! ? '#00e676' : x.close < dn[k]! ? '#ff1744' : x.close >= x.open ? 'rgba(8,153,129,0.45)' : 'rgba(242,54,69,0.45)'));
    return {
      plots: [{ title: 'Upper', values: up, color: C.blue }, { title: 'Basis', values: mid, color: C.orange }, { title: 'Lower', values: dn, color: C.blue }],
      fills: [{ a: 0, b: 2, color: 'rgba(41,98,255,0.05)' }],
      candles: { colors },
    };
  },
};


/** Indicator on indicator (TradingView lets one indicator's output feed another's source):
 *  a base series (RSI, CCI, ...) with a smoothing, band or regression applied on top. */
export const indicatorOnIndicator: Spec = {
  type: 'tt.indicator-on-indicator', title: 'Indicator on Indicator', short: 'Ind on Ind', overlay: false, multi: true,
  inputs: [
    { key: 'base', title: 'Base indicator', type: 'string', defval: 'RSI', options: ['RSI', 'CCI', 'Momentum', 'ROC', 'ATR', 'Stdev', 'Volume', 'OBV', 'Price'] },
    SRC,
    { key: 'baseLen', title: 'Base length', type: 'int', defval: 14, min: 1, max: 500 },
    { key: 'apply', title: 'Apply', type: 'string', defval: 'EMA', options: [...MA_TYPES, 'Bollinger Bands', 'Stdev', 'Linear regression'] },
    { key: 'applyLen', title: 'Apply length', type: 'int', defval: 9, min: 1, max: 500 },
    { key: 'mult', title: 'Band multiplier', type: 'float', defval: 2, min: 0.1, max: 10, step: 0.1 },
  ],
  compute: (b, i) => {
    const src = source(b, str(i.source, 'close'));
    const n = num(i.baseLen, 14), m = num(i.applyLen, 9), k = num(i.mult, 2);
    const kind = str(i.base, 'RSI');
    let base: Num[];
    switch (kind) {
      case 'CCI': base = cci(src, n); break;
      case 'Momentum': base = src.map((v, j) => (j >= n ? v - src[j - n] : null)); break;
      case 'ROC': base = roc(src, n); break;
      case 'ATR': base = atr(b, n); break;
      case 'Stdev': base = stdev(src, n); break;
      case 'Volume': base = vols(b); break;
      case 'OBV': {
        let acc = 0;
        base = b.map((x, j) => { if (j > 0) acc += x.close > b[j - 1].close ? (x.volume ?? 0) : x.close < b[j - 1].close ? -(x.volume ?? 0) : 0; return acc; });
        break;
      }
      case 'Price': base = src; break;
      default: base = rsi(src, n);
    }
    const apply = str(i.apply, 'EMA');
    const plots: NonNullable<ReturnType<Spec['compute']>['plots']> = [{ title: kind, values: base, color: C.purple }];
    const out: ReturnType<Spec['compute']> = { plots };
    if (apply === 'Bollinger Bands') {
      const mid = sma(base, m), sd = stdev(base, m);
      const up = mid.map((v, j) => (v == null || sd[j] == null ? null : v + k * (sd[j] as number)));
      const lo = mid.map((v, j) => (v == null || sd[j] == null ? null : v - k * (sd[j] as number)));
      plots.push({ title: 'Basis', values: mid, color: C.orange }, { title: 'Upper', values: up, color: C.blue }, { title: 'Lower', values: lo, color: C.blue });
      out.fills = [{ a: 2, b: 3, color: 'rgba(41,98,255,0.08)' }];
    } else if (apply === 'Stdev') {
      plots.push({ title: `Stdev(${m})`, values: stdev(base, m), color: C.orange });
    } else if (apply === 'Linear regression') {
      plots.push({ title: `LinReg(${m})`, values: linreg(base, m), color: C.orange });
    } else {
      plots.push({ title: `${apply}(${m})`, values: ma(apply, base, m), color: C.orange });
    }
    if (kind === 'RSI') out.levels = [{ price: 70, style: 'dashed' }, { price: 50, style: 'dotted' }, { price: 30, style: 'dashed' }];
    if (kind === 'CCI') out.levels = [{ price: 100, style: 'dashed' }, { price: 0, style: 'dotted' }, { price: -100, style: 'dashed' }];
    return out;
  },
};

export const OSCILLATOR_SPECS: Spec[] = [indicatorOnIndicator, bollingerBars, 
  averagePrice, medianPrice, typicalPrice, aroonOscillator, bbTrend, maEmaCross, ma2LineCross, maRibbon,
  priceMomentumOscillator, pringsSpecialK, rciRibbon, rsiDivergence, stochMomentumIndex, volatilityStop, woodiesCci,
  linRegCurve,
];
