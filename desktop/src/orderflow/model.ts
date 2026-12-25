// Order-flow state on the UI side: merges the engine's snapshot and pushes. Pure, so it is unit-tested.
import type { Analytics } from './analytics.ts';
import { SmartTape } from './smartTape.ts';

export interface FpBar {
  t: number; o: number; h: number; l: number; c: number;
  volume: number; delta: number; trades: number; max_delta: number; min_delta: number;
  poc: number | null;
  rows: number[]; // flat [price, bidVol, askVol, ...]
}
export interface HeatCol { t: number; base: number; step: number; sizes: number[]; depth?: number[]; pre?: boolean; preProxy?: boolean } // depth: [mid, bidTotal, askTotal] in band; pre: preloaded recorded column, not live-sampled; preProxy: that recorded book is a futures proxy (Rithmic), not spot/FX
export interface HeatPreload { kind: string; session: string; cols: number; fromMs: number; toMs: number; proxy: boolean; source: string; symbol: string; label: string }

/** Panel-bar badge for the preload prime: remaining held preloaded columns, or
 *  null once they have all aged out (the badge clears instead of showing the
 *  initial prime count forever). Proxy primes keep their futures wording. */
export function preloadBadgeLabel(colsLeft: number, preload?: HeatPreload | null): string | null {
  if (colsLeft <= 0) return null;
  return preload?.proxy
    ? `+${colsLeft} preloaded recorded proxy cols (${preload.symbol} futures)`
    : `+${colsLeft} preloaded recorded cols`;
}
export interface Dot { t: number; price: number; qty: number; buy: boolean }
export interface BookSide { prices: number[]; sizes: number[] }
export interface ReplayClockView { now: number; at: number; speed: number; paused: boolean } // session ms at wall ms `at`
export interface Liq { t: number; price: number; qty: number; side: 'BUY' | 'SELL' } // SELL: a long was liquidated

export class OrderFlowModel {
  key = '';
  step = 1;
  barMs = 60_000;
  bars: FpBar[] = [];
  heat: HeatCol[] = [];
  heatEveryMs = 500;
  /** Recorded depth-history columns the engine primed at open (sampled before this
   *  panel opened; proxy=true when the recorded book is the Rithmic futures proxy
   *  for FX/gold spot, never a spot book). Null when the heatmap is live-only. */
  preload: HeatPreload | null = null;
  /** Preloaded columns still held in `heat` (the badge count). Maintained in
   *  ingestCol as columns splice out / are replaced — preload.cols is the
   *  initial prime size and goes stale as live columns age the prime out. */
  preloadColsLeft = 0;
  dots: Dot[] = [];
  liqs: Liq[] = [];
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
  /** Bumps on every snapshot load (open, reconnect, replay reset/seek, symbol switch):
   *  a flush that swaps the columns behind identical endpoints must still invalidate
   *  the renderer's raster/scale caches (see heatStaleModel.ts). */
  generation = 0;
  /** Bumps on every heat-column push or in-place replace (duplicate-time resend). */
  heatRev = 0;
  /** Wall time the last snapshot/push was applied; 0 = nothing yet. The panel ages
   *  this (and the newest column) to label a silently stalled stream STALE instead
   *  of leaving the engine-reported "live" over frozen data. */
  lastPushWallMs = 0;
  /** Replay clock (session time) while a recorded session plays; null for live data. */
  clock: ReplayClockView | null = null;
  /** Footprint analytics from the engine (stacked imbalances, naked POCs, walls, absorption). */
  analytics: Analytics | null = null;
  /** Smart Tape: clustered/filtered prints + speed, fed from the same trade pushes (bounded). */
  tape = new SmartTape();

  /** "Now" for the time axis: wall time live, session time in a replay. */
  nowMs(wall = Date.now()): number {
    const c = this.clock;
    if (!c) return wall;
    return c.paused ? c.now : c.now + (wall - c.at) * c.speed;
  }

  static MAX_BARS = 600;
  static MAX_HEAT = 3600; // 30 min of 500 ms columns held live (engine snapshot seeds up to its 1200-col cap, incl. preloaded recorded columns)
  static MAX_DOTS = 6000;
  static MAX_CVD = 4000;
  static MAX_LIQS = 2000;
  // Session profile rows: a long session at a fine step visits ever more prices, so the map is
  // capped (lowest-volume rows evicted first, in batches — see trimProfile). 8192 rows is far
  // beyond a normal session's traded range at the engine's chosen step, and ~1 MB worst case.
  static MAX_PROFILE_ROWS = 8192;
  // Book levels per side: the engine pushes top(80); 1000 (the recorder's depth) leaves generous
  // headroom while bounding a malformed/runaway snapshot. Nearest-to-touch levels are kept.
  static MAX_BOOK_LEVELS = 1000;
  // Heat column sizes: engine grid is 2*rows+1 with rows <= 400 (routes.py), so <= 801 legit.
  static MAX_HEAT_SIZES = 1024;
  // Footprint rows in one bar (flat triples): range/step can explode at a tiny step; keep the
  // highest-volume rows. A normal bar touches far fewer than 4096 rows.
  static MAX_BAR_ROWS = 4096;

  load(st: any, wallMs = Date.now()) {
    this.generation++;
    this.heatRev++;
    this.lastPushWallMs = wallMs;
    this.key = st.key;
    this.status = st.status; this.detail = st.detail || '';
    this.heatEveryMs = st.heat_every_ms || 500;
    this.bigTrade = st.big_trade || 0;
    const fp = st.footprint;
    if (fp) {
      this.step = fp.step; this.barMs = fp.bar_ms; this.cvd = fp.cvd;
      this.bars = fp.bars.slice(-OrderFlowModel.MAX_BARS).map(capBarRows);
      this.cvdLine = fp.cvd_points.slice(-OrderFlowModel.MAX_CVD).map((p: number[]) => [p[0] + this.barMs, p[1]] as [number, number]);
      this.profile.clear();
      for (let i = 0; i + 2 < fp.profile.length; i += 3) this.profile.set(fp.profile[i], [fp.profile[i + 1], fp.profile[i + 2]]);
      const lb = this.bars[this.bars.length - 1];
      if (lb) { this.last = lb.c; this.lastTime = lb.t; }
      this.trimProfile(OrderFlowModel.MAX_PROFILE_ROWS);
    }
    const hp = st.heat_preload;
    this.preload = hp && Number.isFinite(hp.to_ms) && Number.isFinite(hp.from_ms)
      ? { kind: String(hp.kind || 'recorded'), session: String(hp.session || ''),
          cols: Number(hp.cols) || 0, fromMs: hp.from_ms, toMs: hp.to_ms,
          proxy: hp.proxy === true || hp.kind === 'recorded-proxy',
          source: String(hp.source || ''), symbol: String(hp.symbol || ''),
          label: String(hp.label || '') }
      : null;
    this.heat = [];
    this.preloadColsLeft = 0;
    for (const c of (st.heatmap || []).slice(-OrderFlowModel.MAX_HEAT)) {
      // Columns at/before the preload horizon are the recorded prime; anything
      // newer in the snapshot was live-sampled by the already-running stream.
      const pre = this.preload !== null && c[0] <= this.preload.toMs;
      this.ingestCol({ t: c[0], base: c[1], step: c[2], sizes: capSizes(c[3]), depth: c[4], ...(pre ? { pre: true, ...(this.preload!.proxy ? { preProxy: true } : {}) } : {}) });
    }
    this.setBook(st.book);
    this.dots = [];
    this.tape.reset(this.bigTrade, this.step);
    this.liqs = (st.liquidations || []).slice(-OrderFlowModel.MAX_LIQS).map((l: any[]) => ({ t: l[0], price: l[1], qty: l[2], side: l[3] }));
    this.version++;
  }

  bookVersion = 0;
  private groupedCache: { v: number; step: number; g: { bids: Map<number, number>; asks: Map<number, number> } } | null = null;

  setBook(b: { bids: number[]; asks: number[] } | undefined) {
    if (!b) return;
    this.bookVersion++;
    // Within the cap the engine's order is kept exactly; only an over-cap side is sorted
    // (nearest to touch first) and cut, so visible behaviour is unchanged in normal use.
    const split = (flat: number[], bidSide: boolean): BookSide => {
      const n = Math.floor(flat.length / 2), cap = OrderFlowModel.MAX_BOOK_LEVELS;
      if (n > cap) {
        const pairs: [number, number][] = [];
        for (let i = 0; i < n; i++) pairs.push([flat[i * 2], flat[i * 2 + 1]]);
        pairs.sort((x, y) => (bidSide ? y[0] - x[0] : x[0] - y[0]));
        pairs.length = cap;
        return { prices: pairs.map((p) => p[0]), sizes: pairs.map((p) => p[1]) };
      }
      const prices = new Array<number>(n), sizes = new Array<number>(n);
      for (let i = 0; i < n; i++) { prices[i] = flat[i * 2]; sizes[i] = flat[i * 2 + 1]; }
      return { prices, sizes };
    };
    this.bids = split(b.bids, true); this.asks = split(b.asks, false);
  }

  /** Evict lowest-volume profile rows down to `limit` (ties: farthest from last price first).
   *  Only runs on overflow, and live trims batch down to 90% of the cap, so the sort is
   *  amortised over hundreds of new rows — never per tick. High-volume (POC/value) rows stay. */
  private trimProfile(limit: number) {
    if (this.profile.size <= limit) return;
    const last = this.last;
    const rows = [...this.profile.entries()].sort((a, b) => {
      const d = (a[1][0] + a[1][1]) - (b[1][0] + b[1][1]);
      if (d) return d;
      return Number.isFinite(last) ? Math.abs(b[0] - last) - Math.abs(a[0] - last) : b[0] - a[0];
    });
    for (let i = 0, drop = this.profile.size - limit; i < drop; i++) this.profile.delete(rows[i][0]);
  }

  /** One heat column, keeping `heat` strictly time-sorted — visibleRange/heatRuns
   *  binary-search it, so a single out-of-order column from an overload flush/resend
   *  would corrupt the visible window (blank/frozen heatmap) until it scrolled out.
   *  A duplicate-time resend replaces in place (newest sizes win, heatRev bumps so
   *  the raster cache cannot keep painting the pre-flush column); an older column
   *  is dropped, never inserted. Returns true when the column was kept. */
  ingestCol(col: HeatCol): boolean {
    if (!Number.isFinite(col.t)) return false; // NaN time would break the sorted window
    const last = this.heat[this.heat.length - 1];
    if (last && col.t < last.t) return false;
    if (last && col.t === last.t) {
      if (last.pre && !col.pre) this.preloadColsLeft--;
      else if (!last.pre && col.pre) this.preloadColsLeft++;
      this.heat[this.heat.length - 1] = col;
    } else {
      this.heat.push(col);
      if (col.pre) this.preloadColsLeft++;
      if (this.heat.length > OrderFlowModel.MAX_HEAT) {
        // Each column is counted once on the way out, so this stays amortised O(1).
        for (const gone of this.heat.splice(0, this.heat.length - OrderFlowModel.MAX_HEAT)) {
          if (gone.pre) this.preloadColsLeft--;
        }
      }
    }
    this.heatRev++;
    return true;
  }

  /** Applies one engine push ({type:'of', key, ...}). Returns false if it is for another stream. */
  apply(ev: any, wallMs = Date.now()): boolean {
    if (ev.key !== this.key) return false;
    if (ev.reset) { this.load(ev.reset, wallMs); return true; } // a replay seek rebuilt the stream
    this.lastPushWallMs = wallMs;
    if (ev.status) { this.status = ev.status; this.detail = ev.detail || ''; }
    if (ev.book) this.setBook(ev.book);
    if (ev.col) {
      this.ingestCol({ t: ev.col[0], base: ev.col[1], step: ev.col[2], sizes: capSizes(ev.col[3]), depth: ev.col[4] });
    }
    if (ev.cols?.length) { // a replay pushes heatmap columns sampled in session time, in batches
      for (const c of ev.cols) this.ingestCol({ t: c[0], base: c[1], step: c[2], sizes: capSizes(c[3]), depth: c[4] });
    }
    if (ev.trades?.length) this.addTrades(ev.trades);
    for (const l of ev.liq || []) this.liqs.push({ t: l[0], price: l[1], qty: l[2], side: l[3] });
    if (this.liqs.length > OrderFlowModel.MAX_LIQS) this.liqs.splice(0, this.liqs.length - OrderFlowModel.MAX_LIQS);
    for (const b of ev.closed || []) this.upsertBar(b);
    if (ev.bar) this.upsertBar(ev.bar);
    if (typeof ev.cvd === 'number') {
      this.cvd = ev.cvd;
      this.cvdLine.push([this.nowMs(), ev.cvd]);
      if (this.cvdLine.length > OrderFlowModel.MAX_CVD) this.cvdLine.splice(0, this.cvdLine.length - OrderFlowModel.MAX_CVD);
    }
    this.version++;
    return true;
  }

  private addTrades(trades: number[][]) {
    if (this.tape.bigTrade !== this.bigTrade || this.tape.step !== this.step) {
      this.tape.bigTrade = this.bigTrade; this.tape.step = this.step;
    }
    this.tape.ingest(trades);
    // One dot per side per push, at the volume-weighted price: readable and cheap to draw.
    const agg = [{ q: 0, pq: 0, t: 0 }, { q: 0, pq: 0, t: 0 }];
    for (const [t, p, q, b] of trades) {
      const a = agg[b ? 1 : 0];
      a.q += q; a.pq += p * q; a.t = Math.max(a.t, t);
      const row = this.rowOf(p);
      const r = this.profile.get(row) || [0, 0];
      r[b ? 1 : 0] += q;
      this.profile.set(row, r);
      if (t >= this.lastTime) { this.last = p; this.lastTime = t; }
    }
    // Batch-trim to 90% on overflow so a price exploring new rows does not sort per push.
    if (this.profile.size > OrderFlowModel.MAX_PROFILE_ROWS) {
      this.trimProfile(Math.floor(OrderFlowModel.MAX_PROFILE_ROWS * 0.9));
    }
    agg.forEach((a, i) => { if (a.q > 0) this.dots.push({ t: a.t, price: a.pq / a.q, qty: a.q, buy: i === 1 }); });
    if (this.dots.length > OrderFlowModel.MAX_DOTS) this.dots.splice(0, this.dots.length - OrderFlowModel.MAX_DOTS);
  }

  private upsertBar(raw: FpBar) {
    const b = capBarRows(raw);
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
    // cached per book push: DOM + hover ask every frame, the book changes ~10x/s
    const hit = this.groupedCache;
    if (hit && hit.v === this.bookVersion && hit.step === this.step) return hit.g;
    const g = (s: BookSide) => {
      const m = new Map<number, number>();
      for (let i = 0; i < s.prices.length; i++) { const r = this.rowOf(s.prices[i]); m.set(r, (m.get(r) || 0) + s.sizes[i]); }
      return m;
    };
    const out = { bids: g(this.bids), asks: g(this.asks) };
    this.groupedCache = { v: this.bookVersion, step: this.step, g: out };
    return out;
  }
}

/** Heat sizes capped without copying when already within the cap (the normal path). */
function capSizes(sizes: number[]): number[] {
  return sizes && sizes.length > OrderFlowModel.MAX_HEAT_SIZES ? sizes.slice(0, OrderFlowModel.MAX_HEAT_SIZES) : sizes;
}

/** Bar rows capped to the highest-volume rows (price-sorted, as the engine emits them);
 *  within the cap the bar object is returned untouched, so no per-push copy in normal use. */
function capBarRows(b: FpBar): FpBar {
  const cap = OrderFlowModel.MAX_BAR_ROWS;
  if (!b.rows || b.rows.length <= cap * 3) return b;
  const rows: [number, number, number][] = [];
  for (let i = 0; i + 2 < b.rows.length; i += 3) rows.push([b.rows[i], b.rows[i + 1], b.rows[i + 2]]);
  rows.sort((x, y) => (y[1] + y[2]) - (x[1] + x[2]));
  rows.length = cap;
  rows.sort((x, y) => x[0] - y[0]);
  return { ...b, rows: rows.flatMap((r) => r) };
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

export interface TpoProfile {
  day: number;                          // UTC day start, ms
  rows: Map<number, number[]>;          // row price -> period indexes that traded there
  periods: number;                      // number of periods in this day so far
  poc: number | null;
  vaLow: number | null; vaHigh: number | null; // 70% value area (by TPO count)
  ibLow: number | null; ibHigh: number | null; // initial balance: the first two periods
}

/** Market profile (TPO) per UTC day from footprint bars: each period marks every row it traded at. */
export function tpoProfiles(bars: FpBar[], step: number, periodMs = 30 * 60_000, dayMs = 86_400_000): TpoProfile[] {
  const byDay = new Map<number, TpoProfile>();
  for (const b of bars) {
    const day = b.t - (b.t % dayMs);
    const per = Math.floor((b.t - day) / periodMs);
    let p = byDay.get(day);
    if (!p) { p = { day, rows: new Map(), periods: 0, poc: null, vaLow: null, vaHigh: null, ibLow: null, ibHigh: null }; byDay.set(day, p); }
    p.periods = Math.max(p.periods, per + 1);
    for (let i = 0; i + 2 < b.rows.length; i += 3) {
      if (b.rows[i + 1] + b.rows[i + 2] <= 0) continue;
      const price = b.rows[i];
      const list = p.rows.get(price) || [];
      if (!list.includes(per)) list.push(per);
      p.rows.set(price, list);
      if (per < 2) { p.ibLow = p.ibLow == null ? price : Math.min(p.ibLow, price); p.ibHigh = p.ibHigh == null ? price : Math.max(p.ibHigh, price); }
    }
  }
  for (const p of byDay.values()) {
    const prices = [...p.rows.keys()].sort((a, b) => a - b);
    if (!prices.length) continue;
    const mid = (prices[0] + prices[prices.length - 1]) / 2;
    // POC: most TPOs; ties go to the row nearest the middle of the range
    let poc = prices[0];
    for (const x of prices) {
      const n = p.rows.get(x)!.length, best = p.rows.get(poc)!.length;
      if (n > best || (n === best && Math.abs(x - mid) < Math.abs(poc - mid))) poc = x;
    }
    const total = prices.reduce((a, x) => a + p.rows.get(x)!.length, 0);
    let lo = prices.indexOf(poc), hi = lo, acc = p.rows.get(poc)!.length;
    while (acc < total * 0.7 && (lo > 0 || hi < prices.length - 1)) {
      const up = hi < prices.length - 1 ? p.rows.get(prices[hi + 1])!.length : -1;
      const dn = lo > 0 ? p.rows.get(prices[lo - 1])!.length : -1;
      if (up >= dn) { hi++; acc += up; } else { lo--; acc += dn; }
    }
    p.poc = poc; p.vaLow = prices[lo]; p.vaHigh = prices[hi];
    void step;
  }
  return [...byDay.values()].sort((a, b) => a.day - b.day);
}

export const TPO_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
