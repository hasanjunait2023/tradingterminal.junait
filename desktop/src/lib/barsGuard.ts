// Blank-chart guard (Boss 2026-12-24, TOP PRIORITY: XAUUSD 1m+15m blank with
// loading dots, stale 1m9s — must never happen again).
//
// Root causes found in the old path:
//  1. getBars retried 6 attempts x 20s timeout + 30s of backoff = up to ~150s
//     of Vela loading dots before anything honest appeared.
//  2. The last-good cache keyed on limit/from/to, so a slightly different
//     request missed it; and it lived only in memory, so a renderer restart
//     (the earlier crash) lost every bar.
//  3. An empty [] answer counted as success — Vela painted blank forever.
//  4. No account within 15s also returned [] (blank, silent).
//
// The guard: persisted last-good bars paint INSTANTLY while a refresh runs
// behind; a cold load has a hard deadline, then an honest error + warnings-
// centre entry; empty is transient, never success. Pure + unit-tested.

export interface GuardBar { time: number; open: number; high: number; low: number; close: number; volume?: number }

/** Hard ceiling for a cold bars load: dots may never spin past this. */
export const BARS_DEADLINE_MS = 18_000;
/** Per-attempt timeout inside the deadline. */
export const BARS_ATTEMPT_TIMEOUT_MS = 7_000;
/** Backoff before attempts 2..n (attempt 1 is immediate). */
export const BARS_BACKOFF_MS = [0, 800, 2_000];
/** Cache younger than this is served without a background refresh. */
export const BARS_FRESH_MS = 20_000;
/** Persisted cache caps: bars per series, series kept (LRU). */
export const BARS_CACHE_MAX_BARS = 500;
export const BARS_CACHE_MAX_SERIES = 24;
export const BARS_CACHE_KEY = 'tt.barsCache.v1';
/** No tick for this long (after ticks were flowing) = stale: reseed. */
export const STALE_TICK_MS = 45_000;
/** Minimum gap between watchdog reseeds for one symbol/timeframe. */
export const RESEED_THROTTLE_MS = 90_000;
/** No tick for this long = quiet/closed market, not a stall: stop reseeding
 *  (the provider's own re-watch keeps the stream armed for the reopen). */
export const STALE_QUIET_MS = 600_000;

/** Cache identity ignores limit/range: last-good bars for the series are the
 *  same bars whatever window Vela asked for. */
export function barsCacheKey(account: string, ticker: string, engineTf: string): string {
  return `${account}|${ticker.toUpperCase()}|${engineTf}`;
}

export interface CachedSeries { at: number; bars: GuardBar[] }
export type BarsCacheStore = Record<string, CachedSeries>;

export function parseBarsCache(raw: string | null): BarsCacheStore {
  if (!raw) return {};
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object') return {};
    const out: BarsCacheStore = {};
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const s = v as CachedSeries;
      if (!s || typeof s.at !== 'number' || !Array.isArray(s.bars)) continue;
      const bars = s.bars.filter((b) => b && [b.time, b.open, b.high, b.low, b.close]
        .every((n) => typeof n === 'number' && Number.isFinite(n)));
      if (bars.length) out[k] = { at: s.at, bars: bars.slice(-BARS_CACHE_MAX_BARS) };
    }
    return out;
  } catch { return {}; }
}

/** Insert/update one series, evicting least-recently-saved beyond the cap. */
export function putBarsCache(store: BarsCacheStore, key: string, bars: GuardBar[], at: number): BarsCacheStore {
  if (!bars.length) return store;
  const next: BarsCacheStore = { ...store, [key]: { at, bars: bars.slice(-BARS_CACHE_MAX_BARS) } };
  const keys = Object.keys(next).sort((a, b) => next[b].at - next[a].at);
  for (const k of keys.slice(BARS_CACHE_MAX_SERIES)) delete next[k];
  return next;
}

export type BarsPlan =
  | { kind: 'serve-cache'; refreshBehind: boolean }
  | { kind: 'load'; deadlineMs: number };

/** Decide a getBars call: cached bars always paint instantly (refresh behind
 *  when stale); only a cold series waits on the network, deadline-bound. */
export function planBarsFetch(cached: CachedSeries | undefined, now: number, isRangeRequest: boolean): BarsPlan {
  if (cached?.bars.length && !isRangeRequest) {
    return { kind: 'serve-cache', refreshBehind: now - cached.at > BARS_FRESH_MS };
  }
  return { kind: 'load', deadlineMs: BARS_DEADLINE_MS };
}

/** An empty bars answer is a transient failure (worker not seeded yet), never
 *  a successful blank chart. */
export function isEmptyBars(rows: unknown): boolean {
  return !Array.isArray(rows) || rows.length === 0;
}

/** Milliseconds left for another attempt; <= 0 means stop and be honest. */
export function attemptBudget(startedAt: number, now: number, attempt: number): number {
  if (attempt >= BARS_BACKOFF_MS.length) return 0;
  const left = BARS_DEADLINE_MS - (now - startedAt) - BARS_BACKOFF_MS[attempt];
  return Math.max(0, Math.min(BARS_ATTEMPT_TIMEOUT_MS, left));
}

/** Stale-tick watchdog decision. Only fires after ticks have flowed this
 *  session (a closed market at boot is not a stall), and reseeds throttle. */
export function staleDecision(input: {
  now: number; lastTickAt: number | null; lastReseedAt: number;
}): 'ok' | 'warn-reseed' | 'wait-throttle' {
  if (input.lastTickAt == null) return 'ok';
  if (input.now - input.lastTickAt < STALE_TICK_MS) return 'ok';
  if (input.now - input.lastTickAt > STALE_QUIET_MS) return 'ok'; // closed/quiet: no reseed loop
  if (input.now - input.lastReseedAt < RESEED_THROTTLE_MS) return 'wait-throttle';
  return 'warn-reseed';
}

/** Live-edge stall (Boss 2026-12-24 BTCUSD 1m: candles stopped, price label
 *  kept moving): ticks flow but the forming bar never advances — e.g. tick
 *  buckets older than the seeded bar (broker clock skew) are ignored forever,
 *  and the no-tick watchdog never fires because ticks ARE arriving. Decision:
 *  bar older than 2 timeframes while ticks arrived within the last timeframe
 *  = stall -> full reseed + re-watch. Quiet market (no recent tick) is not
 *  this; the no-tick watchdog owns that. */
export function liveEdgeStalled(input: {
  now: number; barTime: number | null; lastTickAt: number; tfMs: number;
}): boolean {
  if (input.barTime == null || input.tfMs <= 0) return false;
  return input.now - input.barTime > 2 * input.tfMs
    && input.now - input.lastTickAt < input.tfMs;
}

/** A background refresh only needs a chart reseed when it actually moved the
 *  series forward (newer last bar) — otherwise reseeding would loop. */
export function refreshAdvanced(cached: GuardBar[], fresh: GuardBar[]): boolean {
  if (!fresh.length) return false;
  if (!cached.length) return true;
  return fresh[fresh.length - 1].time > cached[cached.length - 1].time
    || fresh.length > cached.length;
}
