// Pure helpers for the journal upgrade: exit efficiency, the tilt meter's look and words, missed-trade
// form checks and outcome labels, and how a trade replay frames the chart. No React, no engine calls,
// so they run under node --test.

export interface EffTrade { mfe?: number | null; mae?: number | null; gross?: number | null; net?: number | null; initial_risk?: number | null }
export interface Efficiency { captured: number | null; left: number | null; maeOfRisk: number | null }

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Same arithmetic as the engine (journal_review.exit_efficiency): captured = gross / MFE (capped at 1,
 *  floored at -5), left = MFE not kept, maeOfRisk = MAE / initial risk. */
export function exitEfficiency(t: EffTrade): Efficiency {
  const gross = fin(t.gross) ? t.gross : fin(t.net) ? t.net : null;
  let captured: number | null = null, left: number | null = null, maeOfRisk: number | null = null;
  if (fin(t.mfe) && t.mfe > 0 && gross != null) {
    captured = r3(Math.max(-5, Math.min(1, gross / t.mfe)));
    left = r2(Math.max(0, t.mfe - gross));
  }
  if (fin(t.mae) && fin(t.initial_risk) && t.initial_risk > 0) maeOfRisk = r3(t.mae / t.initial_risk);
  return { captured, left, maeOfRisk };
}

/** "62%" with a tone: most of the move kept is good, a winner given back is bad. */
export function capturedLabel(c: number | null): { text: string; tone: '' | 'good' | 'warn' | 'bad' } {
  if (c == null) return { text: '—', tone: '' };
  const text = `${Math.round(c * 100)}%`;
  return { text, tone: c >= 0.6 ? 'good' : c >= 0.25 ? 'warn' : 'bad' };
}

// ----- tilt -----------------------------------------------------------------------------------
export type TiltLevel = 'calm' | 'watch' | 'elevated' | 'high';
export interface TiltDriver { key: string; label: string; count: number; points: number; detail: string }
export interface Tilt { score: number; level: TiltLevel; drivers: TiltDriver[]; trades_today: number; usual_trades: number | null; loss_streak: number }

export function tiltLevel(score: number): TiltLevel {
  return score < 25 ? 'calm' : score < 50 ? 'watch' : score < 75 ? 'elevated' : 'high';
}
export function tiltTone(level: TiltLevel): 'good' | 'info' | 'warn' | 'bad' {
  return level === 'calm' ? 'good' : level === 'watch' ? 'info' : level === 'elevated' ? 'warn' : 'bad';
}
const ADVICE: Record<TiltLevel, string> = {
  calm: 'Trading looks calm.',
  watch: 'A few signs of pressure. Slow down before the next entry.',
  elevated: 'Pressure is building. Consider a break and re-read your plan.',
  high: 'Strong signs of tilt. Step away from the screen for a while.',
};
/** One gentle sentence and the top drivers, for the tooltip and the card. */
export function tiltText(t: Pick<Tilt, 'level' | 'drivers'>, maxDrivers = 3): string {
  const ds = t.drivers.slice(0, maxDrivers).map((d) => d.detail);
  return ds.length ? `${ADVICE[t.level]} ${ds.join('; ')}.` : ADVICE[t.level];
}
/** Meter fill (0-100) that never shows as empty for a non-zero score. */
export function tiltFill(score: number): number {
  if (!fin(score) || score <= 0) return 0;
  return Math.max(4, Math.min(100, Math.round(score)));
}

// ----- missed trades --------------------------------------------------------------------------
export interface MissedForm { symbol: string; side: 'buy' | 'sell'; time: string; entry: string; sl: string; tp: string; playbook: string; reason: string; notes: string; timeframe: string }
export interface MissedOutcome { result: 'tp' | 'sl' | 'open' | 'not_triggered' | 'no_data' | 'invalid'; r: number | null; detail: string; both_in_bar?: boolean }

const num = (s: string): number | null => {
  const t = s.trim().replace(',', '.');
  if (!t) return null;
  if (!/^\d*\.?\d+$/.test(t)) return NaN;
  return Number(t);
};
/** Parse a datetime-local value as the user's local time. */
export function localInputToMs(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const d = new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}
export function msToLocalInput(ms: number): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function buildMissed(f: MissedForm, accountId: string, now = Date.now()): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const symbol = f.symbol.trim().toUpperCase();
  if (!/^[A-Z0-9/_.#:+-]{1,40}$/.test(symbol)) return { ok: false, error: 'Enter the symbol, e.g. XAUUSD.' };
  const time = localInputToMs(f.time);
  if (time == null) return { ok: false, error: 'Enter when you saw the setup.' };
  if (time > now + 60_000) return { ok: false, error: 'The setup time is in the future.' };
  const entry = num(f.entry), sl = num(f.sl), tp = num(f.tp);
  if ([entry, sl, tp].some((v) => v != null && (Number.isNaN(v) || v <= 0))) return { ok: false, error: 'Prices must be positive numbers.' };
  if (sl == null) return { ok: false, error: 'Enter the planned stop loss.' };
  const buy = f.side === 'buy';
  if (entry != null) {
    if (buy ? !(sl < entry) : !(sl > entry)) return { ok: false, error: `For a ${f.side} the stop loss must be ${buy ? 'below' : 'above'} the entry.` };
    if (tp != null && (buy ? !(tp > entry) : !(tp < entry))) return { ok: false, error: 'The take profit must be on the profit side of the entry.' };
  } else if (tp != null && (buy ? !(tp > sl) : !(tp < sl))) return { ok: false, error: 'The take profit must be on the other side of the stop loss.' };
  return {
    ok: true,
    body: {
      account_id: accountId, symbol, side: f.side, time_ms: time, entry, sl, tp,
      playbook: f.playbook.trim() || null, reason: f.reason.trim() || null, notes: f.notes.trim() || null, timeframe: f.timeframe || null,
    },
  };
}

export function outcomeLabel(o: MissedOutcome | null | undefined): { text: string; tone: '' | 'good' | 'bad' | 'warn' } {
  if (!o) return { text: 'not checked', tone: '' };
  switch (o.result) {
    case 'tp': return { text: `TP first · +${(o.r ?? 0).toFixed(2)}R`, tone: 'good' };
    case 'sl': return { text: `SL first · -1.00R${o.both_in_bar ? ' *' : ''}`, tone: 'bad' };
    case 'open': return { text: `running · ${(o.r ?? 0) >= 0 ? '+' : ''}${(o.r ?? 0).toFixed(2)}R`, tone: 'warn' };
    case 'not_triggered': return { text: 'entry never reached', tone: '' };
    case 'invalid': return { text: 'bad levels', tone: 'bad' };
    default: return { text: 'no price data', tone: '' };
  }
}

// ----- replay framing ---------------------------------------------------------------------------
export interface ReplayTrade { open_ms: number; close_ms: number | null; side: string; avg_entry: number; avg_exit: number | null }
/** A timeframe that shows the whole trade in roughly 40-300 bars, and the time range with room on
 *  both sides (a quarter of the trade, at least 20 bars). */
export function replayFrame(t: ReplayTrade, now = Date.now()): { timeframe: string; from: number; to: number; barMs: number } {
  const end = t.close_ms ?? now;
  const dur = Math.max(60_000, end - t.open_ms);
  const tfs: [string, number][] = [['1', 60_000], ['5', 300_000], ['15', 900_000], ['60', 3_600_000], ['240', 14_400_000], ['D', 86_400_000]];
  let pick = tfs[tfs.length - 1]!;
  for (const tf of tfs) { if (dur / tf[1] <= 150) { pick = tf; break; } }
  const pad = Math.max(dur * 0.25, pick[1] * 20);
  return { timeframe: pick[0], barMs: pick[1], from: t.open_ms - pad, to: Math.min(end + pad, now + pick[1] * 5) };
}

/** Whether a screenshot of the chart on screen shows this trade's symbol (broker suffixes and
 *  "provider:" prefixes ignored). */
export function sameSymbol(chartSymbol: string, tradeSymbol: string): boolean {
  const n = (s: string) => (s.includes(':') ? s.split(':').pop()! : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const a = n(chartSymbol), b = n(tradeSymbol);
  if (!a || !b) return false;
  return a === b || (a.length >= 6 && b.startsWith(a) && b.length - a.length <= 2) || (b.length >= 6 && a.startsWith(b) && a.length - b.length <= 2);
}

/** "2026-W51" -> "Dec 14 – Dec 20" in the user's locale (from the engine's week start). */
export function weekRangeLabel(fromMs: number, toMs: number): string {
  const f = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${f(fromMs)} – ${f(toMs - 1)}`;
}

// ----- CSV export -----------------------------------------------------------------------------
export interface CsvTrade {
  account_id?: string; position_id?: number; symbol?: string; side?: string; status?: string;
  open_ms?: number; close_ms?: number | null; avg_entry?: number; avg_exit?: number | null;
  volume?: number; gross?: number; costs?: number; net?: number; r_multiple?: number | null;
  mae?: number | null; mfe?: number | null; setup?: string | null; strategy?: string | null;
  tags?: string | null; emotion?: string | null; rating?: number | null; mistakes?: string | null;
  notes?: string | null; plan_followed?: number | null;
}
const CSV_COLS: [string, (t: CsvTrade) => unknown][] = [
  ['account', (t) => t.account_id], ['position_id', (t) => t.position_id], ['symbol', (t) => t.symbol],
  ['side', (t) => t.side], ['status', (t) => t.status],
  ['opened', (t) => (t.open_ms ? new Date(t.open_ms).toISOString() : '')],
  ['closed', (t) => (t.close_ms ? new Date(t.close_ms).toISOString() : '')],
  ['entry', (t) => t.avg_entry], ['exit', (t) => t.avg_exit], ['volume', (t) => t.volume],
  ['gross', (t) => t.gross], ['costs', (t) => t.costs], ['net', (t) => t.net],
  ['r_multiple', (t) => t.r_multiple], ['mae', (t) => t.mae], ['mfe', (t) => t.mfe],
  ['setup', (t) => t.setup], ['strategy', (t) => t.strategy], ['tags', (t) => t.tags],
  ['emotion', (t) => t.emotion], ['rating', (t) => t.rating], ['mistakes', (t) => t.mistakes],
  ['plan_followed', (t) => t.plan_followed], ['notes', (t) => t.notes],
];
function csvCell(v: unknown): string {
  if (v == null) return '';
  // Formula-injection guard: a text cell starting with = + - @ (notes, setup) must not run
  // as a spreadsheet formula. Numbers are left alone so negative P&L stays numeric.
  const s = typeof v === 'string' && /^\s*[=+\-@]/.test(v) ? `'${v}` : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** Journal trades as CSV (setup/note captured at entry included), oldest first. */
export function tradesToCsv(trades: CsvTrade[]): string {
  const rows = [...trades].sort((a, b) => (a.open_ms ?? 0) - (b.open_ms ?? 0));
  return [CSV_COLS.map(([h]) => h).join(','), ...rows.map((t) => CSV_COLS.map(([, f]) => csvCell(f(t))).join(','))].join('\n') + '\n';
}
