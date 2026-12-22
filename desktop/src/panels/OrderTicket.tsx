import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, newOrderId } from '../lib/api';
import { getState, notify, setState, toast, useApp } from '../lib/store';
import { OneClickSettings } from './OneClick';
import { HotkeySettings } from './TradeHotkeys';
import { publishTicketLevels } from './ticketShare';
import { SERVER_PREVIEW_DEBOUNCE_MS, localPreview, localVsServer, quoteStaleness, type PreviewSpecs } from './ticketPreview';
import { resolveLevels, sendGate, ticketInputKey, volumeCap, type StableUnit } from './ticketStable';
import { atr14, chipLabel, pipsBetween, projectedMoney, refreshAutoLevels, type AutoFilled } from './prepRules';
import { setPrepLines, type PrepKind } from '../lib/chartBridge';

type Side = 'buy' | 'sell';
type OType = 'market' | 'limit' | 'stop';
type Unit = StableUnit;
type SizeBy = 'risk' | 'lots';

interface Decision { allowed: boolean; volume: number; entry_price: number | null; risk_money: number; risk_pct: number; reward_risk: number | null; reasons: string[]; warnings: string[] }
interface Inst {
  pip_size: number; point: number; equity: number | null; leverage: number | null;
  instrument: { digits: number; lot_step: number; min_lot: number; max_lot: number; tick_size: number; tick_value: number; contract_size: number };
}

const UNIT_LABEL: Record<Unit, string> = { price: 'Price', pips: 'Pips', money: 'Money', equity_pct: '% equity', r: 'R' };

/**
 * Order form — STABLE by design (Boss, 2026-12-22: no blinking; price moves separately,
 * his inputs stay his, execution happens when he acts).
 *
 * Root causes of the old blinking, all removed here:
 *  1. The whole ticket subscribed to the quote (and the account object), so every tick
 *     re-rendered inputs, preview and buttons. Now only <QuoteButtons> subscribes to
 *     ticks; this component subscribes to primitives that change rarely.
 *  2. SL/TP conversions re-anchored whenever price moved >= 1 pip, which invalidated the
 *     levels, blanked the server decision and disabled Send ("Converting SL / TP…")
 *     until round-trips landed — on gold that cycle ran constantly. Now price-unit
 *     SL/TP are anchored, distance units resolve locally/instantly and re-resolve from
 *     the fresh quote at Send; nothing chases ticks while typing.
 *  3. Send was gated on a fresh server preview for a tick-dependent key, so it flickered
 *     disabled. Now the gate depends only on his inputs (ticketStable.sendGate); the
 *     server risk check on the actual order remains the authority.
 *  4. A 1 s clock re-rendered the panel; preview branches swapped heights. Both gone:
 *     staleness lives in the quote strip, the preview box keeps a fixed shape.
 */
export function OrderTicket() {
  const accountId = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const acctKind = useApp((s) => s.accounts[s.activeAccount]?.kind);
  const acctName = useApp((s) => s.accounts[s.activeAccount]?.name);
  const acctColor = useApp((s) => s.accounts[s.activeAccount]?.color);
  const ceiling = useApp((s) => s.accounts[s.activeAccount]?.risk.risk_per_trade_pct);
  const hasQuote = useApp((s) => !!s.quotes[`${s.activeAccount}|${s.activeSymbol}`]);
  const draft = useApp((s) => s.ticketDraft);
  const [mode, setMode] = useState<'regular' | 'oneclick' | 'hotkeys'>(() => (localStorage.getItem('tt.ticket.mode') as any) || 'regular');
  const [side, setSide] = useState<Side>('buy');
  const [type, setType] = useState<OType>('market');
  const [price, setPrice] = useState('');
  const [sizeBy, setSizeBy] = useState<SizeBy>('risk');
  const [lots, setLots] = useState('0.01');
  const [sl, setSl] = useState('');
  const [slUnit, setSlUnit] = useState<Unit>('price');
  const [tp, setTp] = useState('');
  const [tpUnit, setTpUnit] = useState<Unit>('price');
  const [riskPct, setRiskPct] = useState('1');
  // Exness-style preparation (Boss 2026-12-22): selecting Buy/Sell enters preparation —
  // SL/TP auto-set (empty only), entry/SL/TP lines on the chart, draggable both ways.
  const [preparing, setPreparing] = useState(true);
  const [riskUnit, setRiskUnit] = useState<'pct' | 'usd'>('pct');
  const [riskUsd, setRiskUsd] = useState('10');
  const [autoSlPips, setAutoSlPips] = useState(() => localStorage.getItem('tt.prep.slPips') || '');
  const [autoRr, setAutoRr] = useState(() => localStorage.getItem('tt.prep.rr') || '2');
  const autoKeyDone = useRef('');
  // prices the auto-setter filled; any manual edit/drag clears that level's tracking,
  // so a Buy<->Sell flip recomputes auto levels but never touches Boss's own levels
  const autoFilled = useRef<AutoFilled>({ sl: null, tp: null });
  const atrCache = useRef<{ key: string; atr: number | null }>({ key: '', atr: null });
  const [decision, setDecision] = useState<Decision | null>(null);
  const [extra, setExtra] = useState<{ margin: number; pip_value: number; sl_pips: number } | null>(null);
  const [inst, setInst] = useState<Inst | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const sending = useRef(false);
  const [forKey, setForKey] = useState('');

  useEffect(() => { localStorage.setItem('tt.ticket.mode', mode); }, [mode]);
  // click-to-place on the chart uses these same SL / TP / sizing inputs (memory only)
  useEffect(() => { publishTicketLevels(accountId, symbol, { sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct }); }, [accountId, symbol, sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct]);
  useEffect(() => {
    setInst(null);
    if (accountId && symbol) api<Inst>(`/instrument/${encodeURIComponent(accountId)}/${encodeURIComponent(symbol)}`).then(setInst).catch(() => {});
  }, [accountId, symbol]);

  // a plan sent from the Calculator fills the form; the trader still reviews it and presses Buy/Sell
  useEffect(() => {
    if (!draft || draft.symbol !== symbol) return;
    setMode('regular'); setSide(draft.side); setType(draft.type); setPrice(draft.price != null ? String(draft.price) : '');
    setSl(String(draft.sl)); setSlUnit('price'); setTp(draft.tp != null ? String(draft.tp) : ''); setTpUnit('price'); autoFilled.current = { sl: null, tp: null };
    if (draft.volume != null) { setSizeBy('lots'); setLots(String(draft.volume)); }
    setState({ ticketDraft: null });
    toast('Plan loaded into the order form', 'info');
  }, [draft, symbol]);

  // money and % of equity need a fixed lot, so they are offered only when sizing by lots
  const units: Unit[] = sizeBy === 'lots' ? ['price', 'pips', 'money', 'equity_pct'] : ['price', 'pips'];
  useEffect(() => { if (!units.includes(slUnit)) setSlUnit('price'); if (![...units, 'r'].includes(tpUnit)) setTpUnit('price'); }, [sizeBy]);

  const inputKey = ticketInputKey({ accountId, symbol, side, type, price, sizeBy, lots, riskPct: riskUnit === 'usd' ? `usd:${riskUsd}` : riskPct, sl, slUnit, tp, tpUnit });
  const specs: PreviewSpecs | null = inst ? { ...inst.instrument, pip_size: inst.pip_size } : null;
  const digits = inst?.instrument.digits ?? 2;

  // Snapshot (not subscription) of quote/equity/leverage, refreshed only when Boss changes
  // an input or the instrument/account loads. Ticks never re-render this panel; the numbers
  // he is looking at stay put while he types, and Send re-reads the fresh quote itself.
  const snap = useMemo(() => {
    const s = getState();
    const q = s.quotes[`${accountId}|${symbol}`];
    const a = s.accounts[accountId];
    return {
      entry: type === 'market' ? (q ? (side === 'buy' ? q.ask : q.bid) : null) : (Number(price) || null),
      equity: a?.equity ?? inst?.equity ?? null,
      leverage: a?.leverage ?? inst?.leverage ?? null,
      quoteTimeMs: q?.time_ms ?? null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputKey, inst, hasQuote]);

  // Risk in USD (Exness form) converts through equity; the volume cap + server check bound it.
  const effRiskPct = riskUnit === 'usd'
    ? (snap.equity && snap.equity > 0 ? ((Number(riskUsd) || 0) / snap.equity) * 100 : 0)
    : Number(riskPct) || 0;
  const levels = resolveLevels({
    side, entry: snap.entry, sl, slUnit, tp, tpUnit,
    lots: Number(lots) || 0, equity: snap.equity ?? 0, specs, digits,
  });
  const local = specs && sl.trim() !== '' ? localPreview({
    side, entry: snap.entry, sl: levels.sl, tp: levels.tp, sizeBy,
    lots: Number(lots) || 0, riskPct: effRiskPct,
    maxRiskPct: ceiling ?? null, equity: snap.equity, leverage: snap.leverage, specs,
  }) : null;
  const serverFresh = !!decision && forKey === inputKey;
  const gate = sendGate({
    busy,
    localOk: !!local?.ok,
    localProblem: levels.err || (local && !local.ok ? local.problem : null),
    serverForInputs: serverFresh && decision ? { allowed: decision.allowed, reasons: decision.reasons } : null,
  });

  // Auto-set SL/TP on entering preparation (side/symbol/type change or re-selecting a side):
  // fills EMPTY levels and recomputes AUTO-filled ones on side/symbol flip (tracked in
  // autoFilled); typed/dragged levels are never overwritten, clearing with x never refills.
  const prepKey = `${accountId}|${symbol}|${side}|${type}`;
  useEffect(() => {
    if (!preparing || mode !== 'regular' || !inst || snap.entry == null) return;
    if (autoKeyDone.current === prepKey) return;
    let dead = false;
    (async () => {
      const tf = getState().activeTimeframe || '15';
      const cacheKey = `${accountId}|${symbol}|${tf}`;
      if (atrCache.current.key !== cacheKey) {
        const bars = await api<any[]>(`/bars?${new URLSearchParams({ account_id: accountId, symbol, timeframe: tf, limit: '60' })}`).catch(() => null);
        atrCache.current = { key: cacheKey, atr: atr14(bars) };
      }
      if (dead || autoKeyDone.current === prepKey) return;
      autoKeyDone.current = prepKey;
      const cur = resolveLevels({ side, entry: snap.entry, sl, slUnit, tp, tpUnit, lots: Number(lots) || 0, equity: snap.equity ?? 0, specs, digits });
      const { levels: auto, auto: filled, slWasAuto, tpWasAuto } = refreshAutoLevels({
        side, entry: snap.entry, sl: sl.trim() === '' ? null : cur.sl, tp: tp.trim() === '' ? null : cur.tp,
        symbol, pipSize: inst.pip_size, digits, atr: atrCache.current.atr,
        slPipsPreset: Number(autoSlPips) > 0 ? Number(autoSlPips) : null,
        rr: Number(autoRr) > 0 ? Number(autoRr) : null,
        auto: autoFilled.current,
      });
      autoFilled.current = filled;
      if ((sl.trim() === '' || slWasAuto) && auto.sl != null) { setSl(auto.sl.toFixed(digits)); setSlUnit('price'); }
      if ((tp.trim() === '' || tpWasAuto) && auto.tp != null) { setTp(auto.tp.toFixed(digits)); setTpUnit('price'); }
    })();
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preparing, mode, prepKey, inst, hasQuote]);

  // Chart preparation lines: entry/SL/TP with lot + projected-$ chips. Synced on input
  // changes only; the market entry line follows ticks inside chartBridge (drawing update,
  // no React render). Dragging a line writes the field; clearing a line clears the field.
  const shownVolForLines = serverFresh && decision?.volume ? decision.volume : local?.ok ? local.volume : null;
  useEffect(() => {
    if (!preparing || mode !== 'regular' || snap.entry == null) { setPrepLines(null); return; }
    const chip = (level: number | null) => level == null ? null : {
      price: level,
      label: chipLabel(shownVolForLines, projectedMoney(side, snap.entry!, level, shownVolForLines ?? 0, specs)),
    };
    setPrepLines({
      account: accountId, symbol, side,
      entry: { price: snap.entry, label: `${side === 'buy' ? 'Buy' : 'Sell'} ${shownVolForLines ?? '—'}` },
      sl: chip(levels.sl), tp: chip(levels.tp),
      entryFollowsTick: type === 'market',
    }, (kind: PrepKind, price: number | null) => {
      if (kind === 'entry') { if (price != null && type !== 'market') setPrice(price.toFixed(digits)); return; }
      autoFilled.current = { ...autoFilled.current, [kind]: null }; // dragged/cleared = Boss's level now
      const set = kind === 'sl' ? setSl : setTp;
      const setUnit = kind === 'sl' ? setSlUnit : setTpUnit;
      if (price == null) set('');
      else { set(price.toFixed(digits)); setUnit('price'); }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preparing, mode, accountId, symbol, side, type, levels.sl, levels.tp, snap.entry, shownVolForLines]);
  useEffect(() => () => setPrepLines(null), []);

  // Server preview: asked once per input change, reconciles silently. The old decision is
  // never blanked on a keystroke or a tick; it is simply not "for these inputs" until the
  // new answer lands, and Send does not wait for it (server re-checks the actual order).
  useEffect(() => {
    if (!accountId || levels.sl == null || (type !== 'market' && !(Number(price) > 0)) || (sizeBy === 'lots' && !(Number(lots) > 0))) return;
    const my = ++seq.current;
    const myKey = inputKey;
    const req: any = { account_id: accountId, symbol, side, type, price: type === 'market' ? null : Number(price), sl: levels.sl, tp: levels.tp };
    if (sizeBy === 'lots') req.volume = Number(lots); else req.risk_pct = effRiskPct || undefined;
    const t = setTimeout(async () => {
      try {
        const d = await api<Decision>('/orders/preview', { json: { ...req, client_order_id: 'preview-00000000' } });
        if (my !== seq.current) return;
        setDecision(d); setForKey(myKey);
        if (d.volume > 0 && req.sl && d.entry_price) {
          const p = await api('/plan', { json: { account_id: accountId, symbol, side, entry: d.entry_price, sl: req.sl, volume: d.volume } }).catch(() => null);
          if (p?.ok && my === seq.current) setExtra({ margin: p.margin, pip_value: p.pip_value, sl_pips: p.sl_pips });
        }
      } catch (e: any) {
        if (my === seq.current) { setDecision({ allowed: false, volume: 0, entry_price: null, risk_money: 0, risk_pct: 0, reward_risk: null, reasons: [e.message], warnings: [] }); setForKey(myKey); }
      }
    }, SERVER_PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputKey]);

  async function send() {
    if (!gate.canSend || sending.current) return;
    sending.current = true;
    try {
      // Fresh quote at the moment Boss acts: price-unit SL/TP stay anchored at his price;
      // distance units (pips/money/%/R) resolve from this entry, instantly and locally.
      const s = getState();
      const q = s.quotes[`${accountId}|${symbol}`];
      const a = s.accounts[accountId];
      const freshEntry = type === 'market' ? (q ? (side === 'buy' ? q.ask : q.bid) : null) : (Number(price) || null);
      const sendLevels = resolveLevels({
        side, entry: freshEntry, sl, slUnit, tp, tpUnit,
        lots: Number(lots) || 0, equity: a?.equity ?? snap.equity ?? 0, specs, digits,
      });
      if (sendLevels.sl == null) { toast('Stop loss could not be converted — check it and press again', 'bad'); return; }
      const seenVolume = local?.ok ? local.volume : null;
      const serverVolume = serverFresh && decision?.allowed ? decision.volume : null;
      const cap = volumeCap(seenVolume, serverVolume);
      const body: any = { account_id: accountId, symbol, side, type, price: type === 'market' ? null : Number(price), sl: sendLevels.sl, tp: sendLevels.tp };
      if (sizeBy === 'lots') body.volume = Number(lots);
      else { body.risk_pct = effRiskPct || undefined; if (cap) body.max_volume = cap; }
      if (acctKind === 'live' && !confirm(`LIVE account ${acctName}: ${side.toUpperCase()} ${cap ?? lots} ${symbol}. Send?`)) return;
      setBusy(true);
      const r = await api('/orders', { json: { ...body, client_order_id: newOrderId(), t_ui_ms: Date.now() } });
      if (r.ok) {
        const msg = `${side.toUpperCase()} ${r.decision.volume} ${symbol} ${r.status} at ${r.result.fill_price ?? body.price}`;
        toast(msg, 'good'); notify('fill', msg, 'good');
        setPreparing(false); // preparation done: chart lines clear, position lines take over
      } else if (r.status === 'unknown') toast(`Outcome unknown (${r.message}). Check Positions before sending again; new orders stay blocked until it is resolved.`, 'bad');
      else toast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad');
    } catch (e: any) {
      toast(`Order error: ${e.message}`, 'bad');
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  const frame = acctKind === 'live' ? 'ticket live' : acctKind === 'prop' ? 'ticket prop' : 'ticket demo';
  const step = useCallback((setter: (v: string) => void, cur: string, unit: Unit, dir: 1 | -1, base?: number | null) => {
    const inc = unit === 'price' ? (inst?.pip_size ?? 10 ** -digits) : unit === 'pips' ? 1 : unit === 'r' ? 0.5 : unit === 'money' ? 5 : 0.1;
    const start = Number(cur) || (unit === 'price' ? (base ?? 0) : 0);
    const v = Math.max(0, start + dir * inc);
    setter(unit === 'price' ? v.toFixed(digits) : String(Math.round(v * 100) / 100));
  }, [inst, digits]);
  const lotStep = inst?.instrument.lot_step ?? 0.01;
  const shownVolume = serverFresh && decision?.volume ? decision.volume : local?.ok ? local.volume : null;
  return (
    <div className={frame}>
      <div className="ticket-head">
        <span className="sym">{symbol}</span>
        <span className="acct" style={{ color: acctColor }}>{acctName ?? 'no account'} · {acctKind}</span>
      </div>
      <div className="seg small">
        <button className={mode === 'regular' ? 'on' : ''} onClick={() => setMode('regular')}>Regular form</button>
        <button className={mode === 'oneclick' ? 'on' : ''} onClick={() => setMode('oneclick')}>One-click</button>
        <button className={mode === 'hotkeys' ? 'on' : ''} onClick={() => setMode('hotkeys')}>Hotkeys</button>
      </div>
      <QuoteButtons side={side} onSide={(s) => { setSide(s); setPreparing(true); autoKeyDone.current = ''; }} digits={inst?.instrument.digits ?? null} pipSize={inst?.pip_size ?? null} />
      {mode === 'hotkeys' ? <HotkeySettings /> : mode === 'oneclick' ? <OneClickSettings /> : (
        <>
          <div className="seg">
            <button className={type === 'market' ? 'on' : ''} onClick={() => setType('market')}>Market</button>
            <button className={type !== 'market' ? 'on' : ''} onClick={() => setType(type === 'market' ? 'limit' : type)}>Pending</button>
          </div>
          {type !== 'market' && (
            <div className="seg small">
              {(['limit', 'stop'] as OType[]).map((t) => (
                <button key={t} className={type === t ? 'on' : ''} onClick={() => setType(t)}>{t}</button>
              ))}
            </div>
          )}
          {type !== 'market' && (
            <Field label="Price" value={price} onChange={setPrice}
              onStep={(d) => step(setPrice, price, 'price', d, snap.entry)} />
          )}
          <div className="seg small">
            <button className={sizeBy === 'risk' ? 'on' : ''} onClick={() => setSizeBy('risk')}>Size by risk %</button>
            <button className={sizeBy === 'lots' ? 'on' : ''} onClick={() => setSizeBy('lots')}>Fixed lots</button>
          </div>
          {sizeBy === 'risk'
            ? (riskUnit === 'pct'
              ? <Field label="Risk" value={riskPct} onChange={setRiskPct} unitLabel="%" onUnitLabel={() => setRiskUnit('usd')}
                  hint={snap.equity ? `≈ ${((effRiskPct / 100) * snap.equity).toFixed(2)} USD` : undefined}
                  onStep={(d) => setRiskPct(String(Math.max(0.05, Math.round(((Number(riskPct) || 0) + d * 0.25) * 100) / 100)))} />
              : <Field label="Risk" value={riskUsd} onChange={setRiskUsd} unitLabel="USD" onUnitLabel={() => setRiskUnit('pct')}
                  hint={`${effRiskPct.toFixed(2)} %`}
                  onStep={(d) => setRiskUsd(String(Math.max(1, Math.round(((Number(riskUsd) || 0) + d * 5) * 100) / 100)))} />)
            : <Field label="Lots" value={lots} onChange={setLots} onStep={(d) => setLots(Math.max(lotStep, Math.round(((Number(lots) || 0) + d * lotStep) / lotStep) * lotStep).toFixed(2))} />}
          <Field label="Stop loss" value={sl} onChange={(v) => { autoFilled.current = { ...autoFilled.current, sl: null }; setSl(v); }} placeholder="required" unit={slUnit} units={units} onUnit={(u) => { autoFilled.current = { ...autoFilled.current, sl: null }; setSlUnit(u); }}
            onClear={sl.trim() !== '' ? () => { autoFilled.current = { ...autoFilled.current, sl: null }; setSl(''); } : undefined}
            hint={levels.sl && snap.entry && inst ? `${pipsBetween(snap.entry, levels.sl, inst.pip_size)} pips · ${levels.sl.toFixed(digits)}` : undefined}
            onStep={(d) => { autoFilled.current = { ...autoFilled.current, sl: null }; step(setSl, sl, slUnit, d, snap.entry); }} />
          <Field label="Take profit" value={tp} onChange={(v) => { autoFilled.current = { ...autoFilled.current, tp: null }; setTp(v); }} unit={tpUnit} units={[...units, 'r']} onUnit={(u) => { autoFilled.current = { ...autoFilled.current, tp: null }; setTpUnit(u); }}
            onClear={tp.trim() !== '' ? () => { autoFilled.current = { ...autoFilled.current, tp: null }; setTp(''); } : undefined}
            hint={levels.tp && snap.entry && inst ? `${pipsBetween(snap.entry, levels.tp, inst.pip_size)} pips · ${levels.tp.toFixed(digits)}` : undefined}
            onStep={(d) => { autoFilled.current = { ...autoFilled.current, tp: null }; step(setTp, tp, tpUnit, d, snap.entry); }} />
          <div className="prep-defaults muted">
            <span>Auto SL/TP:</span>
            <label>SL pips <input inputMode="decimal" placeholder="ATR" value={autoSlPips}
              onChange={(e) => { setAutoSlPips(e.target.value); localStorage.setItem('tt.prep.slPips', e.target.value); }} /></label>
            <label>RR 1:<input inputMode="decimal" value={autoRr}
              onChange={(e) => { setAutoRr(e.target.value); localStorage.setItem('tt.prep.rr', e.target.value); }} /></label>
          </div>
          <div className="preview" aria-live="off">
            {levels.err && <div className="bad">✕ {levels.err}</div>}
            {serverFresh && decision ? (
              <>
                <div>Lot <b>{decision.volume || '—'}</b> · Risk <b>{decision.risk_money}</b> ({decision.risk_pct}%){decision.reward_risk != null && <> · R:R <b>{decision.reward_risk}</b></>}</div>
                {extra
                  ? <div className="muted">Margin ≈ {extra.margin} · pip {extra.pip_value} · SL {extra.sl_pips} pips</div>
                  : local?.ok && <div className="muted">Margin ≈ {local.margin ?? '—'} · pip {local.pipValue} · SL {local.slPips} pips</div>}
                {local?.ok && localVsServer(local, decision) === 'differs' && decision.volume > 0 &&
                  <div className="muted">Server size differs from the instant estimate — server numbers shown</div>}
                {decision.reasons.map((r) => <div key={r} className="bad">✕ {r}</div>)}
                {decision.warnings.map((w) => <div key={w} className="warn">! {w}</div>)}
              </>
            ) : local?.ok ? (
              <div className="muted">
                <div>Lot <b>~{local.volume}</b> · Risk <b>~{local.riskMoney}</b> ({local.riskPct}%){local.rewardRisk != null && <> · R:R <b>{local.rewardRisk}</b></>}</div>
                <div>Margin ≈ {local.margin ?? '—'} · pip {local.pipValue} · SL {local.slPips} pips</div>
                {local.cappedRiskPct && <div className="warn">! sized at the {ceiling}% per-trade ceiling</div>}
              </div>
            ) : <div className="muted">{levels.err ? '' : local && !local.ok && specs ? local.problem : 'Enter a stop loss to see size and risk'}</div>}
          </div>
          <button className={`send ${side}`} disabled={!gate.canSend} onClick={send}>
            {busy ? 'Sending…' : `Confirm ${side === 'buy' ? 'Buy' : 'Sell'}${shownVolume != null ? ` ${shownVolume} lots` : ''}`}
          </button>
          {preparing && <button className="prep-cancel" onClick={() => setPreparing(false)}>Cancel</button>}
          <div className="muted prep-fees">
            <span>Fees: —</span>
            <span>Leverage: {snap.leverage ? `1:${snap.leverage}` : '—'}</span>
          </div>
          {!gate.canSend && !busy && gate.reason && sl.trim() !== '' && <div className="muted send-reason">{gate.reason}</div>}
        </>
      )}
    </div>
  );
}

/** The ONLY part of the panel that moves with ticks: bid/ask text + spread, fixed-width
 *  tabular figures so digits changing never shifts layout. Own store subscription. */
const QuoteButtons = memo(function QuoteButtons({ side, onSide, digits: instDigits, pipSize }: {
  side: Side; onSide: (s: Side) => void; digits: number | null; pipSize: number | null;
}) {
  const quote = useApp((s) => s.quotes[`${s.activeAccount}|${s.activeSymbol}`]);
  const digits = instDigits ?? (quote ? Math.max(2, (String(quote.bid).split('.')[1] || '').length) : 2);
  const spread = quote ? quote.ask - quote.bid : null;
  const stale = quote ? quoteStaleness(quote.time_ms, Date.now()).stale : false;
  return (
    <div className="quotes">
      <button className={`q sell ${side === 'sell' ? 'on' : ''}`} onClick={() => onSide('sell')}>SELL<b>{quote ? quote.bid.toFixed(digits) : '—'}</b></button>
      <span className="spread" title={stale ? 'stale price' : 'spread'}>
        {spread != null ? `${spread.toFixed(digits)}${pipSize ? ` · ${(spread / pipSize).toFixed(1)} pips` : ''}` : ''}
        {stale && <span className="warn"> stale</span>}
      </span>
      <button className={`q buy ${side === 'buy' ? 'on' : ''}`} onClick={() => onSide('buy')}>BUY<b>{quote ? quote.ask.toFixed(digits) : '—'}</b></button>
    </div>
  );
});

const Field = memo(function Field({ label, value, onChange, onStep, placeholder, unit, units, onUnit, hint, onClear, unitLabel, onUnitLabel }: {
  label: string; value: string; onChange: (v: string) => void; onStep: (d: 1 | -1) => void; placeholder?: string;
  unit?: Unit; units?: Unit[]; onUnit?: (u: Unit) => void; hint?: string;
  onClear?: () => void; unitLabel?: string; onUnitLabel?: () => void;
}) {
  return (
    <label className="field">
      <span>{label}{hint && <small className="muted"> = {hint}</small>}</span>
      <span className="field-in">
        <input inputMode="decimal" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
        {onClear && <button type="button" aria-label={`Clear ${label}`} title="Clear this level" onClick={onClear}>×</button>}
        {unitLabel && <button type="button" aria-label={`${label} unit ${unitLabel}, tap to switch`} onClick={onUnitLabel}>{unitLabel}</button>}
        {units && onUnit && (
          <select value={unit} onChange={(e) => onUnit(e.target.value as Unit)} aria-label={`${label} unit`}>
            {units.map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}
          </select>
        )}
        <button type="button" aria-label={`${label} down`} onClick={() => onStep(-1)}>−</button>
        <button type="button" aria-label={`${label} up`} onClick={() => onStep(1)}>+</button>
      </span>
    </label>
  );
});
