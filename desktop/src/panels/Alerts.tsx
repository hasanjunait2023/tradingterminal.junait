// Alerts: multi-condition builder (rows, no JSON needed), price/indicator/drawing shortcuts and
// advanced JSON, evaluated by the engine. They only notify; they never trade. Sound is off by
// default (app menu > Sound for alerts) — creating an alert does not switch sound on.
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { sounds, useApp, toast } from '../lib/store';
import { ALERT_SOUNDS, SOUND_CATEGORIES, playAlertSound, soundById, soundPrefs } from '../lib/alertSounds';
import './panels.css';
import { getWorkspace } from '../lib/chartBridge';
import { useDialogFocus } from './dialogFocus';
import { PanelState, StaleNote, loadError } from './PanelState';
import { asArray, unreadable } from '../lib/payload';
import { OPS, SESSIONS, buildCondition as buildRows, parseCondition, emptyRow, expiryMs, expiryInput, shortcutCondition, validateDelivery, type AlertKind, type CondRow, type LeftKind, type RightKind } from './alertBuilder';

type Kind = AlertKind;
const KIND_LABEL: Record<Kind, string> = { builder: 'Conditions', price: 'Price', rsi: 'RSI', 'ema-cross': 'EMA cross', drawing: 'Drawing / trendline', channel: 'Channel', move: '% move', volume: 'Volume spike', 'session-event': 'Session open/close', time: 'Time', event: 'Spread / news / position / signals / orderflow', custom: 'Advanced JSON' };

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

const blankForm = () => ({ op: 'crosses_above', price: '', len: 14, level: 70, fast: 20, slow: 50, json: '', timeframe: '5', trigger: 'bar_close', frequency: 'once', name: '', app: true, telegram: false, webhook: false, chat: '', url: '', expiry: '', upper: '', lower: '', mode: 'enter', pct: '', bars: 5, dir: 'either', mult: 2, session: 'London', edge: 'open', utc: '07:00', eventKind: 'signals_go', value: '', metric: 'absorption', touch: false, tol: 0.05, sound: '' });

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
  const [formErr, setFormErr] = useState(''); // inline: a toast renders under the modal backdrop (z 50 < 60), invisible here
  const [logErr, setLogErr] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [libOpen, setLibOpen] = useState(false);
  const [vol, setVol] = useState(soundPrefs.volume);
  const [defId, setDefId] = useState(soundPrefs.defaultId);
  const load = () => {
    api<any[]>('/alerts').then((r) => { const rows = asArray(r);
        if (rows) { setRows(rows); setLoaded(true); setLoadErr(''); }
        else setLoadErr(unreadable('Alerts')); })
      .catch((e) => setLoadErr(loadError('Alerts', e)));
    api<any[]>('/alerts/log?limit=50').then((r) => { const log = asArray(r);
        if (log) { setLog(log); setLogErr(''); } else setLogErr(unreadable('Alert log')); })
      .catch((e) => setLogErr(loadError('Alert log', e)));
  };
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);
  // Create from chart (right-click / price line): open builder, price prefilled.
  useEffect(() => {
    const f = (e: Event) => { const detail = (e as CustomEvent).detail || {}; const price = detail.price;
      setFormErr(''); setEditing(null); setKind(detail.kind === 'drawing' ? 'drawing' : 'builder');
      setConds([{ ...emptyRow(), rightValue: price != null ? String(price) : '' }]);
      setF(blankForm()); setOpen(true); };
    window.addEventListener('tt:open-alert', f);
    return () => window.removeEventListener('tt:open-alert', f);
  }, []);
  const editorRef = useRef<HTMLDivElement>(null);
  useDialogFocus(editorRef, () => setOpen(false), { active: open });

  const openNew = () => { setFormErr(''); setEditing(null); setKind('builder'); setConds([emptyRow()]); setF(blankForm()); setOpen(true); };
  const openEdit = (r: any) => { setFormErr('');
    const parsed = parseCondition(r.condition);
    setEditing(r);
    setConds(parsed ?? [emptyRow()]);
    setKind(parsed ? 'builder' : 'custom');
    setF({ ...blankForm(), timeframe: r.timeframe, trigger: r.trigger, frequency: r.frequency, name: r.name || '',
      app: (r.delivery || []).includes('app'), telegram: (r.delivery || []).includes('telegram'),
      webhook: (r.delivery || []).includes('webhook'), chat: r.telegram_chat_id || '', url: r.webhook_url || '',
      json: JSON.stringify(r.condition, null, 1), expiry: expiryInput(r.expires_ms), sound: r.sound || '' });
    setOpen(true);
  };

  const create = async () => {
    try {
      const fields: any = { ...f, symbol };
      if (kind === 'drawing') {
        const line = pickLine();
        if (!line) { setFormErr('Draw or select a trend line / horizontal line on the chart first'); return; }
        fields.line = line;
      }
      const condition = kind === 'builder' ? buildRows(conds) : shortcutCondition(kind, fields);
      const delivery = validateDelivery(f);
      const rule: any = { account_id: editing?.account_id || acc, symbol: editing?.symbol || symbol, timeframe: f.timeframe, condition,
        trigger: ['price','drawing','channel','event','time','session-event'].includes(kind) ? 'tick' : f.trigger, frequency: f.frequency, delivery,
        name: f.name, telegram_chat_id: f.chat, webhook_url: f.url, expires_ms: expiryMs(f.expiry), sound: f.sound || '' };
      if (editing) rule.id = editing.id; // save upserts: same alert, edited in place
      const saved: any = await api('/alerts', { json: rule });
      // Alerts default OFF (Boss): new alerts start paused, Boss resumes to enable.
      if (!editing && saved?.id) await api(`/alerts/${saved.id}/active`, { json: { active: false } });
      if (editing && !editing.active) await api(`/alerts/${editing.id}/active`, { json: { active: false } }); // keep it paused
      toast(editing ? 'Alert updated' : 'Alert created paused — Resume to enable', 'good'); setOpen(false); setEditing(null); load();
    } catch (e) { setFormErr((e as Error).message); }
  };

  return (
    <div className="table-panel alerts-panel">
      <div className="panel-bar"><b>Alerts</b><span className="muted">{symbol}</span>
        <span className="muted alerts-sound" title="Sound is set in the app menu; creating an alert never switches it on">sound {sounds.alerts ? 'on' : 'off'}</span>
        <button aria-expanded={libOpen} onClick={() => setLibOpen(!libOpen)}>Sound library ({ALERT_SOUNDS.length})</button>
        <button className="primary" disabled={!acc} onClick={openNew}>+ New alert</button></div>
      {libOpen && <div className="sound-lib">
        <div className="sound-lib-bar"><span className="muted">Reserve sounds — preview, then use as default or pick per alert. Sound itself stays {sounds.alerts ? 'on' : 'off'} (app menu); preview always plays.</span>
          <label>Volume <input aria-label="Alert sound volume" type="range" min={0} max={100} value={Math.round(vol * 100)} onChange={(e) => { const v = Number(e.target.value) / 100; setVol(v); soundPrefs.volume = v; }} /></label>
          <span className="muted">Default: {soundById(defId).name}</span></div>
        {SOUND_CATEGORIES.map((cat) => <div key={cat} className="sound-cat"><b>{cat}</b><div className="sound-grid">
          {ALERT_SOUNDS.filter((x) => x.category === cat).map((x) => <span key={x.id} className={defId === x.id ? 'sound-chip on' : 'sound-chip'}>
            <button title={`Preview ${x.name} — ${x.hint}`} onClick={() => playAlertSound(x.id, vol)}>▶ {x.name}</button>
            <button title={`Use ${x.name} as the default alert sound`} onClick={() => { soundPrefs.defaultId = x.id; setDefId(x.id); }}>{defId === x.id ? 'Default ✓' : 'Default'}</button>
          </span>)}
        </div></div>)}
      </div>}
      <table className="alerts-table">
        <thead><tr><th>Symbol</th><th>Condition</th><th aria-label="Actions" /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} className={r.active ? '' : 'pending'}>
            <td>{r.symbol}</td>
            <td className="alert-cond">{r.name || r.description}
              <span className="alert-meta">
                {!r.active && <><span className="alert-paused">Paused</span>{' · '}</>}
                {r.timeframe} · fired {r.fired_count}{r.sound ? ` · ♪ ${soundById(r.sound).name}` : ''}
                {r.expires_ms ? ` · expires ${new Date(r.expires_ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}
              </span></td>
            <td className="row-actions">
              <button onClick={() => openEdit(r)}>Edit</button>
              <button onClick={() => api(`/alerts/${r.id}/active`, { json: { active: !r.active } }).then(load).catch((e) => toast(e.message, 'bad'))}>{r.active ? 'Pause' : 'Resume'}</button>
              <button className="x" aria-label={`Delete alert on ${r.symbol}`} title="Delete alert" onClick={() => { if (confirm(`Delete the alert on ${r.symbol}?`)) api(`/alerts/${r.id}`, { method: 'DELETE' }).then(load).catch((e) => toast(e.message, 'bad')); }}>×</button>
            </td>
          </tr>
        ))}</tbody>
      </table>
      {loadErr && !rows.length && <PanelState message={`${loadErr} An empty list here does not mean you have no alerts.`} onRetry={load} />}
      {loadErr && rows.length > 0 && <StaleNote message={`${loadErr} Showing the last loaded alerts.`} onRetry={load} />}
      {loaded && !loadErr && !rows.length && <PanelState message="No alerts yet. Create one and it will be checked by the engine; alerts only notify, they never trade." />}
      {logErr && <StaleNote message={`${logErr} An empty log does not mean no alert fired.`} onRetry={load} />}
      {log.length > 0 && <><div className="panel-bar"><b>Log</b></div>
        <table className="alerts-log"><tbody>{log.map((l) => <tr key={l.id}><td>{new Date(l.time_ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td style={{ textAlign: 'left' }}>{l.message}</td><td className="muted">{l.delivered}</td></tr>)}</tbody></table></>}
      {open && (
        <div className="modal" onClick={() => setOpen(false)}>
          <div ref={editorRef} tabIndex={-1} className="modal-card wide" role="dialog" aria-modal="true" aria-labelledby="alert-editor-h" onClick={(e) => e.stopPropagation()}>
            <h3 id="alert-editor-h">{editing ? `Edit alert on ${editing.symbol}` : `New alert on ${symbol}`}</h3>
            <div className="seg" role="group" aria-label="Alert type">{(Object.keys(KIND_LABEL) as Kind[]).map((k) => <button type="button" key={k} aria-pressed={kind === k} className={kind === k ? 'on' : ''} onClick={() => { setKind(k); setFormErr(''); }}>{KIND_LABEL[k]}</button>)}</div>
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
              {['price','rsi','ema-cross','drawing'].includes(kind) && <label>When<select value={f.op} onChange={(e) => set('op', e.target.value)}>{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>}
              {kind === 'price' && <label>Price<input inputMode="decimal" value={f.price} onChange={(e) => set('price', e.target.value)} placeholder="e.g. 2650.50" /></label>}
              {kind === 'rsi' && <><label>RSI length<input inputMode="numeric" value={f.len} onChange={(e) => set('len', e.target.value)} /></label><label>Level<input inputMode="decimal" value={f.level} onChange={(e) => set('level', e.target.value)} /></label></>}
              {kind === 'ema-cross' && <><label>Fast EMA<input inputMode="numeric" value={f.fast} onChange={(e) => set('fast', e.target.value)} /></label><label>Slow EMA<input inputMode="numeric" value={f.slow} onChange={(e) => set('slow', e.target.value)} /></label></>}
              {kind === 'drawing' && <><div className="span2 muted">Uses the selected trend line or horizontal line on the chart (or the newest one). Cross, or tick Touch for near-line.</div><label className="inline"><input type="checkbox" checked={!!f.touch} onChange={(e) => set('touch', e.target.checked)} /> Touch (within tolerance)</label>{f.touch && <label>Tolerance %<input value={f.tol} onChange={(e) => set('tol', e.target.value)} /></label>}</>}
              {kind === 'channel' && <><label>Upper<input value={f.upper} onChange={(e) => set('upper', e.target.value)} /></label><label>Lower<input value={f.lower} onChange={(e) => set('lower', e.target.value)} /></label><label>Mode<select value={f.mode} onChange={(e) => set('mode', e.target.value)}><option value="enter">Entering</option><option value="exit">Exiting</option><option value="inside">Inside</option><option value="outside">Outside</option></select></label></>}
              {kind === 'move' && <><label>Move %<input value={f.pct} onChange={(e) => set('pct', e.target.value)} /></label><label>Bars<input value={f.bars} onChange={(e) => set('bars', e.target.value)} /></label><label>Direction<select value={f.dir} onChange={(e) => set('dir', e.target.value)}><option value="either">Either</option><option value="up">Up</option><option value="down">Down</option></select></label></>}
              {kind === 'volume' && <><label>Multiple of average<input value={f.mult} onChange={(e) => set('mult', e.target.value)} /></label><label>Average length<input value={f.len} onChange={(e) => set('len', e.target.value)} /></label></>}
              {kind === 'session-event' && <><label>Session<select value={f.session} onChange={(e) => set('session', e.target.value)}>{SESSIONS.map((x) => <option key={x}>{x}</option>)}</select></label><label>Edge<select value={f.edge} onChange={(e) => set('edge', e.target.value)}><option value="open">Open</option><option value="close">Close</option></select></label></>}
              {kind === 'time' && <label>Time (UTC HH:MM)<input value={f.utc} onChange={(e) => set('utc', e.target.value)} /></label>}
              {kind === 'event' && <><label>Event<select value={f.eventKind} onChange={(e) => set('eventKind', e.target.value)}><option value="signals_go">Seating signal GO (this symbol)</option><option value="spread">Spread at/above (pips)</option><option value="news">High-impact news within (minutes)</option><option value="position_near">Position near SL/TP (within %)</option><option value="orderflow">Orderflow metric at/above</option></select></label>
                {f.eventKind === 'position_near' && <label>Level<select value={f.level || 'sl'} onChange={(e) => set('level', e.target.value)}><option value="sl">Stop loss</option><option value="tp">Take profit</option></select></label>}
                {f.eventKind === 'orderflow' && <label>Metric<select value={f.metric} onChange={(e) => set('metric', e.target.value)}><option value="absorption">Absorption</option><option value="hvn">HVN</option><option value="dom_wall">DOM wall</option><option value="delta">Delta</option><option value="cvd">CVD</option></select></label>}
                {f.eventKind !== 'signals_go' && <label>Value<input value={f.value} onChange={(e) => set('value', e.target.value)} /></label>}</>}
              {kind === 'custom' && <label className="span2">Condition (JSON condition language, see README)<textarea rows={6} value={f.json} onChange={(e) => set('json', e.target.value)} placeholder='{"all":[{"left":{"ind":"rsi","len":14},"op":"<","right":30},{"session":"London"}]}' /></label>}
              {!['price','drawing','channel','event','time','session-event'].includes(kind) && <>
                <label>Timeframe<select value={f.timeframe} onChange={(e) => set('timeframe', e.target.value)}>{['1', '5', '15', '30', '60', '240', '1D'].map((t) => <option key={t}>{t}</option>)}</select></label>
                <label>Check<select value={f.trigger} onChange={(e) => set('trigger', e.target.value)}><option value="bar_close">On bar close</option><option value="tick">As it happens</option></select></label></>}
              <label>Repeat<select value={f.frequency} onChange={(e) => set('frequency', e.target.value)}><option value="once">Once</option><option value="once_per_bar">Once per bar</option><option value="every_time">Every time</option></select></label>
              <label>Expires (optional)<input type="datetime-local" value={f.expiry} onChange={(e) => set('expiry', e.target.value)} /></label>
              <label>Name (optional)<input value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
              <label>Sound<select aria-label="Alert sound" value={f.sound || ''} onChange={(e) => set('sound', e.target.value)}>
                <option value="">Default ({soundById(defId).name})</option>
                {SOUND_CATEGORIES.map((cat) => <optgroup key={cat} label={cat}>{ALERT_SOUNDS.filter((x) => x.category === cat).map((x) => <option key={x.id} value={x.id}>{x.name} — {x.hint}</option>)}</optgroup>)}
              </select></label>
              <label>Preview<button type="button" onClick={() => playAlertSound(f.sound || defId, vol)}>▶ Play {soundById(f.sound || defId).name}</button></label>
              <label className="inline"><input type="checkbox" checked={f.app} onChange={(e) => set('app', e.target.checked)} /> App toast (sound stays as set in the app menu, off by default)</label>
              <label className="inline"><input type="checkbox" checked={f.telegram} onChange={(e) => set('telegram', e.target.checked)} /> Telegram</label>
              {f.telegram && <label className="span2">Telegram chat id<input value={f.chat} onChange={(e) => set('chat', e.target.value)} placeholder="bot token goes in Settings" /></label>}
              <label className="inline"><input type="checkbox" checked={f.webhook} onChange={(e) => set('webhook', e.target.checked)} /> Webhook</label>
              {f.webhook && <label className="span2">Webhook URL (https)<input value={f.url} onChange={(e) => set('url', e.target.value)} /></label>}
            </div>
            {formErr && <div className="bad" role="alert">{formErr}</div>}
            <div className="modal-actions"><button onClick={() => setOpen(false)}>Cancel</button><button className="primary" onClick={create}>{editing ? 'Save' : 'Create'}</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
