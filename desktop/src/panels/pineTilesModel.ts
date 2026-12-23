// Pine Tiles: script output tiles in the bottom panel, outside the chart (clean-room,
// inspired by the tile-table / tile-chart idea; no third-party code or assets).
//
// What is wired today, honestly: PineTS (the bundled Pine engine) exposes plots/trades
// to the host, but no table/tile objects, and Pine source has no tile.* namespace in
// PineTS. So the documented tile API for our Pine scripts rides the existing plot
// channel — title a plot with a tile directive and it lands in the Tiles tab instead
// of only on the chart:
//
//   plot(rsi, "tile:chart:RSI")                 chart tile, series "RSI"
//   plot(atr, "tile:table:ATR")                 table tile, row "ATR" = latest value
//   plot(x,   "tile:chart:Momentum:MACD")       chart tile "Momentum", series "MACD"
//   plot(y,   "tile:table:Levels:Support")      table tile "Levels", row "Support"
//
// Tiles are a snapshot taken when the script runs (Add to chart in the Strategy
// tester); re-running refreshes them. They do not update per tick. Any future live
// producer must go through publishTiles(), which coalesces to at most one notify per
// TILE_COALESCE_MS and drops unchanged payloads — never React state per tick.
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
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanCell(v: unknown): TileCell {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v === null || v === undefined) return null;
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
    const cells = (Array.isArray(r) ? r : [r]).slice(0, MAX_TABLE_COLS).map(cleanCell);
    rows.push(cells);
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
    const pts: { time: number; value: number | null }[] = [];
    for (const p of ptsIn) {
      const time = Number(p?.time);
      if (!Number.isFinite(time)) continue;
      const value = typeof p?.value === 'number' && Number.isFinite(p.value) ? p.value : null;
      pts.push({ time, value });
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
  for (const raw of input) {
    if (out.length >= MAX_TILES) break;
    const t = raw?.kind === 'chart' ? sanitizeChart(raw) : raw?.kind === 'table' ? sanitizeTable(raw) : null;
    if (t) out.push(t);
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
  const m = /^tile:(chart|table):(.+)$/i.exec(title.trim());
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
  for (const [title, pts] of Object.entries(plots)) {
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
      tile.series.push({
        name: d.name,
        points: downsamplePoints(pts
          .filter((p) => Number.isFinite(Number(p?.time)))
          .map((p) => ({ time: Number(p.time), value: typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : null }))
          .sort((a, b) => a.time - b.time)),
      });
    } else {
      const tile = tables.get(key)!;
      if (tile.rows.length >= MAX_TABLE_ROWS) continue;
      let latest: number | null = null;
      for (let i = pts.length - 1; i >= 0; i--) {
        const v = pts[i]?.value;
        if (typeof v === 'number' && Number.isFinite(v)) { latest = v; break; }
      }
      tile.rows.push([d.name, latest]);
    }
  }
  return sanitizeTiles(order.map((k) => charts.get(k) ?? tables.get(k)!));
}

/** Y-axis bounds for a chart tile: finite values only, padded, never zero-height. */
export function tileChartScale(tile: ChartTile): { min: number; max: number } | null {
  let min = Infinity, max = -Infinity;
  for (const s of tile.series) for (const p of s.points) {
    if (p.value === null) continue;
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
  if (v === null) return 'na';
  if (typeof v === 'string') return v;
  if (Number.isInteger(v)) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return String(+v.toPrecision(6));
}

// ----- throttled tile bus (single producer-facing entry point) -----------------

type Listener = () => void;

export class TileBus {
  private snapshot: TilesSnapshot = EMPTY_SNAPSHOT;
  private listeners = new Set<Listener>();
  private pending: TilesSnapshot | null = null;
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

  /** Publish tiles (sanitised + capped). Coalesced: at most one notify per window. */
  publish(tiles: unknown, source = ''): void {
    const clean = sanitizeTiles(tiles);
    const next: TilesSnapshot = { tiles: clean, source: cleanTileText(source, MAX_TILE_TITLE), at: this.now() };
    if (JSON.stringify(next.tiles) === JSON.stringify(this.snapshot.tiles) && next.source === this.snapshot.source) {
      this.pending = null;
      return;
    }
    this.pending = next;
    const wait = TILE_COALESCE_MS - (this.now() - this.lastFlush);
    if (wait <= 0) this.flush();
    else if (!this.timer) this.timer = this.schedule(() => { this.timer = null; this.flush(); }, wait);
  }

  clear(source = ''): void { this.publish([], source); }

  private flush(): void {
    if (!this.pending) return;
    this.snapshot = this.pending;
    this.pending = null;
    this.lastFlush = this.now();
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
export const clearTiles = (source = ''): void => bus.clear(source);
export const subscribeTiles = bus.subscribe;
export const getTilesSnapshot = bus.getSnapshot;
