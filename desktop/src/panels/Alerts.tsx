// Alerts: price, indicator, drawing and custom (JSON) conditions, evaluated by the engine. They
// only notify (app toast + sound, Telegram, webhook); they never trade.
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { getWorkspace } from '../lib/chartBridge';

type Kind = 'price' | 'rsi' | 'ema-cross' | 'drawing' | 'custom';
const OPS = [['crosses_above', 'crosses above'], ['crosses_below', 'crosses below'], ['>', 'above'], ['<', 'below']] as const;

function buildCondition(kind: Kind, f: Record<string, any>): any {
  switch (kind) {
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

export function Alerts() {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const [rows, setRows] = useState<any[]>([]);
  const [log, setLog] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Kind>('price');
  const [f, setF] = useState<Record<string, any>>({ op: 'crosses_above', price: '', len: 14, level: 70, fast: 20, slow: 50, json: '', timeframe: '1', trigger: 'tick', frequency: 'once', name: '', app: true, telegram: false, webhook: false, chat: '', url: '' });
  const set = (k: string, v: any) => setF((x) => ({ ...x, [k]: v }));
  const load = () => { api<any[]>('/alerts').then(setRows).catch(() => {}); api<any[]>('/alerts/log?limit=50').then(setLog).catch(() => {}); };
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);

  const create = async () => {
    try {
      const fields = { ...f };
      if (kind === 'drawing') {
        const line = pickLine();
        if (!line) { toast('Draw or select a trend line / horizontal line on the chart first', 'bad'); return; }
        fields.line = line;
      }
      const condition = buildCondition(kind, fields);
      const delivery = [f.app && 'app', f.telegram && 'telegram', f.webhook && 'webhook'].filter(Boolean);
      await api('/alerts', { json: { account_id: acc, symbol, timeframe: f.timeframe, condition, trigger: kind === 'price' || kind === 'drawing' ? 'tick' : f.trigger, frequency: f.frequency, delivery, name: f.name, telegram_chat_id: f.chat, webhook_url: f.url } });
      toast('Alert created', 'good'); setOpen(false); load();
    } catch (e) { toast(`Alert: ${(e as Error).message}`, 'bad'); }
  };

  return (
    <div className="table-panel">
      <div className="panel-bar"><b>Alerts</b><span className="muted">{symbol}</span><button className="primary" disabled={!acc} onClick={() => setOpen(true)}>+ New alert</button></div>
      <table>
        <thead><tr><th>Symbol</th><th>Condition</th><th>TF</th><th>Fired</th><th /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} className={r.active ? '' : 'pending'}>
            <td>{r.symbol}</td><td style={{ textAlign: 'left', whiteSpace: 'normal' }}>{r.name || r.description}</td><td>{r.timeframe}</td><td>{r.fired_count}</td>
            <td className="row-actions">
              <button onClick={() => api(`/alerts/${r.id}/active`, { json: { active: !r.active } }).then(load)}>{r.active ? 'Pause' : 'Resume'}</button>
              <button className="x" onClick={() => api(`/alerts/${r.id}`, { method: 'DELETE' }).then(load)}>×</button>
            </td>
          </tr>
        ))}</tbody>
      </table>
      {log.length > 0 && <><div className="panel-bar"><b>Log</b></div>
        <table><tbody>{log.map((l) => <tr key={l.id}><td>{new Date(l.time_ms).toLocaleString()}</td><td style={{ textAlign: 'left' }}>{l.message}</td><td className="muted">{l.delivered}</td></tr>)}</tbody></table></>}
      {open && (
        <div className="modal" onClick={() => setOpen(false)}>
          <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
            <h3>New alert on {symbol}</h3>
            <div className="seg">{(['price', 'rsi', 'ema-cross', 'drawing', 'custom'] as Kind[]).map((k) => <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{k}</button>)}</div>
            <div className="form-grid">
              {kind !== 'custom' && <label>When<select value={f.op} onChange={(e) => set('op', e.target.value)}>{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>}
              {kind === 'price' && <label>Price<input value={f.price} onChange={(e) => set('price', e.target.value)} placeholder="e.g. 2650.50" /></label>}
              {kind === 'rsi' && <><label>RSI length<input value={f.len} onChange={(e) => set('len', e.target.value)} /></label><label>Level<input value={f.level} onChange={(e) => set('level', e.target.value)} /></label></>}
              {kind === 'ema-cross' && <><label>Fast EMA<input value={f.fast} onChange={(e) => set('fast', e.target.value)} /></label><label>Slow EMA<input value={f.slow} onChange={(e) => set('slow', e.target.value)} /></label></>}
              {kind === 'drawing' && <div className="span2 muted">Uses the selected trend line or horizontal line on the chart (or the newest one).</div>}
              {kind === 'custom' && <label className="span2">Condition (JSON condition language, see README)<textarea rows={6} value={f.json} onChange={(e) => set('json', e.target.value)} placeholder='{"all":[{"left":{"ind":"rsi","len":14},"op":"<","right":30},{"session":"London"}]}' /></label>}
              {(kind === 'rsi' || kind === 'ema-cross' || kind === 'custom') && <>
                <label>Timeframe<select value={f.timeframe} onChange={(e) => set('timeframe', e.target.value)}>{['1', '5', '15', '30', '60', '240', '1D'].map((t) => <option key={t}>{t}</option>)}</select></label>
                <label>Check<select value={f.trigger} onChange={(e) => set('trigger', e.target.value)}><option value="bar_close">On bar close</option><option value="tick">As it happens</option></select></label></>}
              <label>Repeat<select value={f.frequency} onChange={(e) => set('frequency', e.target.value)}><option value="once">Once</option><option value="once_per_bar">Once per bar</option><option value="every_time">Every time</option></select></label>
              <label>Name (optional)<input value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
              <label className="inline"><input type="checkbox" checked={f.app} onChange={(e) => set('app', e.target.checked)} /> App + sound</label>
              <label className="inline"><input type="checkbox" checked={f.telegram} onChange={(e) => set('telegram', e.target.checked)} /> Telegram</label>
              {f.telegram && <label className="span2">Telegram chat id<input value={f.chat} onChange={(e) => set('chat', e.target.value)} placeholder="bot token goes in ⚙ Settings" /></label>}
              <label className="inline"><input type="checkbox" checked={f.webhook} onChange={(e) => set('webhook', e.target.checked)} /> Webhook</label>
              {f.webhook && <label className="span2">Webhook URL (https)<input value={f.url} onChange={(e) => set('url', e.target.value)} /></label>}
            </div>
            <div className="modal-actions"><button onClick={() => setOpen(false)}>Cancel</button><button className="primary" onClick={create}>Create</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
