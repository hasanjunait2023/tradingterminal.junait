// Prop firm desk: the rule tracker (target, days, best-day share, lots, weekend, news), the prop rules form with
// firm presets (fill only; nothing changes until Save), and the cost ledger (fees, resets, payouts, ROI).
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { toast, useApp } from '../lib/store';
import './tradeside.css';
import { PanelState, StaleNote, loadError } from './PanelState';
import { asArray, asRecord, unreadable } from '../lib/payload';

type Tab = 'tracker' | 'rules' | 'ledger';
const KINDS = [['fee', 'Fee'], ['reset', 'Reset'], ['payout', 'Payout'], ['refund', 'Refund'], ['other_cost', 'Other cost'], ['other_income', 'Other income']] as const;

export function PropTracker() {
  const accounts = useApp((s) => s.accounts);
  const active = useApp((s) => s.activeAccount);
  const list = Object.values(accounts);
  const [acc, setAcc] = useState('');
  const [tab, setTab] = useState<Tab>('tracker');
  useEffect(() => {
    if (acc && accounts[acc]) return;
    const prop = list.find((a: any) => a.kind === 'prop');
    setAcc((prop as any)?.id || active || list[0]?.id || '');
  }, [active, list.length]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="table-panel prop-panel">
      <div className="panel-bar wrap">
        <b>Prop firm</b>
        <select aria-label="Prop account" value={acc} onChange={(e) => setAcc(e.target.value)}>
          {list.map((a: any) => <option key={a.id} value={a.id}>{a.name}{a.kind === 'prop' ? ' (prop)' : ''}</option>)}
        </select>
        <div className="tabs">
          {(['tracker', 'rules', 'ledger'] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t === 'tracker' ? 'Tracker' : t === 'rules' ? 'Rules & presets' : 'Cost ledger'}</button>
          ))}
        </div>
      </div>
      {!acc ? <div className="muted pad">No account yet.</div>
        : tab === 'tracker' ? <Tracker acc={acc} />
          : tab === 'rules' ? <RulesForm acc={acc} prop={(accounts as any)[acc]?.prop} />
            : <Ledger acc={acc} />}
    </div>
  );
}

function money(x: number | null | undefined) { return x == null ? '–' : x.toLocaleString(undefined, { maximumFractionDigits: 2 }); }

function Tracker({ acc }: { acc: string }) {
  const [t, setT] = useState<any>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let on = true;
    const load = () => api(`/prop/${encodeURIComponent(acc)}/tracker`).then((d) => { if (!on) return;
      if (!asRecord(d) || !asArray(d.checks) || !asArray(d.days_traded) || !asArray(d.profitable_days)) {
        setErr(unreadable('Prop tracker')); return; }
      setT(d); setErr(''); }).catch((e) => on && setErr(loadError('Prop tracker', e)));
    load();
    const id = setInterval(load, 10_000);
    return () => { on = false; clearInterval(id); };
  }, [acc]);
  if (err && !t) return <PanelState message={`${err} Rule checks are unknown right now, not passed.`} />;
  // with last-good data the stale note below speaks instead of blanking the tracker
  if (!t) return <div className="muted pad">Loading…</div>;
  const prog = t.target ? Math.max(0, Math.min(100, t.target.progress_pct)) : 0;
  return (
    <div className="pad prop-tracker">
      {err && <StaleNote message={`${err} The checks below may be out of date.`} />}
      {!t.is_prop && <div className="muted">This account has no prop rules. Pick a firm preset in "Rules &amp; presets".</div>}
      {t.is_prop && <div className="prop-head">
        <b>{t.firm || 'Prop'}</b> <span className="muted">{t.phase}</span>
        {t.preset_checked_on && <span className="muted"> · preset checked {t.preset_checked_on}</span>}
        {t.since && <span className="muted"> · since {t.since}</span>}
      </div>}
      {t.target && (
        <div className="prop-target">
          <div>Profit target <b>{money(t.target.closed_profit)}</b> / {money(t.target.target_money)} closed
            <span className="muted"> ({t.target.progress_pct}%, floating {money(t.target.floating)})</span></div>
          <div className="prog" aria-label="Target progress"><div style={{ width: `${prog}%` }} /></div>
        </div>
      )}
      {t.guard?.length > 0 && (
        <table className="guard-table"><tbody>
          {t.guard.map((g: any) => <tr key={g.key}><td>{g.label}</td><td className={g.used >= g.warn_at ? 'warn' : ''}>{(g.used * 100).toFixed(0)}% used</td>
            <td className="muted">floor {money(g.floor_equity)}</td></tr>)}
        </tbody></table>
      )}
      <table className="prop-checks"><tbody>
        {t.checks.map((c: any) => (
          <tr key={c.rule}><td className={`st ${c.status}`}>{c.status === 'ok' ? '✓' : c.status === 'warn' || c.status === 'breach' ? '!' : '·'}</td>
            <td>{c.rule.replace(/_/g, ' ')}</td><td style={{ textAlign: 'left' }}>{c.detail}</td></tr>
        ))}
      </tbody></table>
      <div className="muted small">Days traded {t.days_traded.length} · profitable days {t.profitable_days.length} · largest {t.largest_lots} lots · {t.trades} trades</div>
      {t.news_next?.length > 0 && <div className="muted small">Next news: {t.news_next.slice(0, 3).map((n: any) => `${new Date(n.time_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${n.title}`).join(' · ')}</div>}
    </div>
  );
}

const RULE_FIELDS: [string, string, 'num' | 'int' | 'bool3' | 'text' | 'basis' | 'type' | 'dst'][] = [
  ['firm', 'Firm', 'text'], ['phase', 'Phase', 'text'], ['initial_balance', 'Initial balance', 'num'],
  ['phase_started_on', 'Phase started on (YYYY-MM-DD)', 'text'],
  ['daily_loss_pct', 'Daily loss, %', 'num'], ['daily_loss_basis', 'Daily loss from', 'basis'],
  ['max_loss_pct', 'Max loss, %', 'num'], ['max_loss_type', 'Max loss type', 'type'],
  ['profit_target_pct', 'Profit target, %', 'num'], ['min_trading_days', 'Min trading days', 'int'],
  ['min_profitable_days', 'Min profitable days', 'int'], ['profitable_day_min_pct', 'Profitable day at, % of balance', 'num'],
  ['best_day_max_share_pct', 'Best day at most, % of profit', 'num'], ['max_lots', 'Max lots per order', 'num'],
  ['news_lock_minutes', 'News lock, minutes', 'int'], ['weekend_holding_allowed', 'Weekend holding', 'bool3'],
  ['news_trading_allowed', 'News trading', 'bool3'], ['buffer_fraction', 'Block at share of the limit (0-1)', 'num'],
  ['reset_tz_offset_min', 'Firm day zone, minutes from UTC', 'int'], ['reset_dst', 'Daylight saving', 'dst'], ['reset_hour', 'Day reset hour', 'int'],
];

function RulesForm({ acc, prop }: { acc: string; prop: any }) {
  const [presets, setPresets] = useState<any[]>([]);
  const [presetErr, setPresetErr] = useState('');
  const [r, setR] = useState<any>(prop || {});
  const [picked, setPicked] = useState<any>(null);
  const loadPresets = () => api('/prop/presets').then((d) => { setPresets(d.presets); setPresetErr(''); })
    .catch((e) => setPresetErr(loadError('Firm presets', e)));
  useEffect(() => { loadPresets(); }, []);
  useEffect(() => { setR(prop || {}); setPicked(null); }, [acc]); // eslint-disable-line react-hooks/exhaustive-deps
  const fill = (id: string) => {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    setPicked(p);
    setR({ ...r, ...p.fill });
    toast(`${p.firm} ${p.program} filled in: check the source page, then Save`, 'info');
  };
  const save = async () => {
    const body: any = {};
    for (const [k, v] of Object.entries(r)) body[k] = v === '' ? null : v;
    for (const k of ['firm', 'phase', 'preset_id', 'preset_checked_on']) if (body[k] == null) body[k] = '';
    for (const k of ['news_lock_minutes', 'reset_hour']) if (body[k] == null) body[k] = 0;
    if (body.buffer_fraction == null) delete body.buffer_fraction;
    // turning the live equity guard off needs the typed word the engine checks (SEC-06)
    const guardWasOn = !prop || prop.live_guard !== false;
    let qs = '';
    if (guardWasOn && body.live_guard === false) {
      if (window.prompt('This turns the live equity guard OFF. Type GUARD-OFF to confirm:') !== 'GUARD-OFF') {
        toast('Prop rules not saved: confirmation did not match', 'bad'); return;
      }
      qs = '?confirm=GUARD-OFF';
    }
    try { await api(`/settings/accounts/${encodeURIComponent(acc)}/prop${qs}`, { method: 'PUT', json: body }); toast('Prop rules saved and active now', 'good'); }
    catch (e: any) { toast(e.message, 'bad'); }
  };
  const remove = async () => {
    if (!confirm('Remove the prop rules of this account? The firm limits will no longer be checked.')) return;
    let qs = '';
    if (!prop || prop.live_guard !== false) {
      if (window.prompt('Removing the rules also removes the live equity guard. Type GUARD-OFF to confirm:') !== 'GUARD-OFF') {
        toast('Prop rules not removed: confirmation did not match', 'bad'); return;
      }
      qs = '?confirm=GUARD-OFF';
    }
    try { await api(`/settings/accounts/${encodeURIComponent(acc)}/prop${qs}`, { method: 'PUT', json: null }); setR({}); toast('Prop rules removed', 'info'); }
    catch (e: any) { toast(e.message, 'bad'); }
  };
  const set = (k: string, v: any) => setR({ ...r, [k]: v });
  const field = ([k, label, kind]: (typeof RULE_FIELDS)[number]) => {
    const v = r[k];
    const unverified = picked?.unverified?.includes(k);
    const lab = <>{label}{unverified ? <small className="warn"> not stated by the firm: check</small> : null}</>;
    if (kind === 'bool3') return <label key={k}>{lab}<select value={v === true ? 'yes' : v === false ? 'no' : ''} onChange={(e) => set(k, e.target.value === '' ? null : e.target.value === 'yes')}>
      <option value="">not set</option><option value="yes">allowed</option><option value="no">not allowed</option></select></label>;
    if (kind === 'basis') return <label key={k}>{lab}<select value={v || 'max_of_both'} onChange={(e) => set(k, e.target.value)}>
      <option value="max_of_both">higher of balance / equity</option><option value="balance">day-start balance</option><option value="equity">day-start equity</option></select></label>;
    if (kind === 'type') return <label key={k}>{lab}<select value={v || 'static'} onChange={(e) => set(k, e.target.value)}><option value="static">static</option><option value="trailing">trailing</option></select></label>;
    if (kind === 'dst') return <label key={k}>{lab}<select value={v || 'none'} onChange={(e) => set(k, e.target.value)}><option value="none">none</option><option value="eu">EU (CE(S)T)</option><option value="us">US</option></select></label>;
    if (kind === 'text') return <label key={k}>{lab}<input value={v ?? ''} onChange={(e) => set(k, e.target.value)} /></label>;
    return <label key={k}>{lab}<input type="number" step={kind === 'int' ? 1 : 0.1} value={v ?? ''} onChange={(e) => set(k, e.target.value === '' ? null : Number(e.target.value))} /></label>;
  };
  return (
    <div className="pad">
      <div className="form-grid">
        <label className="span2">Firm preset (fills the form; nothing changes until Save)
          <select aria-label="Firm preset" value={picked?.id || ''} onChange={(e) => fill(e.target.value)}>
            <option value="">choose a firm…</option>
            {presets.map((p) => <option key={p.id} value={p.id}>{p.firm} · {p.program} · {p.phase}</option>)}
          </select>
        </label>
      </div>
      {presetErr && <StaleNote message={`${presetErr} Rules below can still be typed and saved by hand.`} onRetry={loadPresets} />}
      {picked && <div className="muted small preset-note">{picked.notes} Source: <a href={picked.source_url} target="_blank" rel="noreferrer">{picked.source_url}</a>, read {picked.checked_on}. Firms change their rules: check the page before saving.</div>}
      <div className="form-grid three">{RULE_FIELDS.map(field)}
        <label className="inline"><input type="checkbox" checked={!!r.live_guard || r.live_guard === undefined} onChange={(e) => set('live_guard', e.target.checked)} /> Live equity guard</label>
        <label className="inline"><input type="checkbox" checked={!!r.allow_group_orders} onChange={(e) => set('allow_group_orders', e.target.checked)} /> Allow group orders</label>
        <label className="inline"><input type="checkbox" checked={!!r.allow_copy_trading} onChange={(e) => set('allow_copy_trading', e.target.checked)} /> Allow copy trading</label>
      </div>
      <div className="modal-actions"><button className="danger" onClick={remove}>Remove prop rules</button><button className="primary" onClick={save}>Save prop rules</button></div>
    </div>
  );
}

function Ledger({ acc }: { acc: string }) {
  const [d, setD] = useState<any>(null);
  const today = new Date().toISOString().slice(0, 10);
  const [f, setF] = useState({ kind: 'fee', amount: '', currency: 'USD', date: today, note: '' });
  const load = () => api('/prop/ledger').then(setD).catch((e) => toast(e.message, 'bad'));
  useEffect(() => { load(); }, []);
  const add = async () => {
    const amount = Number(f.amount);
    if (!(amount >= 0) || f.amount === '') { toast('Enter an amount', 'bad'); return; }
    try { await api('/prop/ledger', { json: { account_id: acc, kind: f.kind, amount, currency: f.currency.toUpperCase(), date: f.date, note: f.note } }); setF({ ...f, amount: '', note: '' }); load(); }
    catch (e: any) { toast(e.message, 'bad'); }
  };
  const del = async (id: number) => { try { await api(`/prop/ledger/${id}`, { method: 'DELETE' }); load(); } catch (e: any) { toast(e.message, 'bad'); } };
  const mine = d?.entries?.filter((e: any) => e.account_id === acc) ?? [];
  return (
    <div className="pad">
      <table className="ledger-sum"><thead><tr><th>Account</th><th>Costs</th><th>Income</th><th>Net</th><th>ROI</th></tr></thead><tbody>
        {(d?.summary?.accounts ?? []).map((s: any) => (
          <tr key={s.account_id + s.currency} className={s.account_id === acc ? 'on' : ''}><td>{s.account_id} <span className="muted">{s.currency}</span></td>
            <td>{money(s.costs)}</td><td>{money(s.income)}</td><td className={s.net >= 0 ? 'good' : 'bad'}>{money(s.net)}</td><td>{s.roi_pct == null ? '–' : `${s.roi_pct}%`}</td></tr>
        ))}
        {(d?.summary?.total ?? []).map((s: any) => (
          <tr key={'t' + s.currency} className="total"><td><b>All</b> <span className="muted">{s.currency}</span></td><td>{money(s.costs)}</td><td>{money(s.income)}</td>
            <td className={s.net >= 0 ? 'good' : 'bad'}>{money(s.net)}</td><td>{s.roi_pct == null ? '–' : `${s.roi_pct}%`}</td></tr>
        ))}
      </tbody></table>
      <div className="form-grid three ledger-form">
        <label>Kind<select aria-label="Ledger kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <label>Amount<input aria-label="Ledger amount" type="number" min={0} step={0.01} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
        <label>Currency<input value={f.currency} maxLength={3} onChange={(e) => setF({ ...f, currency: e.target.value })} /></label>
        <label>Date<input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
        <label className="span2">Note<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      </div>
      <div className="modal-actions"><button className="primary" onClick={add}>Add entry</button></div>
      <table className="ledger-rows"><tbody>
        {mine.map((e: any) => <tr key={e.id}><td>{e.date}</td><td>{KINDS.find((k) => k[0] === e.kind)?.[1]}</td><td>{money(e.amount)} {e.currency}</td>
          <td className="muted" style={{ textAlign: 'left' }}>{e.note}</td><td className="row-actions"><button className="x" title="Delete" aria-label="Delete ledger entry" onClick={() => del(e.id)}>×</button></td></tr>)}
      </tbody></table>
    </div>
  );
}
