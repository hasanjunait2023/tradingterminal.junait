// Pure rules for armed trading hotkeys and click-to-place orders (no React, no network, no storage),
// so the safety logic is unit tested on its own: key-combo names, binding conflicts with the app's
// own shortcuts, "is the trader typing", the arming check, reverse sizing and pending-order typing.
import { isRealMoney } from './tradeRules.ts';

// ----- actions ------------------------------------------------------------------------------------

export type HotkeyAction = 'buy' | 'sell' | 'flatten' | 'breakeven' | 'cancelPendings' | 'reverse'
  | 'partialClose' | 'closeAll' | 'cancelAll' | 'sizeUp' | 'sizeDown';
export const HOTKEY_ACTIONS: { id: HotkeyAction; label: string; sends: boolean }[] = [
  { id: 'buy', label: 'Buy market (one-click lots and SL / TP)', sends: true },
  { id: 'sell', label: 'Sell market (one-click lots and SL / TP)', sends: true },
  { id: 'flatten', label: 'Flatten: close every position on this symbol', sends: false },
  { id: 'breakeven', label: 'Break-even: stop loss to entry on this symbol', sends: false },
  { id: 'cancelPendings', label: 'Cancel pending orders on this symbol', sends: false },
  { id: 'reverse', label: 'Reverse: close this symbol, open the other side', sends: true },
  { id: 'partialClose', label: 'Partial close: close part of this symbol (set % below)', sends: false },
  { id: 'closeAll', label: 'Close ALL positions and pending orders (asks first)', sends: false },
  { id: 'cancelAll', label: 'Cancel ALL pending orders', sends: false },
  { id: 'sizeUp', label: 'Size up: one-click lots + one step', sends: false },
  { id: 'sizeDown', label: 'Size down: one-click lots − one step', sends: false },
];

/** A suggested key set the trader may load in one click. Loading binds keys only: it never arms
 *  anything, and it never overwrites a key the trader bound themselves. */
export const SUGGESTED_BINDINGS: HotkeyBindings = {
  buy: 'Alt+B', sell: 'Alt+S', flatten: 'Alt+Shift+F', breakeven: 'Alt+E',
  cancelPendings: 'Alt+Shift+C', reverse: 'Alt+Shift+R', partialClose: 'Alt+P',
  closeAll: 'Alt+Shift+X', cancelAll: 'Alt+Shift+K', sizeUp: 'Alt+Up', sizeDown: 'Alt+Down',
};
/** Current bindings plus the suggested keys for actions still unbound (conflicts are skipped). */
export function mergeSuggestedBindings(bindings: HotkeyBindings): HotkeyBindings {
  const out = { ...bindings };
  for (const a of HOTKEY_ACTIONS) {
    const c = SUGGESTED_BINDINGS[a.id];
    if (c && !out[a.id] && !bindingConflict(c, a.id, out)) out[a.id] = c;
  }
  return out;
}
export type HotkeyBindings = Partial<Record<HotkeyAction, string>>;

// ----- key combos ---------------------------------------------------------------------------------

interface KeyLike { key: string; code?: string; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean }
const MOD_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'AltGraph', 'CapsLock', 'OS']);

/** The main key of an event, by its physical key where it has one, so layouts and Alt don't change it. */
function mainKey(e: KeyLike): string | null {
  if (MOD_KEYS.has(e.key)) return null;
  const c = e.code || '';
  let m: RegExpMatchArray | null;
  if ((m = c.match(/^Key([A-Z])$/))) return m[1]!;
  if ((m = c.match(/^Digit(\d)$/))) return m[1]!;
  if ((m = c.match(/^Numpad(\d)$/))) return `Num${m[1]}`;
  if ((m = c.match(/^(F\d{1,2})$/))) return m[1]!;
  if ((m = c.match(/^Arrow(Up|Down|Left|Right)$/))) return m[1]!;
  const named: Record<string, string> = { Space: 'Space', Enter: 'Enter', NumpadEnter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`', NumpadAdd: 'Num+', NumpadSubtract: 'Num-', NumpadMultiply: 'Num*', NumpadDivide: 'Num/', NumpadDecimal: 'Num.' };
  if (named[c]) return named[c]!;
  if (e.key && e.key.length === 1) return e.key.toUpperCase();
  return e.key || null;
}

/** "Ctrl+Alt+Shift+B" for a key event, in a fixed modifier order; null for a bare modifier press. */
export function comboOf(e: KeyLike): string | null {
  const k = mainKey(e);
  if (!k) return null;
  return [e.ctrlKey || e.metaKey ? 'Ctrl' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : '', k].filter(Boolean).join('+');
}

/** Normalise a typed or stored combo ("alt + b", "Control+Shift+F2") to the comboOf form; null if unusable. */
export function normalizeCombo(text: string): string | null {
  const parts = String(text ?? '').split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let ctrl = false, alt = false, shift = false;
  let key: string | null = null;
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === 'ctrl' || l === 'control' || l === 'cmd' || l === 'meta' || l === 'mod') ctrl = true;
    else if (l === 'alt' || l === 'option') alt = true;
    else if (l === 'shift') shift = true;
    else if (key) return null; // two main keys
    else key = p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1);
  }
  if (!key) return null;
  return [ctrl ? 'Ctrl' : '', alt ? 'Alt' : '', shift ? 'Shift' : '', key].filter(Boolean).join('+');
}

// The app's own shortcuts (AppChrome SHORTCUTS, the chart and replay) plus the browser's and Electron's.
const RESERVED: Record<string, string> = {
  'Ctrl+K': 'Command bar', 'Ctrl+/': 'Keyboard shortcuts', 'Alt+T': 'Switch theme',
  'Alt+1': 'Chart workspace', 'Alt+2': 'Market workspace', 'Alt+3': 'Quant workspace', 'Alt+4': 'Order flow workspace', 'Alt+5': 'Technicals workspace',
  'Ctrl+Z': 'Undo', 'Ctrl+Y': 'Redo', 'Ctrl+Shift+Z': 'Redo', 'Ctrl+Up': 'Zoom in', 'Ctrl+Down': 'Zoom out', 'Left': 'Step one candle', 'Right': 'Step one candle',
  'Alt+R': 'Back to the default view', 'Alt+L': 'Log scale', 'Alt+A': 'Set alert', 'Alt+G': 'Jump to a date', 'Alt+Enter': 'Full-size chart in a grid', 'Ctrl+Alt+S': 'Save chart image',
  'Shift+Down': 'Replay play / pause', 'Shift+Right': 'Replay one candle ahead', 'Ctrl+Enter': 'Run Pine script',
  'Ctrl+C': 'Copy', 'Ctrl+V': 'Paste', 'Ctrl+X': 'Cut', 'Ctrl+A': 'Select all', 'Ctrl+F': 'Find', 'Ctrl+S': 'Save',
  'Ctrl+R': 'Reload', 'Ctrl+Shift+R': 'Reload', 'F5': 'Reload', 'Ctrl+W': 'Close window', 'Ctrl+Q': 'Quit', 'Ctrl+N': 'New window', 'Ctrl+T': 'New tab',
  'Ctrl+Shift+I': 'Developer tools', 'F11': 'Full screen', 'F12': 'Developer tools', 'Alt+F4': 'Close window', 'Ctrl+Tab': 'Next tab', 'Ctrl+Shift+Tab': 'Previous tab',
  'Escape': 'Close dialogs', 'Tab': 'Move focus', 'Shift+Tab': 'Move focus', 'Enter': 'Press the focused button', 'Space': 'Press the focused button',
  'Delete': 'Delete drawing', 'Backspace': 'Delete drawing',
  'Alt+=': 'Ticket quantity step up', 'Alt+-': 'Ticket quantity step down',
  'Alt+Shift+=': 'Ticket quantity double', 'Alt+Shift+-': 'Ticket quantity halve',
};

/** Why a combo cannot be a trading hotkey (a conflict or an unsafe key), or null when it is free. */
export function bindingConflict(combo: string, action: HotkeyAction, bindings: HotkeyBindings): string | null {
  const c = normalizeCombo(combo);
  if (!c) return 'not a key combination';
  if (RESERVED[c]) return `already used: ${RESERVED[c]}`;
  const parts = c.split('+');
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1);
  // a letter, digit or symbol without Ctrl or Alt is what the chart takes as "type to change symbol / timeframe"
  if (!mods.includes('Ctrl') && !mods.includes('Alt') && !/^F\d{1,2}$/.test(key)) return 'needs Ctrl or Alt (plain keys change the symbol or timeframe on the chart)';
  if (/^Alt\+Shift\+\d$/.test(c) || /^Alt\+\d$/.test(c)) return 'already used: workspaces';
  for (const [other, b] of Object.entries(bindings) as [HotkeyAction, string | undefined][]) {
    if (other !== action && b && normalizeCombo(b) === c) return `already bound to ${HOTKEY_ACTIONS.find((x) => x.id === other)?.label ?? other}`;
  }
  return null;
}

export interface DroppedBinding { action: string; label: string; combo: string; reason: string }

/** Read stored bindings: only known actions with a usable, non-conflicting combo survive.
 *  Anything dropped is REPORTED (never silently): a trader whose stored key stopped
 *  working — e.g. a combo that became reserved in an update — must be told which
 *  binding went and why, or the key just feels dead. */
export function parseBindingsReport(raw: string | null | undefined): { bindings: HotkeyBindings; dropped: DroppedBinding[] } {
  const dropped: DroppedBinding[] = [];
  if (raw == null || raw === '') return { bindings: {}, dropped };
  let j: any;
  try { j = JSON.parse(raw); } catch {
    return { bindings: {}, dropped: [{ action: '(all)', label: 'All hotkey bindings', combo: '', reason: 'the stored bindings could not be read' }] };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { bindings: {}, dropped: [{ action: '(all)', label: 'All hotkey bindings', combo: '', reason: 'the stored bindings were not a binding list' }] };
  }
  const out: HotkeyBindings = {};
  const known = new Set<string>(HOTKEY_ACTIONS.map((a) => a.id));
  for (const a of HOTKEY_ACTIONS) {
    if (!(a.id in j)) continue;
    const label = a.label.split(':')[0]!.split(' (')[0]!;
    const v = typeof j[a.id] === 'string' ? normalizeCombo(j[a.id]) : null;
    if (!v) { dropped.push({ action: a.id, label, combo: String(j[a.id] ?? ''), reason: 'not a key combination' }); continue; }
    const conflict = bindingConflict(v, a.id, out);
    if (conflict) { dropped.push({ action: a.id, label, combo: v, reason: conflict }); continue; }
    out[a.id] = v;
  }
  for (const k of Object.keys(j)) {
    if (!known.has(k)) dropped.push({ action: k, label: k, combo: typeof j[k] === 'string' ? j[k] : '', reason: 'unknown hotkey action' });
  }
  return { bindings: out, dropped };
}

export function parseBindings(raw: string | null | undefined): HotkeyBindings {
  return parseBindingsReport(raw).bindings;
}

/** One user-visible line for dropped stored bindings, or null when none dropped. */
export function droppedBindingsNotice(dropped: readonly DroppedBinding[]): string | null {
  if (!dropped.length) return null;
  const parts = dropped.map((d) => `${d.label}${d.combo ? ` (${d.combo})` : ''}: ${d.reason}`);
  return `Trading hotkey binding${dropped.length > 1 ? 's' : ''} not loaded — ${parts.join('; ')}. Rebind in Order → Trading hotkeys; nothing is armed by this.`;
}

/** Which action a key event triggers, if any (auto-repeat never triggers anything). */
export function actionFor(e: KeyLike & { repeat?: boolean }, bindings: HotkeyBindings): HotkeyAction | null {
  if (e.repeat) return null;
  const c = comboOf(e);
  if (!c) return null;
  for (const a of HOTKEY_ACTIONS) if (bindings[a.id] === c) return a.id;
  return null;
}

// ----- typing detection ---------------------------------------------------------------------------

export interface ElLike { tagName?: string; isContentEditable?: boolean; getAttribute?: (n: string) => string | null; closest?: (s: string) => unknown; type?: string }
/** Is the key going to a text field, an editor or a dialog the trader is typing in? Then hotkeys stay quiet. */
export function isTypingTarget(el: ElLike | null | undefined): boolean {
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const t = (el.type || el.getAttribute?.('type') || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(t);
  }
  if (el.isContentEditable) return true;
  const role = el.getAttribute?.('role');
  if (role === 'textbox' || role === 'combobox' || role === 'searchbox') return true;
  return !!el.closest?.('.cm-editor, [contenteditable="true"], [role="textbox"], .modal, .click-place-pop, .cmdbar');
}

// ----- arming -------------------------------------------------------------------------------------

/** Hotkeys are armed per account in this window's memory only; real money needs the typed word too. */
export interface HotkeyArm { on: boolean; allowLive: boolean }
export const HOTKEYS_OFF: HotkeyArm = { on: false, allowLive: false };
interface Prefs { lots: number; slPips: number; tpPips: number; maxLots: number }

/** Can this action run on this account right now? A reason string when it cannot. */
export function hotkeyBlocked(action: HotkeyAction, arm: HotkeyArm, prefs: Prefs, kind?: string | null, volume?: number): string | null {
  if (!arm.on) return 'trading hotkeys are not armed on this account';
  if (kind !== 'live' && kind !== 'demo' && kind !== 'prop') return 'account not loaded';
  const K = String(kind).toUpperCase();
  if (isRealMoney(kind) && !arm.allowLive) return `hotkeys are not allowed on this ${K} account`;
  const sends = HOTKEY_ACTIONS.find((a) => a.id === action)?.sends;
  if (!sends) return null;
  if (!(prefs.slPips > 0)) return 'set the stop loss pips in Order → One-click: an order without a stop loss is refused';
  const lots = volume ?? prefs.lots;
  if (!(Number.isFinite(lots) && lots > 0)) return 'set the lots';
  if (isRealMoney(kind)) {
    if (!(prefs.maxLots > 0)) return `set the lot cap for this ${K} account`;
    if (lots > prefs.maxLots + 1e-9) return `${lots} lots is above the cap of ${prefs.maxLots} on this ${K} account`;
  }
  return null;
}

interface PosLike { side: string; volume: number; symbol: string; ticket?: number }

/** Partial-close % the trader set, kept sane: 10–90, default 50. */
export function clampPartialPct(pct: number): number {
  if (!Number.isFinite(pct)) return 50;
  return Math.max(10, Math.min(90, Math.round(pct)));
}
/** Lots to close per position on the symbol at pct%: floored to the lot step, and a position is
 *  skipped when either side of the split would fall below the minimum lot (no dust, no full close). */
export function partialClosePlan(positions: readonly PosLike[], symbol: string, pct: number,
                                 lotStep = 0.01, minLot = 0.01): { ticket: number; volume: number }[] {
  const p = clampPartialPct(pct) / 100;
  const out: { ticket: number; volume: number }[] = [];
  for (const pos of positions) {
    if (pos.symbol !== symbol || pos.ticket == null) continue;
    const vol = Math.round(Math.floor((pos.volume * p) / lotStep + 1e-9) * lotStep * 1e8) / 1e8;
    if (vol >= minLot - 1e-9 && pos.volume - vol >= minLot - 1e-9) out.push({ ticket: pos.ticket, volume: vol });
  }
  return out;
}
/** One-click lots one step up/down: floored at one step, capped at the real-money lot cap when given. */
export function sizeStep(lots: number, dir: 1 | -1, step = 0.01, cap?: number): number {
  const cur = Number.isFinite(lots) && lots > 0 ? lots : 0;
  let next = Math.round((cur + dir * step) / step) * step;
  next = Math.max(step, next);
  if (cap != null && cap > 0) next = Math.min(next, cap);
  return Math.round(next * 1e8) / 1e8;
}
// ----- ticket quantity shortcuts (Bookmap-style, field-only) -------------------------------------
// Alt+= / Alt+- step the regular ticket's quantity, Alt+Shift+= / Alt+Shift+- double / halve it.
// These only edit the lots (or risk %) field: they never send, arm or confirm an order, and the
// caller must keep them quiet while typing (isTypingTarget). Server risk check stays authority.
export type QtyShortcut = 'stepUp' | 'stepDown' | 'double' | 'halve';
export function qtyShortcutFor(e: KeyLike): QtyShortcut | null {
  const c = comboOf(e);
  return c === 'Alt+=' ? 'stepUp' : c === 'Alt+-' ? 'stepDown'
    : c === 'Alt+Shift+=' ? 'double' : c === 'Alt+Shift+-' ? 'halve' : null;
}
/** Quantity after a shortcut: snapped to the lot step, clamped to [min, max] (max optional).
 *  An unusable current value restarts from min; halve never drops below min. */
export function stepTicketQty(cur: number, act: QtyShortcut, step = 0.01, min = 0.01, max?: number): number {
  const s = step > 0 ? step : 0.01, lo = min > 0 ? min : s;
  const base = Number.isFinite(cur) && cur > 0 ? cur : lo;
  const raw = act === 'stepUp' ? base + s : act === 'stepDown' ? base - s : act === 'double' ? base * 2 : base / 2;
  let v = Math.round(raw / s) * s;
  v = Math.max(lo, v);
  if (max != null && max > 0) v = Math.min(v, Math.floor(max / s + 1e-9) * s);
  return Math.round(v * 1e8) / 1e8;
}
/** Risk-% sizing after a shortcut: 0.25 steps, clamped to [0.05, ceiling] — never above the cap. */
export function stepRiskPct(cur: number, act: QtyShortcut, ceiling?: number | null): number {
  const cap = ceiling != null && ceiling > 0 ? ceiling : 1;
  const base = Number.isFinite(cur) && cur > 0 ? cur : 0.25;
  const raw = act === 'stepUp' ? base + 0.25 : act === 'stepDown' ? base - 0.25 : act === 'double' ? base * 2 : base / 2;
  return Math.round(Math.max(0.05, Math.min(cap, raw)) * 100) / 100;
}

/** Reverse: the net position on the symbol and the order that takes its place. null when flat. */
export function reversePlan(positions: readonly PosLike[], symbol: string): { close: number; side: 'buy' | 'sell'; volume: number } | null {
  const mine = positions.filter((p) => p.symbol === symbol);
  const net = Math.round(mine.reduce((s, p) => s + (p.side === 'buy' ? p.volume : -p.volume), 0) * 1e8) / 1e8;
  if (!mine.length || Math.abs(net) < 1e-9) return null;
  return { close: mine.length, side: net > 0 ? 'sell' : 'buy', volume: Math.abs(net) };
}

/** Is there anything for a symbol action to do? A reason string when there is not. */
export function nothingToDo(action: HotkeyAction, positions: readonly PosLike[], pendings: readonly { symbol: string }[], symbol: string): string | null {
  const pos = positions.filter((p) => p.symbol === symbol).length;
  if ((action === 'flatten' || action === 'breakeven' || action === 'partialClose') && !pos) return `no open position on ${symbol}`;
  if (action === 'cancelPendings' && !pendings.some((o) => o.symbol === symbol)) return `no pending order on ${symbol}`;
  if (action === 'cancelAll' && !pendings.length) return 'no pending order on this account';
  if (action === 'closeAll' && !positions.length && !pendings.length) return 'nothing open on this account';
  if (action === 'reverse' && !reversePlan(positions, symbol)) return `no net position on ${symbol} to reverse`;
  return null;
}

// ----- click-to-place -----------------------------------------------------------------------------

/** A pending order at a chart price: below the market a buy is a limit and a sell a stop, above it the other way. */
export function pendingTypeFor(side: 'buy' | 'sell', price: number, quote: { bid: number; ask: number }): 'limit' | 'stop' | null {
  if (!(price > 0) || !(quote.bid > 0) || !(quote.ask > 0)) return null;
  const ref = side === 'buy' ? quote.ask : quote.bid;
  if (Math.abs(price - ref) < 1e-12) return null; // at the market: use a market order
  if (side === 'buy') return price < ref ? 'limit' : 'stop';
  return price > ref ? 'limit' : 'stop';
}

/** Round a clicked price to the instrument's digits. */
export function roundToDigits(price: number, digits: number): number {
  const d = Math.max(0, Math.min(10, Math.floor(digits)));
  return Number(price.toFixed(d));
}

export type LevelUnitT = 'price' | 'pips' | 'money' | 'equity_pct' | 'r';
export interface TicketLevels { sl: string; slUnit: LevelUnitT; tp: string; tpUnit: LevelUnitT; sizeBy: 'risk' | 'lots'; lots: string; riskPct: string }
/** Where the stop loss for a click-placed order comes from: the ticket's own SL, else the one-click SL pips. */
export function clickStopSource(t: TicketLevels | null, oneClickSlPips: number): { value: number; unit: LevelUnitT; from: 'ticket' | 'oneclick' } | null {
  const v = t ? Number(String(t.sl).replace(',', '.')) : NaN;
  if (t && t.sl.trim() !== '' && v > 0 && t.slUnit !== 'r') return { value: v, unit: t.slUnit, from: 'ticket' };
  if (oneClickSlPips > 0) return { value: oneClickSlPips, unit: 'pips', from: 'oneclick' };
  return null;
}
/** A stop given as a price must be on the losing side of the entry. */
export function stopOnRightSide(side: 'buy' | 'sell', entry: number, sl: number): boolean {
  return side === 'buy' ? sl < entry : sl > entry;
}
/** TP in R from an entry and a stop. */
export function tpFromR(side: 'buy' | 'sell', entry: number, sl: number, r: number, digits: number): number {
  return roundToDigits(entry + (side === 'buy' ? 1 : -1) * Math.abs(entry - sl) * r, digits);
}
