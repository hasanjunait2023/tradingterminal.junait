import { useEffect, useState } from 'react';
import { api, watch } from '../lib/api';
import { useApp } from '../lib/store';
import { setChartSymbol } from '../lib/chartBridge';

const DEFAULT = ['XAUUSD', 'XAGUSD', 'USOIL', 'EURUSD', 'GBPUSD', 'USDJPY', 'BTCUSD', 'ETHUSD'];

export function Watchlist() {
  const acc = useApp((s) => s.activeAccount);
  const quotes = useApp((s) => s.quotes);
  const active = useApp((s) => s.activeSymbol);
  const [list, setList] = useState<string[]>(() => JSON.parse(localStorage.getItem('tt.watch') || 'null') || DEFAULT);
  const [all, setAll] = useState<string[]>([]);
  const [add, setAdd] = useState('');

  useEffect(() => { if (acc) api<string[]>(`/symbols/${encodeURIComponent(acc)}`).then(setAll).catch(() => {}); }, [acc]);
  useEffect(() => {
    if (!acc) return;
    list.forEach((s) => watch(acc, s, true));
    return () => list.forEach((s) => watch(acc, s, false));
  }, [acc, list]);
  useEffect(() => { localStorage.setItem('tt.watch', JSON.stringify(list)); }, [list]);

  return (
    <div className="table-panel">
      <div className="panel-bar">
        <input list="tt-symbols" value={add} placeholder="Add symbol" onChange={(e) => setAdd(e.target.value.toUpperCase())}
          onKeyDown={(e) => { if (e.key === 'Enter' && add && !list.includes(add)) { setList([...list, add]); setAdd(''); } }} />
        <datalist id="tt-symbols">{all.map((s) => <option key={s} value={s} />)}</datalist>
      </div>
      <table>
        <thead><tr><th>Symbol</th><th>Bid</th><th>Ask</th><th>Spread</th><th /></tr></thead>
        <tbody>
          {list.map((s) => {
            const q = quotes[`${acc}|${s}`];
            return (
              <tr key={s} className={`clickable ${s === active ? 'active' : ''}`} onClick={() => setChartSymbol(s)}>
                <td>{s}</td><td>{q?.bid ?? '—'}</td><td>{q?.ask ?? '—'}</td><td>{q ? +(q.ask - q.bid).toPrecision(3) : '—'}</td>
                <td><button className="x" onClick={(e) => { e.stopPropagation(); setList(list.filter((x) => x !== s)); }}>×</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
