// Trade management for one open position: auto break-even, trailing stop, partial take-profit ladder.
// The engine runs the rules (engine/tt_engine/trade_manager.py); they only ever tighten the stop, and
// the broker-side stop loss always stays, so the position is protected when the PC is off.
// Opened from Positions (Manage button): <ManagePosition accountId ticket symbol onClose onChanged />.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { EMPTY, toast, useApp } from '../lib/store';
import {
  MAX_TP_LEVELS, TRAIL_TIMEFRAMES, buildManageRules, emptyManageForm, rulesToForm, tpTotal,
  type ManageErrors, type ManageForm, type TpRow, type TrailMode,
} from './manageRules';
import { useDialogFocus } from './dialogFocus';
import { StaleNote, loadError } from './PanelState';

type Props = { accountId: string; ticket: number; symbol?: string; onClose: () => void; onChanged?: () => void };

function Field({ label, err, children }: { label: string; err?: string; children: ReactNode }) {
  return (
    <label className={err ? 'has-err' : undefined}>
      {label}{children}
      {err ? <small className="field-err" role="alert">{err}</small> : null}
    </label>
  );
}

const tfLabel = (t: string) => (t === 'D' ? '1 day' : Number(t) >= 60 ? `${Number(t) / 60} h` : `${t} min`);

export function ManagePosition({ accountId, ticket, symbol, onClose, onChanged }: Props) {
  const [data, setData] = useState<any>(null);
  const [form, setForm] = useState<ManageForm>(emptyManageForm);
  const [errors, setErrors] = useState<ManageErrors>({});
  const [busy, setBusy] = useState(false);
  const [defaults, setDefaults] = useState<any>(null);
  const [defaultsErr, setDefaultsErr] = useState('');
  const [fromDefault, setFromDefault] = useState(false);
  const loaded = useRef(false);
  const position = useApp((s) => (s.positions[accountId] || EMPTY).find((p) => p.ticket === ticket));
  const a = encodeURIComponent(accountId);
  const path = `/positions/${a}/${ticket}/manage`;

  const load = async (fillForm: boolean) => {
    try {
      const d = await api<any>(path);
      setData(d);
      const def = await api<any>(`/manage/defaults/${a}`)
        .then((d) => { setDefaultsErr(''); return d; })
        .catch((e) => { setDefaultsErr(e.message); return null; });
      setDefaults(def);
      if (!fillForm) return;
      if (d?.active && d.rules) { setForm(rulesToForm(d.rules)); setFromDefault(false); loaded.current = true; }
      else if (!loaded.current) {
        // nothing saved yet: start from the account's default rules when there are any
        if (def?.rules) { setForm(rulesToForm(def.rules)); setFromDefault(true); }
        loaded.current = true;
      }
    } catch (e) { toast(`Manage: ${(e as Error).message}`, 'bad'); }
  };
  const [pollErr, setPollErr] = useState('');
  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, onClose);
  useEffect(() => {
    load(true);
    const t = setInterval(() => api<any>(path)
      .then((d) => { setData(d); setPollErr(''); })
      .catch((e) => setPollErr(loadError('The current rules', e))), 3000);
    return () => clearInterval(t);
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<ManageForm>) => { setForm((f) => ({ ...f, ...patch })); setErrors({}); };
  const setBe = (p: Partial<ManageForm['be']>) => set({ be: { ...form.be, ...p } });
  const setTr = (p: Partial<ManageForm['tr']>) => set({ tr: { ...form.tr, ...p } });
  const setTp = (i: number, k: keyof TpRow, v: string) => set({ tps: form.tps.map((r, j) => (j === i ? { ...r, [k]: v } : r)) });

  const check = () => {
    const r = buildManageRules(form, position ? position.sl != null : true);
    if (!r.ok) { setErrors(r.errors); toast('Check the highlighted fields', 'bad'); return null; }
    return r.rules;
  };
  const save = async () => {
    const rules = check();
    if (!rules) return;
    setBusy(true);
    try { await api(path, { method: 'PUT', json: rules }); toast(`Rules saved for #${ticket}`, 'good'); await load(true); onChanged?.(); }
    catch (e) { setErrors({ form: (e as Error).message }); toast(`Manage: ${(e as Error).message}`, 'bad'); }
    finally { setBusy(false); }
  };
  const stop = async () => {
    setBusy(true);
    try {
      await api(path, { method: 'DELETE' });
      toast('Management stopped; the broker stop loss stays', 'info');
      loaded.current = true; setForm(emptyManageForm()); setFromDefault(false);
      await load(false); onChanged?.();
    } catch (e) { toast(`Manage: ${(e as Error).message}`, 'bad'); }
    finally { setBusy(false); }
  };
  const saveDefault = async () => {
    const rules = check();
    if (!rules) return;
    if (!confirm('Use these rules for every new position opened on this account from now on? Positions already open are not changed.')) return;
    try { setDefaults(await api(`/manage/defaults/${a}`, { method: 'PUT', json: rules })); toast('Default rules saved for new positions on this account', 'good'); }
    catch (e) { toast(`Defaults: ${(e as Error).message}`, 'bad'); }
  };
  const clearDefault = async () => {
    try { await api(`/manage/defaults/${a}`, { method: 'DELETE' }); setDefaults(null); toast('Default rules removed; new positions get none', 'info'); }
    catch (e) { toast(`Defaults: ${(e as Error).message}`, 'bad'); }
  };

  const st = data?.state;
  const total = tpTotal(form.tps);
  const err = (k: string) => errors[k];
  const inp = (k: string, value: string, onChange: (v: string) => void, extra: Record<string, string> = {}) => (
    <input inputMode="decimal" aria-invalid={err(k) ? true : undefined} value={value} onChange={(e) => onChange(e.target.value)} {...extra} />
  );
  return (
    <div className="modal" onClick={onClose}>
      <div ref={cardRef} tabIndex={-1} className="modal-card wide manage" role="dialog" aria-modal="true" aria-labelledby="manage-title" onClick={(e) => e.stopPropagation()}>
        <div className="manage-head">
          <h3 id="manage-title">Manage #{ticket} {symbol || st?.symbol || ''}</h3>
          {data?.active ? <span className="chip good">Active</span> : <span className="chip">Not managed</span>}
          <span className="spacer" />
          <button aria-label="Close" onClick={onClose}>✕</button>
        </div>
        {position && <div className="muted">{position.side} {position.volume} lots at {position.open_price} · SL {position.sl ?? 'none'} · TP {position.tp ?? 'none'}</div>}
        {pollErr && <StaleNote message={`${pollErr} What is shown may be out of date; the broker stop loss still stands.`} />}
        <p className="manage-note">Rules can only tighten the stop, never widen it; the broker stop loss always stays, and management pauses while the engine is off.</p>
        {fromDefault && !data?.active && <div className="muted">Filled from this account's default rules. Save to apply them to this position.</div>}

        <section className="manage-sec">
          <label className="inline"><input type="checkbox" checked={form.be.on} onChange={(e) => setBe({ on: e.target.checked })} /> <b>Auto break-even</b></label>
          {form.be.on && <div className="form-grid three">
            <label>Trigger<select value={form.be.kind} onChange={(e) => setBe({ kind: e.target.value as 'r' | 'pips' })}><option value="r">R in profit</option><option value="pips">pips in profit</option></select></label>
            <Field label={form.be.kind === 'r' ? 'At R' : 'At pips'} err={err('be.value')}>{inp('be.value', form.be.value, (v) => setBe({ value: v }))}</Field>
            <Field label="Offset past entry (pips)" err={err('be.offset')}>{inp('be.offset', form.be.offset, (v) => setBe({ offset: v }))}</Field>
          </div>}
        </section>

        <section className="manage-sec">
          <label className="inline"><input type="checkbox" checked={form.tr.on} onChange={(e) => setTr({ on: e.target.checked })} /> <b>Trailing stop</b></label>
          {form.tr.on && <div className="form-grid three">
            <label>Mode<select value={form.tr.mode} onChange={(e) => setTr({ mode: e.target.value as TrailMode })}><option value="pips">Fixed pips</option><option value="atr">ATR multiple</option><option value="swing">Swing low / high</option></select></label>
            {form.tr.mode === 'pips' && <Field label="Distance (pips)" err={err('tr.distance')}>{inp('tr.distance', form.tr.distance, (v) => setTr({ distance: v }))}</Field>}
            {form.tr.mode === 'atr' && <>
              <Field label="ATR ×" err={err('tr.atrMult')}>{inp('tr.atrMult', form.tr.atrMult, (v) => setTr({ atrMult: v }))}</Field>
              <Field label="ATR period" err={err('tr.atrPeriod')}>{inp('tr.atrPeriod', form.tr.atrPeriod, (v) => setTr({ atrPeriod: v }), { inputMode: 'numeric' })}</Field>
            </>}
            {form.tr.mode === 'swing' && <>
              <Field label="Bars" err={err('tr.swingBars')}>{inp('tr.swingBars', form.tr.swingBars, (v) => setTr({ swingBars: v }), { inputMode: 'numeric' })}</Field>
              <Field label="Buffer (pips)" err={err('tr.buffer')}>{inp('tr.buffer', form.tr.buffer, (v) => setTr({ buffer: v }))}</Field>
            </>}
            {form.tr.mode !== 'pips' && <label>Timeframe<select value={form.tr.timeframe} onChange={(e) => setTr({ timeframe: e.target.value })}>{TRAIL_TIMEFRAMES.map((t) => <option key={t} value={t}>{tfLabel(t)}</option>)}</select></label>}
            <Field label="Start at R (optional)" err={err('tr.startR')}>{inp('tr.startR', form.tr.startR, (v) => setTr({ startR: v }), { placeholder: 'right away' })}</Field>
            <Field label="Min step (pips)" err={err('tr.step')}>{inp('tr.step', form.tr.step, (v) => setTr({ step: v }))}</Field>
          </div>}
        </section>

        <section className="manage-sec">
          <div className="manage-row"><b>Take-profit ladder</b><span className="muted">share of the volume at save time, up to {MAX_TP_LEVELS} levels</span>
            {form.tps.length > 0 && <span className={total > 100 ? 'bad' : 'muted'}>Total {total}%</span>}</div>
          {form.tps.map((t, i) => {
            const e = err(`tp.${i}.value`) || err(`tp.${i}.percent`);
            return (
              <div key={i} className="tp-row">
                <span className="muted tp-n">TP{i + 1}</span>
                <select aria-label={`TP${i + 1} type`} value={t.kind} onChange={(ev) => setTp(i, 'kind', ev.target.value)}><option value="r">at R</option><option value="price">at price</option></select>
                {inp(`tp.${i}.value`, t.value, (v) => setTp(i, 'value', v), { 'aria-label': `TP${i + 1} ${t.kind === 'r' ? 'R' : 'price'}` })}
                {inp(`tp.${i}.percent`, t.percent, (v) => setTp(i, 'percent', v), { 'aria-label': `TP${i + 1} percent`, className: 'pct' })}<span className="muted">%</span>
                <button className="x" aria-label={`Remove TP${i + 1}`} onClick={() => set({ tps: form.tps.filter((_, j) => j !== i) })}>×</button>
                {st?.tps_done?.includes(i) && <span className="chip good">done</span>}
                {e && <small className="field-err" role="alert">{e}</small>}
              </div>
            );
          })}
          {err('tps') && <small className="field-err" role="alert">{err('tps')}</small>}
          {form.tps.length < MAX_TP_LEVELS && <div><button onClick={() => set({ tps: [...form.tps, { kind: 'r', value: String(form.tps.length + 1), percent: '25' }] })}>+ Level</button></div>}
          <label className="inline"><input type="checkbox" checked={form.beAfterTp1} onChange={(e) => set({ beAfterTp1: e.target.checked })} /> Move the stop to break-even after the first take-profit</label>
        </section>

        <section className="manage-sec">
          <div className="form-grid three">
            <Field label="1 R in pips (optional)" err={err('riskPips')}>{inp('riskPips', form.riskPips, (v) => set({ riskPips: v }), { placeholder: 'entry to stop loss' })}</Field>
          </div>
        </section>

        {err('form') && <div className="form-err" role="alert">{err('form')}</div>}
        {st && <p className="muted">Entry {st.entry} · 1 R {st.risk_dist != null ? +Number(st.risk_dist).toPrecision(6) : '—'} · break-even {st.be_done ? 'done' : 'waiting'}{st.disabled?.length ? ` · stopped: ${st.disabled.join(', ')} (${st.last_error})` : ''}</p>}
        {data?.log?.length > 0 && <details className="manage-log"><summary>Activity ({data.log.length})</summary><table><tbody>{data.log.slice(0, 12).map((l: any, i: number) => (
          <tr key={i} className={l.ok ? '' : 'pending'}><td>{new Date(l.time_ms).toLocaleTimeString()}</td><td>{l.action}</td><td className="wrap-cell">{l.detail}</td></tr>
        ))}</tbody></table></details>}
        <div className="modal-actions">
          <span className="muted defaults-note">{defaultsErr
            ? `Default rules could not be loaded (${defaultsErr}) — whether defaults are on is unknown.`
            : defaults?.rules ? 'Default rules are on for new positions.' : ''}</span>
          {defaults?.rules ? <button onClick={clearDefault} title="New positions on this account get no rules">Clear default</button> : null}
          <button onClick={saveDefault} title="Attach these rules to every new position on this account">Save as default</button>
          {data?.active && <button className="danger" disabled={busy} onClick={stop}>Stop managing</button>}
          <button onClick={onClose}>Close</button>
          <button className="primary" disabled={busy} onClick={save}>Save rules</button>
        </div>
      </div>
    </div>
  );
}
