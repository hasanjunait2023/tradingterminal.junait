// The confirm that opens from "Place order from this plan" on a Long/Short Position drawing: side, entry, SL and TP
// come from the drawing; the order is a limit or a stop from where the entry sits against the market (or a market
// order now, if he picks Market); size by the order ticket's risk % (else the account's own risk per trade). The
// engine's risk preview (POST /orders/preview) is always shown and nothing is sent before the Place button; LIVE and
// PROP accounts also need the real-money box ticked. Escape or Cancel closes it. The engine re-checks the whole order
// when it is sent (risk.check_order), and the size is capped at the lot shown here (max_volume).
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, newOrderId } from '../lib/api';
import { endPositionOrder, getPositionOrderAsk, instrumentDigits, onPositionOrderAsk } from '../lib/chartTools';
import { notify, toast, useApp } from '../lib/store';
import { defaultPlanMode, planOrder, planRiskPct, type PlanMode } from './chartToolRules';
import { ticketLevelsFor } from './ticketShare';
import { moveNeedsRealTick } from './bracketRules';
import { isRealMoney } from './tradeRules';
import './hotkeys.css';

interface Decision { allowed: boolean; volume: number; entry_price: number | null; risk_money: number; risk_pct: number; reward_risk: number | null; reasons: string[]; warnings: string[] }

export function PositionOrder() {
  const ask = useSyncExternalStore(onPositionOrderAsk, getPositionOrderAsk);
  if (!ask) return null;
  return <PlanPopover key={`${ask.drawingId}|${ask.at}`} />;
}

function PlanPopover() {
  const [ask] = useState(() => getPositionOrderAsk()!); // this confirm's own ask, pinned
  const acc = ask.account;
  const symbol = ask.symbol;
  const account = useApp((s) => s.accounts[acc]);
  const quote = useApp((s) => s.quotes[`${acc}|${symbol}`]);
  const [quoteAtOpen] = useState(quote);
  const [mode, setMode] = useState<PlanMode>(() => defaultPlanMode(ask.plan, quote));
  const [calc, setCalc] = useState<{ req: any; decision: Decision | null; err?: string } | null>(null);
  const [realOk, setRealOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const real = moveNeedsRealTick(account?.kind); // only a known DEMO account skips the real-money tick
  const digits = instrumentDigits(acc, symbol);
  const riskPct = planRiskPct(ticketLevelsFor(acc, symbol));
  // the pending type is fixed from the quote when the confirm opened (a walking price must not flip limit/stop under him)
  const order = planOrder(ask.plan, mode === 'market' ? quote : quoteAtOpen, digits, mode);

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); endPositionOrder(ask); } };
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) endPositionOrder(ask); };
    window.addEventListener('keydown', k, true);
    const t = setTimeout(() => window.addEventListener('mousedown', off), 0);
    return () => { window.removeEventListener('keydown', k, true); window.removeEventListener('mousedown', off); clearTimeout(t); };
  }, []);

  const orderKey = 'error' in order ? order.error : `${order.side}|${order.type}|${order.price}|${order.sl}|${order.tp}`;
  useEffect(() => {
    let dead = false;
    setCalc(null); setRealOk(false);
    if ('error' in order) { setCalc({ req: null, decision: null, err: order.error }); return; }
    const req: any = { account_id: acc, symbol, side: order.side, type: order.type, sl: order.sl, tp: order.tp,
      ...(order.price != null ? { price: order.price } : {}), ...(riskPct != null ? { risk_pct: riskPct } : {}) };
    api<Decision>('/orders/preview', { json: { ...req, client_order_id: 'preview-00000000' } })
      .then((d) => { if (!dead) setCalc({ req, decision: d }); })
      .catch((e) => { if (!dead) setCalc({ req, decision: null, err: e.message }); });
    return () => { dead = true; };
    // the market order is re-previewed only when the levels change, not on every tick
  }, [acc, symbol, orderKey, riskPct]); // eslint-disable-line react-hooks/exhaustive-deps

  const d = calc?.decision;
  const canSend = !!(d?.allowed && d.volume > 0 && calc?.req && !busy && (!real || realOk));
  const place = async () => {
    if (!canSend || !calc?.req || !d) return;
    setBusy(true);
    try {
      const r = await api('/orders', { json: { ...calc.req, max_volume: d.volume, client_order_id: newOrderId('pt'), t_ui_ms: Date.now(), comment: 'chart position tool' } });
      if (r.ok) {
        const m = `${calc.req.side.toUpperCase()} ${calc.req.type.toUpperCase()} ${r.decision.volume} ${symbol}${calc.req.price != null ? ` at ${calc.req.price}` : ''} ${r.status}`;
        toast(m, 'good'); notify('fill', m, 'good'); endPositionOrder(ask);
      } else if (r.status === 'unknown') { toast(`Outcome unknown (${r.message}). Check Positions; new orders stay blocked until it is resolved.`, 'bad'); endPositionOrder(ask); }
      else toast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad');
    } catch (e: any) { toast(`Order error: ${e.message}`, 'bad'); } finally { setBusy(false); }
  };

  const p = ask.plan;
  const f = (v: number) => v.toFixed(digits);
  const side = p.side === 'buy' ? 'Buy' : 'Sell';
  const typeWord = 'error' in order ? '' : order.type;
  const K = (account?.kind || '').toUpperCase();
  return (
    <div ref={ref} className={`click-place-pop pos-order-pop ${account?.kind || ''}`} role="dialog" aria-label="Place order from the position drawing" style={{ right: 12, top: 48 }}>
      <div className="cp-head">
        <div className="seg small" role="group" aria-label="Order type">
          <button className={mode === 'pending' ? 'on' : ''} onClick={() => setMode('pending')}>At the entry</button>
          <button className={mode === 'market' ? 'on' : ''} onClick={() => setMode('market')}>Market now</button>
        </div>
        <b className={p.side}>{side} {typeWord} {symbol}{mode === 'pending' && !('error' in order) && order.price != null ? ` @ ${f(order.price)}` : ''}</b>
      </div>
      <div className="muted">From the plan: entry {f(p.entry)} · SL {f(p.sl)} · TP {f(p.tp)} · R:R {(Math.abs(p.tp - p.entry) / Math.abs(p.entry - p.sl)).toFixed(2)}</div>
      <div className="muted">Size by {riskPct != null ? `${riskPct}% risk (order ticket)` : "the account's risk per trade"}</div>
      <div className="preview cp-preview">
        {!calc && <div className="muted">Checking risk…</div>}
        {calc?.err && <div className="bad">✕ {calc.err}</div>}
        {d && (<>
          <div>Lot <b>{d.volume || '—'}</b> · Risk <b>{d.risk_money}</b> ({d.risk_pct}%){d.reward_risk != null && <> · R:R <b>{d.reward_risk}</b></>}</div>
          {d.reasons.map((r) => <div key={r} className="bad">✕ {r}</div>)}
          {d.warnings.map((x) => <div key={x} className="warn">! {x}</div>)}
        </>)}
      </div>
      {real && d?.allowed && <label className="inline bad cp-real"><input type="checkbox" checked={realOk} onChange={(e) => setRealOk(e.target.checked)} /> {isRealMoney(account?.kind) ? `Real-money ${K} account ${account?.name ?? acc}` : `Account ${account?.name ?? acc} (kind not known yet)`}: I checked this order</label>}
      <div className="cp-actions">
        <button autoFocus onClick={() => endPositionOrder(ask)}>Cancel</button>
        <button className={`send ${p.side}`} disabled={!canSend} onClick={place}>{busy ? 'Placing…' : `Place ${p.side} ${typeWord} ${d?.volume || ''}`}</button>
      </div>
    </div>
  );
}
