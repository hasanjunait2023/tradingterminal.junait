// Overload-flush / silent-stall guard for the heatmap + footprint (Bookmap 8.0.0
// build 14 fixed "heatmap stops updating after overload flush"; this is our audit of
// the same failure class). Pure and unit-tested; the panel only paints the badge.
//
// Two defects this closes:
// 1. Stale-while-looking-live: the status text comes from engine pushes, so if pushes
//    silently stop (pump/bus stall, hung source with no status change) the badge kept
//    saying "live" over a frozen footprint / a heatmap whose newest column aged away.
//    flowStaleness() ages the data itself; recovery is automatic on the next good
//    push/column (ages reset), no latch to clear.
// 2. Raster cache collision after a flush: the heat cache lives for the panel's whole
//    life, across snapshot loads, replay resets/seeks, reconnects and symbol switches.
//    A key of endpoints+count+geometry alone can repeat with different sizes behind it,
//    painting the previous stream's raster as current. heatCacheKey() therefore carries
//    the stream key, the model's load generation, its heat revision (bumps on every
//    column push/replace) and the column cadence (run/stride splitting derives from it).

export interface FlowStalenessInput {
  /** engine-reported status; only 'live' can be *silently* stale — every other status
   *  (connecting/reconnecting/resync/error/ended…) is already labelled in the bar. */
  status: string;
  /** true while a recorded session plays: session time is labelled REPLAY already,
   *  and a paused replay is frozen on purpose, never "stale". */
  replay: boolean;
  nowWallMs: number;
  /** wall time the last snapshot/push was applied (0 = nothing applied yet). */
  lastPushWallMs: number;
  /** time-axis now (wall live, session in replay) and the newest heat column's time. */
  nowAxisMs: number;
  lastColT: number | null;
  heatEveryMs: number;
}

export interface FlowStaleness {
  stale: boolean;
  /** age of the older of (last push, last column) beyond its expected cadence, ms */
  ageMs: number;
  /** canvas badge text when stale, '' otherwise */
  label: string;
}

/** Silence longer than this while claiming live is stale, not jitter: columns land
 *  every heatEveryMs (500 ms) and pushes every ~100 ms, so 6 missed columns / a 2.5 s
 *  floor is far outside normal scheduling hiccups yet catches a stall in seconds. */
export function staleThresholdMs(heatEveryMs: number): number {
  return Math.max(2500, 6 * (heatEveryMs > 0 ? heatEveryMs : 500));
}

export function flowStaleness(i: FlowStalenessInput): FlowStaleness {
  const ok: FlowStaleness = { stale: false, ageMs: 0, label: '' };
  if (i.replay || i.status !== 'live' || !(i.lastPushWallMs > 0)) return ok;
  const limit = staleThresholdMs(i.heatEveryMs);
  // Push age catches a dead pump/bus (nothing arrives at all). Column age catches the
  // subtler flush: trades/book pushes keep arriving but heat columns stop (empty book
  // samples nothing), so the heatmap freezes while everything else looks alive.
  const pushAge = i.nowWallMs - i.lastPushWallMs;
  const colAge = i.lastColT == null ? 0 : i.nowAxisMs - (i.lastColT + i.heatEveryMs);
  const ageMs = Math.max(pushAge, colAge);
  if (!(ageMs > limit)) return { stale: false, ageMs: Math.max(0, ageMs), label: '' };
  const secs = Math.floor(ageMs / 1000);
  const what = colAge >= pushAge ? 'no new book column' : 'no data';
  return { stale: true, ageMs, label: `STALE — ${what} for ${secs}s · not live` };
}

export interface HeatCacheKeyInput {
  streamKey: string;
  /** model load generation: bumps on every snapshot load / reset / switch / reconnect */
  generation: number;
  /** model heat revision: bumps on every column push or in-place replace */
  heatRev: number;
  heatEveryMs: number;
  firstT: number;
  lastT: number;
  count: number;
  topRow: number;
  step: number;
  nRows: number;
  scale: number;
  smoothSigma: number;
}

/** Raster cache key. Every input the raster (or its run/stride layout) derives from is
 *  in the key, so a flush that swaps the columns behind identical endpoints/geometry
 *  still re-rasters; a pure time-scroll frame changes none of them and reuses it. */
export function heatCacheKey(k: HeatCacheKeyInput): string {
  return [k.streamKey, k.generation, k.heatRev, k.heatEveryMs, k.firstT, k.lastT,
    k.count, k.topRow, k.step, k.nRows, k.scale, k.smoothSigma].join(':');
}

/** Colour-scale cache key: same flush reasoning — lastT alone repeats across a reset. */
export function heatScaleKey(streamKey: string, generation: number, heatRev: number, lastT: number): string {
  return `${streamKey}:${generation}:${heatRev}:${lastT}`;
}
