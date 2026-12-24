import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { toast } from '../lib/store';
import { setChartSymbol, setSignalOverlay } from '../lib/chartBridge';
import { PairIcon } from './PairIcon';
import { pairLabel } from './pairIconModel';
import { PanelState, StaleNote } from './PanelState';
import {
  ageText, canPrepare, expiryText, expiryTone, fmtPrice, isExpired,
  normalizeDeskSignals, overlaySpec, prepDetail, sourceLabel, strengthText,
  type DeskSignal,
} from './deskSignals';
import './signalsDesk.css';

// Signals workspace left bar: HVN / absorption desk signals from
// GET /trade-signals?status=all (GET /signals list as fallback). Prepare goes
// through POST /trade-signals/{id}/prepare so the engine's expiry gate (410)
// is the authority, then fills the ticket locally.
// Click a card -> chart opens that symbol with the HVN zone + absorption
// marker drawn on it. Prepare fills the order ticket only; Boss reviews
// SL/TP and presses Buy/Sell himself — nothing here ever sends an order, and
// an expired signal cannot be prepared (button disabled, prepDetail null,
// ticket re-checks expiry). Updates: 15 s poll + engine events; the 1 s tick
// only moves age/countdown text in this list, never the chart. No blinking:
// state changes are colour/opacity only, no animation loops.
type Filter = 'all' | 'live' | 'buy' | 'sell';
type LoadState = 'loading' | 'live' | 'offline';

export function SignalsDesk() {
  const [signals, setSignals] = useState<DeskSignal[]>([]);
  const [load, setLoad] = useState<LoadState>('loading');
  const [filter, setFilter] = useState<Filter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const inFlight = useRef(false);
  const hadData = useRef(false);
  const clockOffset = useRef(0); // server_time_ms - local clock: countdowns follow the engine clock

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      let payload: any;
      try {
        payload = await api('/trade-signals?status=all&limit=100', { timeoutMs: 8000 });
      } catch {
        payload = await api('/signals', { timeoutMs: 8000 }); // assumed list route (older engine)
      }
      if (typeof payload?.server_time_ms === 'number')
        clockOffset.current = payload.server_time_ms - Date.now();
      setNow(Date.now() + clockOffset.current);
      setSignals(normalizeDeskSignals(payload, Date.now() + clockOffset.current));
      hadData.current = true;
      setLoad('live');
    } catch {
      // Engine down or GET /signals not built yet: keep the last good list on
      // screen (greyed countdowns keep telling the truth) and say so quietly.
      setLoad('offline');
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    refresh();
    const poll = setInterval(refresh, 15_000);
    const tick = setInterval(() => setNow(Date.now() + clockOffset.current), 1000);
    const off = onEvent((e) => {
      if (e.type === 'engine_connected' || e.type === 'trade_signal' || e.type === 'signals') refresh();
    });
    return () => { clearInterval(poll); clearInterval(tick); off(); };
  }, [refresh]);

  const selected = useMemo(
    () => signals.find((s) => s.id === selectedId) ?? null,
    [signals, selectedId],
  );
  const selectedExpired = selected ? isExpired(selected, now) : false;

  // Selected signal crossing into expiry greys its chart overlay in place.
  useEffect(() => {
    if (selected) setSignalOverlay(overlaySpec(selected, Date.now() + clockOffset.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedExpired]);

  const counts = useMemo(() => ({
    all: signals.length,
    live: signals.filter((s) => !isExpired(s, now)).length,
    buy: signals.filter((s) => s.side === 'buy' && !isExpired(s, now)).length,
    sell: signals.filter((s) => s.side === 'sell' && !isExpired(s, now)).length,
  }), [signals, now]);

  const shown = useMemo(() => signals.filter((s) =>
    filter === 'all' ? true
      : filter === 'live' ? !isExpired(s, now)
      : s.side === filter), [signals, filter, now]);

  function select(s: DeskSignal) {
    setSelectedId(s.id);
    setChartSymbol(s.symbol, s.timeframe ?? undefined);
    setSignalOverlay(overlaySpec(s, Date.now() + clockOffset.current));
  }

  function clearSelection() {
    setSelectedId(null);
    setSignalOverlay(null);
  }

  async function prepare(s: DeskSignal) {
    let detail = prepDetail(s, Date.now() + clockOffset.current);
    if (!detail) { // expired between render and click: blocked, plainly
      toast(`${pairLabel(s.symbol)} signal has expired — it cannot be prepared`, 'bad');
      return;
    }
    if (s.engineId != null) {
      // Server expiry gate is the authority (docs/SIGNALS.md): prefill ONLY
      // from the prepare response — never fall back to the cached row, on a
      // 410 or any other failure.
      try {
        const r = await api<any>(`/trade-signals/${s.engineId}/prepare`, { method: 'POST', timeoutMs: 8000 });
        const pf = r?.prefill;
        if (!pf || (pf.side !== 'buy' && pf.side !== 'sell')) throw new Error('empty prefill');
        detail = {
          symbol: pf.symbol || s.symbol, side: pf.side,
          entry: null, sl: null, tp: null, // prefill deliberately carries no levels
          reference_price: typeof pf.price === 'number' ? pf.price : null,
          signal_id: String(pf.signal_id ?? s.engineId),
          expires_at_ms: typeof pf.expires_ms === 'number' ? pf.expires_ms : s.expiresMs,
          source: pf.source || s.source || 'Signals',
        };
      } catch (e: any) {
        toast(/410|expired/i.test(e?.message ?? '')
          ? `${pairLabel(s.symbol)} signal has expired — it cannot be prepared`
          : `Could not prepare ${pairLabel(s.symbol)} — the engine did not confirm the signal is still live`, 'bad');
        refresh();
        return;
      }
    }
    select(s);
    // Bring the ticket forward (expanding the right rail if minimised), then
    // prefill. The ticket re-checks expiry and still needs Boss's Confirm.
    window.dispatchEvent(new CustomEvent('tt:toggle-right', { detail: { tab: 'ticket', expandOnly: true } }));
    window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'ticket', title: 'Order' } }));
    setTimeout(() => {
      if (!prepDetail(s, Date.now() + clockOffset.current)) {
        toast(`${pairLabel(s.symbol)} signal expired before it could be prepared`, 'bad');
        return;
      }
      window.dispatchEvent(new CustomEvent('tt-signal-prep', { detail }));
      toast(`${pairLabel(s.symbol)} ${detail.side.toUpperCase()} prepared — review SL/TP and press ${detail.side === 'buy' ? 'Buy' : 'Sell'} to confirm. Nothing was sent.`, 'info');
    }, 60);
  }

  return (
    <div className="desk-signals">
      <div className="desk-head">
        <div className="desk-title">
          <span className="desk-eyebrow">HVN · Absorption</span>
          <b>Signals</b>
          <span className="desk-sub">
            {load === 'live'
              ? `${counts.live} live · ${counts.all - counts.live} expired`
              : load === 'loading' ? 'Loading…' : 'Engine offline'}
          </span>
        </div>
        <div className="desk-head-actions">
          {selected && (
            <button type="button" className="desk-ghost" onClick={clearSelection}
              title="Remove the HVN zone and absorption marker from the chart">
              Clear overlay
            </button>
          )}
          <button type="button" className="desk-ghost" onClick={refresh} title="Refresh signals now">
            Refresh
          </button>
        </div>
      </div>

      <div className="desk-filters" role="tablist" aria-label="Signal filter">
        {([['all', 'All'], ['live', 'Live'], ['buy', 'Buy'], ['sell', 'Sell']] as [Filter, string][]).map(([f, label]) => (
          <button key={f} type="button" role="tab" aria-selected={filter === f}
            className={`desk-filter${filter === f ? ' on' : ''}`} onClick={() => setFilter(f)}>
            {label}<span className="desk-filter-count">{counts[f]}</span>
          </button>
        ))}
      </div>

      {load === 'offline' && signals.length > 0 && (
        <StaleNote message="Signals engine offline — showing the last list received. Countdowns still run; expired signals stay blocked." onRetry={refresh} />
      )}

      <div className="desk-list" role="list" aria-label="Desk signals">
        {shown.map((s) => (
          <SignalCard key={s.id} s={s} now={now} selected={s.id === selectedId}
            onSelect={() => select(s)} onPrepare={() => prepare(s)} />
        ))}
        {shown.length === 0 && load === 'loading' && (
          <PanelState message="Loading signals…" />
        )}
        {shown.length === 0 && load === 'offline' && (
          <PanelState
            message={hadData.current
              ? 'No signals to show and the engine is not answering. The list retries every 15 seconds.'
              : 'Signals are not available yet — the engine did not answer. This panel retries every 15 seconds and fills in by itself when signals arrive.'}
            onRetry={refresh} />
        )}
        {shown.length === 0 && load === 'live' && (
          <PanelState message={signals.length
            ? 'No signals match this filter.'
            : 'No signals right now. New HVN / absorption signals appear here as the engine finds them.'} />
        )}
      </div>

      <div className="desk-foot">
        Prepare fills the order form only — you confirm every order. Expired signals cannot be prepared.
      </div>
    </div>
  );
}

const SignalCard = memo(function SignalCard({ s, now, selected, onSelect, onPrepare }: {
  s: DeskSignal; now: number; selected: boolean;
  onSelect: () => void; onPrepare: () => void;
}) {
  const expired = isExpired(s, now);
  const tone = expiryTone(s, now);
  const ready = canPrepare(s, now);
  return (
    <article role="listitem"
      className={`desk-card${selected ? ' selected' : ''}${expired ? ' expired' : ''}${s.side ? ` ${s.side}` : ''}`}
      aria-label={`${pairLabel(s.symbol)} ${s.side ? s.side.toUpperCase() : 'watch'}${expired ? ', expired' : ''}`}>
      <button type="button" className="desk-card-main" onClick={onSelect}
        title={`Open ${pairLabel(s.symbol)} chart with HVN zone + absorption marker`}>
        <span className="desk-card-top">
          <PairIcon symbol={s.symbol} size="lg" />
          <span className="desk-sym">{pairLabel(s.symbol)}</span>
          {s.side
            ? <span className={`desk-side ${s.side}`}>{s.side === 'buy' ? '▲ BUY' : '▼ SELL'}</span>
            : <span className="desk-side watch">WATCH</span>}
          {s.timeframe && <span className="desk-tf">{tfLabel(s.timeframe)}</span>}
          <span className="desk-spacer" />
          {s.score != null && <span className="desk-score" title="Signal score">{Math.round(s.score)}</span>}
        </span>

        {(s.where || s.how) && (
          <span className="desk-why">
            {s.where && <span className="desk-where"><em>Where</em>{s.where}</span>}
            {s.how && <span className="desk-how"><em>How</em>{s.how}</span>}
          </span>
        )}

        <span className="desk-meta">
          {s.hvn && (
            <span className="desk-chip hvn" title="High-volume node zone (POC = point of control)">
              HVN {fmtPrice(s.hvn.low)}–{fmtPrice(s.hvn.high)}{s.hvn.poc ? ` · POC ${fmtPrice(s.hvn.poc)}` : ''}
            </span>
          )}
          {s.absorption && (
            <span className="desk-chip absorption" title="Absorption: aggressive flow soaked up without price following through">
              {s.absorption.label || 'Absorption'}
              {s.absorption.strength != null ? ` ${strengthText(s.absorption.strength)}` : ''}
              {s.absorption.price ? ` @ ${fmtPrice(s.absorption.price)}` : ''}
            </span>
          )}
          {s.basis && (
            <span className="desk-chip basis" title="Data basis of the HVN zone — near Exness prices, not identical to them">
              {s.basis}
            </span>
          )}
          {(s.refPrice || s.entry || s.sl || s.tp) && (
            <span className="desk-chip levels" title="Reference price at signal time; entry / stop / target only when the engine sent them">
              {s.refPrice ? `Ref ${fmtPrice(s.refPrice)}` : ''}{s.entry ? ` · E ${fmtPrice(s.entry)}` : ''}{s.sl ? ` · SL ${fmtPrice(s.sl)}` : ''}{s.tp ? ` · TP ${fmtPrice(s.tp)}` : ''}
            </span>
          )}
        </span>

        <span className="desk-times">
          <span>{ageText(s.createdMs, now)}</span>
          {s.source && <span className="desk-source">{sourceLabel(s.source)}</span>}
          <span className="desk-spacer" />
          <span className={`desk-expiry ${tone}`} role="timer">{expiryText(s, now)}</span>
        </span>
      </button>

      <button type="button" className={`desk-prepare${s.side ? ` ${s.side}` : ''}`}
        disabled={!ready} onClick={onPrepare}
        title={expired
          ? 'Expired — this signal can no longer be prepared'
          : !s.side
            ? 'Watch-only signal — no side to prepare'
            : `Prepare a ${s.side} order for ${pairLabel(s.symbol)} (fills the form; you confirm)`}>
        {expired ? 'Expired' : 'Prepare order'}
      </button>
    </article>
  );
});

function tfLabel(tf: string): string {
  if (tf === 'D' || tf === 'W') return tf === 'D' ? '1D' : '1W';
  const m = Number(tf);
  return m >= 60 && m % 60 === 0 ? `${m / 60}H` : `${m}m`;
}
