import { api } from '../lib/api';
import { EMPTY, toast, useApp } from '../lib/store';

export function Positions() {
  const acc = useApp((s) => s.activeAccount);
  const positions = useApp((s) => s.positions[s.activeAccount] || EMPTY);
  const pendings = useApp((s) => s.pendings[s.activeAccount] || EMPTY);
  const a = encodeURIComponent(acc);

  async function call(path: string, label: string) {
    try {
      const r = await api(path, { json: {} });
      const bad = Array.isArray(r) ? r.find((x: any) => x.ok === false) : r.ok === false ? r : null;
      if (bad) toast(`${label}: ${bad.message}`, 'bad'); else toast(label, 'good');
    } catch (e: any) { toast(`${label}: ${e.message}`, 'bad'); }
  }

  const total = positions.reduce((s, p) => s + p.profit, 0);
  return (
    <div className="table-panel">
      <div className="panel-bar">
        <span>{positions.length} positions · {pendings.length} orders · P/L <b className={total >= 0 ? 'good' : 'bad'}>{total.toFixed(2)}</b></span>
        <button className="danger" disabled={!positions.length && !pendings.length}
          onClick={() => confirm('Close every position and cancel every order on this account?') && call(`/accounts/${a}/close_all`, 'Closed all')}>Close all</button>
      </div>
      <table>
        <thead><tr><th>Symbol</th><th>Side</th><th>Lot</th><th>Open</th><th>SL</th><th>TP</th><th>P/L</th><th /></tr></thead>
        <tbody>
          {positions.map((p) => (
            <tr key={p.ticket}>
              <td>{p.symbol}</td><td className={p.side}>{p.side}</td><td>{p.volume}</td><td>{p.open_price}</td>
              <td>{p.sl ?? '—'}</td><td>{p.tp ?? '—'}</td><td className={p.profit >= 0 ? 'good' : 'bad'}>{p.profit.toFixed(2)}</td>
              <td className="row-actions">
                <button onClick={() => call(`/positions/${a}/${p.ticket}/close`, `Closed ${p.symbol}`)}>Close</button>
                <button onClick={() => {
                  const v = prompt(`Close how many lots of ${p.volume}?`, String(Math.round(p.volume * 50) / 100));
                  if (v) api(`/positions/${a}/${p.ticket}/close`, { json: { volume: Number(v) } }).then(() => toast('Partly closed', 'good')).catch((e) => toast(e.message, 'bad'));
                }}>Part</button>
                <button title="Move SL to entry" disabled={p.sl != null && (p.side === 'buy' ? p.sl >= p.open_price : p.sl <= p.open_price)}
                  onClick={() => api(`/positions/${a}/${p.ticket}/modify`, { json: { sl: p.open_price, tp: p.tp } })
                    .then((r) => toast(r.ok === false ? `Break-even refused: ${r.message}` : 'SL at break-even', r.ok === false ? 'bad' : 'good'))}>BE</button>
              </td>
            </tr>
          ))}
          {pendings.map((o) => (
            <tr key={o.ticket} className="pending">
              <td>{o.symbol}</td><td className={o.side}>{o.side} {o.type}</td><td>{o.volume}</td><td>{o.price}</td>
              <td>{o.sl ?? '—'}</td><td>{o.tp ?? '—'}</td><td>pending</td>
              <td className="row-actions"><button onClick={() => call(`/orders/${a}/${o.ticket}/cancel`, 'Order cancelled')}>Cancel</button></td>
            </tr>
          ))}
          {!positions.length && !pendings.length && <tr><td colSpan={8} className="muted">No open positions</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
