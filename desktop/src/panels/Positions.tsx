import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, contract, onEvent, type OrderResult } from '../lib/api';
import { setChartSymbol } from '../lib/chartBridge';
import { EMPTY, toast, useApp, type Position } from '../lib/store';
import { bulkSummary, bulkTargets, guessPipSize, parsePartialVolume, pipsMoved, type CloseWhich } from './tradeRules';
// Code-split (2026-12-24 perf): the Manage modal (~13.7 KB source) only
// opens on a Manage click, so it must not parse on the first-paint path —
// the entry chunk was at 389.3/400 KiB budget. Positions itself stays eager.
const loadManagePosition = () => import('./ManagePosition').then((m) => ({ default: m.ManagePosition }));
import { managedIndex, ocoIndex, ocoProblem, ruleSummary } from './manageRules';
import { slTpPatch } from './slTpEdit.ts';
import { UnknownOrders } from './UnknownOrders';
import { digitsFor, formatPrice } from './watchlistRules';
import { StaleNote, loadError } from './PanelState';
import { PairIcon } from './PairIcon';
import { useDialogFocus } from './dialogFocus';
import { chunkLoadRetry, initialChunkLoad, type ChunkLoadState } from './chunkBoundaryModel';

/** Loading / load-failed card for the lazy Manage modal: same dialog contract
 * as the real modal (focus trap, Escape closes, card click does not dismiss).
 * With onRetry it is the chunk-load failure card: Retry + Close, never a blank
 * or a crashed Positions panel. */
function ManageFallback({ onClose, onRetry }: { onClose: () => void; onRetry?: () => void }) {
  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, onClose);
  return (
    <div className="modal" onClick={onClose}>
      <div ref={cardRef} className="modal-card wide manage" role="dialog" aria-modal="true" aria-busy={!onRetry}
        aria-label="Manage position" onClick={(e) => e.stopPropagation()}>
        {onRetry ? (
          <div style={{ padding: 12 }}>
            <div className="muted">Manage panel could not be loaded or stopped. Check the position and its stop in the list before acting.</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button type="button" data-dialog-autofocus onClick={onRetry}>Retry loading manage panel</button>
              <button type="button" onClick={onClose}>Close</button>
            </div>
          </div>
        ) : (
          <div className="muted" style={{ padding: 12 }}>Loading manage panel…</div>
        )}
      </div>
    </div>
  );
}

/** Own error boundary for the lazy Manage chunk: a chunk-load failure stops
 * only this modal (Retry/Close card above), never the Positions panel behind
 * it. Retry goes through ManageModal, which builds a FRESH lazy component —
 * React caches a rejected lazy import, so remounting the same one would throw
 * again without ever re-fetching the chunk. */
class ManageChunkBoundary extends Component<
  { onClose: () => void; onRetry: (attempt: number) => void; children: ReactNode },
  ChunkLoadState
> {
  state = initialChunkLoad();
  static getDerivedStateFromError() { return { failed: true }; } // partial merge keeps attempt
  componentDidCatch(error: unknown) {
    console.error('[manage] manage panel failed to load:', error);
  }
  private retry = () => {
    const next = chunkLoadRetry(this.state);
    if (next === this.state) return; // not failed: never remount a healthy chunk
    this.setState(next);
    this.props.onRetry(next.attempt);
  };
  render() {
    if (this.state.failed) return <ManageFallback onClose={this.props.onClose} onRetry={this.retry} />;
    return this.props.children;
  }
}

/** Lazy Manage modal with its own boundary + retry (see above). Order logic
 * lives in ManagePosition and is untouched; this only owns chunk loading. */
function ManageModal(props: { accountId: string; ticket: number; symbol: string; onClose: () => void; onChanged?: () => void }) {
  const [attempt, setAttempt] = useState(0);
  // Fresh lazy per attempt so Retry really re-imports after a chunk failure.
  const ManagePosition = useMemo(() => lazy(loadManagePosition), [attempt]);
  return (
    <ManageChunkBoundary onClose={props.onClose} onRetry={setAttempt}>
      <Suspense fallback={<ManageFallback onClose={props.onClose} />}>
        <ManagePosition accountId={props.accountId} ticket={props.ticket} symbol={props.symbol} onClose={props.onClose} onChanged={props.onChanged} />
      </Suspense>
    </ManageChunkBoundary>
  );
}

type Tab = 'open' | 'pending' | 'closed';
type Which = CloseWhich;

// matches the engine: only "all" and "pendings" touch pending orders; the rest close positions only
const CLOSE_MENU: [Which, string][] = [
  ['all', 'Close all positions and cancel pending orders'], ['profitable', 'Close profitable positions'], ['losing', 'Close losing positions'],
  ['buys', 'Close buy positions'], ['sells', 'Close sell positions'], ['symbol', 'Close positions on this symbol'], ['pendings', 'Cancel pending orders'],
];

// the instrument's own pip size, fetched once per account + symbol; the price-text guess is used
// only while it loads — and if the fetch fails the guess is labelled, never passed off as exact
const pipCache = new Map<string, number>();
const pipLoading = new Set<string>();
const pipFailed = new Set<string>();
function usePipSizes(acc: string, symbols: string[]): (symbol: string) => number | undefined {
  const [, bump] = useState(0);
  const want = [...new Set(symbols)].sort().join('\n');
  useEffect(() => {
    if (!acc) return;
    let live = true;
    for (const sym of want ? want.split('\n') : []) {
      const k = `${acc}|${sym}`;
      if (pipCache.has(k) || pipLoading.has(k)) continue;
      pipLoading.add(k);
      api<{ pip_size: number }>(`/instrument/${encodeURIComponent(acc)}/${encodeURIComponent(sym)}`)
        .then((i) => { if (i?.pip_size > 0) { pipCache.set(k, i.pip_size); pipFailed.delete(k); }
          else pipFailed.add(k);
          if (live) bump((x) => x + 1); })
        .catch(() => { pipFailed.add(k); if (live) bump((x) => x + 1); })
        .finally(() => pipLoading.delete(k));
    }
    return () => { live = false; };
  }, [acc, want]);
  return (symbol) => pipCache.get(`${acc}|${symbol}`);
}
/** Symbols whose pip size is a labelled guess because the instrument fetch failed. */
export function pipGuessSymbols(acc: string, symbols: string[]): string[] {
  return [...new Set(symbols)].filter((s) => pipFailed.has(`${acc}|${s}`) && !pipCache.has(`${acc}|${s}`));
}
/** Active trade-management rules and OCO pairs, reloaded when the engine reports a change. */
function useManaged(acc: string, tickets: string, managedCount: number | undefined) {
  const [data, setData] = useState<{ positions: any[]; oco: any[] }>({ positions: [], oco: [] });
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!acc) return;
    let live = true;
    api<{ positions: any[]; oco: any[] }>('/manage')
      .then((d) => { if (live && d) { setData(d); setError(''); } })
      .catch((e) => { if (live) setError(loadError('Managed-rule and OCO badges', e)); });
    return () => { live = false; };
  }, [acc, tickets, managedCount, tick]);
  useEffect(() => onEvent((e) => {
    if (e.type === 'manage' || e.type === 'trade_closed' || e.type === 'order' || (e.type === 'notify' && e.kind === 'manage')) setTick((x) => x + 1);
  }), []);
  return { ...data, error, reload: () => setTick((x) => x + 1) };
}
const fmtTime = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');

/** Open / Pending / Closed tabs with bulk close (Exness-style) and in-row SL/TP editing. */
export function Positions() {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const positions = useApp((s) => s.positions[s.activeAccount] || EMPTY);
  const pendings = useApp((s) => s.pendings[s.activeAccount] || EMPTY);
  const quotes = useApp((s) => s.quotes);
  const [tab, setTab] = useState<Tab>('open');
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [parting, setParting] = useState<{ ticket: number; text: string } | null>(null);
  const [closed, setClosed] = useState<any[]>([]);
  const [closedErr, setClosedErr] = useState('');
  const [managing, setManaging] = useState<{ ticket: number; symbol: string } | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const managedCount = useApp((s) => (s.accounts[s.activeAccount] as any)?.managed as number | undefined);
  const mg = useManaged(acc, [...positions.map((p) => p.ticket), 0, ...pendings.map((o) => o.ticket)].join(','), managedCount);
  const managed = managedIndex(mg.positions);
  const oco = ocoIndex(mg.oco, acc);
  const ocoWhy = ocoProblem(picked, oco);
  const a = encodeURIComponent(acc);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (tab !== 'closed' || !acc) return;
    const load = () => api(`/journal/trades?account_id=${a}&limit=200`)
      .then((d) => { setClosed(d.trades.filter((t: any) => t.status !== 'open')); setClosedErr(''); })
      .catch((e) => setClosedErr(loadError('Closed trades', e)));
    load();
    return onEvent((e) => { if (e.type === 'trade_closed') load(); });
  }, [tab, acc]);
  useEffect(() => {
    if (!menu) return;
    const off = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    window.addEventListener('mousedown', off); window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('mousedown', off); window.removeEventListener('keydown', esc); };
  }, [menu]);

  async function call(run: Promise<OrderResult | OrderResult[]>, label: string) {
    try {
      const r = await run;
      const bad = Array.isArray(r) ? r.find((x) => x.ok === false) : r.ok === false ? r : null;
      if (bad) toast(`${label}: ${bad.message}`, 'bad'); else toast(label, 'good');
    } catch (e: any) { toast(`${label}: ${e.message}`, 'bad'); }
  }

  function bulk(which: Which, label: string) {
    setMenu(false);
    const t = bulkTargets(which, positions, pendings.length, symbol);
    if (!t.positions && !t.pendings) { toast('Nothing to close', 'info'); return; }
    const what = [t.positions ? `close ${t.positions} position${t.positions === 1 ? '' : 's'}` : '', t.pendings ? `cancel ${t.pendings} pending order${t.pendings === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
    if (!confirm(`${label}${which === 'symbol' ? ` (${symbol})` : ''}: this will ${what}. Continue?`)) return;
    label = `${label}: ${bulkSummary(t)}`;
    call(contract.closeAll(acc, { which, symbol: which === 'symbol' ? symbol : undefined }), label);
  }

  // keep the OCO picks to orders that are still pending
  useEffect(() => { setPicked((p) => p.filter((t) => pendings.some((o) => o.ticket === t))); }, [pendings]);
  useEffect(() => { setPicked([]); }, [acc]);
  const togglePick = (t: number) => setPicked((p) => (p.includes(t) ? p.filter((x) => x !== t) : [...p, t].slice(-2)));
  async function linkOco() {
    if (ocoWhy) { toast(ocoWhy, 'bad'); return; }
    const [x, y] = picked;
    try {
      await api('/orders/oco', { json: { account: acc, ticket_a: x, ticket_b: y } });
      toast(`OCO: when #${x} or #${y} fills, the other is cancelled`, 'good');
      setPicked([]); mg.reload();
    } catch (e: any) { toast(`OCO: ${e.message}`, 'bad'); }
  }
  async function unlinkOco(id: string) {
    try { await api(`/orders/oco/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast('OCO link removed; both orders stay', 'info'); mg.reload(); }
    catch (e: any) { toast(`OCO: ${e.message}`, 'bad'); }
  }

  const total = positions.reduce((s, p) => s + p.profit, 0);
  const pipOf = usePipSizes(acc, positions.map((p) => p.symbol));
  const pipsOf = (p: Position) => {
    const q = quotes[`${acc}|${p.symbol}`];
    if (!q) return null;
    const now = p.side === 'buy' ? q.bid : q.ask;
    return { now, pips: pipsMoved(p.side, p.open_price, now, pipOf(p.symbol) ?? guessPipSize(p.symbol, p.open_price)) };
  };
  function partClose(p: Position, text: string) {
    const r = parsePartialVolume(text, p.volume);
    if (!r.ok) { toast(r.error, 'bad'); return; } // nothing is sent
    setParting(null);
    call(contract.closePosition(acc, p.ticket, { volume: r.volume }), `Closed ${r.volume} of ${p.volume} lots ${p.symbol}`);
  }

  return (
    <div className="table-panel">
      <UnknownOrders />
      <div className="panel-bar">
        <nav className="tabs">
          <button className={tab === 'open' ? 'on' : ''} onClick={() => setTab('open')}>Open {positions.length ? <span className="badge">{positions.length}</span> : null}</button>
          <button className={tab === 'pending' ? 'on' : ''} onClick={() => setTab('pending')}>Pending {pendings.length ? <span className="badge">{pendings.length}</span> : null}</button>
          <button className={tab === 'closed' ? 'on' : ''} onClick={() => setTab('closed')}>Closed</button>
        </nav>
        {tab === 'pending' && pendings.length > 1 && (
          <span className="oco-bar">
            <span className="muted">{picked.length ? `${picked.length} of 2 selected` : 'Select two orders to link'}</span>
            <button disabled={!!ocoWhy} title={ocoWhy ?? 'When one of the two orders fills, the engine cancels the other'} onClick={linkOco}>Link as OCO</button>
          </span>
        )}
        <span>P/L <b className={total >= 0 ? 'good' : 'bad'}>{total >= 0 ? '+' : ''}{total.toFixed(2)}</b></span>
        <div className="split" ref={menuRef}>
          <button className="danger" disabled={!positions.length && !pendings.length} onClick={() => bulk('all', 'Closed all')}>Close all</button>
          <button className="danger caret" aria-label="More close options" aria-haspopup="menu" aria-expanded={menu} disabled={!positions.length && !pendings.length} onClick={() => setMenu((m) => !m)}>▾</button>
          {menu && (
            <div className="menu" role="menu">
              {CLOSE_MENU.map(([w, label]) => <button type="button" role="menuitem" key={w} className="menu-item" onClick={() => bulk(w, label)}>{label}{w === 'symbol' ? ` (${symbol})` : ''}</button>)}
            </div>
          )}
        </div>
      </div>
      {mg.error && (tab === 'open' || tab === 'pending') && (
        <StaleNote message={`${mg.error} Positions themselves are live; only the Managed/OCO badges may be missing.`} onRetry={mg.reload} />
      )}
      {tab === 'open' && pipGuessSymbols(acc, positions.map((p) => p.symbol)).length > 0 && (
        <StaleNote message={`Pip size for ${pipGuessSymbols(acc, positions.map((p) => p.symbol)).join(', ')} could not be loaded, so its Pips figure uses a price-text guess. Profit figures are unaffected.`} />
      )}
      {tab === 'open' && (
        <table>
          <thead><tr><th>Symbol</th><th>Type</th><th>Lot</th><th>Open</th><th>Now</th><th>Pips</th><th>SL</th><th>TP</th><th>Opened</th><th>P/L</th><th /></tr></thead>
          <tbody>
            {positions.map((p) => {
              const live = pipsOf(p);
              return editing === p.ticket
                ? <EditRow key={p.ticket} p={p} acc={acc} onDone={() => setEditing(null)} />
                : (
                  <tr key={p.ticket}>
                    <td><span className="sym-cell"><PairIcon symbol={p.symbol} size="sm" /><button type="button" className="link" title={`Open ${p.symbol} on the chart`} onClick={() => setChartSymbol(p.symbol)}>{p.symbol}</button></span>
                      {managed.has(`${acc}|${p.ticket}`) && <span className="chip accent mng-badge" title={`Managed: ${ruleSummary(managed.get(`${acc}|${p.ticket}`)?.rules)}`}>Managed</span>}</td>
                    <td className={p.side}>{p.side}</td><td>{p.volume}</td><td>{formatPrice(p.open_price, digitsFor(p.symbol))}</td>
                    <td>{formatPrice(live?.now, digitsFor(p.symbol))}</td><td className={live && live.pips >= 0 ? 'good' : 'bad'}>{live ? live.pips.toFixed(1) : '—'}</td>
                    <td>{formatPrice(p.sl, digitsFor(p.symbol))}</td><td>{formatPrice(p.tp, digitsFor(p.symbol))}</td><td>{fmtTime(p.open_time_ms)}</td>
                    <td className={p.profit >= 0 ? 'good' : 'bad'}>{p.profit.toFixed(2)}</td>
                    <td className="row-actions">
                      <button title="Edit SL / TP" aria-label={`Edit SL and TP of ${p.symbol} #${p.ticket}`} onClick={() => setEditing(p.ticket)}>✎</button>
                      <button className={managed.has(`${acc}|${p.ticket}`) ? 'on' : ''} title="Break-even, trailing stop and take-profit ladder" onClick={() => setManaging({ ticket: p.ticket, symbol: p.symbol })}>Manage</button>
                      <button title="Move SL to entry" disabled={p.sl != null && (p.side === 'buy' ? p.sl >= p.open_price : p.sl <= p.open_price)}
                        onClick={() => contract.modifyPosition(acc, p.ticket, { sl: p.open_price })
                          .then((r) => toast(r.ok === false ? `Break-even refused: ${r.message}` : 'SL at break-even', r.ok === false ? 'bad' : 'good'))
                          .catch((e: any) => toast(`Break-even failed: ${e.message}`, 'bad'))}>BE</button>
                      {parting?.ticket === p.ticket ? (
                        <span className="part-close">
                          <input aria-label={`Lots to close of ${p.volume}`} autoFocus inputMode="decimal" value={parting.text}
                            onChange={(e) => setParting({ ticket: p.ticket, text: e.target.value })}
                            onKeyDown={(e) => { if (e.key === 'Enter') partClose(p, parting.text); else if (e.key === 'Escape') setParting(null); }} />
                          <button className="danger" title={`Close part of ${p.volume} lots`} onClick={() => partClose(p, parting.text)}>Close part</button>
                          <button title="Cancel" onClick={() => setParting(null)}>Cancel</button>
                        </span>
                      ) : <button title="Close part of the position" onClick={() => setParting({ ticket: p.ticket, text: String(Math.round(p.volume * 50) / 100) })}>Part</button>}
                      <button title="Close" aria-label={`Close ${p.symbol} #${p.ticket}`} onClick={() => call(contract.closePosition(acc, p.ticket), `Closed ${p.symbol}`)}>✕</button>
                    </td>
                  </tr>
                );
            })}
            {!positions.length && <tr><td colSpan={11} className="placeholder">No open positions. Positions you open appear here with their live P/L.</td></tr>}
          </tbody>
        </table>
      )}
      {tab === 'pending' && (
        <table>
          <thead><tr><th className="pick-col"><span className="sr-only">Select for OCO</span></th><th>Symbol</th><th>Type</th><th>Lot</th><th>Price</th><th>SL</th><th>TP</th><th /></tr></thead>
          <tbody>
            {pendings.map((o) => {
              const pair = oco.get(o.ticket);
              return (
                <tr key={o.ticket} className={picked.includes(o.ticket) ? 'active' : ''}>
                  <td className="pick-col"><input type="checkbox" aria-label={`Select ${o.symbol} #${o.ticket} for OCO`} disabled={!!pair} checked={picked.includes(o.ticket)} onChange={() => togglePick(o.ticket)} /></td>
                  <td><span className="sym-cell"><PairIcon symbol={o.symbol} size="sm" /><button type="button" className="link" title={`Open ${o.symbol} on the chart`} onClick={() => setChartSymbol(o.symbol)}>{o.symbol}</button></span>
                    {pair && <span className="chip accent" title={`One cancels the other: if this fills, #${pair.other} is cancelled (and the other way round)`}>OCO #{pair.other}</span>}</td>
                  <td className={o.side}>{o.side} {o.type}</td><td>{o.volume}</td><td>{formatPrice(o.price, digitsFor(o.symbol))}</td>
                  <td>{formatPrice(o.sl, digitsFor(o.symbol))}</td><td>{formatPrice(o.tp, digitsFor(o.symbol))}</td>
                  <td className="row-actions">
                    {pair && <button title="Remove the OCO link; both orders stay" onClick={() => unlinkOco(pair.id)}>Unlink</button>}
                    <button onClick={() => call(contract.cancelOrder(acc, o.ticket), 'Order cancelled')}>Cancel</button>
                  </td>
                </tr>
              );
            })}
            {!pendings.length && <tr><td colSpan={8} className="placeholder">No pending orders. Limit and stop orders waiting to fill appear here.</td></tr>}
          </tbody>
        </table>
      )}
      {tab === 'closed' && (
        <table>
          <thead><tr><th>Symbol</th><th>Type</th><th>Lot</th><th>Entry</th><th>Exit</th><th>Opened</th><th>Closed</th><th>R</th><th>Net</th></tr></thead>
          <tbody>
            {closed.map((t) => (
              <tr key={t.position_id}>
                <td><span className="sym-cell"><PairIcon symbol={t.symbol} size="sm" />{t.symbol}</span></td><td className={t.side}>{t.side}</td><td>{t.volume}</td>
                <td>{formatPrice(t.avg_entry, digitsFor(t.symbol))}</td><td>{formatPrice(t.avg_exit, digitsFor(t.symbol))}</td>
                <td>{fmtTime(t.open_ms)}</td><td>{fmtTime(t.close_ms)}</td>
                <td>{t.r_multiple != null ? Number(t.r_multiple).toFixed(2) : '—'}</td>
                <td className={t.net >= 0 ? 'good' : 'bad'}>{Number(t.net).toFixed(2)}</td>
              </tr>
            ))}
            {!closed.length && <tr><td colSpan={9} className="placeholder">{closedErr
              ? `${closedErr} An empty list here does not mean nothing has closed.`
              : 'No closed trades yet. Closed trades appear here from the broker history.'}</td></tr>}
          </tbody>
        </table>
      )}
      {managing && (
        <ManageModal accountId={acc} ticket={managing.ticket} symbol={managing.symbol} onClose={() => setManaging(null)} onChanged={mg.reload} />
      )}
    </div>
  );
}

function EditRow({ p, acc, onDone }: { p: Position; acc: string; onDone: () => void }) {
  const [sl, setSl] = useState(p.sl != null ? String(p.sl) : '');
  const [tp, setTp] = useState(p.tp != null ? String(p.tp) : '');
  const [busy, setBusy] = useState(false);
  async function save() {
    // a typed level is parsed (comma or dot decimals) and refused when it isn't a usable price; it never becomes a
    // null that would remove the stop or target. Unchanged fields are left out, so the engine keeps them.
    const patch = slTpPatch(sl, tp, p);
    if (!patch.ok) { toast(`${p.symbol}: ${patch.error}`, 'bad'); return; }
    if (!Object.keys(patch.body).length) { onDone(); return; }
    if ((patch.body.sl === null || patch.body.tp === null)
      && !confirm(`${p.symbol}: remove the ${[patch.body.sl === null && 'stop loss', patch.body.tp === null && 'take profit'].filter(Boolean).join(' and ')}?`)) return;
    setBusy(true);
    try {
      const r = await contract.modifyPosition(acc, p.ticket, patch.body);
      if (r.ok === false) toast(`Not changed: ${r.message}`, 'bad'); else { toast(`${p.symbol} SL/TP updated`, 'good'); onDone(); }
    } catch (e: any) { toast(e.message, 'bad'); } finally { setBusy(false); }
  }
  return (
    <tr className="editing">
      <td><span className="sym-cell"><PairIcon symbol={p.symbol} size="sm" />{p.symbol}</span></td><td className={p.side}>{p.side}</td><td>{p.volume}</td><td>{formatPrice(p.open_price, digitsFor(p.symbol))}</td>
      <td colSpan={2} className="muted">risk is re-checked</td>
      <td><input aria-label="Stop loss" inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} /></td>
      <td><input aria-label="Take profit" inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} /></td>
      <td colSpan={2} />
      <td className="row-actions"><button className="primary" disabled={busy} onClick={save}>Save</button><button onClick={onDone}>Cancel</button></td>
    </tr>
  );
}
