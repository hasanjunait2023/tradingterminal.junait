import { useEffect, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { setState, toast, warn } from '../lib/store';
import { StaleNote, loadError } from './PanelState';
import { useDialogFocus } from './dialogFocus';
import { ageLabel, isStale, itemLabel, normalizeSignal, stripSummary, type Signal, type SignalItem, type SignalStatus } from './signals';

/** Seating Time result in the top bar's empty space: session + GO/WAIT/SKIP counts.
 *  Updates only on a signal event / fetch — never per tick. Click opens the full panel. */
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
      const s = normalizeSignal(latest.signal);
      if (s) { seen.current = s.id; setSignal(s); }
      setStatus(st);
    } catch { /* engine not up yet; engine_connected retries */ }
  }

  useEffect(() => {
    load();
    const off = onEvent((e) => {
      if (e.type === 'engine_connected') load();
      if (e.type === 'signal') {
        const s = normalizeSignal(e.signal);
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
    else if (!status.relay_configured) warn('Signals relay URL is not set — scheduled results cannot reach the terminal', 'warn', { source: 'Signals', key: 'signals-relay' });
    if (status.last_error) warn(`Signals relay: ${status.last_error}`, 'warn', { source: 'Signals', key: 'signals-error' });
  }, [status?.run_configured, status?.relay_configured, status?.last_error]);

  const sum = stripSummary(signal);
  const stale = signal ? isStale(signal.ts_ms, now) : false;
  return (
    <div className="signals-wrap">
      <button
        key={freshId}
        className={`signals-strip${freshId ? ' fresh' : ''}${stale ? ' stale' : ''}`}
        onClick={() => setOpen((o) => !o)}
        title={signal ? `${sum.label} — click for GO / WAIT / SKIP` : 'Seating Time signals — click to run "hi"'}
        aria-expanded={open}
      >
        <span className="sig-session"><span className="sig-session-name">{sum.label}</span></span>
        {signal ? (
          <>
            <span className="sig-chip go">GO {sum.go}</span>
            <span className="sig-chip wait">WAIT {sum.wait}</span>
            <span className="sig-chip skip">SKIP {sum.skip}</span>
            <span className={`sig-age${stale ? ' warn' : ''}`}>{ageLabel(signal.ts_ms, now)}</span>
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
      .then((r) => { setHistory(r.signals.map(normalizeSignal).filter(Boolean) as Signal[]); setHistErr(''); })
      .catch((e) => setHistErr(loadError('Signal history', e)));
  }, []);

  async function runHi() {
    setRunning(true);
    try {
      const r = await api<{ signal: any }>('/signals/run', { method: 'POST' });
      const s = normalizeSignal(r.signal);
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
    setState({ activeSymbol: i.chart_symbol });
    onClose();
  }

  function prepare(i: SignalItem) {
    if (!i.chart_symbol || !i.side) return;
    setState({ activeSymbol: i.chart_symbol });
    // OrderTicket listens and prefills side only; Boss sets SL/TP and confirms. Never auto-order.
    window.dispatchEvent(new CustomEvent('tt-signal-prep', { detail: { symbol: i.chart_symbol, side: i.side } }));
    onClose();
    toast(`${i.chart_symbol} ${i.side.toUpperCase()} prepared — set SL/TP and confirm`, 'info');
  }

  const section = (title: string, _dot: string, items: SignalItem[], cls: string) => (
    <div className={`sig-section ${cls}`}>
      <h4>{title}</h4>
      {items.length === 0 && <div className="sig-empty">—</div>}
      {items.map((i, n) => (
        <div key={n} className="sig-row">
          <button className="sig-item" onClick={() => openChart(i)} disabled={!i.chart_symbol}
            title={i.chart_symbol ? `Open ${i.chart_symbol} chart` : undefined}>
            <b>{itemLabel(i) || i.note}</b>
            {i.symbol && i.note && <span className="sig-note">→ {i.note}</span>}
          </button>
          {cls === 'go' && i.side && (
            <button className="sig-prepare" onClick={() => prepare(i)}>Prepare</button>
          )}
        </div>
      ))}
    </div>
  );

  return (
    <>
      <div className="sig-backdrop" onClick={onClose} />
      <div ref={panelRef} tabIndex={-1} className="signals-panel" role="dialog" aria-label="Seating Time signals">
        <div className="sig-head">
          <div>
            <b>{shown ? `${shown.session}${shown.clock ? ` · ${shown.clock}` : ''}` : 'Seating Time'}</b>
            <span className="sig-sub">
              {shown ? ` ${ageLabel(shown.ts_ms, now)} · via ${shown.source}` : ' no result yet'}
            </span>
          </div>
          <div className="sig-actions">
            <button onClick={() => setShowJson((v) => !v)}>{showJson ? 'Result' : 'JSON'}</button>
            <button className="primary" onClick={runHi} disabled={running}>
              {running ? 'Running…' : 'hi · Run now'}
            </button>
            <button onClick={onClose} aria-label="Close">✕</button>
          </div>
        </div>

        {!shown && (
          <div className="sig-empty-state">
            No signal yet — press <b>hi · Run now</b>.
          </div>
        )}

        {shown && (showJson
          ? <pre className="sig-json">{JSON.stringify(shown, null, 2)}</pre>
          : (
            <>
              {section('GO', '', shown.go, 'go')}
              {section('WAIT', '', shown.wait, 'wait')}
              {section('SKIP', '', shown.skip, 'skip')}
            </>
          ))}


        {histErr && <StaleNote message={`${histErr} The latest result above is unaffected.`} />}
        {history.length > 1 && (
          <div className="sig-history">
            <h4>History</h4>
            {history.map((h) => (
              <button key={h.id} className={shown?.id === h.id ? 'on' : ''} onClick={() => setView(h)}>
                {h.session}{h.clock ? ` · ${h.clock}` : ''} — GO {h.go.length} · WAIT {h.wait.length} · SKIP {h.skip.length}
                <span className="sig-age"> {ageLabel(h.ts_ms, now)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
