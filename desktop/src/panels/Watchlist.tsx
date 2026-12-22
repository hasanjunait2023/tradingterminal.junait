import { useEffect, useState } from 'react';
import { api, watch } from '../lib/api';
import { useApp } from '../lib/store';
import { setChartSymbol } from '../lib/chartBridge';
import { useNow } from './QuoteAgeChip';
import { pricesStale, quoteFreshness } from './quoteAge';

const DEFAULT = ['XAUUSD', 'XAGUSD', 'USOIL', 'EURUSD', 'GBPUSD', 'USDJPY', 'BTCUSD', 'ETHUSD'];

export function Watchlist() {
  const acc = useApp((s) => s.activeAccount);
  const quotes = useApp((s) => s.quotes);
  const active = useApp((s) => s.activeSymbol);
  const [list, setList] = useState<string[]>(() => JSON.parse(localStorage.getItem('tt.watch') || 'null') || DEFAULT);
  const [all, setAll] = useState<string[]>([]);
  const [add, setAdd] = useState('');
  const [stats, setStats] = useState<Record<string, any>>({});
  const now = useNow(1000);

  useEffect(() => { if (acc) api<string[]>(`/symbols/${encodeURIComponent(acc)}`).then(setAll).catch(() => {}); }, [acc]);
  useEffect(() => {
    if (!acc) return;
    list.forEach((s) => watch(acc, s, true));
    return () => list.forEach((s) => watch(acc, s, false));
  }, [acc, list]);
  useEffect(() => { localStorage.setItem('tt.watch', JSON.stringify(list)); }, [list]);
  // daily change, ATR % and technical rating per symbol, refreshed every 30 s
  useEffect(() => {
    if (!acc || !list.length) return;
    const load = () => api<any[]>('/screener', { json: { account_id: acc, symbols: list, timeframe: '1D' } })
      .then((rows) => setStats(Object.fromEntries(rows.map((r) => [r.symbol, r])))).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [acc, list]);

  return (
    <div className="table-panel">
      <div className="panel-bar">
        <input list="tt-symbols" value={add} placeholder="Add symbol" onChange={(e) => setAdd(e.target.value.toUpperCase())}
          onKeyDown={(e) => { if (e.key === 'Enter' && add && !list.includes(add)) { setList([...list, add]); setAdd(''); } }} />
        <datalist id="tt-symbols">{all.map((s) => <option key={s} value={s} />)}</datalist>
      </div>
      <table>
        <thead><tr><th>Symbol</th><th>Bid</th><th>Ask</th><th>Spread</th><th>Age</th><th>Day %</th><th>ATR %</th><th>Rating</th><th /></tr></thead>
        <tbody>
          {list.map((s) => {
            const q = quotes[`${acc}|${s}`];
            const fresh = quoteFreshness(q?.time_ms, now);
            return (
              <tr key={s} className={`clickable ${s === active ? 'active' : ''}${pricesStale(fresh) && q ? ' stale-row' : ''}`} onClick={() => setChartSymbol(s)}>
                <td>{s}</td><td>{q?.bid ?? '—'}</td><td>{q?.ask ?? '—'}</td><td>{q ? +(q.ask - q.bid).toPrecision(3) : '—'}</td>
                <td className={fresh.tone === 'muted' ? 'muted' : fresh.tone} title={fresh.state === 'stale' ? 'Stale quote: feed frozen or market closed' : 'Age of the last tick'}>{q ? fresh.label : '—'}</td>
                <td className={(stats[s]?.change_pct ?? 0) >= 0 ? 'good' : 'bad'}>{stats[s]?.change_pct != null ? stats[s].change_pct.toFixed(2) : '—'}</td>
                <td>{stats[s]?.atr_pct ?? '—'}</td>
                <td className={stats[s]?.rating > 0.1 ? 'good' : stats[s]?.rating < -0.1 ? 'bad' : 'muted'}>{stats[s]?.rating == null ? '—' : stats[s].rating > 0.5 ? 'Strong buy' : stats[s].rating > 0.1 ? 'Buy' : stats[s].rating >= -0.1 ? 'Neutral' : stats[s].rating >= -0.5 ? 'Sell' : 'Strong sell'}</td>
                <td><button className="x" onClick={(e) => { e.stopPropagation(); setList(list.filter((x) => x !== s)); }}>×</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
