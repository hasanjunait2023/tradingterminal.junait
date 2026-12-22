// Own news lock (engine tt_engine/news_lock.py): form checks and the top-bar chip. Pure, so it is unit-tested.

export interface NewsLockEvent { title: string; currency: string; impact: string; time_ms: number; lock_from_ms: number; lock_until_ms: number }
export interface NewsLockView {
  enabled: boolean; calendar_ok: boolean; warning: string; flatten: boolean; flatten_minutes_before: number;
  minutes_before: number; minutes_after: number; impact: string; currencies: string;
  active: NewsLockEvent[]; next: NewsLockEvent[];
}

/** Problems the engine would refuse, in words, before the save is sent (null = fine). */
export function newsLockProblem(r: any): string | null {
  const before = Number(r?.news_lock_minutes_before ?? 0), after = Number(r?.news_lock_minutes_after ?? 0);
  const flat = Number(r?.news_flatten_minutes_before ?? 2);
  for (const [v, what] of [[before, 'Minutes before'], [after, 'Minutes after'], [flat, 'Flatten minutes']] as [number, string][]) {
    if (!Number.isInteger(v) || v < 0 || v > 240) return `${what}: whole minutes from 0 to 240`;
  }
  if (r?.news_flatten) {
    if (flat < 1) return 'Flatten minutes: at least 1';
    if (before < flat) return 'Pre-news flatten needs the lock to start at least as early (minutes before ≥ flatten minutes)';
  }
  return null;
}

function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Top-bar chip: calendar down (warning), a lock active now, or nothing. Times in the PC's own time zone. */
export function newsLockChip(v: NewsLockView | null | undefined): { text: string; tone: 'warn' | 'bad'; title: string } | null {
  if (!v || !v.enabled) return null;
  if (!v.calendar_ok) {
    return { text: 'News lock off: no calendar', tone: 'warn',
      title: `${v.warning || 'news calendar unavailable, news lock not active'}. Orders are not held back around news until the economic calendar loads again${v.flatten ? ', and the pre-news flatten will not run' : ''}.` };
  }
  const a = v.active?.[0];
  if (!a) return null;
  const more = v.active.length > 1 ? ` +${v.active.length - 1}` : '';
  return { text: `News lock ${a.currency} until ${hhmm(a.lock_until_ms)}${more}`, tone: 'bad',
    title: `${a.title} at ${hhmm(a.time_ms)} (${a.impact} impact): no new orders on ${v.currencies === 'all' ? 'any symbol' : `${a.currency} symbols`} until ${hhmm(a.lock_until_ms)}. Closing and tightening stops still work.${v.flatten ? ` Positions on them are closed ${v.flatten_minutes_before} min before the release.` : ''}` };
}
