// Multi-venue order flow on the UI side: the engine pushes one heatmap column per half second with
// each venue's resting size on a common price grid, plus each venue's cumulative delta. The panel adds
// up the venues that are switched on and splits CVD into spot and perp. Pure, so it is unit-tested.

export interface VenueInfo { id: string; label: string; kind: 'spot' | 'perp'; status: string; detail: string; last: number | null; cvd: number; volume: number }
export interface MvCol { t: number; base: number; step: number; sizes: Record<string, number[]> }
export interface MvCvd { t: number; v: Record<string, number> }

export class MultiVenueModel {
  key = '';
  symbol = '';
  step = 0;
  rows = 150;
  everyMs = 500;
  venues: VenueInfo[] = [];
  cols: MvCol[] = [];
  cvd: MvCvd[] = [];
  mid = NaN;
  version = 0;
  static MAX_COLS = 2400;
  static MAX_CVD = 7200;

  load(st: any) {
    this.key = st.key; this.symbol = st.symbol; this.step = st.step || 0; this.rows = st.rows || 150;
    this.everyMs = st.every_ms || 500;
    this.venues = st.venues || [];
    // Snapshot loads obey the same caps apply() enforces, newest kept.
    this.cols = (st.cols || []).slice(-MultiVenueModel.MAX_COLS).map(toCol);
    this.cvd = (st.cvd || []).slice(-MultiVenueModel.MAX_CVD).map((p: any[]) => ({ t: p[0], v: p[1] }));
    const last = this.cols[this.cols.length - 1];
    if (last) { this.step = last.step; this.mid = last.base + (this.rows + 0.5) * last.step; }
    this.version++;
  }

  /** Applies one {type:'ofmv'} push. Returns false when it belongs to another stream. */
  apply(ev: any): boolean {
    if (ev.key !== this.key) return false;
    if (ev.col) {
      const c = toCol(ev.col);
      this.cols.push(c); this.step = c.step;
      if (this.cols.length > MultiVenueModel.MAX_COLS) this.cols.splice(0, this.cols.length - MultiVenueModel.MAX_COLS);
    }
    if (typeof ev.mid === 'number') this.mid = ev.mid;
    if (ev.cvd) {
      this.cvd.push({ t: ev.cvd[0], v: ev.cvd[1] });
      if (this.cvd.length > MultiVenueModel.MAX_CVD) this.cvd.splice(0, this.cvd.length - MultiVenueModel.MAX_CVD);
    }
    if (ev.venues) this.venues = ev.venues;
    this.version++;
    return true;
  }

  kinds(): Record<string, 'spot' | 'perp'> {
    const k: Record<string, 'spot' | 'perp'> = {};
    for (const v of this.venues) k[v.id] = v.kind;
    return k;
  }
}

// Per-venue grid sizes: engine rows <= 400, so <= 801 legit; cap a runaway column at 1024
// (no copy when within the cap, which is the normal path).
const MAX_COL_SIZES = 1024;
function toCol(c: any[]): MvCol {
  const raw: Record<string, number[]> = c[3] || {};
  let sizes = raw;
  for (const [v, arr] of Object.entries(raw)) {
    if (arr.length > MAX_COL_SIZES) {
      if (sizes === raw) sizes = { ...raw };
      sizes[v] = arr.slice(0, MAX_COL_SIZES);
    }
  }
  return { t: c[0], base: c[1], step: c[2], sizes };
}

/** Resting size per row summed over the enabled venues. */
export function sumColumn(col: MvCol, enabled: Set<string>): number[] {
  let out: number[] | null = null;
  for (const [v, sizes] of Object.entries(col.sizes)) {
    if (!enabled.has(v)) continue;
    if (!out) out = new Array(sizes.length).fill(0);
    for (let i = 0; i < sizes.length && i < out.length; i++) out[i] += sizes[i];
  }
  return out || [];
}

/** Each enabled venue's share of the size in one row of a column (for the hover breakdown). */
export function rowBreakdown(col: MvCol, row: number, enabled: Set<string>): { venue: string; size: number }[] {
  return Object.entries(col.sizes)
    .filter(([v]) => enabled.has(v))
    .map(([venue, s]) => ({ venue, size: s[row] || 0 }))
    .filter((x) => x.size > 0)
    .sort((a, b) => b.size - a.size);
}

export interface CvdPoint { t: number; spot: number; perp: number }

/** Spot and perp cumulative delta over the enabled venues, both starting at 0 at the first point at or
 *  after `fromT`, so the two lines compare directly however long each venue has been streaming. */
export function cvdSplit(points: MvCvd[], enabled: Set<string>, kinds: Record<string, 'spot' | 'perp'>, fromT = -Infinity): CvdPoint[] {
  const out: CvdPoint[] = [];
  let base: Record<string, number> | null = null;
  for (const p of points) {
    if (p.t < fromT) continue;
    if (!base) base = { ...p.v };
    let spot = 0, perp = 0;
    for (const [v, c] of Object.entries(p.v)) {
      if (!enabled.has(v)) continue;
      if (!(v in base)) base[v] = c; // a venue that joined later starts at 0 too
      const d = c - base[v];
      if (kinds[v] === 'spot') spot += d; else perp += d;
    }
    out.push({ t: p.t, spot, perp });
  }
  return out;
}

/** "Spot leads" when spot delta moved more than perp delta over the window (in the same direction or not). */
export function cvdSummary(pts: CvdPoint[]): { spot: number; perp: number; lead: 'spot' | 'perp' | 'even'; diverging: boolean } {
  if (!pts.length) return { spot: 0, perp: 0, lead: 'even', diverging: false };
  const l = pts[pts.length - 1];
  const a = Math.abs(l.spot), b = Math.abs(l.perp);
  const lead = a > b * 1.2 ? 'spot' : b > a * 1.2 ? 'perp' : 'even';
  return { spot: l.spot, perp: l.perp, lead, diverging: l.spot * l.perp < 0 && Math.min(a, b) > 0 };
}

export const VENUE_COLORS: Record<string, string> = {
  'binance-futures': '#f0b90b', 'binance-spot': '#c99a10', 'bybit-linear': '#ff8a3d', 'bybit-spot': '#d9702e',
  'okx-swap': '#9aa4b2', 'okx-spot': '#6f7a88', 'sim-perp': '#f0b90b', 'sim-spot': '#6f7a88',
};
