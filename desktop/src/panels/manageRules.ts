// Pure helpers behind trade management, the equity guard bar, account notifications, the start-up
// check and backups. No React, no DOM: unit tested in test/manageRules.test.ts.

// ----- numbers -------------------------------------------------------------------------------------
/** A plain non-negative decimal ("0.5", "0,5", ".5", "2."); anything else is null. */
export function dec(s: string): number | null {
  const t = (s ?? '').trim();
  if (!/^(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return null;
  const n = Number(t.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
const isInt = (n: number) => Math.floor(n) === n;

// ----- trade management form <-> engine rules (engine/tt_engine/trade_manager.py ManageRules) -------
export type BeForm = { on: boolean; kind: 'r' | 'pips'; value: string; offset: string };
export type TrailMode = 'pips' | 'atr' | 'swing';
export type TrailForm = { on: boolean; mode: TrailMode; distance: string; atrMult: string; atrPeriod: string; timeframe: string; swingBars: string; buffer: string; startR: string; step: string };
export type TpRow = { kind: 'r' | 'price'; value: string; percent: string };
export type ManageForm = { be: BeForm; tr: TrailForm; tps: TpRow[]; beAfterTp1: boolean; riskPips: string };
export type ManageErrors = Record<string, string>;

export const TRAIL_TIMEFRAMES = ['1', '5', '15', '30', '60', '240', 'D'];
export const MAX_TP_LEVELS = 5;

export function emptyManageForm(): ManageForm {
  return {
    be: { on: false, kind: 'r', value: '1', offset: '0' },
    tr: { on: false, mode: 'pips', distance: '20', atrMult: '2', atrPeriod: '14', timeframe: '15', swingBars: '5', buffer: '0', startR: '', step: '1' },
    tps: [], beAfterTp1: false, riskPips: '',
  };
}

const s = (v: unknown, dflt = '') => (v == null ? dflt : String(v));

/** Fill the form from saved rules (null keeps the empty form). */
export function rulesToForm(r: any): ManageForm {
  const f = emptyManageForm();
  if (!r) return f;
  if (r.break_even) {
    const useR = r.break_even.trigger_r != null;
    f.be = { on: true, kind: useR ? 'r' : 'pips', value: s(useR ? r.break_even.trigger_r : r.break_even.trigger_pips), offset: s(r.break_even.offset_pips, '0') };
  }
  if (r.trailing) {
    const t = r.trailing;
    f.tr = { on: true, mode: t.mode, distance: s(t.distance_pips, f.tr.distance), atrMult: s(t.atr_mult, f.tr.atrMult), atrPeriod: s(t.atr_period, f.tr.atrPeriod),
      timeframe: s(t.timeframe, '15'), swingBars: s(t.swing_bars, f.tr.swingBars), buffer: s(t.buffer_pips, '0'), startR: s(t.start_r), step: s(t.step_pips, '1') };
  }
  f.tps = (r.take_profits || []).map((t: any) => ({ kind: t.r != null ? 'r' : 'price', value: s(t.r ?? t.price), percent: s(t.percent) }));
  f.beAfterTp1 = !!r.sl_to_be_after_tp1;
  f.riskPips = s(r.risk_pips);
  return f;
}

export function usesR(f: ManageForm): boolean {
  return (f.be.on && f.be.kind === 'r') || (f.tr.on && f.tr.startR.trim() !== '') || f.tps.some((t) => t.kind === 'r');
}

/** Validate the form like the engine does and build the PUT body. `hasSl`: the position has a stop loss. */
export function buildManageRules(f: ManageForm, hasSl = true): { ok: true; rules: any } | { ok: false; errors: ManageErrors } {
  const e: ManageErrors = {};
  const rules: any = { take_profits: [], sl_to_be_after_tp1: f.beAfterTp1 };
  const need = (key: string, text: string, ok: (n: number) => boolean, msg: string): number | null => {
    const n = dec(text);
    if (n == null || !ok(n)) { e[key] = msg; return null; }
    return n;
  };
  if (f.be.on) {
    const v = f.be.kind === 'r' ? need('be.value', f.be.value, (n) => n > 0 && n <= 100, 'Enter an R above 0, up to 100')
      : need('be.value', f.be.value, (n) => n > 0, 'Enter pips above 0');
    const off = f.be.offset.trim() === '' ? 0 : need('be.offset', f.be.offset, () => true, 'Enter 0 or more pips');
    if (v != null && off != null) rules.break_even = { [f.be.kind === 'r' ? 'trigger_r' : 'trigger_pips']: v, offset_pips: off };
  }
  if (f.tr.on) {
    const t: any = { mode: f.tr.mode, timeframe: f.tr.timeframe };
    const step = f.tr.step.trim() === '' ? 0 : need('tr.step', f.tr.step, () => true, 'Enter 0 or more pips');
    if (step != null) t.step_pips = step;
    if (f.tr.startR.trim() !== '') { const r = need('tr.startR', f.tr.startR, (n) => n <= 100, 'Enter an R from 0 to 100, or leave empty'); if (r != null) t.start_r = r; }
    if (f.tr.mode === 'pips') { const d = need('tr.distance', f.tr.distance, (n) => n > 0, 'Enter a distance above 0 pips'); if (d != null) t.distance_pips = d; }
    if (f.tr.mode === 'atr') {
      const m = need('tr.atrMult', f.tr.atrMult, (n) => n > 0 && n <= 50, 'Enter a multiple above 0, up to 50');
      const p = need('tr.atrPeriod', f.tr.atrPeriod, (n) => isInt(n) && n >= 2 && n <= 500, 'Enter a whole number from 2 to 500');
      if (m != null) t.atr_mult = m;
      if (p != null) t.atr_period = p;
    }
    if (f.tr.mode === 'swing') {
      const b = need('tr.swingBars', f.tr.swingBars, (n) => isInt(n) && n >= 2 && n <= 500, 'Enter a whole number from 2 to 500');
      const buf = f.tr.buffer.trim() === '' ? 0 : need('tr.buffer', f.tr.buffer, () => true, 'Enter 0 or more pips');
      if (b != null) t.swing_bars = b;
      if (buf != null) t.buffer_pips = buf;
    }
    rules.trailing = t;
  }
  if (f.tps.length > MAX_TP_LEVELS) e.tps = `Up to ${MAX_TP_LEVELS} take-profit levels`;
  let total = 0;
  f.tps.forEach((row, i) => {
    const v = row.kind === 'r' ? need(`tp.${i}.value`, row.value, (n) => n > 0 && n <= 100, 'R above 0, up to 100')
      : need(`tp.${i}.value`, row.value, (n) => n > 0, 'Price above 0');
    const pct = need(`tp.${i}.percent`, row.percent, (n) => n > 0 && n <= 100, '% from above 0 to 100');
    if (pct != null) total += pct;
    if (v != null && pct != null) rules.take_profits.push({ [row.kind]: v, percent: pct });
  });
  if (total > 100 + 1e-9) e.tps = `The levels add up to ${round2(total)}% of the position; keep the total at 100% or less`;
  if (f.riskPips.trim() !== '') { const r = need('riskPips', f.riskPips, (n) => n > 0, 'Enter pips above 0, or leave empty'); if (r != null) rules.risk_pips = r; }
  if (!f.be.on && !f.tr.on && !f.tps.length && !f.beAfterTp1) e.form = 'Turn on at least one rule';
  if (!hasSl && usesR(f) && f.riskPips.trim() === '' && !e.riskPips) e.riskPips = 'Rules in R need a stop loss on the position, or the size of 1 R in pips here';
  return Object.keys(e).length ? { ok: false, errors: e } : { ok: true, rules };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function tpTotal(tps: TpRow[]): number {
  return round2(tps.reduce((a, t) => a + (dec(t.percent) ?? 0), 0));
}

/** One short line for a badge tooltip: "Break-even at 1R · Trailing 20 pips · 2 take-profits". */
export function ruleSummary(r: any): string {
  if (!r) return '';
  const out: string[] = [];
  if (r.break_even) out.push(`Break-even at ${r.break_even.trigger_r != null ? `${r.break_even.trigger_r}R` : `${r.break_even.trigger_pips} pips`}`);
  if (r.trailing) {
    const t = r.trailing;
    out.push(t.mode === 'pips' ? `Trailing ${t.distance_pips} pips` : t.mode === 'atr' ? `Trailing ${t.atr_mult}× ATR(${t.atr_period})` : `Trailing swing ${t.swing_bars} bars`);
  }
  const n = (r.take_profits || []).length;
  if (n) out.push(`${n} take-profit${n === 1 ? '' : 's'}`);
  if (r.sl_to_be_after_tp1) out.push('break-even after TP1');
  return out.join(' · ');
}

/** account|ticket -> rules of the active managed positions, from GET /manage. */
export function managedIndex(list: any[] | undefined): Map<string, any> {
  const m = new Map<string, any>();
  for (const x of list || []) if (x?.active) m.set(`${x.account_id}|${x.ticket}`, x);
  return m;
}

/** ticket -> the active OCO pair it belongs to, for one account. */
export function ocoIndex(pairs: any[] | undefined, account: string): Map<number, { id: string; other: number }> {
  const m = new Map<number, { id: string; other: number }>();
  for (const p of pairs || []) {
    if (p?.account_id !== account || (p.status && p.status !== 'active')) continue;
    m.set(p.ticket_a, { id: p.id, other: p.ticket_b });
    m.set(p.ticket_b, { id: p.id, other: p.ticket_a });
  }
  return m;
}

/** Why two selected pending orders can't be linked (null = they can). */
export function ocoProblem(selected: number[], oco: Map<number, unknown>): string | null {
  if (selected.length !== 2) return 'Select exactly two pending orders';
  if (selected[0] === selected[1]) return 'Select two different orders';
  if (selected.some((t) => oco.has(t))) return 'One of these orders is already in an OCO pair';
  return null;
}

// ----- equity guard bar ------------------------------------------------------------------------------
export interface GuardLevel { rule: string; key: string; label: string; loss: number; limit: number; used: number; warn_at: number; breach_at: number; flatten: boolean; floor_equity: number }
export interface GuardMeter { rule: string; short: string; tone: 'good' | 'warn' | 'bad'; fill: number; warnAt: number; breachAt: number; room: number; roomPct: number; tooltip: string }

const SHORT: Record<string, string> = { own_daily: 'Daily', own_dd: 'Max DD', prop_daily: 'Prop daily', prop_max: 'Prop max' };

export function fmtMoney(n: number, cur = ''): string {
  const v = (Number.isFinite(n) ? n : 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cur ? `${v} ${cur}` : v;
}

/** Where floating equity stands against each live limit, ready to draw. */
export function guardMeters(levels: GuardLevel[] | undefined, currency = ''): GuardMeter[] {
  return (levels || []).map((lv) => {
    const used = Math.max(0, lv.used || 0);
    const breachAt = lv.breach_at > 0 ? lv.breach_at : 1;
    const warnAt = Math.min(lv.warn_at > 0 ? lv.warn_at : breachAt, breachAt);
    const tone: GuardMeter['tone'] = used >= breachAt ? 'bad' : used >= warnAt ? 'warn' : 'good';
    const fires = lv.limit * breachAt; // money lost when the guard acts
    const room = Math.max(0, fires - lv.loss);
    const action = lv.rule === 'own_dd' ? 'blocks new orders' : lv.flatten ? 'closes every position and locks the account' : 'locks the account for new orders';
    const pct = (x: number) => `${round2(x * 100)}%`;
    const tooltip = [
      `${lv.label}`,
      `Lost ${fmtMoney(lv.loss, currency)} of ${fmtMoney(lv.limit, currency)} (${pct(used)} of the limit)`,
      `Warning at ${pct(warnAt)}; guard acts at ${pct(breachAt)}${breachAt < 1 ? ' (safety buffer)' : ''} and ${action}`,
      `Room left: ${fmtMoney(room, currency)} · guard equity ${fmtMoney(lv.floor_equity, currency)}`,
    ].join('\n');
    return { rule: lv.rule, short: SHORT[lv.rule] || lv.label, tone, fill: Math.min(1, used), warnAt, breachAt, room, roomPct: fires > 0 ? Math.max(0, 1 - lv.loss / fires) : 0, tooltip };
  });
}

// ----- risk events and account notifications ---------------------------------------------------------
const RISK_TEXT: Record<string, string> = {
  warn: 'warning, close to the limit', guard_flatten: 'guard closed every position and locked the account',
  close_all: 'all positions closed', guard_retry: 'guard is retrying to close what is still open',
  guard_gave_up: 'guard could not close everything; check the broker now', lock: 'account locked', blocked: 'order blocked', alert: 'alert',
  news_warn: 'positions open into the news', news_flatten: 'closing positions before the news', news_flatten_retry: 'retrying the pre-news close',
  news_flatten_gave_up: 'pre-news close did not finish; close by hand', close_symbols: 'positions closed / orders cancelled',
  calendar_unavailable: 'news calendar unavailable, news lock not active',
};
export function riskEventText(rule: string, action: string): string {
  return `${rule}: ${RISK_TEXT[action] ?? action}`;
}
export function riskEventTone(action: string): 'info' | 'good' | 'bad' {
  return ['blocked', 'lock', 'close_all', 'guard_flatten', 'guard_gave_up', 'warn', 'news_flatten', 'news_flatten_gave_up', 'calendar_unavailable'].includes(action) ? 'bad' : 'info';
}
/** The notify kind that repeats a risk event with more detail (the app then shows only the notify). */
export function riskEventPairsWith(action: string): string | null {
  if (['news_warn', 'news_flatten', 'news_flatten_gave_up', 'calendar_unavailable'].includes(action)) return 'news';
  return action === 'warn' ? 'drawdown' : action === 'guard_flatten' || action === 'guard_gave_up' ? 'guard' : action === 'lock' ? 'lock' : null;
}
export function notifyTone(severity: string | undefined): 'info' | 'good' | 'bad' {
  return severity === 'critical' || severity === 'warning' ? 'bad' : 'info';
}
export const NOTIFY_LABEL: Record<string, string> = {
  margin: 'Margin level', drawdown: 'Drawdown warning', lock: 'Account locked', disconnect: 'Broker connection',
  no_sl: 'Position without stop loss', guard: 'Equity guard', manage: 'Trade management and OCO', news: 'News lock and pre-news close',
};
/** Same condition reported by two channels within seconds shows once. */
export function noticeDedupeKey(account: string, text: string): string {
  const m = /#(\d+) has no stop loss/.exec(text || '');
  return m ? `nosl|${account}|${m[1]}` : `${account}|${(text || '').trim().toLowerCase()}`;
}

// ----- start-up check (GET /reliability/startup_report) ----------------------------------------------
export interface StartupAccount { id: string; name: string; status: string; issues: string[]; noSl: { ticket: number; symbol: string; side: string; volume: number }[]; closedAway: number; unknown: number; outside: number; locked: string }
export function startupSummary(report: any): { time: number; ok: boolean; issueCount: number; accounts: StartupAccount[] } | null {
  if (!report || !Array.isArray(report.accounts) || report.ok == null) return null;
  const accounts: StartupAccount[] = report.accounts.map((a: any) => ({
    id: a.account_id, name: a.name || a.account_id, status: a.status, issues: a.issues || [],
    noSl: (a.positions_without_sl || []).map((p: any) => ({ ticket: p.ticket, symbol: p.symbol, side: p.side, volume: p.volume })),
    closedAway: (a.closed_while_away || []).length, unknown: (a.unknown_orders || []).length, outside: (a.opened_outside_app || []).length,
    locked: a.locked ? a.lock_reason || 'locked' : '',
  }));
  const issueCount = accounts.reduce((n, a) => n + a.issues.length, 0);
  return { time: Number(report.time_ms) || 0, ok: !!report.ok && issueCount === 0, issueCount, accounts };
}

// ----- notification settings (PUT /settings/notify) --------------------------------------------------
export interface NotifyForm { enabled: boolean; app: boolean; telegram: boolean; telegram_chat_id: string; margin_level_pct: string; disconnect_s: string; no_sl_grace_s: string; cooldown_min: string; kinds: Record<string, boolean> }
export function notifyToForm(n: any): NotifyForm {
  return { enabled: !!n?.enabled, app: n?.app !== false, telegram: !!n?.telegram, telegram_chat_id: s(n?.telegram_chat_id), margin_level_pct: s(n?.margin_level_pct, '150'),
    disconnect_s: s(n?.disconnect_s, '60'), no_sl_grace_s: s(n?.no_sl_grace_s, '30'), cooldown_min: s(n?.cooldown_min, '30'), kinds: { ...(n?.kinds || {}) } };
}
export function buildNotify(f: NotifyForm): { ok: true; body: any } | { ok: false; errors: Record<string, string> } {
  const e: Record<string, string> = {};
  const range = (k: keyof NotifyForm, lo: number, hi: number, int: boolean, msg: string) => {
    const n = dec(String(f[k]));
    if (n == null || n < lo || n > hi || (int && !isInt(n))) { e[k] = msg; return 0; }
    return n;
  };
  const chat = f.telegram_chat_id.trim();
  if (chat && !/^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/.test(chat)) e.telegram_chat_id = 'A number such as 123456789 or -100…, or @channelname';
  if (f.telegram && f.enabled && !chat) e.telegram_chat_id = 'Enter the chat id, or turn Telegram off';
  const body = {
    enabled: f.enabled, app: f.app, telegram: f.telegram, telegram_chat_id: chat,
    margin_level_pct: range('margin_level_pct', 0, 100000, false, '0 (off) to 100000'),
    disconnect_s: range('disconnect_s', 5, 86400, true, 'Whole seconds from 5 to 86400'),
    no_sl_grace_s: range('no_sl_grace_s', 0, 3600, true, 'Whole seconds from 0 to 3600'),
    cooldown_min: range('cooldown_min', 1, 1440, true, 'Whole minutes from 1 to 1440'),
    kinds: f.kinds,
  };
  return Object.keys(e).length ? { ok: false, errors: e } : { ok: true, body };
}

// ----- backups ---------------------------------------------------------------------------------------
export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${round2(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
/** The restore button works only after the word is typed exactly. */
export function restoreConfirmed(text: string): boolean {
  return text.trim() === 'RESTORE';
}
