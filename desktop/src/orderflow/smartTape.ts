// Smart Tape (ATAS-style filtered time & sales): only the prints that matter, clustered, with
// big/huge flags, absorption hints and a tape-speed gauge. Pure and bounded — ingest is O(1)
// amortised per trade, buffers are capped, and the panel paints it on the same canvas/raf as the
// heatmap, so a fast crypto stream never becomes React state or an unbounded list.
//
// Honesty rules: every print here is a REAL executed trade on the named venue. When the flow
// instrument is a proxy for the chart symbol (BTCUSD chart -> Binance BTCUSDT perp, XAUUSD -> GC
// futures) the label says so; tape prices are venue prices, never broker/order prices. Absorption
// is a hint ("abs?"), not a fact: heavy aggressive volume at one row while price fails to progress
// through it. The engine's footprint absorption overlay remains the bar-level check.

export interface TapeSettings {
  /** show prints/clusters with qty >= minMult x big-trade size (0 = everything clustered) */
  minMult: number;
  /** absolute floor in qty units; 0 = off. Combines with minMult (both must pass when set). */
  minQty: number;
  side: 'all' | 'buy' | 'sell';
  /** merge consecutive same-side prints at the same row within this many ms (ATAS aggregation) */
  clusterMs: number;
  /** only absorption-flagged entries */
  absorptionOnly: boolean;
  /** absorption: aggressive qty at one row within absWindowMs >= absMult x big size, price held */
  absMult: number;
  absWindowMs: number;
}

export const TAPE_DEFAULT: TapeSettings = {
  minMult: 1, minQty: 0, side: 'all', clusterMs: 250, absorptionOnly: false,
  absMult: 4, absWindowMs: 3000,
};

const clamp = (x: unknown, lo: number, hi: number, d: number) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/** Settings from storage, every field checked (old/hand-edited values fall back to defaults). */
export function parseTapeSettings(raw: string | null): TapeSettings {
  let o: any = {};
  try { o = raw ? JSON.parse(raw) : {}; } catch { o = {}; }
  if (!o || typeof o !== 'object') o = {};
  const d = TAPE_DEFAULT;
  return {
    minMult: clamp(o.minMult, 0, 100, d.minMult),
    minQty: clamp(o.minQty, 0, 1e12, d.minQty),
    side: ['all', 'buy', 'sell'].includes(o.side) ? o.side : d.side,
    clusterMs: Math.round(clamp(o.clusterMs, 0, 5000, d.clusterMs)),
    absorptionOnly: o.absorptionOnly === true,
    absMult: clamp(o.absMult, 1, 100, d.absMult),
    absWindowMs: Math.round(clamp(o.absWindowMs, 250, 60_000, d.absWindowMs)),
  };
}

export interface TapeEntry {
  t: number;          // last print time in the cluster, ms
  t0: number;         // first print time
  price: number;      // volume-weighted price of the cluster
  row: number;        // footprint row (low edge) the cluster sits in
  qty: number;
  buy: boolean;       // aggressor side: true = market buy lifting the ask
  n: number;          // prints merged into this cluster
  /** qty / big-trade size; 0 when the stream has no big-trade size yet */
  mult: number;
  big: boolean;       // mult >= 1
  huge: boolean;      // mult >= 3
  absorption: boolean;
}

export interface TapeSpeed {
  /** prints per second over the last 1s / 5s, and qty per second over the last 5s */
  tps1: number; tps5: number; qps5: number;
  /** tps1 against the trailing 30s average (1 = normal); 0 until a baseline exists */
  ratio: number;
  burst: boolean;
}

const MAX_ENTRIES = 600;      // clustered entries kept (newest); painting shows ~60
const MAX_SPEED_PTS = 20000;  // raw print timestamps for the speed windows (30s of a wild stream)
const ABS_COOLDOWN_MS = 10_000;
const MAX_ROW_MAP = 512;      // distinct rows tracked for absorption / cooldowns (hard cap, batch-evicted)

interface RowFlow { t: number; qty: number; buy: boolean } // one aggressive print, for absorption
interface RowAgg { list: RowFlow[]; head: number; buy: number; sell: number } // running sums + head index: O(1) per print, no array shifting

export class SmartTape {
  settings: TapeSettings = { ...TAPE_DEFAULT };
  /** engine big-trade size (p99.5 of the seed history); 0 = unknown yet */
  bigTrade = 0;
  step = 1;
  entries: TapeEntry[] = []; // oldest -> newest
  private speedPts: { t: number; q: number; cum: number }[] = []; // cum = running qty, for O(log n) windows
  private speedHead = 0;
  private rowFlow = new Map<number, RowAgg>();
  private absFiredAt = new Map<number, number>();
  private lastPrice = NaN;
  version = 0;

  reset(bigTrade = 0, step = 1) {
    this.bigTrade = bigTrade > 0 ? bigTrade : 0;
    this.step = step > 0 ? step : 1;
    this.entries = [];
    this.speedPts = [];
    this.speedHead = 0;
    this.rowFlow.clear();
    this.absFiredAt.clear();
    this.lastPrice = NaN;
    this.version++;
  }

  private rowOf(price: number) {
    return Math.round(Math.floor(price / this.step + 1e-9) * this.step * 1e10) / 1e10;
  }

  /** Feed raw engine trades: [timeMs, price, qty, buy?1:0][]. Bounded work per print. */
  ingest(trades: number[][]) {
    const s = this.settings;
    for (const tr of trades) {
      const [t, p, q, b] = tr;
      if (!(t > 0) || !(p > 0) || !(q > 0)) continue;
      const buy = !!b;
      this.lastPrice = p;
      this.speedPts.push({ t, q, cum: (this.speedPts[this.speedPts.length - 1]?.cum ?? 0) + q });
      const row = this.rowOf(p);
      const absorbed = this.checkAbsorption(t, row, q, buy);
      const last = this.entries[this.entries.length - 1];
      if (last && s.clusterMs > 0 && last.buy === buy && last.row === row && t - last.t <= s.clusterMs && t >= last.t) {
        last.price = (last.price * last.qty + p * q) / (last.qty + q);
        last.qty += q;
        last.n++;
        last.t = t;
        last.absorption = last.absorption || absorbed;
        this.classify(last);
      } else {
        const e: TapeEntry = {
          t, t0: t, price: p, row, qty: q, buy, n: 1,
          mult: 0, big: false, huge: false, absorption: absorbed,
        };
        this.classify(e);
        this.entries.push(e);
      }
    }
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    if (this.speedPts.length - this.speedHead > MAX_SPEED_PTS) this.speedHead = this.speedPts.length - MAX_SPEED_PTS;
    if (this.speedHead > 4096) { this.speedPts = this.speedPts.slice(this.speedHead); this.speedHead = 0; }
    if (trades.length) this.version++;
  }

  private classify(e: TapeEntry) {
    e.mult = this.bigTrade > 0 ? e.qty / this.bigTrade : 0;
    e.big = e.mult >= 1;
    e.huge = e.mult >= 3;
  }

  /**
   * Absorption hint: aggressive volume piling into one row inside the window while the last price
   * has not progressed through that row (buyers absorbed at the ask row / sellers at the bid row).
   * Fires once per row per cooldown so a defended level reads as one event, not fifty.
   */
  private checkAbsorption(t: number, row: number, q: number, buy: boolean): boolean {
    const s = this.settings;
    let ra = this.rowFlow.get(row);
    if (!ra) { ra = { list: [], head: 0, buy: 0, sell: 0 }; this.rowFlow.set(row, ra); }
    ra.list.push({ t, qty: q, buy });
    if (buy) ra.buy += q; else ra.sell += q;
    const cut = t - s.absWindowMs;
    while (ra.head < ra.list.length && ra.list[ra.head].t < cut) {
      const f = ra.list[ra.head++];
      if (f.buy) ra.buy -= f.qty; else ra.sell -= f.qty;
    }
    if (ra.head > 1024 && ra.head * 2 > ra.list.length) { ra.list = ra.list.slice(ra.head); ra.head = 0; }
    if (this.rowFlow.size > MAX_ROW_MAP) { // bound memory on a runaway stream: stale rows first,
      for (const [r, a] of this.rowFlow) if (a.head >= a.list.length || a.list[a.list.length - 1].t < cut) this.rowFlow.delete(r);
      // then, if every row is still fresh (price sprinting through new rows), evict the
      // least-recently-active down to 7/8 of the cap so this sort stays amortised.
      if (this.rowFlow.size > MAX_ROW_MAP) {
        const byAge = [...this.rowFlow.entries()]
          .sort((a, b) => a[1].list[a[1].list.length - 1].t - b[1].list[b[1].list.length - 1].t);
        for (let i = 0, drop = this.rowFlow.size - Math.floor(MAX_ROW_MAP * 7 / 8); i < drop; i++) this.rowFlow.delete(byAge[i][0]);
      }
    }
    if (this.bigTrade <= 0) return false;
    const agg = buy ? ra.buy : ra.sell;
    if (agg < s.absMult * this.bigTrade) return false;
    // price held: buys have not traded a full row above, sells not a full row below
    const held = buy ? this.lastPrice < row + 2 * this.step : this.lastPrice >= row - this.step;
    if (!held) return false;
    const lastFired = this.absFiredAt.get(row) ?? -Infinity;
    if (t - lastFired < ABS_COOLDOWN_MS) return false;
    this.absFiredAt.set(row, t);
    if (this.absFiredAt.size > MAX_ROW_MAP) { // cooldown memory is capped like rowFlow:
      for (const [r, fired] of this.absFiredAt) if (t - fired >= ABS_COOLDOWN_MS) this.absFiredAt.delete(r);
      if (this.absFiredAt.size > MAX_ROW_MAP) { // all still cooling down: oldest firings go first
        const byAge = [...this.absFiredAt.entries()].sort((a, b) => a[1] - b[1]);
        for (let i = 0, drop = this.absFiredAt.size - Math.floor(MAX_ROW_MAP * 7 / 8); i < drop; i++) this.absFiredAt.delete(byAge[i][0]);
      }
    }
    return true;
  }

  /** Entries passing the current filter, newest first, capped for painting. */
  visible(limit = 120): TapeEntry[] {
    const s = this.settings;
    const out: TapeEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.entries[i];
      if (s.side !== 'all' && (s.side === 'buy') !== e.buy) continue;
      if (s.absorptionOnly && !e.absorption) continue;
      if (s.minQty > 0 && e.qty < s.minQty) continue;
      // minMult needs a big-trade size; without one it cannot filter, so nothing is hidden silently
      if (s.minMult > 0 && this.bigTrade > 0 && e.mult < s.minMult && !e.absorption) continue;
      out.push(e);
    }
    return out;
  }

  /** Tape speed at `now` (session ms in a replay). Binary-searched windows: O(log n) per read. */
  speed(now: number): TapeSpeed {
    while (this.speedHead < this.speedPts.length && this.speedPts[this.speedHead].t < now - 30_000) this.speedHead++;
    if (this.speedHead > 4096) { this.speedPts = this.speedPts.slice(this.speedHead); this.speedHead = 0; }
    const pts = this.speedPts, lo = this.speedHead;
    // first index >= cutoff, within [lo, pts.length); future prints (replay seek) excluded via end
    const at = (cutoff: number) => {
      let a = lo, b = pts.length;
      while (a < b) { const m = (a + b) >> 1; if (pts[m].t < cutoff) a = m + 1; else b = m; }
      return a;
    };
    const end = at(now + 1);
    const i1 = at(now - 1000), i5 = at(now - 5000);
    const n1 = Math.max(0, end - i1), n5 = Math.max(0, end - i5);
    const q5 = n5 ? pts[end - 1].cum - (i5 > 0 ? pts[i5 - 1].cum : 0) : 0;
    const base = Math.max(0, end - lo) / 30; // trailing 30s prints/sec
    const ratio = base >= 0.5 ? n1 / base : 0;
    return {
      tps1: n1, tps5: n5 / 5, qps5: q5 / 5, ratio,
      burst: ratio >= 2.5 && n1 >= 20,
    };
  }
}

const CRYPTO_SOURCES = new Set(['binance-futures', 'binance-spot', 'bybit-linear', 'bybit-spot', 'okx-swap', 'okx-spot']);

/**
 * The tape's provenance line. Crypto venue prints are real executed trades on that venue — and
 * still a proxy when the chart shows the broker's CFD of a different instrument. Never let the
 * tape read as broker flow.
 */
export function tapeLabel(source: string, symbol: string, proxyFor?: string | null): string {
  const venue = source || 'unknown source';
  const sym = symbol || '?';
  if (source === 'replay') return `REPLAY · recorded ${sym} prints — not live`;
  if (source === 'sim') return `SIMULATED prints · ${sym} — not a real market`;
  if (!CRYPTO_SOURCES.has(source) && source !== 'rithmic') {
    return `UNVERIFIED source · ${sym} via ${venue} — not confirmed real trades, not your broker price`;
  }
  const real = CRYPTO_SOURCES.has(source)
    ? `REAL trades · ${sym} on ${venue}`
    : `REAL trades · ${sym} via ${venue}`;
  return proxyFor
    ? `${real} — proxy for ${proxyFor}, not your broker price`
    : `${real} — venue price, not your broker price`;
}
