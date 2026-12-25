// App chrome: account status bar (Exness-style), notification centre, theme switch, keyboard
// shortcuts sheet and workspace export / import.
import { useEffect, useMemo, useRef, useState } from 'react';
import { dismissStartup, getState, refreshStartupReport, reopenStartup, setState, setTheme, sounds, toast, useApp, warn } from '../lib/store';
import { api } from '../lib/api';
import { buildLabel, staleWarning, type BuildInfo } from '../lib/buildInfo';
import { startupSummary } from './manageRules';
import { disarmAllOneClick } from './OneClick';
import { hotkeySheetGroup } from './TradeHotkeys';
import { workspaceExportEntries, workspaceImportEntries } from './tradeRules';
import { TiltMeter } from './TiltMeter'; // small eager module; Journal2 would drag the lazy journal into first paint
import { latencyChip } from '../lib/latency';
import { Icon } from './Icon';
import { useDialogFocus } from './dialogFocus';
import { PANEL_COMMANDS } from './navRules';

// ----- bottom status bar: equity, free margin, balance, margin, margin level, total P/L -----
export function DiskGuard() {
  const [disk, setDisk] = useState<{ free_bytes: number; level: string } | null>(null);
  const [diskErr, setDiskErr] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => api('/disk').then((d) => { if (!alive) return;
        if (typeof d?.level === 'string') { setDisk(d); setDiskErr(''); }
        else setDiskErr('the engine answer was unreadable');
      }).catch((e) => { if (alive) setDiskErr(e.message); });
    load(); const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  useEffect(() => {
    // A failed disk check is not "disk fine": one warnings-centre entry
    // (never frontline), replaced in place by key on the next failure.
    if (diskErr) warn(`Disk check could not be loaded (${diskErr}) — free space is unknown, not confirmed fine.`,
      'warn', { source: 'Disk', key: 'disk-unknown' });
  }, [diskErr]);
  useEffect(() => {
    if (!disk || disk.level === 'ok' || disk.level === 'unknown') return;
    const gib = (disk.free_bytes / 1073741824).toFixed(1);
    warn(`Disk ${gib} GiB free${disk.level === 'critical' ? ' — recording stopped' : ''}`,
      disk.level === 'critical' ? 'high' : 'warn', { source: 'Disk', key: 'disk' });
  }, [disk?.level, disk?.free_bytes]);
  return null; // warnings centre only (Boss 2026-12-22)
}

export function StatusBar() {
  const a = useApp((s) => s.accounts[s.activeAccount]);
  const positions = useApp((s) => s.positions[s.activeAccount]);
  const connected = useApp((s) => s.connected);
  // which commit is running (engine /health build stamp); warns if not repo HEAD
  const [build, setBuild] = useState<BuildInfo | null>(null);
  const [buildErr, setBuildErr] = useState('');
  useEffect(() => {
    if (!connected) return;
    let live = true;
    api('/health').then((h) => { if (live) { setBuild(h?.build ?? null); setBuildErr(''); } })
      .catch((e) => { if (live) setBuildErr(e.message); });
    return () => { live = false; };
  }, [connected]);
  const stale = staleWarning(build);
  const buildSpan = <span className={stale ? 'warn' : 'muted'} title={stale ?? (buildErr
    ? `Build check could not be loaded (${buildErr}) — which commit is running is unknown.`
    : 'Commit this build is running (docs/PACKAGING.md)')}>{buildErr && !build ? 'build check failed' : buildLabel(build)}{stale ? ' ⚠ stale' : ''}</span>;
  if (!a) return <footer className="statusbar"><span className="muted">{connected ? 'No account yet' : 'Engine not connected'}</span>{buildSpan}<span className="spacer" /><a className="credit" href="https://github.com/LuxAlgo/Vela" target="_blank" rel="noreferrer">Charts by Vela™ (LuxAlgo)</a></footer>;
  const cur = a.currency ?? '';
  const f = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const pl = (positions || []).reduce((s, p) => s + p.profit, 0);
  const ml = a.margin_level;
  const lat = latencyChip(a.latency);
  return (
    <footer className="statusbar">
      <span>Equity <b>{f(a.equity)} {cur}</b></span>
      <span>Free margin <b>{f(a.margin_free)}</b></span>
      <span>Balance <b>{f(a.balance)}</b></span>
      <span>Margin <b>{f(a.margin)}</b></span>
      <span>Margin level <b className={ml != null && ml < 200 ? 'bad' : ''}>{ml != null ? `${f(ml)}%` : '—'}</b></span>
      {a.leverage ? <span>Leverage <b>1:{a.leverage}</b></span> : null}
      {a.paused_until_ms ? <span className="bad" title="Set in Settings, Risk rules">Paused after {a.loss_streak} losses until {new Date(a.paused_until_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span> : null}
      {a.cooldowns && Object.keys(a.cooldowns).length ? <span className="warn" title="No new order on these symbols until the time shown">Cooldown: {Object.entries(a.cooldowns).map(([k, v]) => `${k} ${new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`).join(', ')}</span> : null}
      <TiltMeter />
      <DiskGuard />
      {lat ? <span title={lat.title}>{lat.text}</span> : null}
      {buildSpan}
      <span className="spacer" />
      <a className="credit" href="https://github.com/LuxAlgo/Vela" target="_blank" rel="noreferrer">Charts by Vela™ (LuxAlgo)</a>
      <span>Total P/L <b className={pl >= 0 ? 'good' : 'bad'}>{pl >= 0 ? '+' : ''}{f(pl)}</b></span>
      <span className={`dot ${connected && a.status === 'connected' ? 'ok' : 'bad'}`} title={a.status} />
    </footer>
  );
}

// ----- notification centre (the bell) ------------------------------------------------------
export function Bell() {
  const list = useApp((s) => s.notifications);
  const unread = useApp((s) => s.unread);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<'all' | 'fill' | 'close' | 'risk' | 'alert' | 'system'>('all');
  const report = useApp((s) => s.startupReport);
  const seen = useApp((s) => s.startupSeen);
  const sum = startupSummary(report);
  const showReport = !!sum && !sum.ok && sum.time > seen; // a newer report than the one dismissed
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    setState({ unread: 0 });
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', off); window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', off); window.removeEventListener('keydown', onKey); };
  }, [open]);
  const shown = list.filter((n) => filter === 'all' || n.kind === filter).slice(0, 100);
  return (
    <div className="bell" ref={ref}>
      <button aria-label="Notifications" title="Notifications" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="bell" />{unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}</button>
      {open && (
        <div className="bell-panel">
          <div className="panel-bar">
            <b>Notifications</b>
            <nav className="tabs">{(['all', 'fill', 'close', 'risk', 'alert', 'system'] as const).map((k) => <button key={k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{k === 'all' ? 'All' : k === 'fill' ? 'Fills' : k === 'close' ? 'Closed' : k === 'risk' ? 'Risk' : k === 'alert' ? 'Alerts' : 'System'}</button>)}</nav>
            <button onClick={() => { localStorage.setItem('tt.notices', '[]'); setState({ notifications: [], unread: 0 }); }}>Clear</button>
          </div>
          {sum && (
            <div className={`notice startup-row ${sum.ok ? 'good' : 'bad'}`}>
              <span className="muted">Start-up check · {new Date(sum.time).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
              <div className="startup-line">{sum.ok ? 'Every account reconciled, nothing to flag' : `${sum.issueCount} ${sum.issueCount === 1 ? 'item needs' : 'items need'} a look`}
                <button onClick={() => { setOpen(false); reopenStartup(); }} disabled={sum.ok}>Details</button></div>
            </div>
          )}
          {shown.length ? shown.map((n) => (
            <div key={n.id} className={`notice ${n.tone}`}><span className="muted">{new Date(n.at).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>{n.text}</div>
          )) : <div className="placeholder">Nothing yet. Fills, closed trades, risk events and alerts show here.</div>}
        </div>
      )}
      {showReport && <StartupReport sum={sum!} />}
    </div>
  );
}

/** What the engine found when it started: positions without a stop loss, trades closed while the app
 * was off, orders with an unknown send result, locks. Closed until a newer report (or Details in the bell). */
function StartupReport({ sum }: { sum: NonNullable<ReturnType<typeof startupSummary>> }) {
  const [busy, setBusy] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, dismissStartup);
  const again = async () => { setBusy(true); await refreshStartupReport(true); setBusy(false); };
  return (
    <div className="modal" onClick={dismissStartup}>
      <div ref={cardRef} tabIndex={-1} className="modal-card wide startup" role="dialog" aria-modal="true" aria-labelledby="startup-h" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar"><b id="startup-h">Start-up check: {sum.issueCount} {sum.issueCount === 1 ? 'item needs' : 'items need'} a look</b><button aria-label="Close" onClick={dismissStartup}>✕</button></div>
        <div className="muted">The engine compared what each broker holds with the journal when it started ({new Date(sum.time).toLocaleString()}).</div>
        {sum.accounts.map((a) => (
          <section key={a.id} className="startup-acc">
            <h4>{a.name} <span className={a.status === 'connected' ? 'chip good' : 'chip bad'}>{a.status}</span></h4>
            {!a.issues.length && <div className="muted">Nothing to flag.</div>}
            {a.noSl.length > 0 && <div><b className="bad">Without a stop loss</b><ul>{a.noSl.map((p) => <li key={p.ticket}>{p.symbol} {p.side} {p.volume} lots, #{p.ticket}</li>)}</ul></div>}
            {a.closedAway > 0 && <div>{a.closedAway} trade{a.closedAway === 1 ? '' : 's'} closed while the app was off; the journal was re-synced.</div>}
            {a.unknown > 0 && <div className="bad">{a.unknown} order{a.unknown === 1 ? '' : 's'} with an unknown send result: new orders on this account wait until they are resolved.</div>}
            {a.outside > 0 && <div>{a.outside} open position{a.outside === 1 ? ' was' : 's were'} not opened from this app.</div>}
            {a.locked && <div className="bad">Locked: {a.locked}</div>}
            {a.issues.filter((i) => i.startsWith('not connected') || i.startsWith('kill switch')).map((i) => <div key={i}>{i}</div>)}
          </section>
        ))}
        <div className="modal-actions">
          <button disabled={busy} onClick={again}>{busy ? 'Checking…' : 'Check again'}</button>
          <button className="primary" onClick={dismissStartup}>Got it</button>
        </div>
      </div>
    </div>
  );
}

// ----- app menu: theme, sounds, shortcuts, export / import ---------------------------------------
export function AppMenu({ onShortcuts }: { onShortcuts: () => void }) {
  const theme = useApp((s) => s.theme);
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [, force] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', off); window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', off); window.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div className="appmenu" ref={ref}>
      <button aria-label="Menu" title="Menu" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}><Icon name="menu" /></button>
      {open && (
        <div className="menu right">
          <button type="button" className="menu-item" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>Theme <span className="muted">{theme === 'dark' ? 'Dark' : 'Light'} <span className="kbd">Alt+T</span></span></button>
          <button type="button" className="menu-item" onClick={() => { sounds.set('alerts', !sounds.alerts); force((x) => x + 1); }}>Sound for alerts <span className="muted">{sounds.alerts ? 'On' : 'Off'}</span></button>
          <button type="button" className="menu-item" onClick={() => { sounds.set('closes', !sounds.closes); force((x) => x + 1); }}>Sound when a trade closes <span className="muted">{sounds.closes ? 'On' : 'Off'}</span></button>
          <div className="menu-sep" />
          <button type="button" className="menu-item" onClick={() => { setOpen(false); onShortcuts(); }}>Keyboard shortcuts <span className="kbd">Ctrl+/</span></button>
          <div className="menu-sep" />
          <button type="button" className="menu-item" aria-expanded={addOpen}
            onClick={() => setAddOpen((v) => !v)}>Add panel <span className="muted">{addOpen ? '▴' : '▾'}</span></button>
          {addOpen && (
            <div className="menu-add-panel" role="group" aria-label="Add panel">
              {PANEL_COMMANDS.map((c) => (
                <button key={c.id} type="button" className="menu-item menu-sub"
                  onClick={() => { setOpen(false); setAddOpen(false);
                    window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: c.panelId, title: c.title } })); }}>
                  {c.title}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="menu-item"
            onClick={() => { setOpen(false); window.dispatchEvent(new CustomEvent('tt:reset-layout')); }}>
            Restore default layout
          </button>
          <div className="menu-sep" />
          <button type="button" className="menu-item" onClick={() => { exportWorkspace(); setOpen(false); }}>Export workspace…</button>
          <button type="button" className="menu-item" onClick={() => file.current?.click()}>Import workspace…</button>
          <input ref={file} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) importWorkspace(f); e.target.value = ''; setOpen(false); }} />
        </div>
      )}
    </div>
  );
}

/** Layouts, chart state and UI preferences: tt.* / vela* keys in this window's storage.
 * Never includes keys, passwords or tokens (those live in the engine's encrypted store) and never
 * a safety switch such as one-click: an imported file must not be able to arm anything. */
export function workspaceSnapshot(): Record<string, string> {
  const all: [string, string | null][] = [];
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i)!; all.push([k, localStorage.getItem(k)]); }
  return workspaceExportEntries(all);
}
function exportWorkspace() {
  const blob = new Blob([JSON.stringify({ app: 'trading-terminal', version: 1, exported_at: new Date().toISOString(), data: workspaceSnapshot() }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `workspace-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Workspace exported', 'good');
}
async function importWorkspace(f: File) {
  try {
    const j = JSON.parse(await f.text());
    if (j?.app !== 'trading-terminal' || !j.data || typeof j.data !== 'object' || Array.isArray(j.data)) throw new Error('not a workspace file from this app');
    const entries = workspaceImportEntries(j.data);
    const dropped = Object.keys(j.data).length - entries.length;
    if (!confirm(`Replace this window's layouts and preferences with ${entries.length} saved items?${dropped ? ` ${dropped} item(s) that are not layouts or preferences (such as one-click switches) are skipped.` : ''} One-click trading is turned off everywhere. The app reloads.`)) return;
    // safety switches are never imported; force them off in this and every other window
    disarmAllOneClick();
    for (const [k, v] of entries) localStorage.setItem(k, v);
    location.reload();
  } catch (e: any) { toast(`Import failed: ${e.message}`, 'bad'); }
}

// ----- keyboard shortcuts sheet ---------------------------------------------------------------
export const SHORTCUTS: [string, [string, string][]][] = [
  ['App', [['Command bar: symbol, timeframe, workspace, actions', 'Ctrl+K'], ['Keyboard shortcuts', 'Ctrl+/'], ['Switch theme', 'Alt+T'], ['Chart workspace', 'Alt+1'], ['Market workspace', 'Alt+2'], ['Quant workspace', 'Alt+3'], ['Order flow workspace', 'Alt+4'], ['Technicals workspace', 'Alt+5'], ['Signals workspace', 'Alt+6'], ['Minimize / expand Positions panel', 'Alt+B'], ['Minimize / expand Order (right) panel to icon rail', 'Alt+O']]],
  ['Chart', [['Change symbol', 'type any letter'], ['Change timeframe', 'type a number'], ['Indicators', '/'], ['Undo / redo', 'Ctrl+Z / Ctrl+Y'], ['Zoom in / out', 'Ctrl+↑ / Ctrl+↓'], ['Step one candle', '← / →'], ['Back to the default view', 'Alt+R'], ['Log scale', 'Alt+L'], ['Set alert', 'Alt+A'], ['Jump to a date', 'Alt+G'], ['Full-size chart in a grid', 'Alt+Enter'], ['Save chart image', 'Alt+Ctrl+S'], ['Draw trend line / rectangle: click anchor, click end (Esc cancels)', 'two clicks'], ['Chart fullscreen / settings / Pine Editor / custom timeframe / session lines', 'chart tab bar buttons']]],
  ['Trading', [['Drag a SL or TP line to move it', 'drag the line'], ['Close a position', '✕ in Positions'], ['Bulk close menu', '▾ beside Close all'], ['One-click Buy / Sell on the chart', 'turn on in Order → One-click'], ['Place a limit / stop order at a chart price (confirm first)', '⊕ Place order on the chart, or Alt+click'], ['Kill switch: block orders and close all', 'Kill (top bar)'], ['Ticket quantity: step lots / risk % (field only, never sends)', 'Alt+= / Alt+-'], ['Ticket quantity: double / halve (field only, never sends)', 'Alt+Shift+= / Alt+Shift+-']]],
  ['Replay', [['Play or pause', 'Shift+↓'], ['One candle ahead', 'Shift+→']]],
];
export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, onClose);
  const groups = useMemo(() => [...SHORTCUTS, hotkeySheetGroup()].map(([g, rows]) => [g, rows.filter(([d, k]) => !q || `${d} ${k}`.toLowerCase().includes(q.toLowerCase()))] as const).filter(([, r]) => r.length), [q]);
  return (
    <div className="modal" onClick={onClose}>
      <div ref={cardRef} tabIndex={-1} className="modal-card shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar"><b>Keyboard shortcuts</b><button aria-label="Close" onClick={onClose}>✕</button></div>
        <input autoFocus placeholder="Search shortcuts" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="shortcut-list">
          {groups.map(([g, rows]) => (
            <section key={g}><h4>{g}</h4>{rows.map(([d, k]) => <div key={d} className="shortcut"><span>{d}</span><span className="kbd">{k}</span></div>)}</section>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Global keys: Ctrl+/ shortcuts, Alt+T theme, Alt+1..6 workspaces. */
export function useGlobalKeys(onWorkspace: (w: string) => void, onShortcuts: () => void) {
  useEffect(() => {
    const ws = ['chart', 'market', 'quant', 'flow', 'tech', 'signals'];
    const k = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); onShortcuts(); }
      else if (e.altKey && e.key.toLowerCase() === 't') { e.preventDefault(); setTheme(getState().theme === 'dark' ? 'light' : 'dark'); }
      else if (e.altKey && /^[1-6]$/.test(e.key)) { e.preventDefault(); onWorkspace(ws[Number(e.key) - 1]!); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onWorkspace, onShortcuts]);
}
