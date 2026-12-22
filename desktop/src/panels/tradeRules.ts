// Pure trading-panel rules (no React, no network, no storage) so the safety logic can be unit
// tested on its own: one-click blocking and its per-window arming, partial-close parsing, bulk
// close counts, pip maths, order-form level freshness and the workspace export/import filter.

export type AccountKind = 'live' | 'demo' | 'prop';

// ----- numbers typed by the trader --------------------------------------------------------------

/** "0,5" / "0.5" / ".5" / "5." -> number; anything else (empty, "1e3", "abc", "-1") -> null. */
export function parseDecimal(text: string): number | null {
  const t = String(text ?? '').trim().replace(',', '.');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
}

export type PartialResult = { ok: true; volume: number } | { ok: false; error: string };
/** Lots for a partial close: must be a number with 0 < v < the position's volume. */
export function parsePartialVolume(text: string, positionVolume: number): PartialResult {
  const v = parseDecimal(text);
  if (v == null) return { ok: false, error: 'Enter the lots to close, like 0.05' };
  if (!(v > 0)) return { ok: false, error: 'The lots to close must be above 0' };
  if (!(v < positionVolume - 1e-9)) return { ok: false, error: `A partial close must be below ${positionVolume} lots (use ✕ to close all of it)` };
  return { ok: true, volume: Math.round(v * 1e8) / 1e8 };
}

// ----- one-click trading -----------------------------------------------------------------------

/** Saved per account in localStorage: preferences only, never an "armed" switch. */
export interface OneClickPrefs { lots: number; slPips: number; tpPips: number; maxLots: number }
/** What the strip uses. `on` and `allowLive` live only in this window's memory. */
export interface OneClickCfg extends OneClickPrefs { on: boolean; allowLive: boolean }
/** The stored record also carries "disarmed at" stamps so a switch-off reaches every window. */
export interface OneClickStored extends OneClickPrefs { offAt: number; liveOffAt: number }

export const ONECLICK_PREFS: OneClickPrefs = { lots: 0.01, slPips: 0, tpPips: 0, maxLots: 1 };
export const ONECLICK_OFF: OneClickCfg = { ...ONECLICK_PREFS, on: false, allowLive: false };

const nonNeg = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
/** Read a stored record. Any `on` / `allowLive` in it (older versions, a crafted file) is ignored. */
export function parseOneClickStored(raw: string | null | undefined): OneClickStored {
  let j: any = {};
  try { j = raw ? JSON.parse(raw) : {}; } catch { j = {}; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) j = {};
  return {
    lots: nonNeg(j.lots, ONECLICK_PREFS.lots), slPips: nonNeg(j.slPips, 0), tpPips: nonNeg(j.tpPips, 0),
    maxLots: nonNeg(j.maxLots, ONECLICK_PREFS.maxLots), offAt: nonNeg(j.offAt, 0), liveOffAt: nonNeg(j.liveOffAt, 0),
  };
}
export function serializeOneClick(s: OneClickStored): string {
  const { lots, slPips, tpPips, maxLots, offAt, liveOffAt } = s;
  return JSON.stringify({ lots, slPips, tpPips, maxLots, offAt, liveOffAt });
}

export interface OneClickWindowState { cfg: OneClickCfg; offAt: number; liveOffAt: number }
/** A first read in a window: preferences from storage, always disarmed. */
export function freshOneClickState(raw: string | null | undefined): OneClickWindowState {
  const s = parseOneClickStored(raw);
  return { cfg: { lots: s.lots, slPips: s.slPips, tpPips: s.tpPips, maxLots: s.maxLots, on: false, allowLive: false }, offAt: s.offAt, liveOffAt: s.liveOffAt };
}
/** Another window changed the record: take its preferences; it can disarm this window, never arm it. */
export function mergeRemoteOneClick(cur: OneClickWindowState, raw: string | null): OneClickWindowState {
  if (raw == null) return { ...freshOneClickState(null), offAt: cur.offAt, liveOffAt: cur.liveOffAt }; // removed or storage cleared
  const s = parseOneClickStored(raw);
  const on = cur.cfg.on && !(s.offAt > cur.offAt);
  const allowLive = on && cur.cfg.allowLive && !(s.liveOffAt > cur.liveOffAt);
  return { cfg: { lots: s.lots, slPips: s.slPips, tpPips: s.tpPips, maxLots: s.maxLots, on, allowLive }, offAt: Math.max(cur.offAt, s.offAt), liveOffAt: Math.max(cur.liveOffAt, s.liveOffAt) };
}

/** Live and prop accounts are real money: both need the extra switch and the lot cap. */
export const isRealMoney = (kind?: string | null): kind is 'live' | 'prop' => kind === 'live' || kind === 'prop';
/** The word the trader types to allow one-click without confirmation on a real-money account. */
export const realMoneyWord = (kind?: string | null) => (kind === 'prop' ? 'PROP' : 'LIVE');
export const realMoneyConfirmed = (typed: string, kind?: string | null) => typed.trim().toUpperCase() === realMoneyWord(kind);

/** Can this account trade in one click right now? A reason string when it cannot. */
export function oneClickBlocked(cfg: OneClickCfg, kind?: string | null): string | null {
  if (!cfg.on) return 'one-click trading is off';
  if (kind !== 'live' && kind !== 'demo' && kind !== 'prop') return 'account not loaded';
  if (!(Number.isFinite(cfg.lots) && cfg.lots > 0)) return 'set the lots';
  if (isRealMoney(kind)) {
    const K = kind.toUpperCase();
    if (!cfg.allowLive) return `one-click is not allowed on this ${K} account`;
    if (!(cfg.maxLots > 0)) return `set the one-click lot cap for this ${K} account`;
    if (cfg.lots > cfg.maxLots + 1e-9) return `${cfg.lots} lots is above the one-click cap of ${cfg.maxLots} on this ${K} account`;
  }
  return null;
}

// ----- positions --------------------------------------------------------------------------------

export type CloseWhich = 'all' | 'profitable' | 'losing' | 'buys' | 'sells' | 'symbol' | 'pendings';
interface PosLike { side: 'buy' | 'sell' | string; profit: number; symbol: string }
/** What a bulk close touches, matching the engine: only "all" and "pendings" touch pending orders. */
export function bulkTargets(which: CloseWhich, positions: readonly PosLike[], pendingCount: number, symbol: string) {
  const pick = (p: PosLike) => ({ all: true, profitable: p.profit > 0, losing: p.profit < 0, buys: p.side === 'buy', sells: p.side === 'sell', symbol: p.symbol === symbol, pendings: false }[which]);
  return { positions: positions.filter(pick).length, pendings: which === 'all' || which === 'pendings' ? pendingCount : 0 };
}
export function bulkSummary(t: { positions: number; pendings: number }): string {
  const parts: string[] = [];
  if (t.positions) parts.push(`${t.positions} position${t.positions === 1 ? '' : 's'}`);
  if (t.pendings) parts.push(`${t.pendings} pending order${t.pendings === 1 ? '' : 's'}`);
  return parts.join(' and ');
}

/** Fallback pip size from the price text while the instrument's own pip_size loads. */
export function guessPipSize(symbol: string, price: number): number {
  const digits = (String(price).split('.')[1] || '').length;
  const gold = digits <= 2 && /^XAU/i.test(symbol);
  return digits === 3 || digits === 5 || gold ? 10 ** -(Math.max(digits, 2) - 1) : 10 ** -Math.max(0, digits);
}
export function pipsMoved(side: string, open: number, now: number, pip: number): number {
  return ((now - open) * (side === 'buy' ? 1 : -1)) / pip;
}

// ----- order form: SL/TP conversion freshness ---------------------------------------------------

export type LevelUnit = 'price' | 'pips' | 'money' | 'equity_pct' | 'r';
/** Do the SL/TP inputs depend on the entry price (anything but a plain price)? */
export function levelsNeedEntry(sl: string, slUnit: LevelUnit, tp: string, tpUnit: LevelUnit): boolean {
  return (sl.trim() !== '' && slUnit !== 'price') || (tp.trim() !== '' && tpUnit !== 'price');
}
/** Everything a converted SL/TP depends on. The converted levels carry this key; a mismatch means stale. */
export function levelsInputKey(p: { account: string; symbol: string; sl: string; slUnit: LevelUnit; tp: string; tpUnit: LevelUnit; side: string; lots: string; entryKey: string }): string {
  return [p.account, p.symbol, p.sl, p.slUnit, p.tp, p.tpUnit, p.side, p.lots, p.entryKey].join('|');
}
/** Has a market entry moved far enough from the price the levels were converted at to redo them?
 * At least one pip, or 5% of the stop distance when that is larger, so fast ticks don't thrash. */
export function entryMovedMeaningfully(anchor: number, now: number, pip: number, slPrice: number | null): boolean {
  const dist = slPrice != null ? Math.abs(anchor - slPrice) : 0;
  const thresh = Math.max(pip > 0 ? pip : 0, dist * 0.05);
  const t = thresh > 0 ? thresh : Math.abs(anchor) * 1e-5;
  return Math.abs(now - anchor) >= t * (1 - 1e-9); // tolerate float noise: 1.1001 - 1.1 is 0.0000999…
}

// ----- workspace export / import ----------------------------------------------------------------

const SECRET = /(token|secret|password|passwd|apikey|api_key|key\.|credential|totp|bearer)/i;
/** Safety switches: never exported, never imported. */
const SAFETY = /(oneclick|one_click|one-click|allow_?live|autotrade|auto_trade|(^|[._-])kill|(^|[._-])armed|noconfirm|skip_?confirm)/i;
const NOT_LAYOUT = new Set(['tt.notices', 'tt.focusWindow']);
export const isSafetyKey = (k: string) => SAFETY.test(k);
export function workspaceKeyAllowed(k: string): boolean {
  return (k.startsWith('tt.') || k.startsWith('vela')) && !SECRET.test(k) && !SAFETY.test(k) && !NOT_LAYOUT.has(k);
}
export function workspaceExportEntries(entries: Iterable<[string, string | null]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of entries) if (v != null && workspaceKeyAllowed(k)) out[k] = v;
  return out;
}
/** Entries of an imported workspace file that may be written back; everything else is dropped. */
export function workspaceImportEntries(data: unknown): [string, string][] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  return Object.entries(data as Record<string, unknown>).filter((e): e is [string, string] => workspaceKeyAllowed(e[0]) && typeof e[1] === 'string');
}
