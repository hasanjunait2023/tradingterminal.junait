// base styles first, so panel stylesheets imported by App's components load after them and win ties
import './styles.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './panels/ErrorBoundary';
import { connectEngine, isRemote, reconnectEngine } from './lib/api';
import { getState, warn, resolveWarn } from './lib/store';
import { closeGuardReport, positionsToReport } from './lib/positionsReport';
import './plugins';
// Entry/exit chart pictures for the journal: lazy chunk (2026-12-25 perf,
// entry at budget). Import starts now, in parallel with the engine connect
// below, so the event subscription is live long before the first fill; the
// first account snapshot is ignored by design either way. A failed load is
// surfaced in the warnings centre, never silent.
void import('./lib/journalShots').catch((e) => warn(
  `Journal entry/exit pictures could not be loaded (${e?.message || e}) — trades still record, pictures will be missing until reload.`,
  'warn', { key: 'journal-shots', source: 'Journal' }));

const root = createRoot(document.getElementById('root')!);
let appRendered = false;
// Honest loading state from the first paint: the window opens instantly and
// the engine starts behind it, so never sit on a blank dark window.
root.render(
  <div className="error-boundary app-level" role="status"><div className="error-boundary-card">
    <b>Starting Trading Terminal…</b>
    <p>The window is open and the engine is starting behind it. Prices, positions and guards appear as soon as it answers — nothing is sent to the broker meanwhile.</p>
  </div></div>);
connectEngine()
  .then(() => { appRendered = true; root.render(<ErrorBoundary name="Terminal" appLevel><App /></ErrorBoundary>); })
  .catch((e) => root.render(
    <div className="error-boundary app-level" role="alert"><div className="error-boundary-card">
      <b>The engine is not running</b>
      <p>The app window opened, but the engine behind it did not answer, so no prices, positions or guards can be shown. Nothing was sent to the broker. Start the engine (or reload once it is up); the detail is in engine.log in the data folder.</p>
      <div className="error-boundary-actions"><button type="button" className="primary" onClick={() => location.reload()}>Reload the app</button></div>
      <details className="error-boundary-detail"><summary>Error detail</summary><code>{String(e.message || e).slice(0, 300)}</code></details>
    </div></div>));

// Engine supervisor banner (audit F1): one bar, updated in place. The main process
// auto-restarts a dead engine with backoff and tells us the new port/token; the
// warning text (open positions unmanaged) comes with the exit event.
let bannerTimer: ReturnType<typeof setTimeout> | null = null;
function showEngineBanner(text: string, opts: { ok?: boolean; restartButton?: boolean; autoHideMs?: number } = {}) {
  let bar = document.getElementById('engine-banner');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'engine-banner';
    bar.className = 'fatal-bar';
    document.body.insertAdjacentElement('afterbegin', bar);
  }
  bar.style.background = opts.ok ? 'var(--good, #1a7f37)' : '';
  bar.textContent = text;
  if (opts.restartButton) {
    const btn = document.createElement('button');
    btn.textContent = 'Restart engine';
    btn.style.marginLeft = '12px';
    btn.onclick = () => { btn.disabled = true; btn.textContent = 'Restarting…'; window.tt?.restartEngine(); };
    bar.appendChild(btn);
  }
  if (bannerTimer) clearTimeout(bannerTimer);
  if (opts.autoHideMs) bannerTimer = setTimeout(() => bar?.remove(), opts.autoHideMs);
}

window.tt?.onEngineExit((info) => {
  const warnText = info.positionsWarning ? ` ${info.positionsWarning}` : '';
  // Boss 2026-12-24: self-heal silently. Restarting with no confirmed open
  // positions = warnings centre only, never a frontline red banner.
  if (info.restarting && info.severity !== 'critical') {
    warn(`Engine restarting automatically (attempt ${info.attempt} of ${info.maxAttempts})`,
      'warn', { key: 'engine-down', source: 'Engine', detail: `Exit code ${info.code ?? 'unknown'}.${warnText}` });
    return;
  }
  if (info.restarting) {
    showEngineBanner(
      `⚠ Engine stopped (code ${info.code ?? 'unknown'}). Restarting automatically ` +
      `(attempt ${info.attempt} of ${info.maxAttempts})…${warnText}`);
  } else if (info.giveUp) {
    showEngineBanner(
      `⚠ Engine stopped (code ${info.code ?? 'unknown'}) and auto-restart gave up after ` +
      `${info.maxAttempts} tries in 5 minutes.${warnText}`, { restartButton: true });
  } else {
    showEngineBanner(`⚠ Engine stopped (code ${info.code ?? 'unknown'}).${warnText}`, { restartButton: true });
  }
});

window.tt?.onEngineRestarted(({ info }) => {
  if (!appRendered) { location.reload(); return; } // window opened while the engine was down
  reconnectEngine(info);
  resolveWarn('engine-down');
  document.getElementById('engine-banner')?.remove(); // recovered: no frontline residue
});

// Tell the supervisor how many positions are open, so its death banner/dialog can
// warn that they are unmanaged. Cheap poll of the store, no React state per tick.
// Only while connected: reporting the frozen store while the engine is down
// would keep the supervisor's count looking fresh forever and defeat its
// stale-count "check MT5" warning (positionsReport.ts).
if (window.tt) {
  const report = () => {
    const n = positionsToReport(getState());
    if (n !== null) window.tt?.reportPositions(n);
    // Close-app guard: detailed exposure (symbols, missing SL/TP) for the
    // main-process close confirmation; same connected-only freshness rule.
    const guard = closeGuardReport(getState());
    if (guard !== null) window.tt?.reportCloseGuard(guard);
  };
  report();
  setInterval(report, 5000);
}

// Phone/browser through the remote gateway: cache the app shell so it opens fast (never API data).
if (isRemote() && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js')
  .catch((e) => console.warn('[service-worker] registration failed, no offline shell:', e)); // background cache only: no UI state depends on it
