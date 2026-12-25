import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, contract, newOrderId, type InstrumentInfoResponse, type RiskDecision } from '../lib/api';
import { feedbackToast, getState, notify, setState, sounds, toast, useApp } from '../lib/store';
import { playAlertSound } from '../lib/alertSounds';
// Settings modes load on first open (2026-12-25 perf: entry chunk at budget);
// the regular order form stays eager. Fallback keeps the ticket height steady.
const loadOneClickSettings = () => import('./OneClickSettings').then((m) => ({ default: m.OneClickSettings }));
const loadHotkeySettings = () => import('./HotkeySettings').then((m) => ({ default: m.HotkeySettings }));
import { publishTicketLevels } from './ticketShare';
import { SERVER_PREVIEW_DEBOUNCE_MS, localPreview, localVsServer, type PreviewSpecs } from './ticketPreview';
import { resolveLevels, sendGate, ticketInputKey, volumeCap, type StableUnit } from './ticketStable';
import { TicketExtras } from './TicketExtras';
import { isTypingTarget, qtyShortcutFor, type ElLike, stepRiskPct, stepTicketQty } from './hotkeyRules';
import { useNow } from './QuoteAgeChip'; // freshness/stale logic only; live-seconds chip hidden from frontline (Boss 2026-12-24)
import { pricesStale, quoteFreshness } from './quoteAge';
import { DEFAULT_DEVIATION_POINTS, validateTicketExtras, type OrderPreset, type TicketExpiry } from './ticketRules';
import { atr14, chipLabel, pipsBetween, projectedMoney, refreshAutoLevels, type AutoFilled } from './prepRules';
import { setPrepLines, type PrepKind } from '../lib/chartBridge';
import { StaleNote, loadError } from './PanelState';
import { PairIcon } from './PairIcon';
import { LazyChunk } from './LazyChunk';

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
  // Preparation lines are Boss-action only (2026-12-24): entering a chart/symbol
  // must NEVER auto-create Buy/SL/TP lines. Default clean; only selecting
  // Buy/Sell, a Prepare/preset/draft action, or typing SL/TP enters preparation.
  const [preparing, setPreparing] = useState(false);
  // Signal prefill provenance (docs/SIGNALS.md): while live it says so; past
  // expires_ms it flips once to a stale warning — Boss may still trade, but
  // visibly as a manual order, no longer the signal. One timeout, no ticking.
  const [signalPrep, setSignalPrep] = useState<{ symbol: string; side: Side; expiresMs: number; stale: boolean } | null>(null);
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
  const [extraErr, setExtraErr] = useState(false);
  const [atrErr, setAtrErr] = useState(false);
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
  const [playbooksErr, setPlaybooksErr] = useState(false);
  const [instErr, setInstErr] = useState('');
  useEffect(() => { api<any[]>('/journal/playbooks')
    .then((b) => { if (Array.isArray(b)) { setPlaybooks(b.map((x) => x.name).filter(Boolean)); setPlaybooksErr(false); }
      else setPlaybooksErr(true); })
    .catch(() => setPlaybooksErr(true)); }, []); // suggestions only; the label below says when they could not load
  useEffect(() => { setSetup(localStorage.getItem(`tt.ticket.setup.${symbol}`) || ''); setPlanNote(''); }, [symbol]);

  useEffect(() => { localStorage.setItem('tt.ticket.mode', mode); }, [mode]);
  // click-to-place on the chart uses these same SL / TP / sizing inputs (memory only)
  useEffect(() => { publishTicketLevels(accountId, symbol, { sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct }); }, [accountId, symbol, sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct]);
  // Quantity shortcuts (Alt+=/Alt+- step, Alt+Shift+=/Alt+Shift+- double/halve): edit the
  // lots / risk-% field only — never send or arm anything, quiet while typing in any field.
  useEffect(() => {
    if (mode !== 'regular') return;
    const k = (e: KeyboardEvent) => {
      const act = qtyShortcutFor(e);
      if (!act || e.repeat || isTypingTarget(e.target as ElLike | null) || isTypingTarget(document.activeElement as ElLike | null)) return;
      e.preventDefault();
      if (sizeBy === 'lots') {
        const i = inst?.instrument;
        const step = i?.lot_step ?? 0.01;
        const v = stepTicketQty(Number(lots), act, step, i?.min_lot ?? 0.01, i?.max_lot);
        setLots(v.toFixed(Math.min(8, Math.max(2, Math.ceil(-Math.log10(step))))));
      } else if (riskUnit === 'pct') setRiskPct(String(stepRiskPct(Number(riskPct), act, ceiling)));
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [mode, sizeBy, lots, riskPct, riskUnit, inst, ceiling]);
  useEffect(() => {
    setInst(null); setInstErr('');
    if (accountId && symbol) contract.instrument(accountId, symbol)
      .then(setInst)
      .catch((e) => setInstErr(loadError(`Instrument details for ${symbol}`, e)));
  }, [accountId, symbol]);

  // Entering another chart/symbol: clean by default — drop preparation lines and
  // any auto-filled levels from the previous symbol; Boss's typed levels stay his.
  const prevPrepSymbol = useRef(symbol);
  useEffect(() => {
    if (prevPrepSymbol.current === symbol) return;
    prevPrepSymbol.current = symbol;
    setPreparing(false); autoKeyDone.current = ''; setSignalPrep(null);
    if (autoFilled.current.sl != null) setSl('');
    if (autoFilled.current.tp != null) setTp('');
    autoFilled.current = { sl: null, tp: null };
  }, [symbol]);

  // a plan sent from the Calculator fills the form; the trader still reviews it and presses Buy/Sell
  useEffect(() => {
    if (!draft || draft.symbol !== symbol) return;
    setMode('regular'); setSide(draft.side); setType(draft.type); setPrice(draft.price != null ? String(draft.price) : '');
    setPreparing(true); setSl(String(draft.sl)); setSlUnit('price'); setTp(draft.tp != null ? String(draft.tp) : ''); setTpUnit('price'); autoFilled.current = { sl: null, tp: null };
    if (draft.volume != null) { setSizeBy('lots'); setLots(String(draft.volume)); }
    setState({ ticketDraft: null });
    toast('Plan loaded into the order form', 'info');
  }, [draft, symbol]);

  // a GO item from the Seating Time strip prefills the side only; a desk
  // signal (Signals workspace) also carries its entry/SL/TP when the engine
  // sent them. Either way this only FILLS the form: Confirm stays the
  // trader's press, nothing is sent. An expired signal is refused here too,
  // even if some other path dispatched it (defence in depth).
  useEffect(() => {
    const onPrep = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d?.side !== 'buy' && d?.side !== 'sell') return;
      if (typeof d.expires_at_ms === 'number' && Date.now() >= d.expires_at_ms) {
        toast('That signal has expired — it was not prepared', 'bad');
        return;
      }
      if (d.symbol && d.symbol !== getState().activeSymbol) return; // stale dispatch for another chart
      setMode('regular'); setSide(d.side); setPreparing(true); autoKeyDone.current = '';
      const lvl = (v: any) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? String(v) : null);
      const entry = lvl(d.entry), slv = lvl(d.sl), tpv = lvl(d.tp);
      if (entry) { setType('limit'); setPrice(entry); } else setType('market');
      if (slv) { setSl(slv); setSlUnit('price'); }
      if (tpv) { setTp(tpv); setTpUnit('price'); }
      if (slv || tpv) autoFilled.current = { sl: null, tp: null }; // signal levels are explicit: auto-set never overwrites them
      setSignalPrep(typeof d.expires_at_ms === 'number'
        ? { symbol: d.symbol || getState().activeSymbol, side: d.side, expiresMs: d.expires_at_ms, stale: false }
        : null);
    };
    window.addEventListener('tt-signal-prep', onPrep);
    return () => window.removeEventListener('tt-signal-prep', onPrep);
  }, []);

  useEffect(() => {
    if (!signalPrep || signalPrep.stale) return;
    const t = setTimeout(
      () => setSignalPrep((p) => (p && p.expiresMs === signalPrep.expiresMs ? { ...p, stale: true } : p)),
      Math.max(0, signalPrep.expiresMs - Date.now()));
    return () => clearTimeout(t);
  }, [signalPrep]);

  // money and % of equity need a fixed lot, so they are offered only when sizing by lots
  const units: Unit[] = sizeBy === 'lots' ? ['price', 'pips', 'money', 'equity_pct'] : ['price', 'pips'];
  useEffect(() => { if (!units.includes(slUnit)) setSlUnit('price'); if (![...units, 'r'].includes(tpUnit)) setTpUnit('price'); }, [sizeBy]);

  const inputKey = ticketInputKey({ accountId, symbol, side, type, price, sizeBy, lots, riskPct: riskUnit === 'usd' ? `usd:${riskUsd}` : riskPct, sl, slUnit, tp, tpUnit }) + `|${stopLimitPrice}|${expiry}|${deviation}`;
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
    localProblem: extrasError || levels.err || (local && !local.ok ? local.problem : null),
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
        const bars = await api<any[]>(`/bars?${new URLSearchParams({ account_id: accountId, symbol, timeframe: tf, limit: '60' })}`)
          .then((b) => { setAtrErr(false); return Array.isArray(b) ? b : null; })
          .catch(() => { setAtrErr(true); return null; });
        // a failed ATR fetch is not cached: the next prep retries instead of
        // silently using preset levels for the rest of the session
        atrCache.current = bars ? { key: cacheKey, atr: atr14(bars) } : { key: '', atr: null };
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
    if (!accountId || extrasError || levels.sl == null || (type !== 'market' && !(Number(price) > 0)) || (type === 'stop_limit' && !(Number(stopLimitPrice) > 0)) || (sizeBy === 'lots' && !(Number(lots) > 0))) return;
    const my = ++seq.current;
    const myKey = inputKey;
    const req: any = { account_id: accountId, symbol, side, type, price: type === 'market' ? null : Number(price), sl: levels.sl, tp: levels.tp, deviation_points: Number(deviation) || 0 };
    if (type === 'stop_limit') req.stop_limit_price = Number(stopLimitPrice) || null;
    if (type !== 'market') req.expiry = expiry;
    if (sizeBy === 'lots') req.volume = Number(lots); else req.risk_pct = effRiskPct || undefined;
    const t = setTimeout(async () => {
      try {
        const d = await contract.previewOrder({ ...req, client_order_id: 'preview-00000000' });
        if (my !== seq.current) return;
        setDecision(d); setForKey(myKey);
        if (d.volume > 0 && req.sl && d.entry_price) {
          const p = await api('/plan', { json: { account_id: accountId, symbol, side, entry: d.entry_price, sl: req.sl, volume: d.volume } })
            .catch(() => null);
          if (my === seq.current) {
            if (p?.ok) { setExtra({ margin: p.margin, pip_value: p.pip_value, sl_pips: p.sl_pips }); setExtraErr(false); }
            else { setExtra(null); setExtraErr(true); }
          }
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
      else { body.risk_pct = effRiskPct || undefined; if (cap) body.max_volume = cap; }
      if (acctKind === 'live' && !confirm(`LIVE account ${acctName}: ${side.toUpperCase()} ${cap ?? lots} ${symbol}. Send?`)) return;
      setBusy(true);
      if (setup.trim()) localStorage.setItem(`tt.ticket.setup.${symbol}`, setup.trim());
      const r = await contract.placeOrder({ ...body, client_order_id: newOrderId(), t_ui_ms: Date.now(),
        journal_setup: setup.trim(), journal_note: planNote.trim() });
      if (r.ok) {
        const msg = `${side.toUpperCase()} ${r.decision?.volume ?? cap ?? lots} ${symbol} ${r.status} at ${r.result?.fill_price ?? body.price}`;
        feedbackToast(msg, 'good'); notify('fill', msg, 'good'); if (sounds.alerts) playAlertSound('ord-filled');
        setPreparing(false); setSignalPrep(null); // preparation done: chart lines clear, position lines take over
      } else if (r.status === 'unknown') feedbackToast(`Outcome unknown (${r.message}). Check Positions before sending again; new orders stay blocked until it is resolved.`, 'bad');
      else { if (sounds.alerts) playAlertSound('ord-failed'); feedbackToast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad'); }
    } catch (e: any) {
      if (sounds.alerts) playAlertSound('ord-failed'); feedbackToast(`Order error: ${e.message}`, 'bad');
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
        <span className="sym"><PairIcon symbol={symbol} size="lg" />{symbol}</span>
        <span className="acct" style={{ color: acctColor }}>{acctName ?? 'no account'} · {acctKind}</span>
      </div>
      {signalPrep && signalPrep.symbol === symbol && (
        <div className={`chip ${signalPrep.stale ? 'warn' : 'muted'}`} role="status"
          style={{ marginLeft: 0, justifyContent: 'center', whiteSpace: 'normal', textAlign: 'center' }}
          title={signalPrep.stale
            ? 'The signal behind this prefill has expired. Sending now is a manual order, no longer the signal.'
            : 'This form was prefilled from a live signal. Review everything and press Buy/Sell yourself — nothing is sent automatically.'}>
          {signalPrep.stale
            ? `Signal expired — manual order now (${signalPrep.side.toUpperCase()} ${signalPrep.symbol})`
            : `Signal prefill · ${signalPrep.side.toUpperCase()} ${signalPrep.symbol} · expires ${new Date(signalPrep.expiresMs).toLocaleTimeString()}`}
        </div>
      )}
      <div className="seg small">
        <button className={mode === 'regular' ? 'on' : ''} onClick={() => setMode('regular')}>Regular form</button>
        <button className={mode === 'oneclick' ? 'on' : ''} onClick={() => setMode('oneclick')}>One-click</button>
        <button className={mode === 'hotkeys' ? 'on' : ''} onClick={() => setMode('hotkeys')}>Hotkeys</button>
      </div>
      <QuoteButtons side={side} onSide={(s) => { setSide(s); setPreparing(true); autoKeyDone.current = ''; }} digits={inst?.instrument.digits ?? null} pipSize={inst?.pip_size ?? null} />
      {mode === 'hotkeys' ? <LazyChunk name="Hotkey settings" load={loadHotkeySettings} componentProps={{}}
        loading={<div className="muted" style={{ padding: 12 }}>Loading hotkey settings…</div>}
        failure={(retry) => <div className="muted" style={{ padding: 12 }}>Hotkey settings could not be loaded. <button type="button" onClick={retry}>Retry loading hotkey settings</button></div>} />
      : mode === 'oneclick' ? <LazyChunk name="One-click settings" load={loadOneClickSettings} componentProps={{}}
        loading={<div className="muted" style={{ padding: 12 }}>Loading one-click settings…</div>}
        failure={(retry) => <div className="muted" style={{ padding: 12 }}>One-click settings could not be loaded. <button type="button" onClick={retry}>Retry loading one-click settings</button></div>} /> : (
        <>
          <div className="seg">
            <button className={type === 'market' ? 'on' : ''} onClick={() => setType('market')}>Market</button>
            <button className={type !== 'market' ? 'on' : ''} onClick={() => setType(type === 'market' ? 'limit' : type)}>Pending</button>
          </div>
          {type !== 'market' && (
            <div className="seg small">
              {(['limit', 'stop', 'stop_limit'] as OType[]).map((t) => (
                <button key={t} className={type === t ? 'on' : ''} onClick={() => setType(t)}>{TYPE_LABEL[t]}</button>
              ))}
            </div>
          )}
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
            ? (riskUnit === 'pct'
              ? <Field label="Risk" value={riskPct} onChange={setRiskPct} unitLabel="%" onUnitLabel={() => setRiskUnit('usd')}
                  hint={snap.equity ? `≈ ${((effRiskPct / 100) * snap.equity).toFixed(2)} USD` : undefined}
                  onStep={(d) => setRiskPct(String(Math.max(0.05, Math.round(((Number(riskPct) || 0) + d * 0.25) * 100) / 100)))} />
              : <Field label="Risk" value={riskUsd} onChange={setRiskUsd} unitLabel="USD" onUnitLabel={() => setRiskUnit('pct')}
                  hint={`${effRiskPct.toFixed(2)} %`}
                  onStep={(d) => setRiskUsd(String(Math.max(1, Math.round(((Number(riskUsd) || 0) + d * 5) * 100) / 100)))} />)
            : <Field label="Lots" value={lots} onChange={setLots} onStep={(d) => setLots(Math.max(lotStep, Math.round(((Number(lots) || 0) + d * lotStep) / lotStep) * lotStep).toFixed(2))} />}
          <Field label="Stop loss" value={sl} onChange={(v) => { autoFilled.current = { ...autoFilled.current, sl: null }; setSl(v); if (v.trim()) setPreparing(true); }} placeholder="required" unit={slUnit} units={units} onUnit={(u) => { autoFilled.current = { ...autoFilled.current, sl: null }; setSlUnit(u); }}
            onClear={sl.trim() !== '' ? () => { autoFilled.current = { ...autoFilled.current, sl: null }; setSl(''); } : undefined}
            hint={levels.sl && snap.entry && inst ? `${pipsBetween(snap.entry, levels.sl, inst.pip_size)} pips · ${levels.sl.toFixed(digits)}` : undefined}
            onStep={(d) => { autoFilled.current = { ...autoFilled.current, sl: null }; step(setSl, sl, slUnit, d, snap.entry); }} />
          <Field label="Take profit" value={tp} onChange={(v) => { autoFilled.current = { ...autoFilled.current, tp: null }; setTp(v); if (v.trim()) setPreparing(true); }} unit={tpUnit} units={[...units, 'r']} onUnit={(u) => { autoFilled.current = { ...autoFilled.current, tp: null }; setTpUnit(u); }}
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
          <TicketExtras symbol={symbol} pending={type !== 'market'} expiry={expiry} onExpiry={setExpiry}
            deviation={deviation} onDeviation={setDeviation}
            onSlTp={(v) => { autoFilled.current = { sl: null, tp: null }; setSl(v.sl); setSlUnit(v.slUnit); setTp(v.tp); setTpUnit(v.tpUnit); }}
            current={{ side, type, sizeBy, lots, riskPct, sl, slUnit, tp, tpUnit, expiry, deviation }}
            onApplyPreset={(pr: OrderPreset) => {
              setPreparing(true);
              autoFilled.current = { sl: null, tp: null };
              setSide(pr.side); setType(pr.type); setSizeBy(pr.sizeBy); setLots(pr.lots); setRiskPct(pr.riskPct);
              setSl(pr.sl); setSlUnit(pr.slUnit); setTp(pr.tp); setTpUnit(pr.tpUnit);
              setExpiry(pr.expiry); setDeviation(pr.deviation);
              toast(`Preset "${pr.name}" loaded; check the prices, then send`, 'info');
            }} />
          <label className="field"><span>Setup / playbook <small className="muted">(journal, optional{playbooksErr ? '; saved playbooks could not be loaded — typing still works' : ''})</small></span>
            <span className="field-in"><input className="text-in" value={setup} onChange={(e) => setSetup(e.target.value)} list="tt-playbooks" placeholder="e.g. London breakout" maxLength={60} /></span>
            <datalist id="tt-playbooks">{playbooks.map((n) => <option key={n} value={n} />)}</datalist>
          </label>
          <label className="field"><span>Plan note <small className="muted">(journal, optional)</small></span>
            <span className="field-in"><input className="text-in" value={planNote} onChange={(e) => setPlanNote(e.target.value)} placeholder="one line: why this trade, where you are wrong" maxLength={500} /></span>
          </label>
          {instErr && <StaleNote message={`${instErr} Pip and lot-step figures may be missing; the server preview and risk check still decide.`} />}
          {atrErr && <StaleNote message="Recent bars for the ATR auto-levels could not be loaded, so auto SL/TP used the pip preset instead. Check the levels before sending." />}
          <div className="preview" aria-live="off">
            {extrasError && <div className="bad">✕ {extrasError}</div>}
            {levels.err && <div className="bad">✕ {levels.err}</div>}
            {serverFresh && decision ? (
              <>
                <div>Lot <b>{decision.volume || '—'}</b> · Risk <b>{decision.risk_money}</b> ({decision.risk_pct}%){decision.reward_risk != null && <> · R:R <b>{decision.reward_risk}</b></>}</div>
                {extra
                  ? <div className="muted">Margin ≈ {extra.margin} · pip {extra.pip_value} · SL {extra.sl_pips} pips</div>
                  : local?.ok && <div className="muted">Margin ≈ {local.margin ?? '—'} · pip {local.pipValue} · SL {local.slPips} pips{extraErr ? ' (instant estimate — server margin/pip figures could not be loaded)' : ''}</div>}
                {local?.ok && localVsServer(local, decision) === 'differs' && decision.volume > 0 &&
                  <div className="muted">Server size differs from the instant estimate — server numbers shown</div>}
              </>
            ) : local?.ok ? (
              <div className="muted">
                <div>Lot <b>~{local.volume}</b> · Risk <b>~{local.riskMoney}</b> ({local.riskPct}%){local.rewardRisk != null && <> · R:R <b>{local.rewardRisk}</b></>}</div>
                <div>Margin ≈ {local.margin ?? '—'} · pip {local.pipValue} · SL {local.slPips} pips</div>
              </div>
            ) : <div className="muted">{levels.err ? '' : local && !local.ok && specs ? local.problem : 'Enter a stop loss to see size and risk'}</div>}
          </div>
          <button className={`send ${side}`} disabled={!gate.canSend} onClick={send}
            title={!gate.canSend && gate.reason ? gate.reason : undefined}>
            {busy ? 'Sending…' : `Confirm ${side === 'buy' ? 'Buy' : 'Sell'}${shownVolume != null ? ` ${shownVolume} lots` : ''}`}
          </button>
          {!gate.canSend && !busy && gate.reason && <div className="send-reason">{gate.reason}</div>}
          {preparing && <button className="prep-cancel" onClick={() => setPreparing(false)}>Cancel</button>}
          <div className="muted prep-fees">
            <span>Fees: —</span>
            <span>Leverage: {snap.leverage ? `1:${snap.leverage}` : '—'}</span>
          </div>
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
  const digits = instDigits ?? (quote ? Math.min(5, Math.max(2, (String(quote.bid).split('.')[1] || '').length)) : 2);
  const spread = quote ? quote.ask - quote.bid : null;
  const stale = pricesStale(quoteFreshness(quote?.time_ms, now));
  return (
    <div className="quotes">
      <button className={`q sell ${side === 'sell' ? 'on' : ''}${stale ? ' stale' : ''}`} onClick={() => onSide('sell')}>SELL<b>{quote ? quote.bid.toFixed(digits) : '—'}</b></button>
      <span className="spread" title={stale ? 'stale price' : 'spread'}>
        {spread != null ? `${spread.toFixed(digits)}${pipSize ? ` · ${(spread / pipSize).toFixed(1)} pips` : ''}` : ''}
      </span>
      <button className={`q buy ${side === 'buy' ? 'on' : ''}${stale ? ' stale' : ''}`} onClick={() => onSide('buy')}>BUY<b>{quote ? quote.ask.toFixed(digits) : '—'}</b></button>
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
