// Journal > Execution: how fast orders reach the broker and what the fills cost, from the orders this
// terminal sent (GET /journal/exec-quality). Real accounts and the simulator are never mixed.
import { useEffect, useMemo, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { toast } from '../lib/store';
import {
  XQ_PERIODS, defaultView, fmtMoney, fmtMs, fmtPips, fmtPrice, priceDecimals, retcodeLabel, rtTone, slipHours, slipTone, xqSince,
  type XqGroup, type XqReport, type XqSummary,
} from './execQualityRules';
import './execQuality.css';

const tz = () => -new Date().getTimezoneOffset();
const fmtDT = (ms: number) => new Date(ms).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function ExecTab({ source }: { source: string }) {
  const [period, setPeriod] = useState('30');
  const [data, setData] = useState<XqReport | null>(null);
  const [view, setView] = useState<'real' | 'sim' | null>(null);
  const [rev, setRev] = useState(0);
  const imported = source.startsWith('import:');
  useEffect(() => {
    if (!source || imported) return;
    let on = true;
    api<XqReport>(`/journal/exec-quality?account=${encodeURIComponent(source)}&since=${xqSince(period)}&tz_min=${tz()}`)
      .then((r) => { if (on) setData(r); })
      .catch((e) => { if (on) toast(`Execution: ${e.message}`, 'bad'); });
    return () => { on = false; };
  }, [source, period, rev, imported]);
  useEffect(() => {
    const off = onEvent((e) => { if (e.type === 'order' && e.account_id === source) setTimeout(() => setRev((n) => n + 1), 500); });
    return () => { off(); };
  }, [source]);
  useEffect(() => { setView(null); }, [source]);
  const shown: 'real' | 'sim' = view ?? (data ? defaultView(data) : 'real');
  const s = data?.[shown];

  if (imported) return <div className="jr-pad"><p className="muted jr-note">Execution figures come from orders sent from this terminal. An imported statement has no send or acknowledgement times.</p></div>;
  return (
    <div className="jr-pad xq">
      <div className="jr-toolbar">
        <div className="seg small jr-seg" role="radiogroup" aria-label="Fills">
          <button role="radio" aria-checked={shown === 'real'} className={shown === 'real' ? 'on' : ''} onClick={() => setView('real')}>Real{data ? ` · ${data.real.count}` : ''}</button>
          <button role="radio" aria-checked={shown === 'sim'} className={shown === 'sim' ? 'on' : ''} onClick={() => setView('sim')}>Simulator{data ? ` · ${data.sim.count}` : ''}</button>
        </div>
        <label className="inline">Period
          <select value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period">
            {XQ_PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        <span className="jr-spacer" />
        {shown === 'sim' && <span className="xq-label" data-testid="xq-sim-label">Simulator fills: not a real broker, kept out of the real figures</span>}
      </div>
      {!s ? <p className="muted jr-note">Loading…</p> : !s.count ? (
        <p className="muted jr-note">{shown === 'real' ? 'No orders sent to a real broker in this period. Figures appear after the first order.' : 'No simulator orders in this period.'}</p>
      ) : <Body s={s} currency={data?.currency} sessions={data?.sessions || ''} />}
    </div>
  );
}

function Body({ s, currency, sessions }: { s: XqSummary; currency?: string | null; sessions: string }) {
  const bars = useMemo(() => slipHours(s.by_hour), [s]);
  const dec = useMemo(() => priceDecimals(s.recent), [s]);
  const cur = currency ? ` ${currency}` : '';
  return (
    <>
      <div className="metric-grid jr-cards" aria-label="Execution summary">
        <div><span>Orders</span><b>{s.count}</b></div>
        <div><span>Round trip p50</span><b>{fmtMs(s.rt_p50)}</b></div>
        <div><span>Round trip p95</span><b className={rtTone(s.rt_p95)}>{fmtMs(s.rt_p95)}</b></div>
        <div><span>Engine to broker p50</span><b>{fmtMs(s.broker_p50)}</b></div>
        <div><span>Avg slippage</span><b className={slipTone(s.slip_avg_pips)}>{fmtPips(s.slip_avg_pips)} pips</b></div>
        <div><span>Slippage cost</span><b className={slipTone(s.slip_money, 0.01)}>{fmtMoney(s.slip_money)}{cur}</b></div>
        <div><span>Worst fill</span><b className={slipTone(s.slip_worst_pips)}>{fmtPips(s.slip_worst_pips)} pips</b></div>
        <div><span>Rejected</span><b className={s.rejected ? 'warn' : ''}>{s.rejected}</b></div>
      </div>
      <p className="muted jx-small">Round trip is your click to the broker's answer. Slippage is the fill against the price the order was decided at; negative is worse for you. {s.slip_worse_n} fills worse, {s.slip_better_n} better.</p>

      <section className="xq-chart" aria-label="Average slippage by hour">
        <h4>Average slippage by hour (pips, your time)</h4>
        <div className="xq-hours" role="img" aria-label={bars.filter((b) => b.value != null).map((b) => `${b.hour}:00 ${fmtPips(b.value)}`).join(', ') || 'no fills'}>
          {bars.map((b) => (
            <div key={b.hour} title={`${String(b.hour).padStart(2, '0')}:00 · ${b.count} order${b.count === 1 ? '' : 's'} · ${fmtPips(b.value)} pips`}>
              <div className="xq-up">{b.side === 'up' && <span className="good" style={{ height: `${Math.max(4, b.height)}%` }} />}</div>
              <div className="xq-down">{b.side === 'down' && <span className="bad" style={{ height: `${Math.max(4, b.height)}%` }} />}</div>
              <small>{b.hour % 3 === 0 ? b.hour : ''}</small>
            </div>
          ))}
        </div>
      </section>

      <div className="xq-cols">
        <GroupTable title="By session" first="Session" rows={s.by_session} note={`Sessions: ${sessions}.`} />
        <GroupTable title="By symbol" first="Symbol" rows={s.by_symbol} />
        <div>
          <h4>Rejects</h4>
          {s.rejects.length ? (
            <table className="jr-break xq-table">
              <thead><tr><th className="l">Code</th><th className="l">Broker message</th><th>Count</th><th>Last</th></tr></thead>
              <tbody>{s.rejects.map((r) => (
                <tr key={`${r.retcode}|${r.reason}`}><td className="jr-text">{retcodeLabel(r.retcode)}</td><td className="jr-text xq-reason" title={r.reason}>{r.reason || '—'}</td><td>{r.count}</td><td>{fmtDT(r.last_ms)}</td></tr>
              ))}</tbody>
            </table>
          ) : <p className="muted jx-small">No rejected orders.</p>}
        </div>
      </div>

      <h4 className="xq-h">Latest orders</h4>
      <table className="jr-break xq-table">
        <thead><tr><th className="l">Sent</th><th className="l">Symbol</th><th className="l">Side</th><th className="l">Type</th><th className="l">Status</th><th>Decided</th><th>Fill</th><th>Round trip</th><th>Slip pips</th><th>Slip{cur}</th></tr></thead>
        <tbody>{s.recent.map((o) => { const dp = fmtPrice(o.price, dec[o.symbol] ?? 2), fp = fmtPrice(o.fill, dec[o.symbol] ?? 2); return (
          <tr key={o.client_order_id}>
            <td className="jr-text">{fmtDT(o.t)}</td><td className="jr-text">{o.symbol}</td><td className={`jr-text ${o.side}`}>{o.side}</td><td className="jr-text">{o.type.replace('_', ' ')}</td>
            <td className="jr-text" title={o.message}>{o.status}{o.status === 'rejected' ? ` (${retcodeLabel(o.retcode)})` : ''}</td>
            <td>{dp}</td><td>{fp}</td><td className={rtTone(o.rt_ms)}>{fmtMs(o.rt_ms)}</td>
            <td className={slipTone(o.slip_pips)}>{fmtPips(o.slip_pips)}</td><td className={slipTone(o.slip_money, 0.01)}>{fmtMoney(o.slip_money)}</td>
          </tr>
        ); })}</tbody>
      </table>
    </>
  );
}

function GroupTable({ title, first, rows, note }: { title: string; first: string; rows: XqGroup[]; note?: string }) {
  return (
    <div>
      <h4>{title}</h4>
      <table className="jr-break xq-table">
        <thead><tr><th className="l">{first}</th><th>Orders</th><th>RT p50</th><th>RT p95</th><th>Avg pips</th><th>Cost</th><th>Rej.</th></tr></thead>
        <tbody>{rows.map((g) => (
          <tr key={String(g.key)}>
            <td className="jr-text">{g.key}</td><td>{g.count}</td><td>{fmtMs(g.rt_p50)}</td><td className={rtTone(g.rt_p95)}>{fmtMs(g.rt_p95)}</td>
            <td className={slipTone(g.slip_avg_pips)}>{fmtPips(g.slip_avg_pips)}</td><td className={slipTone(g.slip_money, 0.01)}>{fmtMoney(g.slip_money)}</td><td>{g.rejected || ''}</td>
          </tr>
        ))}</tbody>
      </table>
      {note && <p className="muted jx-small">{note}</p>}
    </div>
  );
}
