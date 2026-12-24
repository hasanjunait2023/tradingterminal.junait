// Chart toolbar pure helpers: custom timeframe parsing (Boss 2026-12-24).
// The engine/MT5 supports a fixed minute set; anything else is refused with a
// plain message instead of silently loading the wrong bars.

/** Minute timeframes MT5 actually has (brokers/base.py mt5 map mirrors this). */
export const SUPPORTED_MINUTES = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720];

export interface CustomTf { tf: string; label: string }

/** "3m" / "3" / "2h" / "90s" / "1d" / "1w" / "1M"(month) -> engine timeframe.
 *  Returns null for anything unsupported (e.g. 7m, 90m) — caller toasts why. */
export function parseCustomTimeframe(raw: string): CustomTf | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^1?M$/.test(s)) return { tf: 'M', label: '1M' }; // uppercase M = month (Vela convention)
  const m = /^(\d+)\s*([smhdw])?$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 'm').toLowerCase();
  if (!Number.isInteger(n) || n < 1) return null;
  if (unit === 's') return n <= 3600 ? { tf: `${n}S`, label: `${n}s` } : null;
  if (unit === 'd') return n === 1 ? { tf: 'D', label: '1D' } : null;
  if (unit === 'w') return n === 1 ? { tf: 'W', label: '1W' } : null;
  const minutes = unit === 'h' ? n * 60 : n;
  if (!SUPPORTED_MINUTES.includes(minutes)) return null;
  return { tf: String(minutes), label: tfLabel(String(minutes)) };
}

/** Compact tab/toolbar label for an engine timeframe: 3 -> "3m", 240 -> "4h". */
export function tfLabel(tf: string): string {
  const t = String(tf || '').trim();
  if (t === 'D') return '1D';
  if (t === 'W') return '1W';
  if (t === 'M') return '1M';
  const sub = /^(\d+)([ST])$/i.exec(t);
  if (sub) return `${sub[1]}${sub[2]!.toLowerCase()}`;
  const n = Number(t);
  if (Number.isFinite(n) && n > 0) return n % 60 === 0 ? `${n / 60}h` : `${n}m`;
  return t;
}

export const CUSTOM_TF_HINT = 'Use a supported timeframe: 1m 2m 3m 4m 5m 6m 10m 12m 15m 20m 30m, 1h 2h 3h 4h 6h 8h 12h, 1D 1W 1M, or seconds like 30s';
