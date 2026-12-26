// Named bracket templates (NinjaTrader ATM-style): pick one on the order ticket, the one-click settings and the
// hotkeys ("None" keeps today's behaviour), and edit them in a dialog. The engine (tt_engine/brackets.py) checks the
// template on every order (it must exist and have a stop loss) and the trade manager attaches its rules on fill.
// Which template is picked is remembered per account and per place in this window's storage; the template itself
// lives in the engine's database. Creating, changing and deleting templates is PC only.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../lib/api';
import { toast, useApp } from '../lib/store';
import { buildTemplate, MAX_TARGETS, targetTotal, templateToForm, type BracketForm, type Template } from './bracketRules';
import { TRAIL_TIMEFRAMES } from './manageRules';
import './hotkeys.css';

export type BracketPlace = 'ticket' | 'oneclick' | 'hotkeys';
export interface Levels { template_id: string; name: string; summary: string; entry: number; sl: number; sl_pips: number; tp: number | null; targets: { price: number; pips: number; percent: number; r: number | null }[] }

// ----- the list (shared by every picker in this window) -------------------------------------------------------
let cache: Record<string, Template[]> = {};
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const loading = new Set<string>();

export async function reloadBrackets(acc: string): Promise<Template[]> {
  if (!acc) return [];
  loading.add(acc);
  try {
    const r = await api<{ templates: Template[] }>(`/brackets?account=${encodeURIComponent(acc)}`);
    cache = { ...cache, [acc]: r.templates };
    emit();
    return r.templates;
  } finally { loading.delete(acc); }
}

export function useBrackets(acc: string): Template[] {
  const list = useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => cache[acc]);
  useEffect(() => { if (acc && !cache[acc] && !loading.has(acc)) reloadBrackets(acc).catch(() => {}); }, [acc]);
  return list || EMPTY;
}
const EMPTY: Template[] = [];

export function bracketFromCache(acc: string, id: string): Template | null {
  return (cache[acc] || []).find((t) => t.id === id) ?? null;
}

/** False until the first successful load for this account. An empty list is loaded. */
export function bracketsLoaded(acc: string): boolean {
  return cache[acc] !== undefined;
}

// ----- which one is picked ----------------------------------------------------------------------------------
const pickKey = (place: BracketPlace, acc: string) => `tt.bracket.${place}.${acc}`;
const pickSubs = new Set<() => void>();
export function getPickedBracket(place: BracketPlace, acc: string): string {
  try { return localStorage.getItem(pickKey(place, acc)) || ''; } catch { return ''; }
}
export function setPickedBracket(place: BracketPlace, acc: string, id: string) {
  try { if (id) localStorage.setItem(pickKey(place, acc), id); else localStorage.removeItem(pickKey(place, acc)); } catch { /* storage blocked */ }
  pickSubs.forEach((f) => f());
}
export function usePickedBracket(place: BracketPlace, acc: string): string {
  return useSyncExternalStore((cb) => { pickSubs.add(cb); return () => { pickSubs.delete(cb); }; }, () => getPickedBracket(place, acc));
}

/** The picked template that can be used now ('' when none, or when it was deleted or is broken). */
export function usableBracket(place: BracketPlace, acc: string): Template | null {
  const id = getPickedBracket(place, acc);
  if (!id) return null;
  const t = bracketFromCache(acc, id);
  return t && !t.invalid ? t : null;
}

export async function bracketLevels(acc: string, symbol: string, side: 'buy' | 'sell', templateId: string, entry?: number | null): Promise<Levels> {
  return api<Levels>('/brackets/levels', { json: { account_id: acc, symbol, side, template_id: templateId, ...(entry ? { entry } : {}) } });
}

// ----- the picker ---------------------------------------------------------------------------------------------
export function BracketPicker({ place, label = 'Bracket' }: { place: BracketPlace; label?: string }) {
  const acc = useApp((s) => s.activeAccount);
  const list = useBrackets(acc);
  const picked = usePickedBracket(place, acc);
  const [editing, setEditing] = useState<Template | 'new' | null>(null);
  const cur = list.find((t) => t.id === picked) ?? null;
  const gone = !!picked && !!cache[acc] && !cur;
  return (
    <div className="bracket-pick">
      <label className="field">
        <span>{label}</span>
        <span className="field-in">
          <select aria-label={`${label} template (${place})`} value={cur ? picked : ''} onChange={(e) => setPickedBracket(place, acc, e.target.value)}>
            <option value="">None</option>
            {list.map((t) => <option key={t.id} value={t.id} disabled={!!t.invalid}>{t.name}{t.account_id ? '' : ' (all accounts)'}{t.invalid ? ' (broken)' : ''}</option>)}
          </select>
          <button type="button" title="New template" aria-label="New bracket template" onClick={() => setEditing('new')}>+</button>
          <button type="button" title="Edit this template" aria-label="Edit bracket template" disabled={!cur} onClick={() => cur && setEditing(cur)}>…</button>
        </span>
      </label>
      {cur && <div className="muted bracket-sum">{cur.summary}</div>}
      {gone && <div className="warn">! The picked template no longer exists: orders go without one</div>}
      {editing && <BracketEditor acc={acc} tpl={editing === 'new' ? null : editing} onClose={(id) => { setEditing(null); if (id) setPickedBracket(place, acc, id); }} />}
    </div>
  );
}

// ----- the editor ---------------------------------------------------------------------------------------------
function BracketEditor({ acc, tpl, onClose }: { acc: string; tpl: Template | null; onClose: (pickId?: string | null) => void }) {
  const [f, setF] = useState<BracketForm>(() => templateToForm(tpl));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<BracketForm>) => setF((x) => ({ ...x, ...p }));
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [onClose]);
  const save = async () => {
    const b = buildTemplate(f, acc);
    if (!b.ok) { setErrors(b.errors); return; }
    setErrors({}); setBusy(true);
    try {
      const r = await api<Template>(tpl ? `/brackets/${encodeURIComponent(tpl.id)}` : '/brackets', { method: tpl ? 'PUT' : 'POST', json: b.body });
      await reloadBrackets(acc);
      toast(`Bracket template ${r.name} saved`, 'good');
      onClose(r.id);
    } catch (e: any) { setErrors({ form: e.message }); } finally { setBusy(false); }
  };
  const del = async () => {
    if (!tpl || !confirm(`Delete the bracket template ${tpl.name}? Orders already sent keep their own copy.`)) return;
    try { await api(`/brackets/${encodeURIComponent(tpl.id)}`, { method: 'DELETE' }); await reloadBrackets(acc); onClose(null); }
    catch (e: any) { setErrors({ form: e.message }); }
  };
  const row = (i: number, p: Partial<BracketForm['targets'][number]>) => set({ targets: f.targets.map((t, j) => (j === i ? { ...t, ...p } : t)) });
  const err = (k: string) => errors[k] ? <small className="bad" role="alert">{errors[k]}</small> : null;
  return (
    <div className="modal" onClick={() => onClose()}>
      <div className="modal-card manage bracket-edit" role="dialog" aria-modal="true" aria-label="Bracket template" onClick={(e) => e.stopPropagation()}>
        <h3>{tpl ? `Edit ${tpl.name}` : 'New bracket template'}</h3>
        <p className="manage-note">Picked on an order, the template gives the stop loss and, once the order fills, the trade manager runs its
          targets, break-even and trailing. The order is still sized by your risk and checked by every risk rule; stops only tighten.</p>
        <div className="form-grid">
          <label>Name<input aria-label="Template name" value={f.name} maxLength={40} onChange={(e) => set({ name: e.target.value })} />{err('name')}</label>
          <label>Used on<select aria-label="Template scope" value={f.scope} onChange={(e) => set({ scope: e.target.value as any })}>
            <option value="all">Every account</option><option value="account">This account only</option></select>{err('scope')}</label>
        </div>
        <div className="manage-sec">
          <h4>Stop loss (required)</h4>
          <div className="form-grid three">
            <label>By<select aria-label="Stop loss by" value={f.slMode} onChange={(e) => set({ slMode: e.target.value as any })}>
              <option value="pips">Pips</option><option value="atr">ATR multiple</option></select></label>
            {f.slMode === 'pips'
              ? <label>Pips<input aria-label="Stop loss pips" inputMode="decimal" value={f.slPips} onChange={(e) => set({ slPips: e.target.value })} />{err('sl')}</label>
              : <>
                <label>× ATR<input aria-label="Stop loss ATR multiple" inputMode="decimal" value={f.atrMult} onChange={(e) => set({ atrMult: e.target.value })} />{err('sl')}</label>
                <label>ATR period, timeframe<span className="field-in">
                  <input aria-label="ATR period" inputMode="numeric" value={f.atrPeriod} onChange={(e) => set({ atrPeriod: e.target.value })} />
                  <select aria-label="ATR timeframe" value={f.atrTf} onChange={(e) => set({ atrTf: e.target.value })}>{TRAIL_TIMEFRAMES.map((t) => <option key={t} value={t}>{t === 'D' ? 'D' : Number(t) >= 60 ? `H${Number(t) / 60}` : `M${t}`}</option>)}</select>
                </span>{err('atrPeriod')}</label>
              </>}
          </div>
        </div>
        <div className="manage-sec">
          <h4>Targets (up to {MAX_TARGETS}, {targetTotal(f.targets)}% of 100%)</h4>
          {f.targets.map((t, i) => (
            <div key={i} className="form-grid three bracket-row">
              <label>Target {i + 1}<select aria-label={`Target ${i + 1} unit`} value={t.kind} onChange={(e) => row(i, { kind: e.target.value as any })}><option value="r">R</option><option value="pips">Pips</option></select></label>
              <label>{t.kind === 'r' ? 'R' : 'Pips'}<input aria-label={`Target ${i + 1} distance`} inputMode="decimal" value={t.value} onChange={(e) => row(i, { value: e.target.value })} />{err(`t.${i}.value`)}</label>
              <label>% of volume<span className="field-in"><input aria-label={`Target ${i + 1} percent`} inputMode="decimal" value={t.percent} onChange={(e) => row(i, { percent: e.target.value })} />
                <button type="button" aria-label={`Remove target ${i + 1}`} onClick={() => set({ targets: f.targets.filter((_, j) => j !== i) })}>✕</button></span>{err(`t.${i}.percent`)}</label>
            </div>
          ))}
          {err('targets')}
          <span><button type="button" disabled={f.targets.length >= MAX_TARGETS} onClick={() => set({ targets: [...f.targets, { kind: 'r', value: String(f.targets.length + 1), percent: '' }] })}>Add target</button></span>
          <label className="inline"><input type="checkbox" checked={f.brokerTp} onChange={(e) => set({ brokerTp: e.target.checked })} /> Send the last target to the broker as the take profit (stays when the PC is off)</label>
        </div>
        <div className="manage-sec">
          <label className="inline"><input type="checkbox" aria-label="Break-even on" checked={f.be.on} onChange={(e) => set({ be: { ...f.be, on: e.target.checked } })} /> Break-even</label>
          {f.be.on && <div className="form-grid three">
            <label>When profit is<select aria-label="Break-even trigger unit" value={f.be.kind} onChange={(e) => set({ be: { ...f.be, kind: e.target.value as any } })}><option value="r">R</option><option value="pips">Pips</option></select></label>
            <label>{f.be.kind === 'r' ? 'R' : 'Pips'}<input aria-label="Break-even trigger" inputMode="decimal" value={f.be.value} onChange={(e) => set({ be: { ...f.be, value: e.target.value } })} />{err('be.value')}</label>
            <label>Plus pips<input aria-label="Break-even offset pips" inputMode="decimal" value={f.be.offset} onChange={(e) => set({ be: { ...f.be, offset: e.target.value } })} />{err('be.offset')}</label>
          </div>}
          <label className="inline"><input type="checkbox" checked={f.beAfterTp1} onChange={(e) => set({ beAfterTp1: e.target.checked })} /> Stop to break-even after target 1</label>{err('beAfterTp1')}
        </div>
        <div className="manage-sec">
          <label className="inline"><input type="checkbox" aria-label="Trailing on" checked={f.tr.on} onChange={(e) => set({ tr: { ...f.tr, on: e.target.checked } })} /> Trailing stop</label>
          {f.tr.on && <div className="form-grid three">
            <label>Mode<select aria-label="Trailing mode" value={f.tr.mode} onChange={(e) => set({ tr: { ...f.tr, mode: e.target.value as any } })}><option value="pips">Pips</option><option value="atr">ATR</option><option value="swing">Swing</option></select></label>
            {f.tr.mode === 'pips' && <label>Distance, pips<input aria-label="Trailing distance pips" inputMode="decimal" value={f.tr.distance} onChange={(e) => set({ tr: { ...f.tr, distance: e.target.value } })} />{err('tr.distance')}</label>}
            {f.tr.mode === 'atr' && <label>× ATR<input aria-label="Trailing ATR multiple" inputMode="decimal" value={f.tr.atrMult} onChange={(e) => set({ tr: { ...f.tr, atrMult: e.target.value } })} />{err('tr.atrMult')}</label>}
            {f.tr.mode === 'swing' && <label>Swing bars<input aria-label="Trailing swing bars" inputMode="numeric" value={f.tr.swingBars} onChange={(e) => set({ tr: { ...f.tr, swingBars: e.target.value } })} />{err('tr.swingBars')}</label>}
            <label>Start at R (empty: at once)<input aria-label="Trailing start R" inputMode="decimal" value={f.tr.startR} onChange={(e) => set({ tr: { ...f.tr, startR: e.target.value } })} />{err('tr.startR')}</label>
          </div>}
        </div>
        {err('form')}
        <div className="modal-actions">
          {tpl && <button className="danger" onClick={del}>Delete</button>}
          <button onClick={() => onClose()}>Cancel</button>
          <button className="primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save template'}</button>
        </div>
      </div>
    </div>
  );
}
