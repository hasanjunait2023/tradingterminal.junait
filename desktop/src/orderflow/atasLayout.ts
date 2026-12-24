// ATAS-style order-flow layout maths (clean-room, Boss 2026-12-24): session
// volume profile (left), visible-range profile (right), POC/VAH/VAL, delta
// subpanel series and session separators. Pure functions over footprint bars;
// rendering stays on the one canvas in OrderFlow.tsx, no per-tick React.

export interface ProfileBar {
  t: number;
  rows: number[]; // [price, bidVol, askVol, ...]
  delta: number;
  volume: number;
}

export type ProfileScope = 'london' | 'session' | 'day' | 'off';
export const PROFILE_SCOPES: [ProfileScope, string][] = [
  ['london', 'Profile: London'], ['session', 'Profile: Session'],
  ['day', 'Profile: Day'], ['off', 'Profile: Off'],
];
export function parseProfileScope(raw: string | null): ProfileScope {
  return PROFILE_SCOPES.some(([s]) => s === raw) ? (raw as ProfileScope) : 'london';
}

/** Session windows in UTC (same convention as the chart session breaks). */
export const OF_SESSIONS = [
  { name: 'Tokyo', startH: 0, endH: 9 },
  { name: 'London', startH: 7, endH: 16 },
  { name: 'New York', startH: 12, endH: 21 },
  { name: 'Sydney', startH: 21, endH: 30 }, // wraps past midnight
] as const;

export interface SessionWindow { name: string; startMs: number; endMs: number }

/** The window a profile scope covers at `nowMs`. London before 07:00 UTC means
 *  yesterday's completed London session (still the reference profile). */
export function sessionWindow(scope: ProfileScope, nowMs: number): SessionWindow | null {
  if (scope === 'off') return null;
  const day = Math.floor(nowMs / 86_400_000) * 86_400_000;
  if (scope === 'day') return { name: 'Day', startMs: day, endMs: day + 86_400_000 };
  const pick = (name: string) => OF_SESSIONS.find((s) => s.name === name)!;
  const win = (s: (typeof OF_SESSIONS)[number], base: number): SessionWindow => ({
    name: s.name, startMs: base + s.startH * 3_600_000, endMs: base + s.endH * 3_600_000,
  });
  if (scope === 'london') {
    const today = win(pick('London'), day);
    return nowMs >= today.startMs ? today : win(pick('London'), day - 86_400_000);
  }
  // session: the latest session that has started (London/NY overlap -> New York)
  let best: SessionWindow | null = null;
  for (const s of OF_SESSIONS) {
    for (const base of [day, day - 86_400_000]) {
      const w = win(s, base);
      if (w.startMs <= nowMs && (!best || w.startMs > best.startMs)) best = w;
    }
  }
  return best;
}

export interface ProfileRow { price: number; bid: number; ask: number; total: number }
export interface VolumeProfile {
  rows: ProfileRow[]; // ascending by price
  poc: number | null; vah: number | null; val: number | null;
  total: number; maxRow: number;
}

/** Aggregate footprint bars in [startMs, endMs) into a volume-at-price profile
 *  with 70% value area (classic two-row expansion from the POC). */
export function profileFromBars(
  bars: readonly ProfileBar[], startMs: number, endMs: number, pct = 0.7,
): VolumeProfile {
  const map = new Map<number, [number, number]>();
  for (const bar of bars) {
    if (bar.t < startMs || bar.t >= endMs) continue;
    for (let j = 0; j + 2 < bar.rows.length; j += 3) {
      const p = bar.rows[j], bid = bar.rows[j + 1], ask = bar.rows[j + 2];
      if (!(bid + ask > 0)) continue;
      const r = map.get(p) || [0, 0];
      r[0] += bid; r[1] += ask;
      map.set(p, r);
    }
  }
  const rows: ProfileRow[] = [...map.entries()]
    .map(([price, [bid, ask]]) => ({ price, bid, ask, total: bid + ask }))
    .sort((a, b) => a.price - b.price);
  const total = rows.reduce((a, r) => a + r.total, 0);
  if (!rows.length || total <= 0) return { rows, poc: null, vah: null, val: null, total, maxRow: 0 };
  let pocI = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i].total > rows[pocI].total) pocI = i;
  let lo = pocI, hi = pocI, inside = rows[pocI].total;
  const target = total * Math.min(1, Math.max(0, pct));
  while (inside < target && (lo > 0 || hi < rows.length - 1)) {
    const up = (rows[hi + 1]?.total ?? 0) + (rows[hi + 2]?.total ?? 0);
    const dn = (rows[lo - 1]?.total ?? 0) + (rows[lo - 2]?.total ?? 0);
    if (hi >= rows.length - 1 || (lo > 0 && dn > up)) {
      const take = Math.min(2, lo);
      for (let k = 0; k < take; k++) inside += rows[--lo].total;
    } else {
      const take = Math.min(2, rows.length - 1 - hi);
      for (let k = 0; k < take; k++) inside += rows[++hi].total;
    }
  }
  return {
    rows, poc: rows[pocI].price, vah: rows[hi].price, val: rows[lo].price,
    total, maxRow: rows[pocI].total,
  };
}

/** Profile from the model's session traded-at-price map (heatmap mode has no
 *  bars in view but the map is the developing session profile). */
export function profileFromMap(map: ReadonlyMap<number, [number, number]>, pct = 0.7): VolumeProfile {
  const bars: ProfileBar[] = [{
    t: 0, delta: 0, volume: 0,
    rows: [...map.entries()].flatMap(([p, [b, a]]) => [p, b, a]),
  }];
  return profileFromBars(bars, -Infinity, Infinity, pct);
}

/** Session-open bar indexes for vertical separators (Tokyo/London/NY/Sydney). */
export function sessionSeparatorBars(bars: readonly { t: number }[]): { index: number; name: string }[] {
  const out: { index: number; name: string }[] = [];
  for (let k = 1; k < bars.length; k++) {
    for (const s of OF_SESSIONS) {
      const day = Math.floor(bars[k].t / 86_400_000) * 86_400_000;
      const boundary = day + (s.startH % 24) * 3_600_000;
      if (bars[k - 1].t < boundary && bars[k].t >= boundary) out.push({ index: k, name: s.name });
    }
  }
  return out;
}
