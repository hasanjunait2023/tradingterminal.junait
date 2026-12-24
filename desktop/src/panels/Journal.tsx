// Trade journal: the broker's own closed trades (and imported MT5 statements) with a P/L calendar,
// breakdowns by setup / symbol / time, playbooks with rule checklists, and a per-trade review editor.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, onEvent } from '../lib/api';
import { toast, useApp } from '../lib/store';
import './journal.css';
import { EffCell, EffFacts, MissedTab, ReplayButtons, ReviewTab, ShotStrip } from './Journal2';
import { TiltCard } from './TiltMeter';
import { tradesToCsv } from './journalMetrics';
import { useDialogFocus } from './dialogFocus';
import { PanelState, StaleNote, loadError } from './PanelState';

// ----- types ------------------------------------------------------------------------------------
interface Trade {
  account_id: string; position_id: number; symbol: string; side: string; status: string;
  open_ms: number; close_ms: number | null; avg_entry: number; avg_exit: number | null; volume: number;
  gross?: number; costs?: number; net: number; r_multiple: number | null; mae: number | null; mfe: number | null;
  duration_ms?: number | null;
  setup?: string | null; strategy?: string | null; tags?: string | null; emotion?: string | null; rating?: number | null;
  mistakes?: string | null; notes?: string | null; plan_followed?: number | null; checklist?: string | null;
}
interface Stats { trades?: number; win_rate?: number; net?: number; profit_factor?: number | null; avg_r?: number | null; expectancy?: number; max_drawdown_money?: number }
interface Source { id: string; trades: number; imported: boolean }
interface Playbook { name: string; rules: string[]; notes: string }
interface CalDay { date: string; net: number; trades: number; wins: number; r: number }
interface Calendar { days: CalDay[]; weeks: unknown[]; best_day: number | null; worst_day: number | null; green_days: number; red_days: number }
interface BRow { key: string; trades: number; win_rate?: number; net?: number; profit_factor?: number | null; avg_r?: number | null; expectancy?: number; max_drawdown_money?: number }
type Breakdown = Record<string, BRow[]>;
interface ImportResult { source: string; found: number; added: number; skipped_existing: number; from_ms: number | null; to_ms: number | null }
type Tab = 'trades' | 'calendar' | 'breakdown' | 'playbooks' | 'missed' | 'review';

const TABS: [Tab, string][] = [['trades', 'Trades'], ['calendar', 'Calendar'], ['breakdown', 'Breakdown'], ['review', 'Weekly review'], ['missed', 'Missed'], ['playbooks', 'Playbooks']];
const EMOTIONS = ['calm', 'confident', 'fearful', 'greedy', 'revenge', 'bored', 'tired'];
const MISTAKES = ['moved SL', 'early exit', 'oversized', 'no SL plan', 'chased entry', 'overtraded', 'ignored news'];
const GROUPS: [string, string][] = [['setup', 'Setup'], ['symbol', 'Symbol'], ['weekday', 'Weekday'], ['hour', 'Hour'], ['side', 'Side'], ['plan', 'Plan']];
const PERIODS: [string, string][] = [['month', 'This month'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['year', 'This year'], ['all', 'All time']];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// ----- helpers ----------------------------------------------------------------------------------
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const f2 = (v: unknown) => (fin(v) ? v.toFixed(2) : '—');
const s2 = (v: unknown) => (fin(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}` : '—');
const tone = (v: unknown) => (fin(v) ? (v > 0 ? 'good' : v < 0 ? 'bad' : '') : '');
const pf = (v: unknown, net: unknown) => (fin(v) ? v.toFixed(2) : fin(net) && net > 0 ? '∞' : '—');
const pct = (v: unknown) => (fin(v) ? `${(v * 100).toFixed(2)}%` : '—');
const px = (v: unknown) => (fin(v) ? String(Number(v.toFixed(6))) : '—');
const tz = () => -new Date().getTimezoneOffset();
const pad = (n: number) => String(n).padStart(2, '0');
const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const keyDate = (k: string) => { const [y, m, d] = k.split('-').map(Number); return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1); };
const fmtDT = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const fmtDay = (k: string) => keyDate(k).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const fmtDate = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
function fmtDur(ms: number | null | undefined) {
  if (!fin(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d) return `${d}d ${h % 24}h`;
  if (h) return `${h}h ${m % 60}m`;
  return `${m}m ${s % 60}s`;
}
/** checklist / tags / mistakes arrive as JSON strings (or null); older rows may hold comma text */
function list<T = string>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (typeof v !== 'string' || !v.trim()) return [];
  try { const j = JSON.parse(v); return Array.isArray(j) ? (j as T[]) : []; } catch { return v.split(',').map((x) => x.trim()).filter(Boolean) as T[]; }
}
function localStats(trades: Trade[]): Stats {
  const closed = trades.filter((t) => t.status === 'closed');
  if (!closed.length) return { trades: 0 };
  const wins = closed.filter((t) => t.net > 0), gw = wins.reduce((a, t) => a + t.net, 0);
  const gl = -closed.filter((t) => t.net <= 0).reduce((a, t) => a + t.net, 0);
  const rs = closed.map((t) => t.r_multiple).filter(fin);
  let eq = 0, peak = 0, dd = 0;
  for (const t of [...closed].sort((a, b) => (a.close_ms ?? 0) - (b.close_ms ?? 0))) { eq += t.net; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  const net = closed.reduce((a, t) => a + t.net, 0);
  return { trades: closed.length, win_rate: wins.length / closed.length, net, profit_factor: gl > 0 ? gw / gl : null,
    avg_r: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null, expectancy: net / closed.length, max_drawdown_money: dd };
}
/** raw bytes to base64 in chunks, so a large UTF-16 report never overflows the call stack */
function toBase64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function periodRange(p: string): [number, number] {
  const now = new Date(), end = now.getTime() + 86_400_000;
  if (p === 'month') return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), end];
  if (p === 'year') return [new Date(now.getFullYear(), 0, 1).getTime(), end];
  if (p === '30' || p === '90') return [now.getTime() - Number(p) * 86_400_000, end];
  return [0, end];
}
const Star = () => <svg className="jr-star" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 2.6l2.9 6 6.6.8-4.9 4.5 1.3 6.5L12 17.2l-5.9 3.2 1.3-6.5L2.5 9.4l6.6-.8z" /></svg>;
const onEnter = (fn: () => void) => (e: ReactKeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } };

// ----- panel ------------------------------------------------------------------------------------
export function Journal() {
  const active = useApp((s) => s.activeAccount);
  const accounts = useApp((s) => s.accounts);
  const [tab, setTab] = useState<Tab>('trades');
  const [picked, setPicked] = useState(''); // '' follows the active account
  const source = picked || active;
  const [sources, setSources] = useState<Source[]>([]);
  const [books, setBooks] = useState<Playbook[]>([]);
  const [day, setDay] = useState<string | null>(null);
  const [month, setMonth] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [rev, setRev] = useState(0);
  const [importing, setImporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const reload = () => setRev((r) => r + 1);

  // Sources and playbooks fail independently, so each keeps its own error:
  // a shared one let a sources success clear a playbooks failure (and the
  // playbooks load never re-ran on Retry). Retry bumps metaRev, which
  // refetches both; rev alone (trade closed, sync) refetches sources only.
  const [sourcesErr, setSourcesErr] = useState('');
  const [booksErr, setBooksErr] = useState('');
  const [metaRev, setMetaRev] = useState(0);
  const retryMeta = () => setMetaRev((r) => r + 1);
  useEffect(() => { api<Source[]>('/journal/sources')
    .then((s) => { setSources(Array.isArray(s) ? s : []); setSourcesErr(''); })
    .catch((e) => setSourcesErr(loadError('Journal sources', e))); }, [rev, metaRev]);
  useEffect(() => { api<Playbook[]>('/journal/playbooks')
    .then((b) => { setBooks(Array.isArray(b) ? b : []); setBooksErr(''); })
    .catch((e) => setBooksErr(loadError('Journal playbooks', e))); }, [metaRev]);
  useEffect(() => onEvent((e) => { if (e.type === 'trade_closed') reload(); }), []);

  const options = useMemo(() => {
    const out: { id: string; label: string; group: 'live' | 'import' }[] = [];
    const seen = new Set<string>();
    for (const a of Object.values(accounts)) { out.push({ id: a.id, label: a.name || a.id, group: 'live' }); seen.add(a.id); }
    for (const s of sources) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ id: s.id, label: s.imported ? s.id.replace(/^import:/, '') : s.id, group: s.imported ? 'import' : 'live' });
    }
    if (source && !seen.has(source)) out.push({ id: source, label: source.replace(/^import:/, ''), group: source.startsWith('import:') ? 'import' : 'live' });
    return out;
  }, [accounts, sources, source]);
  const count = (id: string) => sources.find((s) => s.id === id)?.trades;
  const pick = (id: string) => { setPicked(id === active ? '' : id); setDay(null); };

  async function sync() {
    setSyncing(true);
    try {
      const r = await api<Record<string, unknown>>('/journal/sync', { json: {} });
      const n = Object.keys(r || {}).length;
      toast(n ? `Broker history re-read for ${n} account${n > 1 ? 's' : ''}` : 'No connected account to sync', n ? 'good' : 'info');
      reload();
    } catch (e: any) { toast(`Sync failed: ${e.message}`, 'bad'); } finally { setSyncing(false); }
  }

  function imported(r: ImportResult) {
    setPicked(r.source);
    setDay(null);
    if (r.to_ms) { const d = new Date(r.to_ms); setMonth({ y: d.getFullYear(), m: d.getMonth() }); }
    setTab('trades');
    reload();
  }

  return (
    <div className="journal">
      {sourcesErr && <StaleNote message={`${sourcesErr} Imported statements may be missing from the Source list.`} onRetry={retryMeta} />}
      {booksErr && <StaleNote message={`${booksErr} Playbooks may be missing from the Playbooks tab and the trade editor.`} onRetry={retryMeta} />}
      <div className="panel-bar wrap jr-head">
        <nav className="tabs" role="tablist" aria-label="Journal views">
          {TABS.map(([k, label]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{label}</button>
          ))}
        </nav>
        <label className="inline">Source
          <select aria-label="Journal source" value={source} onChange={(e) => pick(e.target.value)}>
            {!options.length && <option value="">No accounts</option>}
            {options.some((o) => o.group === 'live') && (
              <optgroup label="Accounts">
                {options.filter((o) => o.group === 'live').map((o) => <option key={o.id} value={o.id}>{o.label}{o.id === active ? ' (active)' : ''}{count(o.id) != null ? ` · ${count(o.id)}` : ''}</option>)}
              </optgroup>
            )}
            {options.some((o) => o.group === 'import') && (
              <optgroup label="Imported statements">
                {options.filter((o) => o.group === 'import').map((o) => <option key={o.id} value={o.id}>{o.label}{count(o.id) != null ? ` · ${count(o.id)}` : ''}</option>)}
              </optgroup>
            )}
          </select>
        </label>
        <span className="jr-spacer" />
        <button onClick={sync} disabled={syncing} title="Re-read closed deals from the broker">{syncing ? 'Syncing…' : 'Sync'}</button>
        <button onClick={() => setImporting(true)}>Import statement</button>
      </div>
      <div className="jr-body" role="tabpanel" aria-label={TABS.find((t) => t[0] === tab)?.[1]}>
        {tab === 'trades' && <TradesTab source={source} rev={rev} day={day} clearDay={() => setDay(null)} books={books} onSaved={reload} />}
        {tab === 'calendar' && <CalendarTab source={source} rev={rev} month={month} setMonth={setMonth} pickDay={(d) => { setDay(d); setTab('trades'); }} />}
        {tab === 'breakdown' && <BreakdownTab source={source} rev={rev} />}
        {tab === 'playbooks' && <PlaybooksTab books={books} onSaved={setBooks} />}
        {tab === 'missed' && <MissedTab source={source} books={books} Modal={Modal} />}
        {tab === 'review' && <ReviewTab source={source} />}
      </div>
      {importing && <ImportModal onClose={() => setImporting(false)} onImported={imported} />}
    </div>
  );
}

// ----- trades -----------------------------------------------------------------------------------
function TradesTab({ source, rev, day, clearDay, books, onSaved }: { source: string; rev: number; day: string | null; clearDay: () => void; books: Playbook[]; onSaved: () => void }) {
  const [data, setData] = useState<{ trades: Trade[]; stats: Stats }>({ trades: [], stats: {} });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);
  const [edit, setEdit] = useState<Trade | null>(null);
  useEffect(() => {
    if (!source) { setLoading(false); return; }
    let live = true;
    setLoading(true);
    api<{ trades: Trade[]; stats: Stats }>(`/journal/trades?account_id=${encodeURIComponent(source)}&limit=2000`)
      .then((d) => { if (live) { setData({ trades: d.trades || [], stats: d.stats || {} }); setErr(''); } })
      .catch((e) => { if (live) setErr(loadError('Journal trades', e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [source, rev, retry]);

  const rows = useMemo(() => (day ? data.trades.filter((t) => t.close_ms && dayKey(t.close_ms) === day) : data.trades), [data, day]);
  const s = day ? localStats(rows) : data.stats;
  return (
    <>
      {!day && source && <TiltCard source={source} />}
      <div className="jr-stats" aria-live="polite">
        {day && <button className="jr-chip on" onClick={clearDay} aria-label={`Clear day filter ${fmtDay(day)}`}>{fmtDay(day)} <span aria-hidden>✕</span></button>}
        <span>Trades <b>{s.trades ?? 0}</b></span>
        <span>Win <b>{pct(s.win_rate)}</b></span>
        <span>PF <b>{pf(s.profit_factor, s.net)}</b></span>
        <span>Avg R <b className={tone(s.avg_r)}>{f2(s.avg_r)}</b></span>
        <span>Expectancy <b className={tone(s.expectancy)}>{s2(s.expectancy)}</b></span>
        <span>Net <b className={tone(s.net)}>{s2(s.net ?? 0)}</b></span>
        <span>Max DD <b>{f2(s.max_drawdown_money ?? 0)}</b></span>
        <button disabled={!rows.length} onClick={() => {
          const blob = new Blob([tradesToCsv(rows)], { type: 'text/csv' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `journal-${source.replace(/[^A-Za-z0-9_-]/g, '_')}-${new Date().toISOString().slice(0, 10)}.csv`;
          a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        }}>Export CSV</button>
      </div>
      {err && !rows.length && <PanelState message={`${err} An empty list here does not mean you have no closed trades.`} onRetry={() => setRetry((r) => r + 1)} />}
      {err && rows.length > 0 && <StaleNote message={`${err} Showing the last loaded trades.`} onRetry={() => setRetry((r) => r + 1)} />}
      <div className="jr-scroll">
      <table className="jr-trades">
        <thead><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Lot</th><th>Entry</th><th>Exit</th><th>Net</th><th>R</th><th title="Worst open loss during the trade (money)">MAE</th><th title="Best open profit during the trade (money)">MFE</th><th title="Share of the best open profit the exit kept">Kept</th><th>Held</th><th>Setup</th><th>Playbook</th><th>Rating</th></tr></thead>
        <tbody>
          {rows.map((t) => (
            <tr key={`${t.account_id}|${t.position_id}`} className="clickable" tabIndex={0} onClick={() => setEdit(t)} onKeyDown={onEnter(() => setEdit(t))}
              aria-label={`${t.symbol} ${t.side} net ${f2(t.net)}, open the review`}>
              <td>{t.status === 'open' ? <span className="muted">open</span> : fmtDT(t.close_ms)}</td><td>{t.symbol}</td><td className={t.side}>{t.side}</td><td>{t.volume}</td>
              <td>{px(t.avg_entry)}</td><td>{px(t.avg_exit)}</td><td className={tone(t.net)}>{s2(t.net)}</td>
              <td className={tone(t.r_multiple)}>{f2(t.r_multiple)}</td><td>{f2(t.mae)}</td><td>{f2(t.mfe)}</td><EffCell t={t} />
              <td>{fmtDur(t.duration_ms ?? (t.close_ms ? t.close_ms - t.open_ms : null))}</td>
              <td className="jr-text">{t.setup || ''}</td><td className="jr-text">{t.strategy || ''}</td>
              <td className="jr-stars">{t.rating ? <span role="img" aria-label={`${t.rating} of 5`}>{Array.from({ length: Math.min(5, t.rating) }, (_, i) => <Star key={i} />)}</span> : ''}</td>
            </tr>
          ))}
          {!rows.length && (
            <tr><td colSpan={15} className="muted jr-empty">
              {loading ? 'Loading…' : err ? 'Trades could not be loaded.' : day ? 'No trades closed on this day.' : source.startsWith('import:') ? 'This statement holds no closed positions.' : "Closed trades appear here within seconds, from the broker's own history. Import an MT5 statement to review older trades."}
            </td></tr>
          )}
        </tbody>
      </table>
      </div>
      {edit && <TradeEditor trade={edit} books={books} onClose={(saved) => { setEdit(null); if (saved) onSaved(); }} />}
    </>
  );
}

// ----- calendar ---------------------------------------------------------------------------------
function CalendarTab({ source, rev, month, setMonth, pickDay }: { source: string; rev: number; month: { y: number; m: number }; setMonth: (m: { y: number; m: number }) => void; pickDay: (d: string) => void }) {
  const [cal, setCal] = useState<Calendar | null>(null);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);
  const first = new Date(month.y, month.m, 1);
  useEffect(() => {
    if (!source) return;
    let live = true;
    const from = new Date(month.y, month.m, 1).getTime(), to = new Date(month.y, month.m + 1, 1).getTime() - 1;
    api<Calendar>(`/journal/calendar?from_ms=${from}&to_ms=${to}&account_id=${encodeURIComponent(source)}&tz_min=${tz()}`)
      .then((c) => { if (live) { setCal(c); setErr(''); } }).catch((e) => { if (live) setErr(loadError('Journal calendar', e)); });
    return () => { live = false; };
  }, [source, rev, month.y, month.m, retry]);

  const byDate = useMemo(() => new Map((cal?.days || []).map((d) => [d.date, d])), [cal]);
  const maxAbs = Math.max(1e-9, ...(cal?.days || []).map((d) => Math.abs(d.net)));
  const weeks = useMemo(() => {
    const f = new Date(month.y, month.m, 1);
    const cur = new Date(month.y, month.m, 1 - ((f.getDay() + 6) % 7));
    const out: Date[][] = [];
    do {
      const row: Date[] = [];
      for (let i = 0; i < 7; i++) { row.push(new Date(cur)); cur.setDate(cur.getDate() + 1); }
      out.push(row);
    } while (cur.getMonth() === month.m && cur.getFullYear() === month.y);
    return out;
  }, [month.y, month.m]);
  const days = cal?.days || [];
  const net = days.reduce((a, d) => a + d.net, 0), trades = days.reduce((a, d) => a + d.trades, 0), r = days.reduce((a, d) => a + d.r, 0);
  const today = dayKey(Date.now());
  const shift = (n: number) => { const d = new Date(month.y, month.m + n, 1); setMonth({ y: d.getFullYear(), m: d.getMonth() }); };
  const title = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const bg = (v: number) => {
    if (!v) return undefined;
    const p = Math.round(12 + 46 * Math.min(1, Math.abs(v) / maxAbs));
    return { background: `color-mix(in srgb, var(${v > 0 ? '--good' : '--bad'}) ${p}%, transparent)` };
  };

  return (
    <div className="jr-pad">
      <div className="jr-cal-nav">
        <button aria-label="Previous month" title="Previous month" onClick={() => shift(-1)}>‹</button>
        <h3 className="jr-month" aria-live="polite">{title}</h3>
        <button aria-label="Next month" title="Next month" onClick={() => shift(1)}>›</button>
        <button onClick={() => { const d = new Date(); setMonth({ y: d.getFullYear(), m: d.getMonth() }); }}>This month</button>
      </div>
      {err && !cal && <PanelState message={`${err} The month's P/L calendar appears here once the journal loads.`} onRetry={() => setRetry((r) => r + 1)} />}
      {err && cal && <StaleNote message={`${err} Showing the last loaded month.`} onRetry={() => setRetry((r) => r + 1)} />}
      <div className="metric-grid jr-cards">
        <div><span>Month net</span><b className={tone(net)}>{s2(net)}</b></div>
        <div><span>Trades</span><b>{trades}</b></div>
        <div><span>Total R</span><b className={tone(r)}>{f2(r)}</b></div>
        <div><span>Green / red days</span><b><span className="good">{cal?.green_days ?? 0}</span> / <span className="bad">{cal?.red_days ?? 0}</span></b></div>
        <div><span>Best day</span><b className={tone(cal?.best_day)}>{s2(cal?.best_day)}</b></div>
        <div><span>Worst day</span><b className={tone(cal?.worst_day)}>{s2(cal?.worst_day)}</b></div>
      </div>
      <div className="jr-cal" role="grid" aria-label={`P/L calendar, ${title}`}>
        <div className="jr-cal-row jr-cal-headrow" role="row">
          {WEEKDAYS.map((w) => <div key={w} role="columnheader" className="jr-cal-h">{w}</div>)}
          <div role="columnheader" className="jr-cal-h wk">Week</div>
        </div>
        {weeks.map((row, i) => {
          const wd = row.filter((d) => d.getMonth() === month.m).map((d) => byDate.get(dayKey(d.getTime()))).filter((x): x is CalDay => !!x);
          const wNet = wd.reduce((a, d) => a + d.net, 0), wTr = wd.reduce((a, d) => a + d.trades, 0);
          return (
            <div key={i} className="jr-cal-row" role="row">
              {row.map((d) => {
                const k = dayKey(d.getTime());
                if (d.getMonth() !== month.m) return <div key={k} role="gridcell" className="jr-day out" aria-hidden="true"><span className="jr-dnum">{d.getDate()}</span></div>;
                const x = byDate.get(k);
                const label = `${fmtDay(k)}: ${x ? `${s2(x.net)}, ${x.trades} trade${x.trades === 1 ? '' : 's'}, ${f2(x.r)}R` : 'no trades'}`;
                return (
                  <div key={k} role="gridcell" className="jr-cell">
                    <button className={`jr-day${x ? ' has' : ''}${k === today ? ' today' : ''}`} data-date={k} style={x ? bg(x.net) : undefined} aria-label={label} title={x ? `${label}. Show these trades` : label}
                      disabled={!x} onClick={() => pickDay(k)}>
                      <span className="jr-dnum">{d.getDate()}</span>
                      {x && <>
                        <b className={`jr-dnet ${tone(x.net)}`}>{s2(x.net)}</b>
                        <small>{x.trades} trade{x.trades === 1 ? '' : 's'} · {f2(x.r)}R</small>
                      </>}
                    </button>
                  </div>
                );
              })}
              <div role="gridcell" className="jr-week" aria-label={`Week total ${s2(wNet)}, ${wTr} trades`}>
                <span className="jr-dnum">Week {i + 1}</span>
                {wTr ? <><b className={tone(wNet)}>{s2(wNet)}</b><small>{wTr} trade{wTr === 1 ? '' : 's'} · {wd.length} day{wd.length === 1 ? '' : 's'}</small></> : <small className="muted">—</small>}
              </div>
            </div>
          );
        })}
      </div>
      {!days.length && cal && <div className="muted jr-note">No closed trades in {title}. Use ‹ › to move between months.</div>}
    </div>
  );
}

// ----- breakdown --------------------------------------------------------------------------------
function BreakdownTab({ source, rev }: { source: string; rev: number }) {
  const [group, setGroup] = useState('setup');
  const [period, setPeriod] = useState('all');
  const [data, setData] = useState<Breakdown | null>(null);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!source) return;
    let live = true;
    const [from, to] = periodRange(period);
    api<Breakdown>(`/journal/breakdown?from_ms=${from}&to_ms=${to}&account_id=${encodeURIComponent(source)}&tz_min=${tz()}`)
      .then((d) => { if (live) { setData(d); setErr(''); } }).catch((e) => { if (live) setErr(loadError('Breakdown', e)); });
    return () => { live = false; };
  }, [source, rev, period, retry]);
  const rows = data?.[group] || [];
  const maxAbs = Math.max(1e-9, ...rows.map((r) => Math.abs(r.net ?? 0)));
  const gLabel = GROUPS.find((g) => g[0] === group)?.[1] ?? group;
  return (
    <div className="jr-pad">
      <div className="jr-toolbar">
        <div className="seg small jr-seg" role="radiogroup" aria-label="Group by">
          {GROUPS.map(([k, label]) => <button key={k} role="radio" aria-checked={group === k} className={group === k ? 'on' : ''} onClick={() => setGroup(k)}>{label}</button>)}
        </div>
        <label className="inline">Period
          <select value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period">
            {PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
      </div>
      {err && !data && <PanelState message={`${err} Breakdowns appear here once the journal loads.`} onRetry={() => setRetry((r) => r + 1)} />}
      {err && data && <StaleNote message={`${err} Showing the last loaded breakdown.`} onRetry={() => setRetry((r) => r + 1)} />}
      <table className="jr-break">
        <thead><tr><th>{gLabel}</th><th>Trades</th><th>Win %</th><th>Net</th><th>PF</th><th>Avg R</th><th>Expectancy</th><th className="jr-barcol">Net P/L</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const n = r.net ?? 0, w = (Math.abs(n) / maxAbs) * 50;
            return (
              <tr key={r.key}>
                <td className="jr-text">{r.key}</td><td>{r.trades}</td><td>{pct(r.win_rate)}</td><td className={tone(n)}>{s2(n)}</td>
                <td>{pf(r.profit_factor, n)}</td><td className={tone(r.avg_r)}>{f2(r.avg_r)}</td><td className={tone(r.expectancy)}>{s2(r.expectancy)}</td>
                <td className="jr-barcol"><div className="jr-bar" role="img" aria-label={`net ${s2(n)}`}>
                  <div className={n >= 0 ? 'pos' : 'neg'} style={n >= 0 ? { left: '50%', width: `${w}%` } : { right: '50%', width: `${w}%` }} />
                </div></td>
              </tr>
            );
          })}
          {!rows.length && <tr><td colSpan={8} className="muted jr-empty">{err && !data ? 'Breakdown could not be loaded.' : data ? 'No closed trades in this period.' : 'Loading…'}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

// ----- playbooks --------------------------------------------------------------------------------
function PlaybooksTab({ books, onSaved }: { books: Playbook[]; onSaved: (b: Playbook[]) => void }) {
  const [draft, setDraft] = useState<Playbook[]>(books);
  const [sel, setSel] = useState(0);
  const [newRule, setNewRule] = useState('');
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(books);
  const wasDirty = useRef(dirty);
  wasDirty.current = dirty;
  useEffect(() => { if (!wasDirty.current) setDraft(books); }, [books]);
  const cur = draft[sel];
  const patch = (p: Partial<Playbook>) => setDraft((d) => d.map((b, i) => (i === sel ? { ...b, ...p } : b)));
  const names = draft.map((b) => b.name.trim().toLowerCase());
  const problem = draft.some((b) => !b.name.trim()) ? 'Every playbook needs a name.'
    : names.some((n, i) => names.indexOf(n) !== i) ? 'Two playbooks have the same name.'
      : draft.some((b) => b.rules.length > 20) ? 'A playbook holds at most 20 rules.' : '';

  function add() {
    let n = draft.length + 1, name = `Playbook ${n}`;
    while (names.includes(name.toLowerCase())) name = `Playbook ${++n}`;
    setDraft((d) => [...d, { name, rules: [], notes: '' }]);
    setSel(draft.length);
    setNewRule('');
  }
  function remove() {
    if (!cur || !confirm(`Delete the playbook "${cur.name}"? Trades keep the name they were tagged with.`)) return;
    setDraft((d) => d.filter((_, i) => i !== sel));
    setSel((s) => Math.max(0, s - 1));
  }
  function addRule() {
    const r = newRule.trim();
    if (!r || !cur) return;
    if (cur.rules.length >= 20) { toast('A playbook holds at most 20 rules', 'bad'); return; }
    patch({ rules: [...cur.rules, r] });
    setNewRule('');
  }
  async function save() {
    const clean = draft.map((b) => ({ name: b.name.trim().slice(0, 60), rules: b.rules.map((r) => r.trim()).filter(Boolean), notes: b.notes.slice(0, 2000) }));
    setSaving(true);
    try {
      await api('/journal/playbooks', { method: 'PUT', json: clean });
      setDraft(clean);
      onSaved(clean);
      toast('Playbooks saved', 'good');
    } catch (e: any) { toast(`Playbooks: ${e.message}`, 'bad'); } finally { setSaving(false); }
  }

  return (
    <div className="jr-books">
      <aside className="jr-book-list">
        <ul role="listbox" aria-label="Playbooks">
          {draft.map((b, i) => (
            <li key={i} role="option" aria-selected={i === sel} tabIndex={0} className={i === sel ? 'on' : ''} onClick={() => setSel(i)} onKeyDown={onEnter(() => setSel(i))}>
              <b>{b.name || <span className="muted">(no name)</span>}</b><small className="muted">{b.rules.length} rule{b.rules.length === 1 ? '' : 's'}</small>
            </li>
          ))}
          {!draft.length && <li className="muted jr-note">No playbooks yet. A playbook is a setup you trade, with entry rules you tick on each trade.</li>}
        </ul>
        <div className="jr-book-actions">
          <button onClick={add}>New playbook</button>
          <button className="primary" disabled={!dirty || !!problem || saving} onClick={save}>{saving ? 'Saving…' : 'Save playbooks'}</button>
        </div>
        {problem && <div className="bad jr-note" role="alert">{problem}</div>}
        {dirty && !problem && <div className="warn jr-note">Unsaved changes</div>}
      </aside>
      {cur ? (
        <section className="jr-book-edit" aria-label={`Edit playbook ${cur.name}`}>
          <label>Name<input value={cur.name} maxLength={60} onChange={(e) => patch({ name: e.target.value })} /></label>
          <fieldset className="jr-rules">
            <legend>Rules ({cur.rules.length}/20)</legend>
            {cur.rules.length > 0 && <ol>
              {cur.rules.map((r, i) => (
                <li key={i}>
                  <input aria-label={`Rule ${i + 1}`} value={r} onChange={(e) => patch({ rules: cur.rules.map((x, j) => (j === i ? e.target.value : x)) })} />
                  <button className="x" aria-label={`Remove rule ${i + 1}`} title="Remove rule" onClick={() => patch({ rules: cur.rules.filter((_, j) => j !== i) })}>✕</button>
                </li>
              ))}
            </ol>}
            <div className="jr-addrule">
              <input aria-label="New rule" placeholder="e.g. Price swept the Asian high" value={newRule} onChange={(e) => setNewRule(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addRule(); } }} />
              <button onClick={addRule} disabled={!newRule.trim()}>Add rule</button>
            </div>
          </fieldset>
          <label>Notes<textarea rows={4} maxLength={2000} value={cur.notes} onChange={(e) => patch({ notes: e.target.value })} placeholder="When it works, when to skip it, how to manage it…" /></label>
          <div><button className="danger" onClick={remove}>Delete playbook</button></div>
        </section>
      ) : <section className="jr-book-edit muted">Create a playbook to list its rules.</section>}
    </div>
  );
}

// ----- shared modal shell -----------------------------------------------------------------------
let dlgSeq = 0;
function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [id] = useState(() => `jr-dlg-${++dlgSeq}`);
  useDialogFocus(ref, onClose); // trap + Escape + return focus, same as every modal
  useEffect(() => { // first field in the body, not the close button
    (ref.current?.querySelector('.jr-modal-body input, .jr-modal-body select, .jr-modal-body textarea, .jr-modal-body button') as HTMLElement | null)?.focus();
  }, []);
  return createPortal(
    <div className="modal jr-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} tabIndex={-1} className={`modal-card jr-modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={id}>
        <div className="jr-modal-head"><h3 id={id}>{title}</h3><button className="x" aria-label="Close" title="Close" onClick={onClose}>✕</button></div>
        <div className="jr-modal-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

// ----- import -----------------------------------------------------------------------------------
function ImportModal({ onClose, onImported }: { onClose: () => void; onImported: (r: ImportResult) => void }) {
  const [label, setLabel] = useState('');
  const [offset, setOffset] = useState('0');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [res, setRes] = useState<ImportResult | null>(null);
  const off = Number(offset);
  const valid = !!label.trim() && !!file && offset.trim() !== '' && Number.isFinite(off) && off >= -12 && off <= 14;

  async function run() {
    if (!file || !valid) return;
    if (file.size > 15 * 1024 * 1024) { setErr('The file is larger than 15 MB. Export a shorter date range from MT5.'); return; }
    setBusy(true); setErr('');
    try {
      const buf = await new Promise<ArrayBuffer>((ok, bad) => {
        const fr = new FileReader();
        fr.onload = () => ok(fr.result as ArrayBuffer);
        fr.onerror = () => bad(fr.error ?? new Error('could not read the file'));
        fr.readAsArrayBuffer(file);
      });
      const r = await api<ImportResult>('/journal/import', { json: { label: label.trim().slice(0, 60), content_b64: toBase64(buf), server_utc_offset_h: off } });
      setRes(r);
      onImported(r);
      toast(`Imported ${r.added} trade${r.added === 1 ? '' : 's'} from ${file.name}`, 'good');
    } catch (e: any) { setErr(e.message || String(e)); } finally { setBusy(false); }
  }

  return (
    <Modal title="Import MT5 statement" onClose={onClose}>
      {!res ? <form className="jr-import" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <p className="muted jr-note">In MT5 open the History tab, right-click, choose Report and save it as HTML (or export CSV). Each position becomes a journal trade; importing the same file again adds nothing twice.</p>
        <label>Label<input value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} placeholder="Exness 1234 December" required /></label>
        <label>Server time offset from UTC (hours)
          <input type="number" min={-12} max={14} step={0.5} value={offset} onChange={(e) => setOffset(e.target.value)} aria-describedby="jr-off-help" />
          <small id="jr-off-help" className="muted">Exness servers run on UTC, so 0. Many other brokers use +2 or +3.</small>
        </label>
        <label>Statement file<input type="file" accept=".html,.htm,.csv" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setErr(''); }} /></label>
        {err && <div className="bad jr-note" role="alert">Import failed: {err}</div>}
        <div className="modal-actions"><button type="button" onClick={onClose}>Cancel</button><button type="submit" className="primary" disabled={!valid || busy}>{busy ? 'Importing…' : 'Import'}</button></div>
      </form> : <>
        <div className="metric-grid jr-import-res" role="status">
          <div><span>Found</span><b data-k="found">{res.found}</b></div>
          <div><span>Added</span><b data-k="added" className={res.added ? 'good' : ''}>{res.added}</b></div>
          <div><span>Already there</span><b data-k="skipped">{res.skipped_existing}</b></div>
        </div>
        <p className="jr-note">Trades from <b>{fmtDate(res.from_ms)}</b> to <b>{fmtDate(res.to_ms)}</b>. The journal now shows the source <b>{res.source.replace(/^import:/, '')}</b>.</p>
        <div className="modal-actions"><button className="primary" onClick={onClose}>Done</button></div>
      </>}
    </Modal>
  );
}

// ----- trade review editor ----------------------------------------------------------------------
function TradeEditor({ trade, books, onClose }: { trade: Trade; books: Playbook[]; onClose: (saved: boolean) => void }) {
  const [setup, setSetup] = useState(trade.setup ?? '');
  const [strategy, setStrategy] = useState(trade.strategy ?? '');
  const [checklist, setChecklist] = useState<number[]>(() => list<number>(trade.checklist).map(Number).filter(Number.isInteger));
  const [plan, setPlan] = useState<number | null>(trade.plan_followed ?? null);
  const [emotion, setEmotion] = useState(trade.emotion ?? '');
  const [mistakes, setMistakes] = useState<string[]>(() => list(trade.mistakes));
  const [tags, setTags] = useState(() => list(trade.tags).join(', '));
  const [rating, setRating] = useState<number | null>(trade.rating ?? null);
  const [notes, setNotes] = useState(trade.notes ?? '');
  const [busy, setBusy] = useState(false);
  const book = books.find((b) => b.name === strategy);
  const dur = trade.duration_ms ?? (trade.close_ms ? trade.close_ms - trade.open_ms : null);
  const met = book ? checklist.filter((i) => i < book.rules.length).length : 0;

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/journal/${encodeURIComponent(trade.account_id)}/${trade.position_id}`, {
        method: 'PUT',
        json: {
          setup: setup.trim(), strategy, checklist: book ? checklist.filter((i) => i < book.rules.length).sort((a, b) => a - b) : [],
          plan_followed: plan, emotion: emotion || null, mistakes, rating, notes,
          tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
        },
      });
      toast('Journal saved', 'good');
      window.dispatchEvent(new Event('tt-journal-saved'));
      onClose(true);
    } catch (e: any) { toast(`Journal: ${e.message}`, 'bad'); setBusy(false); }
  }
  const toggle = <T,>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);

  return (
    <Modal title={`${trade.symbol} ${trade.side} · ${fmtDT(trade.close_ms ?? trade.open_ms)}`} onClose={() => onClose(false)} wide>
      <div className="metric-grid jr-facts" aria-label="Trade facts">
        <div><span>Net</span><b className={tone(trade.net)}>{s2(trade.net)}</b></div>
        <div><span>R multiple</span><b className={tone(trade.r_multiple)}>{f2(trade.r_multiple)}</b></div>
        <div><span>MAE</span><b>{f2(trade.mae)}</b></div>
        <div><span>MFE</span><b>{f2(trade.mfe)}</b></div>
        <div><span>Held</span><b>{fmtDur(dur)}</b></div>
      </div>
      <div className="muted jr-sub">{trade.volume} lot · entry {px(trade.avg_entry)} → exit {px(trade.avg_exit)} · opened {fmtDT(trade.open_ms)}{trade.account_id.startsWith('import:') ? ` · ${trade.account_id.replace(/^import:/, '')}` : ''}</div>
      <EffFacts t={trade} />
      <div className="jx-editor-tools"><ReplayButtons t={trade} onOpened={() => onClose(false)} /></div>
      <ShotStrip t={trade} />
      <div className="form-grid jr-form" onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); } }}>
        <label>Setup<input list="jr-setups" value={setup} onChange={(e) => setSetup(e.target.value)} placeholder="London ORB, liquidity sweep…" /></label>
        <datalist id="jr-setups">{books.map((b) => <option key={b.name} value={b.name} />)}</datalist>
        <label>Playbook
          <select value={strategy} onChange={(e) => { setStrategy(e.target.value); setChecklist([]); }}>
            <option value="">None</option>
            {books.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            {strategy && !book && <option value={strategy}>{strategy} (not in playbooks)</option>}
          </select>
        </label>
        {book && (
          <fieldset className="span2 jr-check">
            <legend>{book.name} rules · {met}/{book.rules.length} met</legend>
            {book.rules.map((r, i) => (
              <label key={i} className="jr-checkrow"><input type="checkbox" checked={checklist.includes(i)} onChange={() => setChecklist((c) => toggle(c, i))} /> <span>{r}</span></label>
            ))}
            {!book.rules.length && <span className="muted">This playbook has no rules yet. Add them in the Playbooks tab.</span>}
          </fieldset>
        )}
        <div className="jr-field">
          <span id="jr-plan-l">Plan followed</span>
          <div className="seg small" role="radiogroup" aria-labelledby="jr-plan-l">
            {([[1, 'Yes'], [0, 'No'], [null, 'Not marked']] as [number | null, string][]).map(([v, l]) => (
              <button key={l} type="button" role="radio" aria-checked={plan === v} className={plan === v ? 'on' : ''} onClick={() => setPlan(v)}>{l}</button>
            ))}
          </div>
        </div>
        <label>Emotion
          <select value={emotion} onChange={(e) => setEmotion(e.target.value)}>
            <option value="">—</option>
            {EMOTIONS.map((x) => <option key={x} value={x}>{x}</option>)}
            {emotion && !EMOTIONS.includes(emotion) && <option value={emotion}>{emotion}</option>}
          </select>
        </label>
        <div className="jr-field span2">
          <span id="jr-mis-l">Mistakes</span>
          <div className="chips" role="group" aria-labelledby="jr-mis-l">
            {[...MISTAKES, ...mistakes.filter((m) => !MISTAKES.includes(m))].map((m) => (
              <button key={m} type="button" aria-pressed={mistakes.includes(m)} className={`jr-chip${mistakes.includes(m) ? ' on mistake' : ''}`} onClick={() => setMistakes((x) => toggle(x, m))}>{m}</button>
            ))}
          </div>
        </div>
        <div className="jr-field">
          <span id="jr-rate-l">Rating</span>
          <div className="jr-rating" role="radiogroup" aria-labelledby="jr-rate-l">
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} type="button" role="radio" aria-checked={rating === n} aria-label={`${n} of 5`} className={rating != null && n <= rating ? 'on' : ''} onClick={() => setRating(rating === n ? null : n)}><Star /></button>
            ))}
            <span className="muted">{rating ? `${rating}/5` : 'not rated'}</span>
          </div>
        </div>
        <label>Tags<input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="news, A+ setup (comma separated)" /></label>
        <label className="span2">Notes<textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What you saw, why you entered, how you managed it, what to repeat." /></label>
      </div>
      <div className="modal-actions"><span className="muted jr-hint"><span className="kbd">Ctrl</span>+<span className="kbd">Enter</span> saves</span><button onClick={() => onClose(false)}>Cancel</button><button className="primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button></div>
    </Modal>
  );
}
