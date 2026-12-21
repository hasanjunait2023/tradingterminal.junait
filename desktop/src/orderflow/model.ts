// Order-flow state on the UI side: merges the engine's snapshot and pushes. Pure, so it is unit-tested.

export interface FpBar {
  t: number; o: number; h: number; l: number; c: number;
  volume: number; delta: number; trades: number; max_delta: number; min_delta: number;
  poc: number | null;
  rows: number[]; // flat [price, bidVol, askVol, ...]
}
export interface HeatCol { t: number; base: number; step: number; sizes: number[] }
export interface Dot { t: number; price: number; qty: number; buy: boolean }
export interface BookSide { prices: number[]; sizes: number[] }

export class OrderFlowModel {
  key = '';
  step = 1;
  barMs = 60_000;
  bars: FpBar[] = [];
  heat: HeatCol[] = [];
  heatEveryMs = 500;
  dots: Dot[] = [];
  bids: BookSide = { prices: [], sizes: [] };
  asks: BookSide = { prices: [], sizes: [] };
  profile = new Map<number, [number, number]>(); // session traded volume at price
  cvd = 0;
  cvdLine: [number, number][] = [];
  bigTrade = 0;
  last = NaN;
  lastTime = 0;
  status = '';
  detail = '';
  version = 0; // bumps on every change, the renderer redraws when it moves

  static MAX_BARS = 600;
  static MAX_HEAT = 2400;
  static MAX_DOTS = 6000;
  static MAX_CVD = 4000;

  load(st: any) {
    this.key = st.key;
    this.status = st.status; this.detail = st.detail || '';
    this.heatEveryMs = st.heat_every_ms || 500;
    this.bigTrade = st.big_trade || 0;
    const fp = st.footprint;
    if (fp) {
      this.step = fp.step; this.barMs = fp.bar_ms; this.cvd = fp.cvd;
      this.bars = fp.bars.slice(-OrderFlowModel.MAX_BARS);
      this.cvdLine = fp.cvd_points.map((p: number[]) => [p[0] + this.barMs, p[1]] as [number, number]);
      this.profile.clear();
      for (let i = 0; i + 2 < fp.profile.length; i += 3) this.profile.set(fp.profile[i], [fp.profile[i + 1], fp.profile[i + 2]]);
      const lb = this.bars[this.bars.length - 1];
      if (lb) { this.last = lb.c; this.lastTime = lb.t; }
    }
    this.heat = (st.heatmap || []).map((c: any[]) => ({ t: c[0], base: c[1], step: c[2], sizes: c[3] }));
    this.setBook(st.book);
    this.dots = [];
    this.version++;
  }

  setBook(b: { bids: number[]; asks: number[] } | undefined) {
    if (!b) return;
    const split = (flat: number[]): BookSide => {
      const prices: number[] = [], sizes: number[] = [];
      for (let i = 0; i + 1 < flat.length; i += 2) { prices.push(flat[i]); sizes.push(flat[i + 1]); }
      return { prices, sizes };
    };
    this.bids = split(b.bids); this.asks = split(b.asks);
  }

  /** Applies one engine push ({type:'of', key, ...}). Returns false if it is for another stream. */
  apply(ev: any): boolean {
    if (ev.key !== this.key) return false;
    if (ev.status) { this.status = ev.status; this.detail = ev.detail || ''; }
    if (ev.book) this.setBook(ev.book);
    if (ev.col) {
      this.heat.push({ t: ev.col[0], base: ev.col[1], step: ev.col[2], sizes: ev.col[3] });
      if (this.heat.length > OrderFlowModel.MAX_HEAT) this.heat.splice(0, this.heat.length - OrderFlowModel.MAX_HEAT);
    }
    if (ev.trades?.length) this.addTrades(ev.trades);
    for (const b of ev.closed || []) this.upsertBar(b);
    if (ev.bar) this.upsertBar(ev.bar);
    if (typeof ev.cvd === 'number') {
      this.cvd = ev.cvd;
      this.cvdLine.push([Date.now(), ev.cvd]);
      if (this.cvdLine.length > OrderFlowModel.MAX_CVD) this.cvdLine.splice(0, this.cvdLine.length - OrderFlowModel.MAX_CVD);
    }
    this.version++;
    return true;
  }

  private addTrades(trades: number[][]) {
    // One dot per side per push, at the volume-weighted price: readable and cheap to draw.
    const agg = [{ q: 0, pq: 0, t: 0 }, { q: 0, pq: 0, t: 0 }];
    for (const [t, p, q, b] of trades) {
      const a = agg[b ? 1 : 0];
      a.q += q; a.pq += p * q; a.t = Math.max(a.t, t);
      const r = this.profile.get(this.rowOf(p)) || [0, 0];
      r[b ? 1 : 0] += q;
      this.profile.set(this.rowOf(p), r);
      if (t >= this.lastTime) { this.last = p; this.lastTime = t; }
    }
    agg.forEach((a, i) => { if (a.q > 0) this.dots.push({ t: a.t, price: a.pq / a.q, qty: a.q, buy: i === 1 }); });
    if (this.dots.length > OrderFlowModel.MAX_DOTS) this.dots.splice(0, this.dots.length - OrderFlowModel.MAX_DOTS);
  }

  private upsertBar(b: FpBar) {
    const n = this.bars.length;
    if (n && this.bars[n - 1].t === b.t) this.bars[n - 1] = b;
    else if (!n || b.t > this.bars[n - 1].t) {
      this.bars.push(b);
      if (this.bars.length > OrderFlowModel.MAX_BARS) this.bars.splice(0, this.bars.length - OrderFlowModel.MAX_BARS);
    } else {
      const i = this.bars.findIndex((x) => x.t === b.t);
      if (i >= 0) this.bars[i] = b;
    }
  }

  rowOf(price: number) {
    return Math.round(Math.floor(price / this.step + 1e-9) * this.step * 1e10) / 1e10;
  }

  /** Book sizes grouped into rows of `step`. */
  groupedBook(): { bids: Map<number, number>; asks: Map<number, number> } {
    const g = (s: BookSide) => {
      const m = new Map<number, number>();
      for (let i = 0; i < s.prices.length; i++) { const r = this.rowOf(s.prices[i]); m.set(r, (m.get(r) || 0) + s.sizes[i]); }
      return m;
    };
    return { bids: g(this.bids), asks: g(this.asks) };
  }
}

/** Diagonal imbalance (ATAS/Sierra convention): ask volume at a row vs bid volume one row below,
 *  and bid volume at a row vs ask volume one row above. Returns rows flagged per side. */
export function imbalances(bar: FpBar, step: number, ratio = 3, minVol = 0): { buy: Set<number>; sell: Set<number> } {
  const rows = new Map<number, [number, number]>();
  for (let i = 0; i + 2 < bar.rows.length; i += 3) rows.set(key(bar.rows[i]), [bar.rows[i + 1], bar.rows[i + 2]]);
  const buy = new Set<number>(), sell = new Set<number>();
  for (const [p, [, ask]] of rows) {
    const below = rows.get(key(p - step))?.[0] ?? 0;
    if (ask > minVol && ask >= ratio * below) buy.add(p); // an empty opposite row counts as an imbalance
  }
  for (const [p, [bid]] of rows) {
    const above = rows.get(key(p + step))?.[1] ?? 0;
    if (bid > minVol && bid >= ratio * above) sell.add(p);
  }
  return { buy, sell };
}

function key(p: number) { return Math.round(p * 1e10) / 1e10; }

/** 256-entry heatmap palette: transparent dark blue through cyan and yellow to white. */
export function heatPalette(): Uint8ClampedArray {
  const stops: [number, number, number, number, number][] = [
    [0, 8, 12, 30, 0], [0.15, 10, 40, 110, 200], [0.4, 0, 160, 200, 230], [0.7, 240, 220, 40, 245], [1, 255, 255, 255, 255],
  ];
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let k = 0;
    while (k < stops.length - 2 && x > stops[k + 1][0]) k++;
    const [x0, r0, g0, b0, a0] = stops[k], [x1, r1, g1, b1, a1] = stops[k + 1];
    const f = (x - x0) / (x1 - x0 || 1);
    lut.set([r0 + (r1 - r0) * f, g0 + (g1 - g0) * f, b0 + (b1 - b0) * f, a0 + (a1 - a0) * f], i * 4);
  }
  return lut;
}

/** A size that most visible cells stay under, for colour scaling (robust to one huge wall). */
export function percentile(values: number[], q: number): number {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  if (!v.length) return 1;
  return v[Math.min(v.length - 1, Math.floor(q * v.length))];
}

export function fmtQty(q: number): string {
  if (q >= 1e6) return (q / 1e6).toFixed(1) + 'M';
  if (q >= 1e4) return (q / 1e3).toFixed(0) + 'K';
  if (q >= 1000) return (q / 1e3).toFixed(1) + 'K';
  if (q >= 100) return q.toFixed(0);
  if (q >= 10) return q.toFixed(1);
  if (q >= 1) return q.toFixed(2);
  return q.toFixed(3);
}

export function decimalsFor(step: number) {
  return Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) - 1e-9)));
}
