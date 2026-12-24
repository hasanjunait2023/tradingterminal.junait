import { useEffect, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { resolveWarn, setState, toast, warn } from '../lib/store';
import { StaleNote, loadError } from './PanelState';
import { useDialogFocus } from './dialogFocus';
import { PairIcon } from './PairIcon';
import { setChartSymbol } from '../lib/chartBridge';
import { pairLabel } from './pairIconModel';
import {
  ageLabel, isStale, normalizeSignal as normalize, scorePct, stripSummary, topGo,
  type Signal, type SignalItem, type SignalStatus,
} from './signals';

/** Seating Time result in the top bar: session + the top GO and WAIT pairs with
 *  scores, always visible (compact chips, same 34px strip). SKIP count, age and
 *  the session clock live in the title + popover so the bar never grows.
 *  Updates only on a signal event / fetch — never per tick. Click opens the panel. */
export function SignalsStrip() {
  const [signal, setSignal] = useState<Signal | null>(null);
  const [status, setStatus] = useState<SignalStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [freshId, setFreshId] = useState(0);
  const seen = useRef(0);

  async function load() {
    try {
      const [latest, st] = await Promise.all([
        api<{ signal: any }>('/signals/latest'),
        api<SignalStatus>('/signals/status'),
      ]);
      const s = normalize(latest.signal);
      if (s) { seen.current = s.id; setSignal(s); }
      setStatus(st);
    } catch { /* engine not up yet; engine_connected retries */ }
  }

  useEffect(() => {
    load();
    const off = onEvent((e) => {
      if (e.type === 'engine_connected') load();
      if (e.type === 'signal') {
        const s = normalize(e.signal);
        if (s && s.id !== seen.current) {
          seen.current = s.id;
          setSignal(s);
          setFreshId(s.id); // one soft pulse, no blinking loop
          setNow(Date.now());
        }
      }
    });
    const t = setInterval(() => setNow(Date.now()), 30000); // age label only
    return () => { off(); clearInterval(t); };
  }, []);

  useEffect(() => { // setup/relay problems -> warnings centre, not frontline
    if (!status) return;
    if (!status.run_configured) warn('Signals run URL is not set (Settings → Signals)', 'warn', { source: 'Signals', key: 'signals-run' });
    else resolveWarn('signals-run');
    if (status.run_configured && !status.relay_configured) warn('Signals relay URL is not set — scheduled results cannot reach the terminal', 'warn', { source: 'Signals', key: 'signals-relay' });
    else resolveWarn('signals-relay');
    if (status.last_error) warn(`Signals relay: ${status.last_error}`, 'warn', { source: 'Signals', key: 'signals-error' });
    else resolveWarn('signals-error'); // recovered: stale relay error dies, never recurs
  }, [status?.run_configured, status?.relay_configured, status?.last_error]);

  const sum = stripSummary(signal);
  const stale = signal ? isStale(signal.ts_ms, now) : false;
  const pairChips = (cls: 'go' | 'wait', top: { shown: SignalItem[]; more: number }, count: number) => (
    <>
      <span className={`sig-tag ${cls}`}>{cls.toUpperCase()}</span>
      {top.shown.length === 0
        ? <span className={`sig-pair-chip ${cls} none`}>{count > 0 ? count : '—'}</span>
        : top.shown.map((i, n) => (
          <span key={n} className={`sig-pair-chip ${cls}`}>
            <PairIcon symbol={i.chart_symbol || i.symbol} size="sm" />
            <span className="sig-pair-name">{pairLabel(i.chart_symbol || i.symbol)}</span>
            {i.score != null && <b>{i.score}</b>}
          </span>
        ))}
      {top.more > 0 && <span className={`sig-more ${cls}`}>+{top.more}</span>}
    </>
  );
  return (
    <div className="signals-wrap">
      <button
        key={freshId}
        className={`signals-strip${freshId ? ' fresh' : ''}${stale ? ' stale' : ''}`}
        onClick={() => setOpen((o) => !o)}
        title={signal
          ? `${sum.fullLabel} · GO ${sum.go} · WAIT ${sum.wait} · SKIP ${sum.skip} · ${ageLabel(signal.ts_ms, now)} — click for details`
          : 'Seating Time signals — click to run "hi"'}
        aria-expanded={open}
      >
        <span className="sig-session"><span className="sig-session-name">{sum.label}</span></span>
        {signal ? (
          <>
            {pairChips('go', sum.goTop, sum.go)}
            <span className="sig-sep" aria-hidden="true" />
            {pairChips('wait', sum.waitTop, sum.wait)}
          </>
        ) : (
          <span className="sig-age">hi</span>
        )}
      </button>
      {open && (
        <SignalsPanel
          signal={signal}
          status={status}
          now={now}
          onClose={() => setOpen(false)}
          onSignal={(s) => { seen.current = s.id; setSignal(s); }}
        />
      )}
    </div>
  );
}

function SignalsPanel({ signal, status, now, onClose, onSignal }: {
  signal: Signal | null;
  status: SignalStatus | null;
  now: number;
  onClose: () => void;
  onSignal: (s: Signal) => void;
}) {
  const [history, setHistory] = useState<Signal[]>([]);
  const [histErr, setHistErr] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef, onClose); // popover: focus in, Escape out, focus back to the strip
  const [showJson, setShowJson] = useState(false);
  const [running, setRunning] = useState(false);
  const [view, setView] = useState<Signal | null>(null);
  const shown = view ?? signal;

  useEffect(() => {
    api<{ signals: any[] }>('/signals/history?limit=20')
      .then((r) => { setHistory(r.signals.map(normalize).filter(Boolean) as Signal[]); setHistErr(''); })
      .catch((e) => setHistErr(loadError('Signal history', e)));
  }, []);

  async function runHi() {
    setRunning(true);
    try {
      const r = await api<{ signal: any }>('/signals/run', { method: 'POST' });
      const s = normalize(r.signal);
      if (s) { onSignal(s); setView(null); toast('Seating Time result is in', 'good'); }
      else toast('Workflow triggered — result will appear here when it lands', 'info');
    } catch (e: any) {
      // plain toast only: the not-set hint helps Boss fix Settings; anything else (502/relay) is one retry line
      toast(/not set/.test(e?.message ?? '') ? e.message : 'Signal run failed — retry', 'bad');
    } finally {
      setRunning(false);
    }
  }

  function openChart(i: SignalItem) {
    if (!i.chart_symbol) return;
    setChartSymbol(i.chart_symbol); // state + ws.chart.setMarket: actually opens the chart
    onClose();
  }

  function prepare(i: SignalItem) {
    if (!i.chart_symbol || !i.side) return;
    setChartSymbol(i.chart_symbol);
    // OrderTicket listens and prefills side only; Boss sets SL/TP and confirms. Never auto-order.
    window.dispatchEvent(new CustomEvent('tt-signal-prep', { detail: { symbol: i.chart_symbol, side: i.side } }));
    onClose();
    toast(`${i.chart_symbol} ${i.side.toUpperCase()} prepared — set SL/TP and confirm`, 'info');
  }

  const row = (i: SignalItem, cls: string, n: number) => {
    const pct = scorePct(i.score);
    const named = !!(i.symbol || i.chart_symbol);
    return (
      <div key={n} className={`sig-row ${cls}`}>
        <button className="sig-item" onClick={() => openChart(i)} disabled={!i.chart_symbol}
          title={i.chart_symbol ? `Open ${i.chart_symbol} chart` : undefined}>
          {named
            ? <PairIcon symbol={i.chart_symbol || i.symbol} size="lg" />
            : <span className="sig-note-icon" aria-hidden="true">◐</span>}
          <span className="sig-item-main">
            <span className="sig-item-top">
              <b className="sig-sym">{named ? pairLabel(i.chart_symbol || i.symbol) : i.note}</b>
              {i.side && <span className={`sig-side ${i.side}`}>{i.side.toUpperCase()}</span>}
            </span>
            {named && i.note && <span className="sig-note">{i.note}</span>}
          </span>
          {i.score != null && (
            <span className="sig-score">
              <b>{i.score}</b>
              {pct != null && (
                <span className="sig-score-bar" aria-hidden="true">
                  <span style={{ width: `${pct}%` }} />
                </span>
              )}
            </span>
          )}
        </button>
        {cls === 'go' && i.side && (
          <button className="sig-prepare" onClick={() => prepare(i)}>Prepare</button>
        )}
      </div>
    );
  };

  const section = (title: string, items: SignalItem[], cls: string) => (
    <section className={`sig-section ${cls}`}>
      <div className="sig-section-head">
        <span className="sig-dot" aria-hidden="true" />
        <h4>{title}</h4>
        <span className="sig-count">{items.length}</span>
        <span className="sig-rule" aria-hidden="true" />
      </div>
      {items.length === 0
        ? <div className="sig-empty">None this session</div>
        : items.map((i, n) => row(i, cls, n))}
    </section>
  );

  return (
    <>
      <div className="sig-backdrop" onClick={onClose} />
      <div ref={panelRef} tabIndex={-1} className="signals-panel" role="dialog" aria-label="Seating Time signals">
        <div className="sig-head">
          <div className="sig-title">
            <span className="sig-eyebrow">Seating Time</span>
            <b>{shown ? `${shown.session}${shown.clock ? ` · ${shown.clock}` : ''}` : 'No result yet'}</b>
            <span className="sig-sub">
              {shown ? `${ageLabel(shown.ts_ms, now)} · via ${shown.source}` : 'press hi · Run now'}
            </span>
          </div>
          <div className="sig-actions">
            <button className="sig-ghost" onClick={() => setShowJson((v) => !v)}>{showJson ? 'Result' : 'JSON'}</button>
            <button className="primary" onClick={runHi} disabled={running}>
              {running ? 'Running…' : 'hi · Run now'}
            </button>
            <button className="sig-close" onClick={onClose} aria-label="Close">✕</button>
          </div>
        </div>

        {shown && !showJson && (
          <div className="sig-summary" aria-label="Signal counts">
            <span className="sig-sum go"><b>{shown.go.length}</b> GO</span>
            <span className="sig-sum wait"><b>{shown.wait.length}</b> WAIT</span>
            <span className="sig-sum skip"><b>{shown.skip.length}</b> SKIP</span>
          </div>
        )}

        {!shown && (
          <div className="sig-empty-state">
            No signal yet — press <b>hi · Run now</b>.
          </div>
        )}

        {shown && (showJson
          ? <pre className="sig-json">{JSON.stringify(shown, null, 2)}</pre>
          : (
            <>
              {section('GO', shown.go, 'go')}
              {section('WAIT', shown.wait, 'wait')}
              {section('SKIP', shown.skip, 'skip')}
            </>
          ))}

        {histErr && <StaleNote message={`${histErr} The latest result above is unaffected.`} />}
        {history.length > 1 && (
          <div className="sig-history">
            <div className="sig-section-head">
              <h4>History</h4>
              <span className="sig-rule" aria-hidden="true" />
            </div>
            {history.map((h) => {
              const top = topGo(h);
              return (
                <button key={h.id} className={`sig-hist-row${shown?.id === h.id ? ' on' : ''}`} onClick={() => setView(h)}>
                  {top
                    ? <PairIcon symbol={top.chart_symbol || top.symbol} size="md" />
                    : <span className="sig-hist-none" aria-hidden="true">—</span>}
                  <span className="sig-hist-main">
                    <b>{h.session}{h.clock ? ` · ${h.clock}` : ''}</b>
                    {top && <span className="sig-hist-top">Top GO {pairLabel(top.chart_symbol || top.symbol)}{top.score != null ? ` · ${top.score}` : ''}</span>}
                  </span>
                  <span className="sig-hist-counts">
                    <span className="go">GO {h.go.length}</span>
                    <span className="wait">WAIT {h.wait.length}</span>
                    <span className="skip">SKIP {h.skip.length}</span>
                  </span>
                  <span className="sig-age">{ageLabel(h.ts_ms, now)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
