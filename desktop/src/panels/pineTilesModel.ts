// Pine Tiles: script output tiles in the bottom panel, outside the chart (clean-room,
// inspired by the tile-table / tile-chart idea; no third-party code or assets).
//
// What is wired today, honestly: PineTS (the bundled Pine engine) exposes plots/trades
// to the host, but no table/tile objects, and Pine source has no tile.* namespace in
// PineTS. So scripts write tile.table("Levels", "ATR", value) / tile.chart(...) and
// lib/pineTileSyntax expands those calls onto the existing plot channel before PineTS
// runs (display=display.none, so the series stays off the chart); titling a plot with
// a tile directive by hand lands in the Tiles tab the same way:
//
//   plot(rsi, "tile:chart:RSI")                 chart tile, series "RSI"
//   plot(atr, "tile:table:ATR")                 table tile, row "ATR" = latest value
//   plot(x,   "tile:chart:Momentum:MACD")       chart tile "Momentum", series "MACD"
//   plot(y,   "tile:table:Levels:Support")      table tile "Levels", row "Support"
//
// Tiles are a snapshot taken when the script runs (Add to chart in the Strategy
// tester); re-running refreshes them. They do not update per tick. Any future live
// producer must go through publishTiles(), which coalesces to at most one notify per
// TILE_COALESCE_MS, sanitising only the latest payload at flush, and drops
// unchanged payloads — never React state per tick.
//
// Caps (enforced here, the single choke point): 3 tiles, 50 rows x 8 cols per table,
// 10 series per chart, 500 points per series (evenly downsampled, last point kept).

export const MAX_TILES = 3;
export const MAX_TABLE_ROWS = 50;
export const MAX_TABLE_COLS = 8;
export const MAX_CHART_SERIES = 10;
export const MAX_SERIES_POINTS = 500;
export const MAX_TILE_TEXT = 80;
export const MAX_TILE_TITLE = 60;
export const TILE_COALESCE_MS = 250;
/** Producer payloads are scanned only this far — junk past the cap is ignored, so a
 *  hostile/buggy producer cannot make sanitising unbounded work. */
export const MAX_TILE_SCAN = 32;
export const MAX_RAW_POINTS = 20_000;
export const MAX_PLOT_SCAN = 256;
const MAX_RAW_TEXT_SCAN = 8192;

export type TileCell = string | number | null;

export interface TableTile {
  kind: 'table';
  title: string;
  /** column headers; empty = no header row */
  header: string[];
  rows: TileCell[][];
}

export interface ChartSeries {
  name: string;
  color?: string;
  points: { time: number; value: number | null }[];
}

export interface ChartTile {
  kind: 'chart';
  title: string;
  series: ChartSeries[];
}

export type Tile = TableTile | ChartTile;

export interface TilesSnapshot {
  tiles: Tile[];
  /** who published (script title), '' when empty */
  source: string;
  /** epoch ms of the publish that produced this snapshot */
  at: number;
}

const EMPTY_SNAPSHOT: TilesSnapshot = { tiles: [], source: '', at: 0 };

/** Strip control chars, collapse whitespace, bound length. Non-strings become ''. */
export function cleanTileText(v: unknown, max = MAX_TILE_TEXT): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v).slice(0, max) : '';
  if (typeof v !== 'string') return '';
  // Bound the scan before regex work: a megabyte string costs the same as a short one.
  // Also strips bidi/zero-width controls (title spoofing), not just C0/DEL.
  return v.slice(0, MAX_RAW_TEXT_SCAN)
    .replace(/[\u0000-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanCell(v: unknown): TileCell {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null; // bool/bigint/symbol/array/object/Date -> na
  const s = cleanTileText(v);
  return s === '' ? null : s;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** Evenly thin to at most `max` points, always keeping the first and last. */
export function downsamplePoints<T>(pts: readonly T[], max = MAX_SERIES_POINTS): T[] {
  if (pts.length <= max) return [...pts];
  const out: T[] = [];
  const step = (pts.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]!);
  return out;
}

function sanitizeTable(raw: any): TableTile | null {
  if (!raw || typeof raw !== 'object') return null;
  const header = (Array.isArray(raw.header) ? raw.header : [])
    .slice(0, MAX_TABLE_COLS).map((h: unknown) => cleanTileText(h));
  const rowsIn = Array.isArray(raw.rows) ? raw.rows : [];
  const rows: TileCell[][] = [];
  for (const r of rowsIn.slice(0, MAX_TABLE_ROWS)) {
    try {
      rows.push((Array.isArray(r) ? r : [r]).slice(0, MAX_TABLE_COLS).map(cleanCell));
    } catch { rows.push([]); } // a throwing getter in one row must not kill the tile
  }
  if (!rows.length && !header.length) return null;
  return { kind: 'table', title: cleanTileText(raw.title, MAX_TILE_TITLE) || 'Table', header, rows };
}

function sanitizeChart(raw: any): ChartTile | null {
  if (!raw || typeof raw !== 'object') return null;
  const seriesIn = Array.isArray(raw.series) ? raw.series : [];
  const series: ChartSeries[] = [];
  for (const s of seriesIn.slice(0, MAX_CHART_SERIES)) {
    if (!s || typeof s !== 'object') continue;
    const ptsIn = Array.isArray(s.points) ? s.points : [];
    // Thin BEFORE mapping/sorting so a huge raw series is bounded work; the final
    // downsample to MAX_SERIES_POINTS still keeps first/last of what was scanned.
    const scanned = ptsIn.length > MAX_RAW_POINTS ? downsamplePoints(ptsIn, MAX_RAW_POINTS) : ptsIn;
    const pts: { time: number; value: number | null }[] = [];
    for (const p of scanned) {
      try {
        const time = Number(p?.time);
        if (!Number.isFinite(time)) continue;
        const value = typeof p?.value === 'number' && Number.isFinite(p.value) ? p.value : null;
        pts.push({ time, value });
      } catch { /* throwing getter: skip the point */ }
    }
    pts.sort((a, b) => a.time - b.time);
    series.push({
      name: cleanTileText(s.name, MAX_TILE_TITLE) || `Series ${series.length + 1}`,
      ...(typeof s.color === 'string' && HEX_COLOR.test(s.color) ? { color: s.color } : {}),
      points: downsamplePoints(pts),
    });
  }
  if (!series.length) return null;
  return { kind: 'chart', title: cleanTileText(raw.title, MAX_TILE_TITLE) || 'Chart', series };
}

/** Validate/bound any producer payload into at most MAX_TILES clean tiles. */
export function sanitizeTiles(input: unknown): Tile[] {
  if (!Array.isArray(input)) return [];
  const out: Tile[] = [];
  for (const raw of input.slice(0, MAX_TILE_SCAN)) {
    if (out.length >= MAX_TILES) break;
    try {
      const t = raw?.kind === 'chart' ? sanitizeChart(raw) : raw?.kind === 'table' ? sanitizeTable(raw) : null;
      if (t) out.push(t);
    } catch { /* throwing getter: skip that tile, keep the rest */ }
  }
  return out;
}

export interface TileDirective { kind: 'table' | 'chart'; tile: string; name: string }

/**
 * Parse a plot title directive: tile:chart:<name> or tile:table:<tile>:<name>
 * (the 3-part form uses the script title as the tile title, supplied by the caller).
 * Returns null for ordinary plot titles.
 */
export function parseTileDirective(title: string, scriptTitle = ''): TileDirective | null {
  // Bound the scan before regex/split work, same as cleanTileText.
  const m = /^tile:(chart|table):(.+)$/i.exec(title.slice(0, MAX_RAW_TEXT_SCAN).trim());
  if (!m) return null;
  const rest = m[2]!.split(':').map((s) => s.trim()).filter(Boolean);
  if (!rest.length) return null;
  const kind = m[1]!.toLowerCase() as 'chart' | 'table';
  if (rest.length === 1) return { kind, tile: cleanTileText(scriptTitle, MAX_TILE_TITLE) || (kind === 'chart' ? 'Chart' : 'Table'), name: cleanTileText(rest[0], MAX_TILE_TITLE) };
  return { kind, tile: cleanTileText(rest[0], MAX_TILE_TITLE), name: cleanTileText(rest.slice(1).join(':'), MAX_TILE_TITLE) };
}

export type PlotPoints = ReadonlyArray<{ time: number; value: unknown }>;

/**
 * Build tiles from a Pine run's plots (the existing host channel:
 * Record<plotTitle, {time, value}[]>). Only tile:-titled plots are used;
 * ordinary plots stay on the chart and never appear here.
 */
export function tilesFromPlots(plots: Record<string, PlotPoints> | null | undefined, scriptTitle = ''): Tile[] {
  if (!plots || typeof plots !== 'object') return [];
  const order: string[] = [];
  const charts = new Map<string, ChartTile>();
  const tables = new Map<string, TableTile>();
  let scannedTitles = 0;
  // for-in + break, not Object.entries: a hostile plots object cannot force an
  // unbounded entries array before the scan cap applies.
  for (const title in plots) {
    if (++scannedTitles > MAX_PLOT_SCAN) break;
    // Per-title guard (mirrors sanitizeTiles): a throwing plot getter skips that
    // plot only. Without it the throw reaches the deferred flush, which keeps
    // the previous snapshot — stale tiles misattributed to the new run.
    try {
      if (!Object.prototype.hasOwnProperty.call(plots, title)) continue;
      const pts = plots[title];
      const d = parseTileDirective(title, scriptTitle);
      if (!d || !Array.isArray(pts)) continue;
      const key = `${d.kind}:${d.tile.toLowerCase()}`;
      if (!charts.has(key) && !tables.has(key)) {
        if (order.length >= MAX_TILES) continue;
        order.push(key);
        if (d.kind === 'chart') charts.set(key, { kind: 'chart', title: d.tile, series: [] });
        else tables.set(key, { kind: 'table', title: d.tile, header: ['Name', 'Value'], rows: [] });
      }
      if (d.kind === 'chart') {
        const tile = charts.get(key)!;
        if (tile.series.length >= MAX_CHART_SERIES) continue;
        const scanned = pts.length > MAX_RAW_POINTS ? downsamplePoints(pts, MAX_RAW_POINTS) : pts;
        const cleanPts: { time: number; value: number | null }[] = [];
        for (const p of scanned) {
          try {
            const time = Number(p?.time);
            if (!Number.isFinite(time)) continue;
            const value = typeof p?.value === 'number' && Number.isFinite(p.value) ? p.value : null;
            cleanPts.push({ time, value });
          } catch { /* throwing getter: skip the point, keep the publish */ }
        }
        cleanPts.sort((a, b) => a.time - b.time);
        tile.series.push({ name: d.name, points: downsamplePoints(cleanPts) });
      } else {
        const tile = tables.get(key)!;
        if (tile.rows.length >= MAX_TABLE_ROWS) continue;
        let latest: number | null = null;
        for (let i = pts.length - 1; i >= Math.max(0, pts.length - MAX_RAW_POINTS); i--) {
          try {
            const v = pts[i]?.value;
            if (typeof v === 'number' && Number.isFinite(v)) { latest = v; break; }
          } catch { /* throwing getter: skip the point, keep scanning back */ }
        }
        tile.rows.push([d.name, latest]);
      }
    } catch { /* throwing getter on this plot: skip it, keep the rest */ }
  }
  return sanitizeTiles(order.map((k) => charts.get(k) ?? tables.get(k)!));
}

/** Y-axis bounds for a chart tile: finite values only, padded, never zero-height. */
export function tileChartScale(tile: ChartTile): { min: number; max: number } | null {
  let min = Infinity, max = -Infinity;
  for (const s of tile.series) for (const p of s.points) {
    if (p.value === null || !Number.isFinite(p.value)) continue;
    if (p.value < min) min = p.value;
    if (p.value > max) max = p.value;
  }
  if (!Number.isFinite(min)) return null;
  if (min === max) { const pad = Math.abs(min) * 0.05 || 1; return { min: min - pad, max: max + pad }; }
  const pad = (max - min) * 0.06;
  return { min: min - pad, max: max + pad };
}

/** Compact cell display: numbers trimmed, null = na. */
export function fmtTileCell(v: TileCell): string {
  if (v === null || (typeof v === 'number' && !Number.isFinite(v))) return 'na';
  if (typeof v === 'string') return v;
  if (Number.isInteger(v)) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return String(+v.toPrecision(6));
}

/** Canvas colours for the current theme: CSS vars win, theme-correct fallbacks. */
export function tileCanvasPalette(
  theme: string | undefined, mutedVar: string, lineVar: string,
): { muted: string; line: string } {
  const light = theme === 'light';
  return {
    muted: mutedVar.trim() || (light ? '#5f646e' : '#8b9099'),
    line: lineVar.trim() || (light ? '#eff0f3' : '#1d1f23'),
  };
}

/**
 * Palette read from the live DOM contract: the root element's data-theme
 * (set by the store on toggle) plus the --muted / --line-soft CSS vars.
 * Split from the component so the theme switch is testable against a fake
 * DOM root without a browser; the component passes document.documentElement
 * and getComputedStyle values, and redraws on the 'tt-theme' event.
 */
export function tileCanvasPaletteFromDom(
  root: { dataset?: { theme?: string } } | null | undefined,
  cssVar: (name: string) => string,
): { muted: string; line: string } {
  return tileCanvasPalette(root?.dataset?.theme, cssVar('--muted'), cssVar('--line-soft'));
}

// ----- throttled tile bus (single producer-facing entry point) -----------------

type Listener = () => void;

export class TileBus {
  private snapshot: TilesSnapshot = EMPTY_SNAPSHOT;
  private listeners = new Set<Listener>();
  private pending: { produce: () => unknown; source: string } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlush = -Infinity;

  private now: () => number;
  private schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private unschedule: (t: ReturnType<typeof setTimeout>) => void;

  constructor(
    now: () => number = () => Date.now(),
    schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn, ms) => setTimeout(fn, ms),
    unschedule: (t: ReturnType<typeof setTimeout>) => void = (t) => clearTimeout(t),
  ) {
    this.now = now;
    this.schedule = schedule;
    this.unschedule = unschedule;
  }

  getSnapshot = (): TilesSnapshot => this.snapshot;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /**
   * Publish tiles (sanitised + capped). Coalesced latest-wins: inside the window
   * only the newest payload is kept and the sanitise/compare work runs ONCE, at
   * flush — rapid re-runs never redo full publish work per call. At most one
   * notify (and one sanitise) per TILE_COALESCE_MS.
   */
  publish(tiles: unknown, source = ''): void {
    this.publishLazy(() => tiles, source);
  }

  /** Like publish, but the producer runs only at flush (superseded runs cost nothing). */
  publishLazy(produce: () => unknown, source = ''): void {
    this.pending = { produce, source };
    const wait = TILE_COALESCE_MS - (this.now() - this.lastFlush);
    if (wait <= 0) this.flush();
    else if (!this.timer) this.timer = this.schedule(() => { this.timer = null; this.flush(); }, wait);
  }

  clear(source = ''): void { this.publish([], source); }

  private flush(): void {
    if (!this.pending) return;
    const { produce, source } = this.pending;
    this.pending = null;
    if (this.timer) { this.unschedule(this.timer); this.timer = null; }
    this.lastFlush = this.now(); // every flush consumes the window, changed or not
    let clean: Tile[];
    try { clean = sanitizeTiles(produce()); } catch { return; } // bad producer: keep old snapshot
    const next: TilesSnapshot = { tiles: clean, source: cleanTileText(source, MAX_TILE_TITLE), at: this.now() };
    if (JSON.stringify(next.tiles) === JSON.stringify(this.snapshot.tiles) && next.source === this.snapshot.source) return;
    this.snapshot = next;
    for (const fn of [...this.listeners]) fn();
  }

  /** Test hook: drop any scheduled flush. */
  dispose(): void {
    if (this.timer) this.unschedule(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

const bus = new TileBus();
export const publishTiles = (tiles: unknown, source = ''): void => bus.publish(tiles, source);
/** Strategy-tester path: tilesFromPlots runs only at flush, so rapid script
 *  re-runs coalesce to one build+sanitise of the latest run. */
export const publishTilesFromPlots = (
  plots: Record<string, PlotPoints> | null | undefined, source = '',
): void => bus.publishLazy(() => tilesFromPlots(plots, source), source);
export const clearTiles = (source = ''): void => bus.clear(source);
export const subscribeTiles = bus.subscribe;
export const getTilesSnapshot = bus.getSnapshot;
