// Alerts: multi-condition builder (rows, no JSON needed), price/indicator/drawing shortcuts and
// advanced JSON, evaluated by the engine. They only notify; they never trade. Sound is off by
// default (app menu > Sound for alerts) — creating an alert does not switch sound on.
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { getWorkspace } from '../lib/chartBridge';
import { useDialogFocus } from './dialogFocus';
import { PanelState, StaleNote, loadError } from './PanelState';
import { OPS, SESSIONS, buildCondition as buildRows, parseCondition, emptyRow, expiryMs, expiryInput, type CondRow, type LeftKind, type RightKind } from './alertBuilder';

type Kind = 'builder' | 'price' | 'rsi' | 'ema-cross' | 'drawing' | 'custom';
const KIND_LABEL: Record<Kind, string> = { builder: 'Conditions', price: 'price', rsi: 'rsi', 'ema-cross': 'ema-cross', drawing: 'drawing', custom: 'advanced JSON' };

function buildCondition(kind: Kind, f: Record<string, any>, rows: CondRow[]): any {
  switch (kind) {
    case 'builder': return buildRows(rows);
    case 'price': return { left: { src: 'close' }, op: f.op, right: { value: Number(f.price) } };
    case 'rsi': return { left: { ind: 'rsi', len: Number(f.len) || 14 }, op: f.op, right: { value: Number(f.level) } };
    case 'ema-cross': return { left: { ind: 'ema', len: Number(f.fast) || 20 }, op: f.op, right: { ind: 'ema', len: Number(f.slow) || 50 } };
    case 'drawing': return { left: { src: 'close' }, op: f.op, right: { line: f.line } };
    default: return JSON.parse(f.json || '{}');
  }
}

/** The selected (or newest) line-like drawing on the chart, as [t1, p1, t2, p2]. */
function pickLine(): [number, number, number, number] | null {
  const chart: any = getWorkspace()?.chart;
  const all: any[] = chart?.drawings?.all?.() ?? [];
  const sel = chart?.drawings?.selected?.() ?? [];
  const pool = all.filter((d) => ['trendline', 'ray', 'extendedline', 'hline', 'hray'].includes(d.type) && !d.props?.tt);
  const d = pool.find((x) => sel.includes?.(x.id) || sel?.[0]?.id === x.id) ?? pool[pool.length - 1];
  if (!d) return null;
  const [a, b] = d.anchors;
  return b ? [a.time, a.price, b.time, b.price] : [a.time, a.price, a.time + 1, a.price];
}

const blankForm = () => ({ op: 'crosses_above', price: '', len: 14, level: 70, fast: 20, slow: 50, json: '', timeframe: '5', trigger: 'bar_close', frequency: 'once', name: '', app: true, telegram: false, webhook: false, chat: '', url: '', expiry: '' });

export function Alerts() {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const [rows, setRows] = useState<any[]>([]);
  const [log, setLog] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<any | null>(null); // the rule being edited in place
  const [kind, setKind] = useState<Kind>('builder');
  const [conds, setConds] = useState<CondRow[]>([emptyRow()]);
  const [f, setF] = useState<Record<string, any>>(blankForm());
  const set = (k: string, v: any) => setF((x) => ({ ...x, [k]: v }));
  const setCond = (i: number, patch: Partial<CondRow>) => setConds((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const [loadErr, setLoadErr] = useState('');
  const [loaded, setLoaded] = useState(false);
  const load = () => {
    api<any[]>('/alerts').then((r) => { setRows(r); setLoaded(true); setLoadErr(''); })
      .catch((e) => setLoadErr(loadError('Alerts', e)));
    api<any[]>('/alerts/log?limit=50').then(setLog).catch(() => {}); // log is secondary; the rows error above speaks for the panel
  };
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);
  const editorRef = useRef<HTMLDivElement>(null);
  useDialogFocus(editorRef, () => setOpen(false), { active: open });

  const openNew = () => { setEditing(null); setKind('builder'); setConds([emptyRow()]); setF(blankForm()); setOpen(true); };
  const openEdit = (r: any) => {
    const parsed = parseCondition(r.condition);
    setEditing(r);
    setConds(parsed ?? [emptyRow()]);
    setKind(parsed ? 'builder' : 'custom');
    setF({ ...blankForm(), timeframe: r.timeframe, trigger: r.trigger, frequency: r.frequency, name: r.name || '',
      app: (r.delivery || []).includes('app'), telegram: (r.delivery || []).includes('telegram'),
      webhook: (r.delivery || []).includes('webhook'), chat: r.telegram_chat_id || '', url: r.webhook_url || '',
      json: JSON.stringify(r.condition, null, 1), expiry: expiryInput(r.expires_ms) });
    setOpen(true);
  };

  const create = async () => {
    try {
      const fields = { ...f };
      if (kind === 'drawing') {
        const line = pickLine();
        if (!line) { toast('Draw or select a trend line / horizontal line on the chart first', 'bad'); return; }
        fields.line = line;
      }
      const condition = buildCondition(kind, fields, conds);
      const delivery = [f.app && 'app', f.telegram && 'telegram', f.webhook && 'webhook'].filter(Boolean);
      const rule: any = { account_id: editing?.account_id || acc, symbol: editing?.symbol || symbol, timeframe: f.timeframe, condition,
        trigger: kind === 'price' || kind === 'drawing' ? 'tick' : f.trigger, frequency: f.frequency, delivery,
        name: f.name, telegram_chat_id: f.chat, webhook_url: f.url, expires_ms: expiryMs(f.expiry) };
      if (editing) rule.id = editing.id; // save upserts: same alert, edited in place
      await api('/alerts', { json: rule });
      if (editing && !editing.active) await api(`/alerts/${editing.id}/active`, { json: { active: false } }); // keep it paused
      toast(editing ? 'Alert updated' : 'Alert created', 'good'); setOpen(false); setEditing(null); load();
    } catch (e) { toast(`Alert: ${(e as Error).message}`, 'bad'); }
  };

  return (
    <div className="table-panel">
      <div className="panel-bar"><b>Alerts</b><span className="muted">{symbol}</span><button className="primary" disabled={!acc} onClick={openNew}>+ New alert</button></div>
      <table>
        <thead><tr><th>Symbol</th><th>Condition</th><th>TF</th><th>Fired</th><th /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} className={r.active ? '' : 'pending'}>
            <td>{r.symbol}</td>
            <td style={{ textAlign: 'left', whiteSpace: 'normal' }}>{r.name || r.description}
              {r.expires_ms && <span className="muted"> · expires {new Date(r.expires_ms).toLocaleString()}</span>}</td>
            <td>{r.timeframe}</td><td>{r.fired_count}</td>
            <td className="row-actions">
              <button onClick={() => openEdit(r)}>Edit</button>
              <button onClick={() => api(`/alerts/${r.id}/active`, { json: { active: !r.active } }).then(load).catch((e) => toast(e.message, 'bad'))}>{r.active ? 'Pause' : 'Resume'}</button>
              <button className="x" aria-label={`Delete alert on ${r.symbol}`} title="Delete alert" onClick={() => api(`/alerts/${r.id}`, { method: 'DELETE' }).then(load).catch((e) => toast(e.message, 'bad'))}>×</button>
            </td>
          </tr>
        ))}</tbody>
      </table>
      {loadErr && !rows.length && <PanelState message={`${loadErr} An empty list here does not mean you have no alerts.`} onRetry={load} />}
      {loadErr && rows.length > 0 && <StaleNote message={`${loadErr} Showing the last loaded alerts.`} onRetry={load} />}
      {loaded && !loadErr && !rows.length && <PanelState message="No alerts yet. Create one and it will be checked by the engine; alerts only notify, they never trade." />}
      {log.length > 0 && <><div className="panel-bar"><b>Log</b></div>
        <table><tbody>{log.map((l) => <tr key={l.id}><td>{new Date(l.time_ms).toLocaleString()}</td><td style={{ textAlign: 'left' }}>{l.message}</td><td className="muted">{l.delivered}</td></tr>)}</tbody></table></>}
      {open && (
        <div className="modal" onClick={() => setOpen(false)}>
          <div ref={editorRef} tabIndex={-1} className="modal-card wide" role="dialog" aria-modal="true" aria-labelledby="alert-editor-h" onClick={(e) => e.stopPropagation()}>
            <h3 id="alert-editor-h">{editing ? `Edit alert on ${editing.symbol}` : `New alert on ${symbol}`}</h3>
            <div className="seg">{(Object.keys(KIND_LABEL) as Kind[]).map((k) => <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{KIND_LABEL[k]}</button>)}</div>
            <div className="form-grid">
              {kind === 'builder' && (
                <div className="span2">
                  {conds.map((c, i) => (
                    <div key={i} className="cond-row" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 }}>
                      {i > 0
                        ? <select aria-label="Join" value={c.join} onChange={(e) => setCond(i, { join: e.target.value as CondRow['join'] })}><option value="and">AND</option><option value="or">OR</option></select>
                        : <span className="muted" style={{ minWidth: 52 }}>When</span>}
                      <select aria-label="Left" value={c.left} onChange={(e) => setCond(i, { left: e.target.value as LeftKind })}>
                        <option value="close">Price (close)</option><option value="rsi">RSI</option><option value="ema">EMA</option>
                        <option value="sma">SMA</option><option value="atr">ATR</option><option value="session">Session</option>
                      </select>
                      {c.left === 'session'
                        ? <select aria-label="Session" value={c.session} onChange={(e) => setCond(i, { session: e.target.value })}>{SESSIONS.map((s) => <option key={s}>{s}</option>)}</select>
                        : <>
                          {c.left !== 'close' && <input aria-label="Length" style={{ width: 56 }} value={c.leftLen} onChange={(e) => setCond(i, { leftLen: e.target.value })} />}
                          <select aria-label="Operator" value={c.op} onChange={(e) => setCond(i, { op: e.target.value })}>{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                          <select aria-label="Right" value={c.right} onChange={(e) => setCond(i, { right: e.target.value as RightKind })}>
                            <option value="value">Value</option><option value="ema">EMA</option><option value="sma">SMA</option><option value="close">Price</option>
                          </select>
                          {c.right === 'value' && <input aria-label="Value" style={{ width: 90 }} value={c.rightValue} placeholder="e.g. 2650" onChange={(e) => setCond(i, { rightValue: e.target.value })} />}
                          {(c.right === 'ema' || c.right === 'sma') && <input aria-label="Right length" style={{ width: 56 }} value={c.rightLen} onChange={(e) => setCond(i, { rightLen: e.target.value })} />}
                        </>}
                      {conds.length > 1 && <button className="x" aria-label="Remove condition" onClick={() => setConds((cs) => cs.filter((_, j) => j !== i))}>×</button>}
                    </div>
                  ))}
                  <button onClick={() => setConds((cs) => [...cs, emptyRow('and')])}>+ Add condition</button>
                </div>
              )}
              {kind !== 'custom' && kind !== 'builder' && <label>When<select value={f.op} onChange={(e) => set('op', e.target.value)}>{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>}
              {kind === 'price' && <label>Price<input value={f.price} onChange={(e) => set('price', e.target.value)} placeholder="e.g. 2650.50" /></label>}
              {kind === 'rsi' && <><label>RSI length<input value={f.len} onChange={(e) => set('len', e.target.value)} /></label><label>Level<input value={f.level} onChange={(e) => set('level', e.target.value)} /></label></>}
              {kind === 'ema-cross' && <><label>Fast EMA<input value={f.fast} onChange={(e) => set('fast', e.target.value)} /></label><label>Slow EMA<input value={f.slow} onChange={(e) => set('slow', e.target.value)} /></label></>}
              {kind === 'drawing' && <div className="span2 muted">Uses the selected trend line or horizontal line on the chart (or the newest one).</div>}
              {kind === 'custom' && <label className="span2">Condition (JSON condition language, see README)<textarea rows={6} value={f.json} onChange={(e) => set('json', e.target.value)} placeholder='{"all":[{"left":{"ind":"rsi","len":14},"op":"<","right":30},{"session":"London"}]}' /></label>}
              {kind !== 'price' && kind !== 'drawing' && <>
                <label>Timeframe<select value={f.timeframe} onChange={(e) => set('timeframe', e.target.value)}>{['1', '5', '15', '30', '60', '240', '1D'].map((t) => <option key={t}>{t}</option>)}</select></label>
                <label>Check<select value={f.trigger} onChange={(e) => set('trigger', e.target.value)}><option value="bar_close">On bar close</option><option value="tick">As it happens</option></select></label></>}
              <label>Repeat<select value={f.frequency} onChange={(e) => set('frequency', e.target.value)}><option value="once">Once</option><option value="once_per_bar">Once per bar</option><option value="every_time">Every time</option></select></label>
              <label>Expires (optional)<input type="datetime-local" value={f.expiry} onChange={(e) => set('expiry', e.target.value)} /></label>
              <label>Name (optional)<input value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
              <label className="inline"><input type="checkbox" checked={f.app} onChange={(e) => set('app', e.target.checked)} /> App toast (sound stays as set in the app menu, off by default)</label>
              <label className="inline"><input type="checkbox" checked={f.telegram} onChange={(e) => set('telegram', e.target.checked)} /> Telegram</label>
              {f.telegram && <label className="span2">Telegram chat id<input value={f.chat} onChange={(e) => set('chat', e.target.value)} placeholder="bot token goes in Settings" /></label>}
              <label className="inline"><input type="checkbox" checked={f.webhook} onChange={(e) => set('webhook', e.target.checked)} /> Webhook</label>
              {f.webhook && <label className="span2">Webhook URL (https)<input value={f.url} onChange={(e) => set('url', e.target.value)} /></label>}
            </div>
            <div className="modal-actions"><button onClick={() => setOpen(false)}>Cancel</button><button className="primary" onClick={create}>{editing ? 'Save' : 'Create'}</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
