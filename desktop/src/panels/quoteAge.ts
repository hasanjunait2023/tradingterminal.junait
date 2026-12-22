// Quote freshness (pure: no React, no network). A frozen feed must not look live: the engine
// refuses orders on a 30 s old price, so the screen warns long before that.
export type QuoteState = 'none' | 'fresh' | 'aging' | 'stale' | 'unknown';
export interface QuoteFreshness { state: QuoteState; ageMs: number | null; label: string; tone: 'good' | 'warn' | 'bad' | 'muted' }

export const FRESH_MS = 2_000; // green under 2 s
export const STALE_MS = 5_000; // red + greyed prices from 5 s (engine guard is 30 s)

export function formatAge(ageMs: number): string {
  if (ageMs < 1_000) return `${(ageMs / 1_000).toFixed(1)}s`;
  if (ageMs < 60_000) return `${Math.round(ageMs / 1_000)}s`;
  return `${Math.floor(ageMs / 60_000)}m ${Math.round((ageMs % 60_000) / 1_000)}s`;
}

/** Freshness of a quote stamped time_ms (epoch ms), judged at nowMs. */
export function quoteFreshness(timeMs: number | null | undefined, nowMs: number): QuoteFreshness {
  if (!timeMs || !Number.isFinite(timeMs) || timeMs <= 0) {
    return { state: 'none', ageMs: null, label: 'no quote', tone: 'muted' };
  }
  const ageMs = nowMs - timeMs;
  // a stamp from the future means the broker clock offset is unconfirmed: age can't be trusted
  if (ageMs < -FRESH_MS) return { state: 'unknown', ageMs: null, label: 'clock?', tone: 'warn' };
  const age = Math.max(0, ageMs);
  if (age < FRESH_MS) return { state: 'fresh', ageMs: age, label: formatAge(age), tone: 'good' };
  if (age < STALE_MS) return { state: 'aging', ageMs: age, label: `${formatAge(age)} old`, tone: 'warn' };
  return { state: 'stale', ageMs: age, label: `stale ${formatAge(age)}`, tone: 'bad' };
}

/** Prices are greyed when they must not be trusted for a click. */
export const pricesStale = (f: QuoteFreshness): boolean => f.state === 'stale' || f.state === 'none';
