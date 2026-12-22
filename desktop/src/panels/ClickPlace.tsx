// Click-to-place: with the chart's "Place order" mode on (or Alt+click), a click on the price pane opens
// a small confirm popover for a limit or stop order at that price. SL / TP and sizing come from the
// order ticket's current inputs (falling back to the one-click SL / TP pips and lots); the engine's
// risk preview (POST /orders/preview) is always shown, and nothing is sent until "Place" is pressed
// (on LIVE / PROP accounts only after the real-money box is ticked too). The mode lives in this
// window's memory only.
// Dragging a pending order's line to change its price is not offered: the broker adapters can change
// a pending order's SL / TP but not its entry price, and cancel-and-replace is not atomic.
import { useEffect, useRef, useState } from 'react';
import { contract, newOrderId, type OrderRequest, type RiskDecision } from '../lib/api';
import { getState, notify, toast, useApp } from '../lib/store';
import { getOneClick } from './OneClick';
import { clickStopSource, pendingTypeFor, roundToDigits, stopOnRightSide, tpFromR, type LevelUnitT } from './hotkeyRules';
import { ticketLevelsFor } from './ticketShare';
import { isRealMoney } from './tradeRules';
import './hotkeys.css';

type Decision = RiskDecision;
interface Pop { price: number; x: number; y: number; side: 'buy' | 'sell'; symbol: string }

let modeOn = false; // session-only
const modeSubs = new Set<(v: boolean) => void>();
export function setClickPlaceMode(v: boolean) { modeOn = v; modeSubs.forEach((f) => f(v)); }

function digitsOf(n: number) { return Math.max(2, (String(n).split('.')[1] || '').length); }

/**
 * `symbol`/`cellId` pin the controls to one chart cell (the active grid cell); without them the
 * single chart's store symbol is used. The renderer binding follows the active cell, so a click
 * on an unfocused cell only focuses it — it never opens a popover for that cell's symbol.
 */
export function ClickPlace({ ws, wrap, symbol: symbolProp, cellId }: { ws: any; wrap: React.RefObject<HTMLDivElement | null>; symbol?: string; cellId?: string }) {
  const storeSymbol = useApp((s) => s.activeSymbol);
  const symbol = symbolProp || storeSymbol;
  const [mode, setMode] = useState(modeOn);
  const [pop, setPop] = useState<Pop | null>(null);
  // a popover belongs to the cell/symbol it opened on: switching either closes it, never retargets it
  useEffect(() => { setPop(null); }, [cellId, symbol]);
  const lastDown = useRef<{ alt: boolean; x: number; y: number; t: number }>({ alt: false, x: 0, y: 0, t: 0 });
  useEffect(() => { const f = (v: boolean) => setMode(v); modeSubs.add(f); return () => { modeSubs.delete(f); }; }, []);
  useEffect(() => {
    // listen on the window: in a grid the wrap is the overlay over the active cell, which is
    // not an ancestor of the chart, so the click would never bubble through it
    const down = (e: PointerEvent) => { const r = wrap.current?.getBoundingClientRect(); if (!r) return; lastDown.current = { alt: e.altKey, x: e.clientX - r.left, y: e.clientY - r.top, t: Date.now() }; };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [wrap]);
  useEffect(() => {
    const renderer = ws?.chart?.renderer; // Vela: clicks on the plot come from the renderer control
    if (!renderer?.onClick) return;
    const off = renderer.onClick((e: { price: number | null; paneKind?: string | null }) => {
      const d = lastDown.current;
      const fresh = Date.now() - d.t < 1500;
      if (!(modeOn || (fresh && d.alt))) return;
      if (e.price == null || !(e.price > 0) || e.paneKind === 'study') return;
      const { quotes, activeAccount } = getState();
      const q = quotes[`${activeAccount}|${symbol}`];
      if (!q) { toast('No price yet for this symbol', 'bad'); return; }
      const price = roundToDigits(e.price, digitsOf(q.bid));
      setPop({ price, x: d.x, y: d.y, side: price < q.bid ? 'buy' : 'sell', symbol });
    });
    if (import.meta.env.DEV) (window as any).__ttClickPlace = (price: number) => { const q = getState().quotes[`${getState().activeAccount}|${symbol}`]; setPop({ price, x: 200, y: 200, side: q && price < q.bid ? 'buy' : 'sell', symbol }); };
    return () => { try { off?.(); } catch { /* chart gone */ } };
  }, [ws, cellId, symbol]);
  return (
    <>
      <button className={`click-place-toggle ${mode ? 'on' : ''}`} aria-pressed={mode} title="Place a limit or stop order by clicking the chart (Alt+click works without this). A confirm with the risk preview always opens first."
        onClick={() => setClickPlaceMode(!mode)}>⊕ Place order{mode ? ': click the chart' : ''}</button>
      {pop && <PlacePopover pop={pop} onSide={(side) => setPop({ ...pop, side })} onClose={() => setPop(null)} wrap={wrap} />}
    </>
  );
}

function PlacePopover({ pop, onSide, onClose, wrap }: { pop: Pop; onSide: (s: 'buy' | 'sell') => void; onClose: () => void; wrap: React.RefObject<HTMLDivElement | null> }) {
  const acc = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const symbol = pop.symbol; // fixed at open: the cell it was clicked on, whatever is active now
  const quote = useApp((s) => s.quotes[`${s.activeAccount}|${symbol}`]);
  const [quoteAtOpen] = useState(quote);
  const [calc, setCalc] = useState<{ req: Omit<OrderRequest, 'client_order_id'> | null; decision: Decision | null; err?: string; source: string } | null>(null);
  const [realOk, setRealOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const real = isRealMoney(account?.kind);
  const type = quoteAtOpen ? pendingTypeFor(pop.side, pop.price, quoteAtOpen) : null;
  const digits = quoteAtOpen ? digitsOf(quoteAtOpen.bid) : 2;

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    window.addEventListener('keydown', k, true);
    const t = setTimeout(() => window.addEventListener('mousedown', off), 0);
    return () => { window.removeEventListener('keydown', k, true); window.removeEventListener('mousedown', off); clearTimeout(t); };
  }, [onClose]);

  useEffect(() => {
    let dead = false;
    setCalc(null); setRealOk(false);
    (async () => {
      const side = pop.side;
      const entry = pop.price;
      const t = ticketLevelsFor(acc, symbol);
      const oc = getOneClick(acc);
      const src = clickStopSource(t, oc.slPips);
      const fail = (err: string, source = '') => { if (!dead) setCalc({ req: null, decision: null, err, source }); };
      if (!type) return fail('This price is at the market: use the order ticket for a market order.');
      if (!src) return fail('No stop loss: set one in the order ticket (or the one-click SL pips). An order without a stop loss is refused.');
      const sizing: { volume?: number; risk_pct?: number } = t ? (t.sizeBy === 'lots' ? { volume: Number(String(t.lots).replace(',', '.')) || undefined } : { risk_pct: Number(String(t.riskPct).replace(',', '.')) || undefined }) : { volume: oc.lots || undefined };
      const vol = sizing.volume ?? 0;
      const conv = async (value: number, unit: LevelUnitT, role: 'sl' | 'tp') => {
        if (unit === 'price') return value;
        if (unit === 'r') throw new Error('R levels are converted in the order ticket');
        return (await contract.levelPrice({ account_id: acc, symbol, side, entry, kind: unit, value, volume: vol, role })).price;
      };
      try {
        if ((src.unit === 'money' || src.unit === 'equity_pct') && !vol) return fail('A stop in money or % of equity needs fixed lots in the order ticket.');
        const sl = roundToDigits(await conv(src.value, src.unit, 'sl'), digits);
        if (!stopOnRightSide(side, entry, sl)) return fail(`The stop loss ${sl} is on the wrong side of a ${side} at ${entry}.`, src.from);
        let tp: number | null = null;
        const tv = t ? Number(String(t.tp).replace(',', '.')) : NaN;
        if (t && t.tp.trim() !== '' && tv > 0) tp = t.tpUnit === 'r' ? tpFromR(side, entry, sl, tv, digits) : roundToDigits(await conv(tv, t.tpUnit, 'tp'), digits);
        else if (src.from === 'oneclick' && oc.tpPips > 0) tp = roundToDigits(await conv(oc.tpPips, 'pips', 'tp'), digits);
        const req = { account_id: acc, symbol, side, type, price: entry, sl, tp, ...sizing };
        const d = await contract.previewOrder({ ...req, client_order_id: 'preview-00000000' });
        if (!dead) setCalc({ req, decision: d, source: src.from });
      } catch (e: any) { fail(e.message, src.from); }
    })();
    return () => { dead = true; };
  }, [acc, symbol, pop.side, pop.price, type]);

  const d = calc?.decision;
  const canSend = !!(d?.allowed && calc?.req && !busy && (!real || realOk));
  const place = async () => {
    if (!canSend || !calc?.req || !d) return;
    setBusy(true);
    try {
      const body = calc.req.risk_pct != null ? { ...calc.req, max_volume: d.volume } : calc.req;
      const r = await contract.placeOrder({ ...body, client_order_id: newOrderId('cp'), t_ui_ms: Date.now(), comment: 'chart click' });
      if (r.ok) {
        const m = `${pop.side.toUpperCase()} ${type?.toUpperCase()} ${r.decision?.volume ?? d.volume} ${symbol} at ${pop.price} ${r.status}`;
        toast(m, 'good'); notify('fill', m, 'good'); onClose();
      } else if (r.status === 'unknown') { toast(`Outcome unknown (${r.message}). Check Positions; new orders stay blocked until it is resolved.`, 'bad'); onClose(); }
      else toast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad');
    } catch (e: any) { toast(`Order error: ${e.message}`, 'bad'); } finally { setBusy(false); }
  };
  const w = wrap.current?.clientWidth ?? 800;
  const h = wrap.current?.clientHeight ?? 600;
  const left = Math.max(8, Math.min(pop.x + 12, w - 290));
  const top = Math.max(8, Math.min(pop.y - 20, h - 260));
  const K = (account?.kind || '').toUpperCase();
  return (
    <div ref={ref} className={`click-place-pop ${account?.kind || ''}`} style={{ left, top }} role="dialog" aria-label="Place order at the clicked price">
      <div className="cp-head">
        <div className="seg small">
          <button className={pop.side === 'buy' ? 'on buy' : ''} onClick={() => onSide('buy')}>Buy</button>
          <button className={pop.side === 'sell' ? 'on sell' : ''} onClick={() => onSide('sell')}>Sell</button>
        </div>
        <b className={pop.side}>{pop.side === 'buy' ? 'Buy' : 'Sell'} {type ?? ''} {symbol} @ {pop.price.toFixed(digits)}</b>
      </div>
      <div className="preview cp-preview">
        {!calc && <div className="muted">Checking risk…</div>}
        {calc?.err && <div className="bad">✕ {calc.err}</div>}
        {calc?.req && <div className="muted">SL {calc.req.sl}{calc.req.tp != null ? ` · TP ${calc.req.tp}` : ' · no TP'} · from the {calc.source === 'ticket' ? 'order ticket' : 'one-click settings'}</div>}
        {d && (<>
          <div>Lot <b>{d.volume || '—'}</b> · Risk <b>{d.risk_money}</b> ({d.risk_pct}%){d.reward_risk != null && <> · R:R <b>{d.reward_risk}</b></>}</div>
          {d.reasons.map((r) => <div key={r} className="bad">✕ {r}</div>)}
          {d.warnings.map((x) => <div key={x} className="warn">! {x}</div>)}
        </>)}
      </div>
      {real && d?.allowed && <label className="inline bad cp-real"><input type="checkbox" checked={realOk} onChange={(e) => setRealOk(e.target.checked)} /> Real-money {K} account {account?.name}: I checked this order</label>}
      <div className="cp-actions">
        <button autoFocus onClick={onClose}>Cancel</button>
        <button className={`send ${pop.side}`} disabled={!canSend} onClick={place}>{busy ? 'Placing…' : `Place ${pop.side} ${type ?? ''} ${d?.volume || ''}`}</button>
      </div>
    </div>
  );
}
