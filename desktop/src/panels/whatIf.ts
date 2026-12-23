// Journal > What-if helpers (pure, unit-tested): the custom rule form to the engine's rule set, a one-line
// description of a rule set, R formats and the equity comparison chart's lines. The engine replays the trades
// (POST /journal/whatif, tt_engine/whatif.py).

export interface WiRules {
  name?: string;
  sl?: { mode: 'actual' | 'r' | 'pips'; value?: number | null };
  tp?: { mode: 'actual' | 'none' | 'r' | 'pips'; value?: number | null };
  break_even?: { trigger_r?: number | null; trigger_pips?: number | null; offset_pips?: number } | null;
  trailing?: { mode: 'pips' | 'atr' | 'swing'; distance_pips?: number | null; atr_mult?: number; atr_period?: number; timeframe?: string; swing_bars?: number } | null;
  time_stop_hours?: number | null;
  exit?: 'actual' | 'rules';
  horizon_hours?: number;
}
export interface WiStats { name?: string; trades: number; net_r: number; win_rate: number | null; expectancy_r: number | null; max_dd_r: number; profit_factor: number | null }
export interface WiAlt { status: string; r: number | null; actual_r: number | null; reason?: string; detail?: string; exit_ms?: number; exit_price?: number; same_bar?: boolean; assumed_stop?: boolean }
export interface WiTrade {
  key: string; account_id: string; position_id: number; symbol: string; side: string; open_ms: number; close_ms: number;
  entry: number; exit: number; sl: number | null; tp: number | null; setup: string; session: string; status: string;
  actual_r: number | null; alts: WiAlt[];
}
export interface WiGroup { key: string; trades: number; actual_net_r: number; alt_net_r: number[]; diff_r: number[] }
export interface WiReport {
  rules: WiRules[]; counts: { trades: number; used: number; no_data: number; no_stop: number };
  actual: WiStats; alts: WiStats[]; money: { trades: number; actual: number; alts: number[] };
  by_setup: WiGroup[]; by_session: WiGroup[]; equity: { t: number; actual: number; alts: number[] }[];
  trades: WiTrade[]; notes: Record<string, string>; spread?: { source: string; fixed_pips: number }; limited?: boolean;
}

/** The custom form, all text fields as typed. */
export interface CustomForm {
  name: string; sl_mode: 'actual' | 'r' | 'pips'; sl_value: string; tp_mode: 'actual' | 'none' | 'r' | 'pips'; tp_value: string;
  be_on: boolean; be_r: string; be_offset: string; trail: 'off' | 'pips' | 'atr'; trail_value: string; trail_tf: string;
  time_stop: string; exit: 'actual' | 'rules'; horizon: string;
}
export const BLANK_FORM: CustomForm = {
  name: 'Custom', sl_mode: 'actual', sl_value: '', tp_mode: 'actual', tp_value: '', be_on: false, be_r: '1', be_offset: '0',
  trail: 'off', trail_value: '', trail_tf: '15', time_stop: '', exit: 'actual', horizon: '24',
};

const num = (s: string) => { const v = Number(String(s).trim()); return String(s).trim() !== '' && Number.isFinite(v) ? v : null; };

/** Custom form to a rule set, or the first problem as a sentence. */
export function formToRules(f: CustomForm): { rules?: WiRules; error?: string } {
  const r: WiRules = { name: f.name.trim().slice(0, 40) || 'Custom', exit: f.exit };
  if (f.sl_mode !== 'actual') {
    const v = num(f.sl_value);
    if (v == null || v <= 0) return { error: `Stop loss in ${f.sl_mode === 'r' ? 'R' : 'pips'} needs a number above 0` };
    r.sl = { mode: f.sl_mode, value: v };
  }
  if (f.tp_mode !== 'actual') {
    if (f.tp_mode === 'none') r.tp = { mode: 'none' };
    else {
      const v = num(f.tp_value);
      if (v == null || v <= 0) return { error: `Take profit in ${f.tp_mode === 'r' ? 'R' : 'pips'} needs a number above 0` };
      r.tp = { mode: f.tp_mode, value: v };
    }
  }
  if (f.be_on) {
    const t = num(f.be_r), o = num(f.be_offset || '0');
    if (t == null || t <= 0) return { error: 'Break-even needs a trigger in R above 0' };
    if (o == null || o < 0) return { error: 'Break-even offset is pips, 0 or more' };
    r.break_even = { trigger_r: t, offset_pips: o };
  }
  if (f.trail !== 'off') {
    const v = num(f.trail_value);
    if (v == null || v <= 0) return { error: f.trail === 'pips' ? 'Trailing distance needs pips above 0' : 'ATR multiple needs a number above 0' };
    r.trailing = f.trail === 'pips' ? { mode: 'pips', distance_pips: v } : { mode: 'atr', atr_mult: v, atr_period: 14, timeframe: f.trail_tf || '15' };
  }
  if (f.time_stop.trim()) {
    const v = num(f.time_stop);
    if (v == null || v <= 0 || v > 168) return { error: 'Time stop is hours, above 0 and at most 168' };
    r.time_stop_hours = v;
  }
  if (f.exit === 'rules') {
    const v = num(f.horizon);
    if (v == null || v < 1 || v > 168) return { error: 'Horizon is hours, 1 to 168' };
    r.horizon_hours = v;
  }
  return { rules: r };
}

const g = (v: number | null | undefined) => (v == null ? '' : String(Number(v.toFixed(2))));

/** "SL yours · TP 2R · BE at 1R · trail 1.5 ATR (M15) · time stop 4h · exit by the rules" */
export function describe(r: WiRules): string {
  const parts: string[] = [];
  const sl = r.sl?.mode ?? 'actual', tp = r.tp?.mode ?? 'actual';
  parts.push(sl === 'actual' ? 'SL yours' : `SL ${g(r.sl?.value)}${sl === 'r' ? 'R' : ' pips'}`);
  parts.push(tp === 'actual' ? 'TP yours' : tp === 'none' ? 'no TP' : `TP ${g(r.tp?.value)}${tp === 'r' ? 'R' : ' pips'}`);
  if (r.break_even) parts.push(r.break_even.trigger_r != null ? `BE at ${g(r.break_even.trigger_r)}R` : `BE at ${g(r.break_even.trigger_pips)} pips`);
  if (r.trailing) {
    const t = r.trailing;
    parts.push(t.mode === 'pips' ? `trail ${g(t.distance_pips)} pips` : t.mode === 'atr' ? `trail ${g(t.atr_mult ?? 2)} ATR (M${t.timeframe ?? '15'})` : `trail swing ${t.swing_bars ?? 5} bars`);
  }
  if (r.time_stop_hours) parts.push(`time stop ${g(r.time_stop_hours)}h`);
  parts.push(r.exit === 'rules' ? `exit by the rules (up to ${g(r.horizon_hours ?? 24)}h)` : 'else your exit');
  return parts.join(' · ');
}

export const fmtR = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}R`);
export const fmtPct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`);
export const rTone = (v: number | null | undefined) => (v == null || !Number.isFinite(v) || Math.abs(v) < 1e-9 ? '' : v > 0 ? 'good' : 'bad');

/** Lines of the equity comparison chart: SVG polyline points in a w x h box, one line for his trades and one per
 * rule set, on a shared R scale that always includes 0. */
export function equityLines(eq: WiReport['equity'], n: number, w = 600, h = 180, pad = 6): { actual: string; alts: string[]; zeroY: number; min: number; max: number } {
  const vals = [0, ...eq.flatMap((p) => [p.actual, ...p.alts.slice(0, n)])];
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const x = (i: number) => pad + (eq.length ? (i / eq.length) * (w - 2 * pad) : 0); // point 0 is the start (0R)
  const y = (v: number) => pad + (1 - (v - min) / span) * (h - 2 * pad);
  const line = (pick: (p: WiReport['equity'][number]) => number) =>
    [`${x(0).toFixed(1)},${y(0).toFixed(1)}`, ...eq.map((p, i) => `${x(i + 1).toFixed(1)},${y(pick(p)).toFixed(1)}`)].join(' ');
  return { actual: line((p) => p.actual), alts: Array.from({ length: n }, (_, k) => line((p) => p.alts[k] ?? 0)), zeroY: y(0), min, max };
}

export const STATUS_TEXT: Record<string, string> = { ok: '', no_data: 'no data', no_stop: 'no stop' };
