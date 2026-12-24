// Orders whose send result is unknown (the broker call broke off mid-way). New orders on the account
// stay blocked until each one is resolved: by the engine when it finds the order at the broker, or here
// by hand after checking the broker terminal. Marking one "not executed" is refused by the engine while
// it can see the order's tag at the broker. PC only (the remote gateway refuses it).
import { useEffect, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { toast, useApp } from '../lib/store';
import './hotkeys.css';
import { StaleNote, loadError } from './PanelState';
import { asArray, unreadable } from '../lib/payload';

interface Unknown { client_order_id: string; symbol: string; side: string; type: string; volume: number; price: number | null; message: string | null; created_ms: number }

export function UnknownOrders() {
  const acc = useApp((s) => s.activeAccount);
  const [list, setList] = useState<Unknown[]>([]);
  const [ask, setAsk] = useState<{ id: string; status: 'executed' | 'not_executed' } | null>(null);
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  useEffect(() => {
    if (!acc) return;
    let dead = false;
    const load = () => api<{ orders: Unknown[] }>(`/orders/unknown?account_id=${encodeURIComponent(acc)}`)
      .then((r) => { if (dead) return; const orders = asArray<Unknown>(r?.orders);
        if (orders) { setList(orders); setLoadErr(''); }
        else setLoadErr(unreadable('Unknown-outcome orders')); })
      .catch((e) => { if (!dead) setLoadErr(loadError('Unknown-outcome orders', e)); });
    load();
    const off = onEvent((e) => { if (e.type === 'order' && e.account_id === acc) load(); });
    const t = setInterval(load, 15_000);
    return () => { dead = true; off(); clearInterval(t); };
  }, [acc]);
  if (!list.length) {
    // A failed check must not read as "none": one quiet line, not a banner.
    return loadErr ? <StaleNote message={`${loadErr} Until this loads, whether any order outcome is unknown cannot be shown here.`} /> : null;
  }
  const resolve = async () => {
    if (!ask || busy) return;
    setBusy(true);
    try {
      const t = Number(ticket);
      const r = await api(`/orders/${encodeURIComponent(acc)}/${encodeURIComponent(ask.id)}/resolve`, { json: { status: ask.status, ...(ask.status === 'executed' && t > 0 ? { ticket: Math.floor(t) } : {}) } });
      toast(r.by === 'engine' ? 'The engine found this order at the broker and resolved it' : `Marked ${ask.status === 'executed' ? 'executed' : 'not executed'}${r.unknown_left ? `; ${r.unknown_left} still unknown` : '; new orders are allowed again'}`, 'good');
      setList(list.filter((o) => o.client_order_id !== ask.id)); setAsk(null); setTicket('');
    } catch (e: any) { toast(`Not resolved: ${e.message}`, 'bad'); } finally { setBusy(false); }
  };
  return (
    <div className="unknown-orders" role="alert">
      <b className="bad">{list.length} order{list.length === 1 ? '' : 's'} with an unknown outcome: new orders on this account are blocked</b>
      <span className="muted">Check the broker terminal (MT5 Trade and History tabs) for each one, then say what happened.</span>
      {list.map((o) => (
        <div key={o.client_order_id} className="uo-row">
          <span><b>{o.side.toUpperCase()} {o.type} {o.volume} {o.symbol}</b>{o.price ? ` @ ${o.price}` : ''} · {new Date(o.created_ms).toLocaleTimeString()} · <span className="muted">{o.client_order_id}</span>{o.message ? <span className="muted"> · {o.message.slice(0, 80)}</span> : null}</span>
          {ask?.id === o.client_order_id ? (
            <>
              {ask.status === 'executed'
                ? <><span>It was executed.</span><input aria-label="Broker ticket (optional)" placeholder="ticket (optional)" inputMode="numeric" value={ticket} onChange={(e) => setTicket(e.target.value.replace(/\D/g, ''))} /></>
                : <span className="bad">Only if the broker shows no position, pending order or deal for it: the same trade can then be sent again.</span>}
              <button className="danger" disabled={busy} onClick={resolve}>{busy ? 'Saving…' : 'Confirm'}</button>
              <button onClick={() => { setAsk(null); setTicket(''); }}>Cancel</button>
            </>
          ) : (
            <>
              <button onClick={() => setAsk({ id: o.client_order_id, status: 'executed' })}>It was executed</button>
              <button onClick={() => setAsk({ id: o.client_order_id, status: 'not_executed' })}>It was not executed</button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
