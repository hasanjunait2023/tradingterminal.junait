// Pure helpers for the look-ahead / repaint checker and the research panels (no React, no DOM):
// the Pine check runs a script on the full bar set and on N truncated copies, then compares the
// plotted values and the trades on the bars both runs share.

export interface Bar { time: number; open: number; high: number; low: number; close: number; volume?: number }
export type PlotSeries = Record<string, ReadonlyArray<{ time: number; value: unknown }>>;
export interface TradeLike { side?: string; entry?: { time: number; price?: number }; entry_time?: number }
export interface Change { time: number; what: string; kind: 'repaint' | 'future data'; truncated: string; full: string; checkedAt: number }

/** Prefix lengths for the truncated runs: evenly spread over the second half, newest bars included. */
export function truncationPoints(n: number, count: number, minBars = 100): number[] {
  if (n <= minBars + 1 || count <= 0) return [];
  const lo = Math.max(minBars, Math.floor(n / 2));
  const out = new Set<number>();
  for (let i = 0; i < count; i++) out.add(Math.round(lo + ((n - 1 - lo) * i) / Math.max(1, count - 1)));
  out.delete(n);
  return [...out].filter((k) => k >= minBars && k < n).sort((a, b) => a - b);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Same value, allowing float noise; null/NaN equal each other. */
export function sameValue(a: unknown, b: unknown, rel = 1e-7): boolean {
  const x = num(a), y = num(b);
  if (x === null || y === null) return x === y || (typeof a !== 'number' && typeof b !== 'number' && String(a) === String(b));
  return Math.abs(x - y) <= rel * Math.max(1, Math.abs(x), Math.abs(y));
}

const show = (v: unknown) => { const x = num(v); return x === null ? 'na' : String(+x.toPrecision(8)); };

/** Plot values of a truncated run (last bar at lastTime) against the full run, on the bars both have. */
export function comparePlots(full: PlotSeries, part: PlotSeries, lastTime: number, checkedAt = lastTime): Change[] {
  const out: Change[] = [];
  for (const [key, pts] of Object.entries(part)) {
    const ref = new Map<number, unknown>();
    for (const p of full[key] ?? []) ref.set(p.time, p.value);
    if (!full[key]) continue;
    for (const p of pts) {
      if (p.time > lastTime || !ref.has(p.time)) continue;
      const f = ref.get(p.time);
      if (!sameValue(p.value, f)) out.push({ time: p.time, what: key, kind: p.time === lastTime ? 'repaint' : 'future data', truncated: show(p.value), full: show(f), checkedAt });
    }
  }
  return out;
}

const entryTime = (t: TradeLike) => t.entry?.time ?? t.entry_time ?? 0;

/** Trades the truncated run opened before its last bar, against the full run's (entry time + side). */
export function compareTrades(full: readonly TradeLike[], part: readonly TradeLike[], lastTime: number): Change[] {
  const key = (t: TradeLike) => `${entryTime(t)}|${t.side ?? ''}`;
  const f = new Set(full.filter((t) => entryTime(t) <= lastTime).map(key));
  const p = new Set(part.filter((t) => entryTime(t) <= lastTime).map(key));
  const out: Change[] = [];
  for (const k of p) if (!f.has(k)) { const [t, s] = k.split('|'); out.push({ time: Number(t), what: `trade ${s}`, kind: 'future data', truncated: 'entered', full: 'no entry', checkedAt: lastTime }); }
  for (const k of f) if (!p.has(k)) { const [t, s] = k.split('|'); out.push({ time: Number(t), what: `trade ${s}`, kind: 'future data', truncated: 'no entry', full: 'entered', checkedAt: lastTime }); }
  return out;
}

/**
 * A secondary series as it stood at `cutoff` (the open time of the truncated set's newest bar, whose
 * period ends at cutoff + chartMs): bars that had closed by then, plus, for the chart's own symbol on a
 * higher timeframe, the still-forming bar rebuilt from the chart bars inside it (what a live chart had).
 */
export function seriesAt(series: readonly Bar[], cutoff: number, tfMs: number, chartMs: number, chartBars?: readonly Bar[]): Bar[] {
  const end = cutoff + chartMs;
  const out = series.filter((b) => b.time + tfMs <= end);
  if (chartBars && tfMs > chartMs) {
    const open = series.find((b) => b.time < end && b.time + tfMs > end);
    if (open) {
      const inside = chartBars.filter((b) => b.time >= open.time && b.time <= cutoff);
      if (inside.length) {
        out.push({ time: open.time, open: inside[0]!.open, high: Math.max(...inside.map((b) => b.high)), low: Math.min(...inside.map((b) => b.low)),
          close: inside[inside.length - 1]!.close, volume: inside.reduce((a, b) => a + (b.volume ?? 0), 0) });
      }
    }
  }
  return out;
}

export interface RepaintReport { ok: boolean; checks: number; changes: Change[]; repaint: number; future: number; summary: string }

export function summarize(changes: Change[], checks: number): RepaintReport {
  const seen = new Set<string>();
  const uniq = changes.filter((c) => { const k = `${c.what}|${c.time}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.time - b.time);
  const repaint = uniq.filter((c) => c.kind === 'repaint').length;
  const future = uniq.length - repaint;
  return {
    ok: uniq.length === 0, checks, changes: uniq.slice(0, 300), repaint, future,
    summary: uniq.length ? `${repaint} repainted and ${future} look-ahead changes found on ${checks} checks` : `No repaint found on ${checks} checks`,
  };
}

// ----- rule backtest realism / data source ------------------------------------------------------
export interface Realism { data_source?: string; spread_mode?: string; fills?: string; spread_used?: { quotes: number; profile: number; fixed: number };
  ticks_used?: number; avg_bar_spread?: number; note?: string }

export function realismLine(r?: Realism | null): string {
  if (!r) return '';
  const parts = [`Data: ${r.data_source ?? 'broker'}`];
  if (r.spread_mode === 'variable' && r.spread_used) {
    const u = r.spread_used;
    parts.push(`variable spread (quotes ${u.quotes}, hour profile ${u.profile}, fixed ${u.fixed} bars)`);
  } else parts.push('fixed spread');
  if (r.fills === 'ticks') parts.push(r.ticks_used ? `real-tick fills (${r.ticks_used.toLocaleString()} ticks)` : 'bar fills (no stored ticks)');
  if (r.note) parts.push(r.note);
  return parts.join(' · ');
}

/** Gaps worth showing first: unexpected ones before weekends and daily breaks. */
export function sortGaps<T extends { kind: string; missing_minutes: number }>(gaps: readonly T[]): T[] {
  const rank = (k: string) => (k === 'weekend' ? 3 : k === 'daily break' ? 2 : 0);
  return [...gaps].sort((a, b) => rank(a.kind) - rank(b.kind) || b.missing_minutes - a.missing_minutes);
}

export function fmtAgo(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return '—';
  const d = Math.max(0, now - ms);
  if (d < 90_000) return 'just now';
  if (d < 5_400_000) return `${Math.round(d / 60_000)} min ago`;
  if (d < 172_800_000) return `${Math.round(d / 3_600_000)} h ago`;
  return `${Math.round(d / 86_400_000)} days ago`;
}
