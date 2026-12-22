// Pure helpers for the recorder / replay bar (unit-tested).

export const REPLAY_SPEEDS = [0.25, 0.5, 1, 2, 5, 10, 20, 30, 60];

export interface SessionMeta {
  id: string; source?: string; symbol?: string; kind?: string; status?: string; detail?: string;
  start_ms?: number | null; end_ms?: number | null; trades?: number; book_records?: number; bytes?: number;
}

export function fmtBytes(b: number | undefined): string {
  const n = b || 0;
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return `${n} B`;
}

export function fmtDuration(ms: number): string {
  if (!(ms > 0)) return '0s';
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** Local clock time with seconds (the same clock as the footprint's time axis). */
export function fmtClock(ms: number, withDate = false): string {
  const d = new Date(ms);
  const t = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  return withDate ? `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${t}` : t;
}

export function sessionLabel(s: SessionMeta): string {
  const span = s.start_ms && s.end_ms ? fmtDuration(s.end_ms - s.start_ms) : '';
  const when = s.start_ms ? fmtClock(s.start_ms, true) : '';
  return [s.symbol || s.id, s.source, when, span, s.kind === 'backfill' ? 'backfill' : ''].filter(Boolean).join(' · ');
}

/** Slider position (0..1000) <-> session time. */
export function toSlider(now: number, start: number, end: number): number {
  if (!(end > start)) return 0;
  return Math.round(Math.min(1, Math.max(0, (now - start) / (end - start))) * 1000);
}
export function fromSlider(pos: number, start: number, end: number): number {
  return Math.round(start + (Math.min(1000, Math.max(0, pos)) / 1000) * (end - start));
}

/** Next speed up or down the ladder. */
export function nextSpeed(speed: number, dir: 1 | -1): number {
  const i = REPLAY_SPEEDS.findIndex((s) => s >= speed - 1e-9);
  const k = i < 0 ? REPLAY_SPEEDS.length - 1 : i;
  return REPLAY_SPEEDS[Math.min(REPLAY_SPEEDS.length - 1, Math.max(0, k + dir))];
}

/** A backfill range from two datetime-local strings (local time); null when invalid or over 7 days. */
export function parseRange(from: string, to: string, now = Date.now()): { start: number; end: number } | null {
  const a = Date.parse(from), b = Date.parse(to);
  if (!isFinite(a) || !isFinite(b)) return null;
  const end = Math.min(b, now);
  if (end <= a || end - a > 7 * 86_400_000) return null;
  return { start: a, end };
}

/** A value for <input type="datetime-local"> in local time. */
export function localMinute(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
