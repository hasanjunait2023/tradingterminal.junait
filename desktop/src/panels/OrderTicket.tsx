import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, contract, newOrderId, type InstrumentInfoResponse, type RiskDecision } from '../lib/api';
import { getState, notify, setState, toast, useApp } from '../lib/store';
import { OneClickSettings } from './OneClick';
import { HotkeySettings } from './TradeHotkeys';
import { publishTicketLevels } from './ticketShare';
import { SERVER_PREVIEW_DEBOUNCE_MS, localPreview, localVsServer, quoteStaleness, type PreviewSpecs } from './ticketPreview';
import { resolveLevels, sendGate, ticketInputKey, volumeCap, type StableUnit } from './ticketStable';
import { TicketExtras } from './TicketExtras';
import { QuoteAgeChip, useNow } from './QuoteAgeChip';
import { pricesStale, quoteFreshness } from './quoteAge';
import { DEFAULT_DEVIATION_POINTS, validateTicketExtras, type OrderPreset, type TicketExpiry } from './ticketRules';

type Side = 'buy' | 'sell';
type OType = 'market' | 'limit' | 'stop' | 'stop_limit';
const TYPE_LABEL: Record<OType, string> = { market: 'market', limit: 'limit', stop: 'stop', stop_limit: 'stop-limit' };
type Unit = StableUnit;
type SizeBy = 'risk' | 'lots';

type Decision = RiskDecision;
type Inst = InstrumentInfoResponse;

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
  const [stopLimitPrice, setStopLimitPrice] = useState('');
  const [expiry, setExpiry] = useState<TicketExpiry>('gtc');
  const [deviation, setDeviation] = useState(String(DEFAULT_DEVIATION_POINTS));
  const [sizeBy, setSizeBy] = useState<SizeBy>('risk');
  const [lots, setLots] = useState('0.01');
  const [sl, setSl] = useState('');
  const [slUnit, setSlUnit] = useState<Unit>('price');
  const [tp, setTp] = useState('');
  const [tpUnit, setTpUnit] = useState<Unit>('price');
  const [riskPct, setRiskPct] = useState('1');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [extra, setExtra] = useState<{ margin: number; pip_value: number; sl_pips: number } | null>(null);
  const [inst, setInst] = useState<Inst | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const sending = useRef(false);
  const [forKey, setForKey] = useState('');
  // journal intent at entry (optional): setup/playbook + one-line plan, remembered per symbol.
  // Local state only — ticks never touch these fields either.
  const [setup, setSetup] = useState('');
  const [planNote, setPlanNote] = useState('');
  const [playbooks, setPlaybooks] = useState<string[]>([]);
  useEffect(() => { api<any[]>('/journal/playbooks').then((b) => setPlaybooks((Array.isArray(b) ? b : []).map((x) => x.name).filter(Boolean))).catch(() => {}); }, []);
  useEffect(() => { setSetup(localStorage.getItem(`tt.ticket.setup.${symbol}`) || ''); setPlanNote(''); }, [symbol]);

  useEffect(() => { localStorage.setItem('tt.ticket.mode', mode); }, [mode]);
  // click-to-place on the chart uses these same SL / TP / sizing inputs (memory only)
  useEffect(() => { publishTicketLevels(accountId, symbol, { sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct }); }, [accountId, symbol, sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct]);
  useEffect(() => {
    setInst(null);
    if (accountId && symbol) contract.instrument(accountId, symbol).then(setInst).catch(() => {});
  }, [accountId, symbol]);

  // a plan sent from the Calculator fills the form; the trader still reviews it and presses Buy/Sell
  useEffect(() => {
    if (!draft || draft.symbol !== symbol) return;
    setMode('regular'); setSide(draft.side); setType(draft.type); setPrice(draft.price != null ? String(draft.price) : '');
    setSl(String(draft.sl)); setSlUnit('price'); setTp(draft.tp != null ? String(draft.tp) : ''); setTpUnit('price');
    if (draft.volume != null) { setSizeBy('lots'); setLots(String(draft.volume)); }
    setState({ ticketDraft: null });
    toast('Plan loaded into the order form', 'info');
  }, [draft, symbol]);

  // money and % of equity need a fixed lot, so they are offered only when sizing by lots
  const units: Unit[] = sizeBy === 'lots' ? ['price', 'pips', 'money', 'equity_pct'] : ['price', 'pips'];
  useEffect(() => { if (!units.includes(slUnit)) setSlUnit('price'); if (![...units, 'r'].includes(tpUnit)) setTpUnit('price'); }, [sizeBy]);

  const inputKey = ticketInputKey({ accountId, symbol, side, type, price, sizeBy, lots, riskPct, sl, slUnit, tp, tpUnit }) + `|${stopLimitPrice}|${expiry}|${deviation}`;
  const extrasError = validateTicketExtras({ side, type, price, stopLimitPrice, expiry, deviation });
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
      entry: type === 'market' ? (q ? (side === 'buy' ? q.ask : q.bid) : null) : (Number(type === 'stop_limit' ? stopLimitPrice : price) || null),
      equity: a?.equity ?? inst?.equity ?? null,
      leverage: a?.leverage ?? inst?.leverage ?? null,
      quoteTimeMs: q?.time_ms ?? null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputKey, inst, hasQuote]);

  const levels = resolveLevels({
    side, entry: snap.entry, sl, slUnit, tp, tpUnit,
    lots: Number(lots) || 0, equity: snap.equity ?? 0, specs, digits,
  });
  const local = specs && sl.trim() !== '' ? localPreview({
    side, entry: snap.entry, sl: levels.sl, tp: levels.tp, sizeBy,
    lots: Number(lots) || 0, riskPct: Number(riskPct) || 0,
    maxRiskPct: ceiling ?? null, equity: snap.equity, leverage: snap.leverage, specs,
  }) : null;
  const serverFresh = !!decision && forKey === inputKey;
  const gate = sendGate({
    busy,
    localOk: !!local?.ok,
    localProblem: extrasError || levels.err || (local && !local.ok ? local.problem : null),
    serverForInputs: serverFresh && decision ? { allowed: decision.allowed, reasons: decision.reasons } : null,
  });

  // Server preview: asked once per input change, reconciles silently. The old decision is
  // never blanked on a keystroke or a tick; it is simply not "for these inputs" until the
  // new answer lands, and Send does not wait for it (server re-checks the actual order).
  useEffect(() => {
    if (!accountId || extrasError || levels.sl == null || (type !== 'market' && !(Number(price) > 0)) || (type === 'stop_limit' && !(Number(stopLimitPrice) > 0)) || (sizeBy === 'lots' && !(Number(lots) > 0))) return;
    const my = ++seq.current;
    const myKey = inputKey;
    const req: any = { account_id: accountId, symbol, side, type, price: type === 'market' ? null : Number(price), sl: levels.sl, tp: levels.tp, deviation_points: Number(deviation) || 0 };
    if (type === 'stop_limit') req.stop_limit_price = Number(stopLimitPrice) || null;
    if (type !== 'market') req.expiry = expiry;
    if (sizeBy === 'lots') req.volume = Number(lots); else req.risk_pct = Number(riskPct) || undefined;
    const t = setTimeout(async () => {
      try {
        const d = await contract.previewOrder({ ...req, client_order_id: 'preview-00000000' });
        if (my !== seq.current) return;
        setDecision(d); setForKey(myKey);
        if (d.volume > 0 && req.sl && d.entry_price) {
          const p = await api('/plan', { json: { account_id: accountId, symbol, side, entry: d.entry_price, sl: req.sl, volume: d.volume } }).catch(() => null);
          if (p?.ok && my === seq.current) setExtra({ margin: p.margin, pip_value: p.pip_value, sl_pips: p.sl_pips });
        }
      } catch (e: any) {
        if (my === seq.current) { setDecision({ allowed: false, volume: 0, entry_price: null, risk_money: 0, risk_pct: 0, reward_risk: null, reasons: [e.message], warnings: [], limits: {} }); setForKey(myKey); }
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
      const freshEntry = type === 'market' ? (q ? (side === 'buy' ? q.ask : q.bid) : null) : (Number(type === 'stop_limit' ? stopLimitPrice : price) || null);
      const sendLevels = resolveLevels({
        side, entry: freshEntry, sl, slUnit, tp, tpUnit,
        lots: Number(lots) || 0, equity: a?.equity ?? snap.equity ?? 0, specs, digits,
      });
      if (sendLevels.sl == null) { toast('Stop loss could not be converted — check it and press again', 'bad'); return; }
      const seenVolume = local?.ok ? local.volume : null;
      const serverVolume = serverFresh && decision?.allowed ? decision.volume : null;
      const cap = volumeCap(seenVolume, serverVolume);
      const body: any = { account_id: accountId, symbol, side, type, price: type === 'market' ? null : Number(price), sl: sendLevels.sl, tp: sendLevels.tp, deviation_points: Number(deviation) || 0 };
      if (type === 'stop_limit') body.stop_limit_price = Number(stopLimitPrice) || null;
      if (type !== 'market') body.expiry = expiry;
      if (sizeBy === 'lots') body.volume = Number(lots);
      else { body.risk_pct = Number(riskPct) || undefined; if (cap) body.max_volume = cap; }
      if (acctKind === 'live' && !confirm(`LIVE account ${acctName}: ${side.toUpperCase()} ${cap ?? lots} ${symbol}. Send?`)) return;
      setBusy(true);
      if (setup.trim()) localStorage.setItem(`tt.ticket.setup.${symbol}`, setup.trim());
      const r = await contract.placeOrder({ ...body, client_order_id: newOrderId(), t_ui_ms: Date.now(),
        journal_setup: setup.trim(), journal_note: planNote.trim() });
      if (r.ok) {
        const msg = `${side.toUpperCase()} ${r.decision?.volume ?? cap ?? lots} ${symbol} ${r.status} at ${r.result?.fill_price ?? body.price}`;
        toast(msg, 'good'); notify('fill', msg, 'good');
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
        <TicketQuoteAge />
      </div>
      <div className="seg small">
        <button className={mode === 'regular' ? 'on' : ''} onClick={() => setMode('regular')}>Regular form</button>
        <button className={mode === 'oneclick' ? 'on' : ''} onClick={() => setMode('oneclick')}>One-click</button>
        <button className={mode === 'hotkeys' ? 'on' : ''} onClick={() => setMode('hotkeys')}>Hotkeys</button>
      </div>
      <QuoteButtons side={side} onSide={setSide} digits={inst?.instrument.digits ?? null} pipSize={inst?.pip_size ?? null} />
      {mode === 'hotkeys' ? <HotkeySettings /> : mode === 'oneclick' ? <OneClickSettings /> : (
        <>
          <div className="seg">
            {(['market', 'limit', 'stop', 'stop_limit'] as OType[]).map((t) => (
              <button key={t} className={type === t ? 'on' : ''} onClick={() => setType(t)}>{TYPE_LABEL[t]}</button>
            ))}
          </div>
          {type !== 'market' && (
            <Field label={type === 'stop_limit' ? 'Stop price' : 'Price'} value={price} onChange={setPrice}
              onStep={(d) => step(setPrice, price, 'price', d, snap.entry)} />
          )}
          {type === 'stop_limit' && (
            <Field label="Limit price" value={stopLimitPrice} onChange={setStopLimitPrice}
              onStep={(d) => step(setStopLimitPrice, stopLimitPrice, 'price', d, Number(price) || null)} />
          )}
          <div className="seg small">
            <button className={sizeBy === 'risk' ? 'on' : ''} onClick={() => setSizeBy('risk')}>Size by risk %</button>
            <button className={sizeBy === 'lots' ? 'on' : ''} onClick={() => setSizeBy('lots')}>Fixed lots</button>
          </div>
          {sizeBy === 'risk'
            ? <Field label="Risk %" value={riskPct} onChange={setRiskPct} onStep={(d) => setRiskPct(String(Math.max(0.05, Math.round(((Number(riskPct) || 0) + d * 0.25) * 100) / 100)))} />
            : <Field label="Lots" value={lots} onChange={setLots} onStep={(d) => setLots(Math.max(lotStep, Math.round(((Number(lots) || 0) + d * lotStep) / lotStep) * lotStep).toFixed(2))} />}
          <Field label="Stop loss" value={sl} onChange={setSl} placeholder="required" unit={slUnit} units={units} onUnit={setSlUnit}
            hint={slUnit !== 'price' && levels.sl ? levels.sl.toFixed(digits) : undefined}
            onStep={(d) => step(setSl, sl, slUnit, d, snap.entry)} />
          <Field label="Take profit" value={tp} onChange={setTp} unit={tpUnit} units={[...units, 'r']} onUnit={setTpUnit}
            hint={tpUnit !== 'price' && levels.tp ? levels.tp.toFixed(digits) : undefined}
            onStep={(d) => step(setTp, tp, tpUnit, d, snap.entry)} />
          <TicketExtras symbol={symbol} pending={type !== 'market'} expiry={expiry} onExpiry={setExpiry}
            deviation={deviation} onDeviation={setDeviation}
            onSlTp={(v) => { setSl(v.sl); setSlUnit(v.slUnit); setTp(v.tp); setTpUnit(v.tpUnit); }}
            current={{ side, type, sizeBy, lots, riskPct, sl, slUnit, tp, tpUnit, expiry, deviation }}
            onApplyPreset={(pr: OrderPreset) => {
              setSide(pr.side); setType(pr.type); setSizeBy(pr.sizeBy); setLots(pr.lots); setRiskPct(pr.riskPct);
              setSl(pr.sl); setSlUnit(pr.slUnit); setTp(pr.tp); setTpUnit(pr.tpUnit);
              setExpiry(pr.expiry); setDeviation(pr.deviation);
              toast(`Preset "${pr.name}" loaded; check the prices, then send`, 'info');
            }} />
          <label className="field"><span>Setup / playbook <small className="muted">(journal, optional)</small></span>
            <span className="field-in"><input value={setup} onChange={(e) => setSetup(e.target.value)} list="tt-playbooks" placeholder="e.g. London breakout" maxLength={60} /></span>
            <datalist id="tt-playbooks">{playbooks.map((n) => <option key={n} value={n} />)}</datalist>
          </label>
          <label className="field"><span>Plan note <small className="muted">(journal, optional)</small></span>
            <span className="field-in"><input value={planNote} onChange={(e) => setPlanNote(e.target.value)} placeholder="one line: why this trade, where you are wrong" maxLength={500} /></span>
          </label>
          <div className="preview" aria-live="off">
            {extrasError && <div className="bad">✕ {extrasError}</div>}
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
            {busy ? 'Sending…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${shownVolume ?? ''} ${symbol}`}
          </button>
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
  const now = useNow();
  const digits = instDigits ?? (quote ? Math.max(2, (String(quote.bid).split('.')[1] || '').length) : 2);
  const spread = quote ? quote.ask - quote.bid : null;
  const stale = pricesStale(quoteFreshness(quote?.time_ms, now));
  return (
    <div className="quotes">
      <button className={`q sell ${side === 'sell' ? 'on' : ''}${stale ? ' stale' : ''}`} onClick={() => onSide('sell')}>SELL<b>{quote ? quote.bid.toFixed(digits) : '—'}</b></button>
      <span className="spread" title={stale ? 'stale price' : 'spread'}>
        {spread != null ? `${spread.toFixed(digits)}${pipSize ? ` · ${(spread / pipSize).toFixed(1)} pips` : ''}` : ''}
        {stale && <span className="warn"> stale</span>}
      </span>
      <button className={`q buy ${side === 'buy' ? 'on' : ''}${stale ? ' stale' : ''}`} onClick={() => onSide('buy')}>BUY<b>{quote ? quote.ask.toFixed(digits) : '—'}</b></button>
    </div>
  );
});

/** Quote-age chip with its own subscription: the ticket body never re-renders per tick
 *  or per timer (blinking fix); only this chip and QuoteButtons move. */
const TicketQuoteAge = memo(function TicketQuoteAge() {
  const timeMs = useApp((s) => s.quotes[`${s.activeAccount}|${s.activeSymbol}`]?.time_ms);
  const symbol = useApp((s) => s.activeSymbol);
  return <QuoteAgeChip timeMs={timeMs} symbol={symbol} />;
});

const Field = memo(function Field({ label, value, onChange, onStep, placeholder, unit, units, onUnit, hint }: {
  label: string; value: string; onChange: (v: string) => void; onStep: (d: 1 | -1) => void; placeholder?: string;
  unit?: Unit; units?: Unit[]; onUnit?: (u: Unit) => void; hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}{hint && <small className="muted"> = {hint}</small>}</span>
      <span className="field-in">
        <input inputMode="decimal" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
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
