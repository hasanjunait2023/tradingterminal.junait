import { useEffect, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { toast, useApp } from '../lib/store';

interface Trade { account_id: string; position_id: number; symbol: string; side: string; status: string; open_ms: number; close_ms: number | null; avg_entry: number; avg_exit: number | null; volume: number; net: number; r_multiple: number | null; mae: number | null; mfe: number | null; setup?: string; notes?: string; rating?: number }

const fmt = (ms: number | null) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');

export function Journal() {
  const acc = useApp((s) => s.activeAccount);
  const [data, setData] = useState<{ trades: Trade[]; stats: any }>({ trades: [], stats: {} });
  const [edit, setEdit] = useState<Trade | null>(null);

  const load = () => api(`/journal/trades?account_id=${encodeURIComponent(acc)}&limit=300`).then(setData).catch(() => {});
  useEffect(() => { if (acc) load(); }, [acc]);
  useEffect(() => onEvent((e) => { if (e.type === 'trade_closed') load(); }), [acc]);

  const s = data.stats || {};
  return (
    <div className="table-panel">
      <div className="panel-bar">
        <span>Trades <b>{s.trades ?? 0}</b> · Win <b>{s.win_rate != null ? (s.win_rate * 100).toFixed(1) + '%' : '—'}</b> · PF <b>{s.profit_factor ?? '—'}</b> · Avg R <b>{s.avg_r ?? '—'}</b> · Net <b className={(s.net ?? 0) >= 0 ? 'good' : 'bad'}>{s.net ?? 0}</b> · Max DD <b>{s.max_drawdown_money ?? 0}</b></span>
        <button onClick={() => api('/journal/sync', { json: {} }).then(load)}>Sync</button>
      </div>
      <table>
        <thead><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Lot</th><th>Entry</th><th>Exit</th><th>Net</th><th>R</th><th>MAE</th><th>MFE</th><th>Setup</th></tr></thead>
        <tbody>
          {data.trades.map((t) => (
            <tr key={t.position_id} onClick={() => setEdit(t)} className="clickable">
              <td>{t.status === 'open' ? 'open' : fmt(t.close_ms)}</td><td>{t.symbol}</td><td className={t.side}>{t.side}</td><td>{t.volume}</td>
              <td>{t.avg_entry}</td><td>{t.avg_exit ?? '—'}</td><td className={t.net >= 0 ? 'good' : 'bad'}>{t.net}</td>
              <td>{t.r_multiple ?? '—'}</td><td>{t.mae ?? '—'}</td><td>{t.mfe ?? '—'}</td><td>{t.setup ?? ''}</td>
            </tr>
          ))}
          {!data.trades.length && <tr><td colSpan={11} className="muted">Closed trades appear here within seconds, from the broker's own history.</td></tr>}
        </tbody>
      </table>
      {edit && <JournalEditor trade={edit} onClose={() => { setEdit(null); load(); }} />}
    </div>
  );
}

function JournalEditor({ trade, onClose }: { trade: Trade; onClose: () => void }) {
  const [setup, setSetup] = useState(trade.setup ?? '');
  const [notes, setNotes] = useState(trade.notes ?? '');
  const [rating, setRating] = useState(trade.rating ?? 3);
  async function save() {
    try {
      await api(`/journal/${encodeURIComponent(trade.account_id)}/${trade.position_id}`, { method: 'PUT', json: { setup, notes, rating } });
      toast('Journal saved', 'good');
      onClose();
    } catch (e: any) { toast(e.message, 'bad'); }
  }
  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <h3>{trade.symbol} {trade.side} · {trade.net} ({trade.r_multiple ?? '–'}R)</h3>
        <label>Setup<input value={setup} onChange={(e) => setSetup(e.target.value)} placeholder="London ORB, liquidity sweep…" /></label>
        <label>Rating<input type="range" min={1} max={5} value={rating} onChange={(e) => setRating(Number(e.target.value))} /> {rating}/5</label>
        <label>Notes<textarea rows={5} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        <div className="modal-actions"><button onClick={onClose}>Cancel</button><button className="primary" onClick={save}>Save</button></div>
      </div>
    </div>
  );
}
