// Pure helpers behind named bracket templates (engine/tt_engine/brackets.py) and moving a pending order's entry
// (engine/tt_engine/pending_move.py). No React, no DOM: unit tested in test/bracketRules.test.ts.
import { buildManageRules, dec, emptyManageForm, rulesToForm, type BeForm, type TrailForm } from './manageRules.ts';

export const MAX_TARGETS = 5;
export type TargetRow = { kind: 'pips' | 'r'; value: string; percent: string };
export interface BracketForm {
  name: string; scope: 'all' | 'account'; slMode: 'pips' | 'atr'; slPips: string; atrMult: string; atrPeriod: string;
  atrTf: string; targets: TargetRow[]; brokerTp: boolean; be: BeForm; tr: TrailForm; beAfterTp1: boolean;
}
export interface Template { id: string; account_id: string | null; name: string; template: any; summary?: string; invalid?: string }

export function emptyBracketForm(): BracketForm {
  const m = emptyManageForm();
  return { name: '', scope: 'all', slMode: 'pips', slPips: '20', atrMult: '1.5', atrPeriod: '14', atrTf: '15',
    targets: [{ kind: 'r', value: '1', percent: '50' }, { kind: 'r', value: '2', percent: '50' }], brokerTp: true,
    be: { ...m.be }, tr: { ...m.tr }, beAfterTp1: false };
}

const s = (v: unknown, d = '') => (v == null ? d : String(v));

export function templateToForm(t: Template | null): BracketForm {
  const f = emptyBracketForm();
  if (!t) return f;
  const b = t.template || {};
  const m = rulesToForm({ break_even: b.break_even, trailing: b.trailing });
  return {
    name: s(b.name ?? t.name), scope: t.account_id ? 'account' : 'all', slMode: b.sl_mode === 'atr' ? 'atr' : 'pips',
    slPips: s(b.sl_pips, f.slPips), atrMult: s(b.sl_atr_mult, f.atrMult), atrPeriod: s(b.atr_period, '14'), atrTf: s(b.atr_timeframe, '15'),
    targets: (b.targets || []).map((x: any) => ({ kind: x.r != null ? 'r' : 'pips', value: s(x.r ?? x.pips), percent: s(x.percent) })),
    brokerTp: b.broker_tp !== false, be: m.be, tr: m.tr, beAfterTp1: !!b.sl_to_be_after_tp1,
  };
}

/** Validate like the engine (a stop loss always, targets adding up to exactly 100%, at most 5) and build the body. */
export function buildTemplate(f: BracketForm, accountId: string): { ok: true; body: any } | { ok: false; errors: Record<string, string> } {
  const e: Record<string, string> = {};
  const isInt = (n: number) => Math.floor(n) === n;
  const name = f.name.trim();
  if (!name) e.name = 'Give the template a name';
  else if (name.length > 40) e.name = 'Up to 40 characters';
  const body: any = { name, account_id: f.scope === 'account' ? accountId || null : null, sl_mode: f.slMode, broker_tp: f.brokerTp,
    sl_to_be_after_tp1: f.beAfterTp1, targets: [] };
  if (f.scope === 'account' && !accountId) e.scope = 'No account selected';
  if (f.slMode === 'pips') {
    const v = dec(f.slPips);
    if (v == null || !(v > 0)) e.sl = 'A stop loss is required: enter pips above 0'; else body.sl_pips = v;
  } else {
    const m = dec(f.atrMult); const p = dec(f.atrPeriod);
    if (m == null || !(m > 0 && m <= 50)) e.sl = 'A stop loss is required: enter an ATR multiple above 0, up to 50'; else body.sl_atr_mult = m;
    if (p == null || !isInt(p) || p < 2 || p > 500) e.atrPeriod = 'A whole number from 2 to 500'; else body.atr_period = p;
    body.atr_timeframe = f.atrTf || '15';
  }
  if (f.targets.length > MAX_TARGETS) e.targets = `Up to ${MAX_TARGETS} targets`;
  let total = 0;
  f.targets.forEach((t, i) => {
    const v = dec(t.value); const p = dec(t.percent);
    if (v == null || !(v > 0) || (t.kind === 'r' && v > 100)) e[`t.${i}.value`] = t.kind === 'r' ? 'R above 0, up to 100' : 'Pips above 0';
    if (p == null || !(p > 0 && p <= 100)) e[`t.${i}.percent`] = '% above 0, up to 100'; else total += p;
    if (v != null && p != null) body.targets.push({ [t.kind]: v, percent: p });
  });
  if (f.targets.length && Math.abs(total - 100) > 1e-6 && !Object.keys(e).some((k) => k.endsWith('.percent'))) e.targets = `The targets add up to ${Math.round(total * 100) / 100}%; they must add up to 100%`;
  const mg = buildManageRules({ ...emptyManageForm(), be: f.be, tr: f.tr, tps: [], beAfterTp1: false, riskPips: '' });
  if (!mg.ok) { for (const [k, v] of Object.entries(mg.errors)) if (k !== 'form') e[k] = v; }
  else { if (mg.rules.break_even) body.break_even = mg.rules.break_even; if (mg.rules.trailing) body.trailing = mg.rules.trailing; }
  if (f.beAfterTp1 && !f.targets.length) e.beAfterTp1 = 'Break-even after target 1 needs a target';
  if (!f.targets.length && !f.be.on && !f.tr.on) e.form = 'Add at least one rule: a target, break-even or trailing';
  return Object.keys(e).length ? { ok: false, errors: e } : { ok: true, body };
}

export function targetTotal(rows: TargetRow[]): number {
  return Math.round(rows.reduce((a, t) => a + (dec(t.percent) ?? 0), 0) * 100) / 100;
}

/** The order form's SL / TP fields for a picked template, from POST /brackets/levels. The SL is in pips (an ATR stop
 *  is turned into pips once, when picked); the TP is the last target (the broker's TP) or empty. */
export function ticketFields(lv: { sl_pips: number; tp: number | null; targets: { pips: number; r: number | null }[] }, tpl: any):
  { sl: string; slUnit: 'pips'; tp: string; tpUnit: 'pips' | 'r' } {
  const last = (tpl?.targets || [])[(tpl?.targets || []).length - 1];
  let tp = ''; let tpUnit: 'pips' | 'r' = 'pips';
  if (lv.tp != null && last) {
    if (last.r != null) { tp = String(last.r); tpUnit = 'r'; } else tp = String(last.pips);
  }
  return { sl: String(lv.sl_pips), slUnit: 'pips', tp, tpUnit };
}

// ----- moving a pending order's entry ------------------------------------------------------------------------
export interface PendingLike { ticket: number; side: 'buy' | 'sell'; type: string; price: number; sl: number | null; tp: number | null; volume: number }

export function roundTo(x: number, digits: number): number { return Number(x.toFixed(digits)); }

/** Where SL / TP end up for a move (the engine computes the same; this is only for the line labels). */
export function movePlan(o: PendingLike, price: number, keep: 'distance' | 'prices', digits: number): { price: number; sl: number | null; tp: number | null } {
  const p = roundTo(price, digits);
  const d = p - o.price;
  const sh = (v: number | null) => (v == null ? null : keep === 'distance' ? roundTo(v + d, digits) : v);
  return { price: p, sl: sh(o.sl), tp: sh(o.tp) };
}

/** A limit moved to or past the market fills at once; a stop moved to or past it triggers at once. */
export function wouldFillAtOnce(o: Pick<PendingLike, 'side' | 'type'>, price: number, q: { bid: number; ask: number }): boolean {
  const mkt = o.side === 'buy' ? q.ask : q.bid;
  const sign = o.side === 'buy' ? 1 : -1;
  if (o.type === 'limit') return (mkt - price) * sign <= 0;
  if (o.type === 'stop') return (price - mkt) * sign <= 0;
  return true; // stop-limit and anything else: not moved
}

/** Whether the move popover asks for the real-money tick: every account that is not known to be DEMO (LIVE, PROP,
 *  and an account whose kind is not known yet, so a missing kind can never skip the confirm). */
export const moveNeedsRealTick = (kind: string | undefined | null): boolean => kind !== 'demo';

/** A picked bracket must be loaded and usable before an order uses it. Otherwise one-click and the
 *  hotkeys would silently fall back to the pip distances and send a different stop. */
export function pickedBracketBlock(picked: string, loaded: boolean, usable: boolean): string | null {
  if (!picked) return null;
  if (!loaded) return 'the picked bracket is still loading';
  if (!usable) return 'the picked bracket was deleted or is broken';
  return null;
}

/** The Confirm button of the move popover: the engine must allow it, and LIVE / PROP (or unknown) need the tick. */
export function moveConfirmDisabled(allowed: boolean | undefined, kind: string | undefined, realTicked: boolean, busy: boolean): boolean {
  if (!allowed || busy) return true;
  return moveNeedsRealTick(kind) && !realTicked;
}
