// The confirm that opens when a pending order's entry line is dropped at a new price on the chart. Nothing is
// sent before Confirm: the engine's preview of the move (POST /orders/{acc}/{ticket}/move/preview) shows the new
// risk and every reason it would refuse; LIVE and PROP accounts also need the real-money box ticked. Escape or
// Cancel puts the line back. The engine re-runs the whole check when it is sent (tt_engine/pending_move.py).
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../lib/api';
import { endPendingMove, getPendingMoveAsk, onPendingMoveAsk } from '../lib/chartBridge';
import { notify, toast, useApp } from '../lib/store';
import { moveConfirmDisabled, moveNeedsRealTick } from './bracketRules';
import './hotkeys.css';

interface Check { allowed: boolean; reasons: string[]; warnings: string[]; kind?: string; price?: number; sl?: number | null; tp?: number | null; old_price?: number;
  old_sl?: number | null; old_tp?: number | null; risk_money?: number; risk_pct?: number; old_risk_money?: number | null; volume?: number; symbol?: string; type?: string; side?: string }

export function PendingMove() {
  const ask = useSyncExternalStore(onPendingMoveAsk, getPendingMoveAsk);
  if (!ask) return null;
  return <MovePopover key={`${ask.account}|${ask.ticket}|${ask.to}`} />;
}

function MovePopover() {
  const ask = getPendingMoveAsk()!;
  const account = useApp((s) => s.accounts[ask.account]);
  const [keep, setKeep] = useState<'distance' | 'prices'>('distance');
  const [chk, setChk] = useState<Check | null>(null);
  const [realOk, setRealOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const o = ask.order;
  // the engine's own word on the account kind first (its preview says it), then the app's account list
  const kind = chk?.kind || account?.kind;
  const real = moveNeedsRealTick(kind);
  const quote = useApp((s) => s.quotes[`${ask.account}|${o.symbol}`]);
  const digits = Math.max(2, (String(quote?.bid ?? o.price).split('.')[1] || '').length);

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); endPendingMove(true); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);
  useEffect(() => {
    let dead = false;
    setChk(null); setRealOk(false);
    api<Check>(`/orders/${encodeURIComponent(ask.account)}/${ask.ticket}/move/preview`, { json: { price: ask.to, keep } })
      .then((c) => { if (!dead) setChk(c); })
      .catch((e) => { if (!dead) setChk({ allowed: false, reasons: [e.message], warnings: [] }); });
    return () => { dead = true; };
  }, [ask.account, ask.ticket, ask.to, keep]);

  const confirmMove = async () => {
    if (moveConfirmDisabled(chk?.allowed, kind, realOk, busy)) return;
    setBusy(true);
    try {
      const r = await api(`/orders/${encodeURIComponent(ask.account)}/${ask.ticket}/move`, { json: { price: ask.to, keep, confirm: true } });
      if (r.ok) {
        const m = `Order #${ask.ticket} moved to ${r.check?.price ?? ask.to}`;
        toast(m, 'good'); notify('fill', m, 'good');
        endPendingMove(false);
      } else {
        toast(`Not moved: ${r.message || 'refused'}`, 'bad');
        endPendingMove(true);
      }
    } catch (e: any) { toast(`Not moved: ${e.message}`, 'bad'); endPendingMove(true); } finally { setBusy(false); }
  };
  const f = (v: number | null | undefined) => (v == null ? 'none' : v.toFixed(digits));
  const K = (kind || '').toUpperCase();
  const what = `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.type.replace('_', ' ')} ${o.volume} ${o.symbol}`;
  return (
    <div ref={ref} className={`click-place-pop move-pop ${account?.kind || ''}`} role="dialog" aria-label="Move pending order" style={{ right: 12, top: 48 }}>
      <div className="cp-head"><b className={o.side}>Move {what}</b></div>
      <div className="muted">Entry {f(ask.from)} → <b>{f(chk?.price ?? ask.to)}</b></div>
      <div className="seg small" role="group" aria-label="Stop loss and take profit">
        <button className={keep === 'distance' ? 'on' : ''} onClick={() => setKeep('distance')}>SL / TP move with it</button>
        <button className={keep === 'prices' ? 'on' : ''} onClick={() => setKeep('prices')}>SL / TP stay</button>
      </div>
      <div className="preview cp-preview">
        {!chk && <div className="muted">Checking risk…</div>}
        {chk && chk.price != null && <div className="muted">SL {f(chk.old_sl)} → {f(chk.sl)} · TP {f(chk.old_tp)} → {f(chk.tp)}</div>}
        {chk?.risk_money != null && <div>Risk <b>{chk.risk_money}</b> ({chk.risk_pct}%){chk.old_risk_money != null && <> · was {chk.old_risk_money}</>}</div>}
        {chk?.reasons.map((r) => <div key={r} className="bad">✕ {r}</div>)}
        {chk?.warnings.map((w) => <div key={w} className="warn">! {w}</div>)}
      </div>
      {real && chk?.allowed && <label className="inline bad cp-real"><input type="checkbox" checked={realOk} onChange={(e) => setRealOk(e.target.checked)} /> {kind === 'live' || kind === 'prop' ? `Real-money ${K} account ${account?.name ?? ask.account}` : `Account ${account?.name ?? ask.account} (kind not known yet)`}: I checked this move</label>}
      <div className="cp-actions">
        <button autoFocus onClick={() => endPendingMove(true)}>Cancel</button>
        <button className={`send ${o.side}`} disabled={moveConfirmDisabled(chk?.allowed, kind, realOk, busy)} onClick={confirmMove}>{busy ? 'Moving…' : 'Confirm move'}</button>
      </div>
    </div>
  );
}
