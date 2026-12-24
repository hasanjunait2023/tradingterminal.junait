// Tilt meter (status bar + journal card), split out of Journal2.tsx
// (2026-12-24 perf): AppChrome/StatusBar is on the first-paint path, so its
// static import must not drag the whole journal-upgrade module (screenshots,
// missed trades, weekly review, replay) into the entry chunk. Journal stays
// lazy; only this small meter is eager. Behaviour unchanged: it only informs,
// never blocks an order (risk rules do that).
import { useEffect, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { useApp } from '../lib/store';
import { tiltFill, tiltText, tiltTone, type Tilt } from './journalMetrics';
import { PanelState, loadError } from './PanelState';
import { asArray, asNumber, unreadable } from '../lib/payload';
import './tilt.css';

const tz = () => -new Date().getTimezoneOffset();

// ----- tilt -------------------------------------------------------------------------------------
function useTilt(account: string, live = true) {
  const [t, setT] = useState<Tilt | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!account) { setT(null); setErr(''); return; }
    let on = true;
    const load = () => api<Tilt>(`/journal/tilt?account_id=${encodeURIComponent(account)}&tz_min=${tz()}`)
      .then((x) => { if (!on) return;
        // unreadable tilt (missing drivers/score) must not crash the card or read as calm
        if (asNumber(x?.score) === null || !asArray(x?.drivers)) { setErr(unreadable('Tilt')); return; }
        setT(x); setErr(''); })
      .catch((e) => { if (on) setErr(loadError('Tilt', e)); });
    load();
    const off = onEvent((e) => { if (e.type === 'trade_closed' || e.type === 'risk_event' || (e.type === 'order' && e.status === 'filled')) setTimeout(load, 400); });
    const onSaved = () => load();
    window.addEventListener('tt-journal-saved', onSaved);
    const iv = live ? setInterval(load, 60_000) : undefined;
    return () => { on = false; off(); window.removeEventListener('tt-journal-saved', onSaved); if (iv) clearInterval(iv); };
  }, [account, live]);
  return { t, err };
}

function Meter({ score, level }: { score: number; level: Tilt['level'] }) {
  return (
    <span className={`jx-meter ${tiltTone(level)}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(score)} aria-label={`Tilt ${Math.round(score)} of 100, ${level}`}>
      <span style={{ width: `${tiltFill(score)}%` }} />
    </span>
  );
}

/** Status bar: a small, quiet meter for the active account. */
export function TiltMeter() {
  const account = useApp((s) => s.activeAccount);
  const { t, err } = useTilt(account);
  if (!t) return err
    ? <span className="jx-tilt-sb muted" title={err}>Tilt —</span> // unknown, never a calm-looking absence
    : null;
  return (
    <span className="jx-tilt-sb" title={tiltText(t)} data-level={t.level}>
      Tilt <Meter score={t.score} level={t.level} /> <b className={tiltTone(t.level)}>{Math.round(t.score)}</b>
    </span>
  );
}

/** Journal trades tab: the meter with what drives it. Never blocks anything. */
export function TiltCard({ source }: { source: string }) {
  const { t, err } = useTilt(source, !source.startsWith('import:'));
  const [open, setOpen] = useState(false);
  if (!t) return err && !source.startsWith('import:')
    ? <PanelState message={`${err} The meter is unknown right now, not calm. It only informs; risk rules still apply.`} />
    : null;
  return (
    <div className={`jx-tilt ${tiltTone(t.level)}`} aria-live="polite">
      <button className="jx-tilt-head" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="What drives the tilt meter">
        <span>Tilt today</span><Meter score={t.score} level={t.level} />
        <b>{Math.round(t.score)}</b><span className="jx-level">{t.level}</span>
        <span className="muted jx-why">{tiltText(t, 1)}</span>
      </button>
      {open && (
        <div className="jx-tilt-body">
          {t.drivers.length ? <ul>{t.drivers.map((d) => <li key={d.key}><b>+{d.points}</b> {d.label}: <span className="muted">{d.detail}</span></li>)}</ul>
            : <p className="muted">Nothing pushes the meter up today.</p>}
          <p className="muted jx-small">{t.trades_today} trade{t.trades_today === 1 ? '' : 's'} today{t.usual_trades != null ? `, ${t.usual_trades} on a usual day` : ''}. The meter only informs: the risk rules (loss-streak pause, cooldown) are what stop orders.</p>
        </div>
      )}
    </div>
  );
}
