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
  /** 'dead' = pushes stopped too (feed may be down — not proven); 'quiet' = pushes
   *  still arrive but no new book column (quiet market / empty book OR a column
   *  stall — the two are indistinguishable from here, so the label claims neither);
   *  null = not stale. */
  kind: 'dead' | 'quiet' | null;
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
  const ok: FlowStaleness = { stale: false, kind: null, ageMs: 0, label: '' };
  if (i.replay || i.status !== 'live' || !(i.lastPushWallMs > 0)) return ok;
  const limit = staleThresholdMs(i.heatEveryMs);
  // Push age catches a dead pump/bus (nothing arrives at all). Column age catches the
  // subtler flush: trades/book pushes keep arriving but heat columns stop (empty book
  // samples nothing), so the heatmap freezes while everything else looks alive.
  const pushAge = i.nowWallMs - i.lastPushWallMs;
  const colAge = i.lastColT == null ? 0 : i.nowAxisMs - (i.lastColT + i.heatEveryMs);
  const ageMs = Math.max(pushAge, colAge);
  if (!(ageMs > limit)) return { stale: false, kind: null, ageMs: Math.max(0, ageMs), label: '' };
  // Distinguish the two silences in the badge text itself, claiming only what is
  // observed: pushes stopped = the feed MAY be down (STALE, not live — a pump/bus
  // stall looks identical, so never "feed dead"); pushes still arriving with only
  // columns missing = pushes are arriving (not a dead feed) but the cause is NOT
  // known — a quiet market/empty book and a stalled column producer look identical
  // from here, so the label names both instead of asserting "quiet market".
  // Dead takes precedence when both are old, and each label ages its own silence,
  // not the older of the two.
  if (pushAge > limit)
    return { stale: true, kind: 'dead', ageMs, label: `STALE — no pushes for ${Math.floor(pushAge / 1000)}s · feed may be down · not live` };
  return { stale: true, kind: 'quiet', ageMs, label: `QUIET — pushes arriving, no new book column for ${Math.floor(colAge / 1000)}s · quiet/empty book or column stall` };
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
  /** background-dim level the raster palette was dimmed by; a dim change must re-raster,
   *  never repaint the previous dimming as current. Optional: absent = undimmed (0). */
  dim?: number;
}

/** Raster cache key. Every input the raster (or its run/stride layout) derives from is
 *  in the key, so a flush that swaps the columns behind identical endpoints/geometry
 *  still re-rasters; a pure time-scroll frame changes none of them and reuses it. */
export function heatCacheKey(k: HeatCacheKeyInput): string {
  return [k.streamKey, k.generation, k.heatRev, k.heatEveryMs, k.firstT, k.lastT,
    k.count, k.topRow, k.step, k.nRows, k.scale, k.smoothSigma, k.dim ?? 0].join(':');
}

/** Colour-scale cache key: same flush reasoning — lastT alone repeats across a reset. */
export function heatScaleKey(streamKey: string, generation: number, heatRev: number, lastT: number): string {
  return `${streamKey}:${generation}:${heatRev}:${lastT}`;
}
