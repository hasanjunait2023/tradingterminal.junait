// Journal upgrade views: tilt meter (card + status bar), trade screenshots strip, exit efficiency,
// missed-trade log and the weekly auto review. Mounted from Journal.tsx and the status bar.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, onEvent } from '../lib/api';
import { autoShotsOn, captureFor, setAutoShots } from '../lib/journalShots';
import { openReplay } from '../lib/journalReplay';
import { getState, toast, useApp } from '../lib/store';
import {
  buildMissed, capturedLabel, exitEfficiency, msToLocalInput, outcomeLabel, tiltFill, tiltText, tiltTone, weekRangeLabel,
  type MissedForm, type MissedOutcome, type Tilt,
} from './journalMetrics';
import './journal2.css';
import { useDialogFocus } from './dialogFocus';
import { PanelState, StaleNote, loadError } from './PanelState';
import { asArray, asNumber, unreadable } from '../lib/payload';

const tz = () => -new Date().getTimezoneOffset();
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const s2 = (v: unknown) => (fin(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}` : '—');
const f2 = (v: unknown) => (fin(v) ? v.toFixed(2) : '—');
const tone = (v: unknown) => (fin(v) ? (v > 0 ? 'good' : v < 0 ? 'bad' : '') : '');
const px = (v: unknown) => (fin(v) ? String(Number(v.toFixed(6))) : '—');
const fmtDT = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');

export interface JTrade {
  account_id: string; position_id: number; symbol: string; side: string; status: string; open_ms: number; close_ms: number | null;
  avg_entry: number; avg_exit: number | null; net: number; gross?: number | null; mae: number | null; mfe: number | null; initial_risk?: number | null;
  screenshots?: string | null;
}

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

// ----- exit efficiency ------------------------------------------------------------------------------
export function EffCell({ t }: { t: JTrade }) {
  const e = exitEfficiency(t);
  const l = capturedLabel(e.captured);
  return <td className={l.tone} title={e.left != null ? `${f2(e.left)} of the best open profit not kept` : 'needs MFE'}>{l.text}</td>;
}

export function EffFacts({ t }: { t: JTrade }) {
  const e = exitEfficiency(t);
  const l = capturedLabel(e.captured);
  return (
    <div className="metric-grid jx-eff" aria-label="Exit efficiency">
      <div><span>Kept of MFE</span><b className={l.tone}>{l.text}</b></div>
      <div><span>Left on table</span><b>{f2(e.left)}</b></div>
      <div><span>MAE of risk</span><b className={e.maeOfRisk != null && e.maeOfRisk >= 0.8 ? 'warn' : ''}>{e.maeOfRisk != null ? `${Math.round(e.maeOfRisk * 100)}%` : '—'}</b></div>
    </div>
  );
}

export function ReplayButtons({ t, onOpened }: { t: JTrade; onOpened?: () => void }) {
  const [busy, setBusy] = useState(false);
  const go = async (step: boolean) => {
    setBusy(true);
    try { if (await openReplay(t.account_id, t.position_id, step)) onOpened?.(); } catch (e: any) { toast(`Replay: ${e.message}`, 'bad'); } finally { setBusy(false); }
  };
  return (
    <span className="jx-replay">
      <button onClick={() => go(false)} disabled={busy} title="Show the trade on the chart with entry, exit, SL and TP">Replay on chart</button>
      <button onClick={() => go(true)} disabled={busy} title="Bar replay from just before the entry">Step through</button>
    </span>
  );
}

// ----- screenshots ----------------------------------------------------------------------------------
interface Shot { id: string | null; kind: 'entry' | 'exit' | 'manual'; time_ms: number; symbol: string; timeframe: string; note: string; skipped?: string; bytes?: number }
const thumbs = new Map<string, string>(); // id -> data URL (session cache)

function Thumb({ shot, onOpen }: { shot: Shot; onOpen: (url: string) => void }) {
  const [url, setUrl] = useState(shot.id ? thumbs.get(shot.id) ?? '' : '');
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!shot.id || thumbs.has(shot.id)) return;
    let on = true;
    api<{ data_url: string }>(`/journal/media-file/${shot.id}?format=dataurl`).then((r) => { thumbs.set(shot.id!, r.data_url); if (on) setUrl(r.data_url); })
      .catch((e) => { if (on) setErr(e.message); });
    return () => { on = false; };
  }, [shot.id]);
  if (!shot.id) return <div className="jx-thumb skipped" title={shot.skipped}><span>No picture</span><small>{shot.skipped}</small></div>;
  if (err) return <div className="jx-thumb skipped"><span>Picture gone</span><small>{err}</small></div>;
  return (
    <button className="jx-thumb" onClick={() => url && onOpen(url)} aria-label={`Open the ${shot.kind} screenshot`} disabled={!url}>
      {url ? <img src={url} alt={`${shot.kind} screenshot ${shot.symbol}`} /> : <span className="muted">Loading…</span>}
    </button>
  );
}

export function ShotStrip({ t }: { t: JTrade }) {
  const [shots, setShots] = useState<Shot[]>([]);
  const [big, setBig] = useState('');
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(autoShotsOn);
  const file = useRef<HTMLInputElement>(null);
  const path = `/journal/media/${encodeURIComponent(t.account_id)}/${t.position_id}`;
  const [loadErr, setLoadErr] = useState('');
  const lightboxRef = useRef<HTMLDivElement>(null);
  useDialogFocus(lightboxRef, () => setBig(''), { active: !!big }); // focus in, Escape out, focus back to the thumbnail
  const load = () => api<Shot[]>(path).then((x) => { setShots(Array.isArray(x) ? x : []); setLoadErr(''); })
    .catch((e) => setLoadErr(loadError('Screenshots', e)));
  useEffect(() => {
    load();
    const off = onEvent((e) => { if (e.type === 'journal_media' && e.account_id === t.account_id && Number(e.position_id) === t.position_id) load(); });
    const onShot = () => load();
    window.addEventListener('tt-journal-shot', onShot);
    return () => { off(); window.removeEventListener('tt-journal-shot', onShot); };
  }, [path]);
  const order = { entry: 0, exit: 1, manual: 2 } as const;
  const sorted = [...shots].sort((a, b) => order[a.kind] - order[b.kind] || a.time_ms - b.time_ms);
  const have = (k: 'entry' | 'exit') => shots.some((s) => s.kind === k);

  async function fromChart() {
    setBusy(true);
    try { await captureFor(t.account_id, t.position_id, t.symbol, 'manual', ''); toast('Screenshot added to the trade', 'good'); }
    catch (e: any) { toast(`Screenshot: ${e.message}`, 'bad'); } finally { setBusy(false); }
  }
  async function fromFile(f: File | undefined) {
    if (!f) return;
    if (f.size > 4 * 1024 * 1024) { toast('The picture is larger than 4 MB', 'bad'); return; }
    setBusy(true);
    try {
      const url = await new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
      await api(path, { json: { kind: 'manual', image_b64: url, symbol: t.symbol, note: f.name.slice(0, 120) } });
      await load();
      toast('Picture added to the trade', 'good');
    } catch (e: any) { toast(`Picture: ${e.message}`, 'bad'); } finally { setBusy(false); if (file.current) file.current.value = ''; }
  }
  async function remove(s: Shot) {
    const id = s.id ?? `skip:${s.kind}`;
    try { await api(`${path}/${encodeURIComponent(id)}`, { method: 'DELETE' }); await load(); } catch (e: any) { toast(`Remove: ${e.message}`, 'bad'); }
  }

  return (
    <section className="jx-shots" aria-label="Screenshots">
      <div className="jx-shots-row">
        {(['entry', 'exit'] as const).filter((k) => !have(k)).map((k) => (
          <div key={k} className="jx-shot"><div className="jx-thumb empty"><span>{k === 'entry' ? 'Entry' : t.status === 'open' ? 'Exit (when it closes)' : 'Exit'}</span><small>{k === 'exit' && t.status === 'open' ? 'taken at the close' : 'no picture'}</small></div><b className="jx-cap">{k}</b></div>
        ))}
        {sorted.map((s, i) => (
          <div key={s.id ?? `${s.kind}-${i}`} className="jx-shot">
            <Thumb shot={s} onOpen={setBig} />
            <b className="jx-cap">{s.kind}{s.note ? ` · ${s.note}` : ''}</b>
            <small className="muted">{fmtDT(s.time_ms)}{s.timeframe ? ` · ${/^\d+$/.test(s.timeframe) ? (+s.timeframe >= 60 && +s.timeframe % 60 === 0 ? `${+s.timeframe / 60}h` : `${s.timeframe}m`) : s.timeframe}` : ''}</small>
            <button className="x jx-del" aria-label={`Remove the ${s.kind} screenshot`} title="Remove" onClick={() => remove(s)}>✕</button>
          </div>
        ))}
      </div>
      {loadErr && <StaleNote message={`${loadErr} "No picture" below may just mean they could not be fetched.`} onRetry={load} />}
      <div className="jx-shots-actions">
        <button onClick={fromChart} disabled={busy}>Add screenshot</button>
        <button onClick={() => file.current?.click()} disabled={busy}>Upload picture</button>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => fromFile(e.target.files?.[0])} aria-label="Upload a picture" />
        <label className="jx-auto jx-small"><input type="checkbox" checked={auto} onChange={(e) => { setAutoShots(e.target.checked); setAuto(e.target.checked); }} /> Take entry and exit pictures automatically</label>
      </div>
      {big && createPortal(
        <div ref={lightboxRef} className="jx-lightbox" role="dialog" aria-modal="true" aria-label="Screenshot" onMouseDown={() => setBig('')} tabIndex={-1}>
          <img src={big} alt="Screenshot, full size" />
        </div>, document.body)}
    </section>
  );
}

// ----- missed trades -------------------------------------------------------------------------------
interface Missed {
  id: number; account_id: string; symbol: string; side: 'buy' | 'sell'; time_ms: number; timeframe: string | null; playbook: string | null;
  entry: number | null; sl: number; tp: number | null; reason: string | null; notes: string | null; outcome: (MissedOutcome & { bars_account?: string }) | null;
}
interface MissedList { missed: Missed[]; summary: { count: number; decided: number; would_win: number; would_lose: number; total_r: number; by_reason: Record<string, number> }; reasons: string[] }

const emptyForm = (symbol: string): MissedForm => ({ symbol, side: 'buy', time: msToLocalInput(Date.now()), entry: '', sl: '', tp: '', playbook: '', reason: '', notes: '', timeframe: getState().activeTimeframe });

export function MissedTab({ source, books, Modal }: { source: string; books: { name: string }[]; Modal: (p: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) => ReactNode }) {
  const [data, setData] = useState<MissedList | null>(null);
  const [err, setErr] = useState('');
  const [edit, setEdit] = useState<Missed | 'new' | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const load = () => api<MissedList>(`/journal/missed?account_id=${encodeURIComponent(source)}`).then((d) => { setData(d); setErr(''); }).catch((e) => setErr(loadError('Missed trades', e)));
  useEffect(() => { if (source) load(); }, [source]);
  const s = data?.summary;
  async function recheck(m: Missed) {
    setBusy(m.id);
    try { await api(`/journal/missed/${m.id}/evaluate`, { json: {} }); await load(); } catch (e: any) { toast(`Check: ${e.message}`, 'bad'); } finally { setBusy(null); }
  }
  async function remove(m: Missed) {
    if (!confirm(`Delete the missed ${m.symbol} ${m.side} of ${fmtDT(m.time_ms)}?`)) return;
    try { await api(`/journal/missed/${m.id}`, { method: 'DELETE' }); await load(); } catch (e: any) { toast(`Delete: ${e.message}`, 'bad'); }
  }
  return (
    <div className="jr-pad jx-missed">
      <div className="jr-toolbar">
        <button className="primary" onClick={() => setEdit('new')} disabled={!source}>Log a missed trade</button>
        {s && <span className="jx-sum" aria-live="polite">
          <span>Logged <b>{s.count}</b></span><span>Would win <b className="good">{s.would_win}</b></span><span>Would lose <b className="bad">{s.would_lose}</b></span>
          <span>Total <b className={tone(s.total_r)}>{s.total_r >= 0 ? '+' : ''}{s.total_r.toFixed(2)}R</b></span>
          {Object.keys(s.by_reason).length > 0 && <span className="muted">Top reason: {Object.entries(s.by_reason).sort((a, b) => b[1] - a[1])[0]![0]}</span>}
        </span>}
      </div>
      {err && !data && <PanelState message={`${err} Missed trades appear here once the journal loads.`} onRetry={load} />}
      {err && data && <StaleNote message={`${err} Showing the last loaded list.`} onRetry={load} />}
      <div className="jr-scroll">
        <table className="jr-trades jx-missed-table">
          <thead><tr><th>Seen</th><th>Symbol</th><th>Side</th><th>Playbook</th><th>Entry</th><th>SL</th><th>TP</th><th>Reason</th><th>Would have</th><th /></tr></thead>
          <tbody>
            {(data?.missed || []).map((m) => {
              const o = outcomeLabel(m.outcome);
              return (
                <tr key={m.id} data-id={m.id}>
                  <td>{fmtDT(m.time_ms)}</td><td>{m.symbol}</td><td className={m.side}>{m.side}</td><td className="jr-text">{m.playbook || ''}</td>
                  <td>{m.entry != null ? px(m.entry) : <span className="muted">market</span>}</td><td>{px(m.sl)}</td><td>{px(m.tp)}</td>
                  <td className="jr-text">{m.reason || ''}</td>
                  <td className={`jx-outcome ${o.tone}`} title={m.outcome?.detail}>{o.text}</td>
                  <td className="jx-actions">
                    <button onClick={() => recheck(m)} disabled={busy === m.id} title="Read the prices again">{busy === m.id ? '…' : 'Check'}</button>
                    <button onClick={() => setEdit(m)}>Edit</button>
                    <button className="x" aria-label={`Delete missed trade ${m.symbol}`} onClick={() => remove(m)}>✕</button>
                  </td>
                </tr>
              );
            })}
            {data && !data.missed.length && <tr><td colSpan={10} className="muted jr-empty">Setups you saw but did not take go here. The outcome is read from the price bars after the time you saw it: which of SL and TP was reached first.</td></tr>}
            {!data && <tr><td colSpan={10} className="muted jr-empty">{err ? 'Missed trades could not be loaded.' : 'Loading…'}</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="muted jx-small">* both levels inside one bar: counted as the stop loss, the cautious reading.</p>
      {edit && <MissedEditor Modal={Modal} item={edit === 'new' ? null : edit} source={source} books={books} reasons={data?.reasons || []}
        onClose={(saved) => { setEdit(null); if (saved) load(); }} />}
    </div>
  );
}

function MissedEditor({ item, source, books, reasons, onClose, Modal }: { item: Missed | null; source: string; books: { name: string }[]; reasons: string[];
  onClose: (saved: boolean) => void; Modal: (p: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) => ReactNode }) {
  const [f, setF] = useState<MissedForm>(() => item ? {
    symbol: item.symbol, side: item.side, time: msToLocalInput(item.time_ms), entry: item.entry != null ? String(item.entry) : '', sl: String(item.sl),
    tp: item.tp != null ? String(item.tp) : '', playbook: item.playbook || '', reason: item.reason || '', notes: item.notes || '', timeframe: item.timeframe || '',
  } : emptyForm(getState().activeSymbol));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Missed | null>(null);
  const set = (p: Partial<MissedForm>) => { setF((x) => ({ ...x, ...p })); setErr(''); };
  async function save() {
    const b = buildMissed(f, item?.account_id || source);
    if (!b.ok) { setErr(b.error); return; }
    setBusy(true);
    try {
      const body = { ...b.body } as Record<string, unknown>;
      const r = item ? await api<Missed>(`/journal/missed/${item.id}`, { method: 'PATCH', json: (delete body.account_id, body) })
        : await api<Missed>('/journal/missed', { json: body });
      setResult(r);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  if (result) {
    const o = outcomeLabel(result.outcome);
    return (
      <Modal title="Missed trade saved" onClose={() => onClose(true)}>
        <div className="jx-result" role="status"><b className={o.tone}>{o.text}</b><p className="muted">{result.outcome?.detail}</p></div>
        <div className="modal-actions"><button className="primary" onClick={() => onClose(true)}>Done</button></div>
      </Modal>
    );
  }
  return (
    <Modal title={item ? 'Edit missed trade' : 'Log a missed trade'} onClose={() => onClose(false)} wide>
      <form className="form-grid jr-form jx-missed-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <label>Symbol<input value={f.symbol} onChange={(e) => set({ symbol: e.target.value })} required /></label>
        <div className="jr-field"><span id="jx-side-l">Side</span>
          <div className="seg small" role="radiogroup" aria-labelledby="jx-side-l">
            {(['buy', 'sell'] as const).map((s) => <button key={s} type="button" role="radio" aria-checked={f.side === s} className={f.side === s ? `on ${s}` : ''} onClick={() => set({ side: s })}>{s === 'buy' ? 'Buy' : 'Sell'}</button>)}
          </div>
        </div>
        <label>Seen at<input type="datetime-local" value={f.time} onChange={(e) => set({ time: e.target.value })} required /></label>
        <label>Playbook
          <select value={f.playbook} onChange={(e) => set({ playbook: e.target.value })}>
            <option value="">None</option>
            {books.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            {f.playbook && !books.some((b) => b.name === f.playbook) && <option value={f.playbook}>{f.playbook}</option>}
          </select>
        </label>
        <label>Planned entry<input inputMode="decimal" value={f.entry} onChange={(e) => set({ entry: e.target.value })} placeholder="empty = at market" /></label>
        <label>Stop loss<input inputMode="decimal" value={f.sl} onChange={(e) => set({ sl: e.target.value })} required /></label>
        <label>Take profit<input inputMode="decimal" value={f.tp} onChange={(e) => set({ tp: e.target.value })} placeholder="optional" /></label>
        <label>Why not taken
          <select value={f.reason} onChange={(e) => set({ reason: e.target.value })}>
            <option value="">—</option>
            {reasons.map((r) => <option key={r} value={r}>{r}</option>)}
            {f.reason && !reasons.includes(f.reason) && <option value={f.reason}>{f.reason}</option>}
          </select>
        </label>
        <label className="span2">Notes<textarea rows={3} value={f.notes} maxLength={2000} onChange={(e) => set({ notes: e.target.value })} placeholder="What you saw, what held you back." /></label>
        {err && <div className="bad jr-note span2" role="alert">{err}</div>}
        <div className="modal-actions span2"><button type="button" onClick={() => onClose(false)}>Cancel</button><button type="submit" className="primary" disabled={busy}>{busy ? 'Checking prices…' : 'Save and check'}</button></div>
      </form>
    </Modal>
  );
}

// ----- weekly review --------------------------------------------------------------------------------
interface WeekRow { week: string; from_ms: number; to_ms: number; final: boolean; trades: number; net: number; tilt_peak: number | null }
interface SetupRow { key: string; trades: number; net?: number; win_rate?: number }
interface Review {
  week: string; from_ms: number; to_ms: number; final: boolean; generated_ms?: number;
  stats: { trades?: number; win_rate?: number; net?: number; profit_factor?: number | null; avg_r?: number | null; expectancy?: number; max_drawdown_money?: number };
  best_setup: SetupRow | null; worst_setup: SetupRow | null; setups: SetupRow[];
  mistakes: { tag: string; count: number; net: number }[];
  adherence: { marked: number; followed: number; broke: number; rate: number | null; net_followed: number; net_broke: number; checklist_avg: number | null; checklist_trades: number };
  exits: { avg_captured: number | null; left_on_table: number; avg_mae_of_risk: number | null; trades: number };
  tilt: { days: { date: string; score: number; level: Tilt['level']; trades: number }[]; peak: { date: string; score: number; level: string } | null; avg: number };
  days: { date: string; net: number; trades: number }[];
  missed: { count: number; decided: number; would_win: number; would_lose: number; total_r: number };
  notes: string[];
}

export function ReviewTab({ source }: { source: string }) {
  const [weeks, setWeeks] = useState<WeekRow[] | null>(null);
  const [sel, setSel] = useState('');
  const [rv, setRv] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!source) return;
    let on = true;
    setWeeks(null);
    api<{ weeks: WeekRow[]; current: string }>(`/journal/reviews?account_id=${encodeURIComponent(source)}&tz_min=${tz()}`)
      .then((r) => { if (!on) return; setWeeks(r.weeks); setErr(''); const lastFinal = r.weeks.find((w) => w.final && w.trades); setSel((s) => (s && r.weeks.some((w) => w.week === s) ? s : (lastFinal?.week ?? r.current))); })
      .catch((e) => { if (on) setErr(loadError('Weekly reviews', e)); });
    return () => { on = false; };
  }, [source, retry]);
  useEffect(() => {
    if (!sel || !source) return;
    let on = true;
    api<Review>(`/journal/reviews/${sel}?account_id=${encodeURIComponent(source)}&tz_min=${tz()}`).then((r) => { if (on) { setRv(r); setErr(''); } }).catch((e) => { if (on) setErr(loadError('Weekly review', e)); });
    return () => { on = false; };
  }, [sel, source, retry]);
  async function regen() {
    setBusy(true);
    try { setRv(await api<Review>(`/journal/reviews/${sel}/regenerate?account_id=${encodeURIComponent(source)}&tz_min=${tz()}`, { json: {} })); toast('Review rebuilt from the journal', 'good'); }
    catch (e: any) { toast(`Review: ${e.message}`, 'bad'); } finally { setBusy(false); }
  }
  const maxTilt = useMemo(() => Math.max(25, ...(rv?.tilt.days || []).map((d) => d.score)), [rv]);
  return (
    <div className="jx-review">
      <aside className="jx-weeks">
        <ul role="listbox" aria-label="Weeks">
          {(weeks || []).map((w) => (
            <li key={w.week} role="option" aria-selected={w.week === sel} tabIndex={0} className={w.week === sel ? 'on' : ''} onClick={() => setSel(w.week)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel(w.week); } }}>
              <b>{w.week}{!w.final && <span className="muted"> · running</span>}</b>
              <small className="muted">{weekRangeLabel(w.from_ms, w.to_ms)} · {w.trades} trade{w.trades === 1 ? '' : 's'}</small>
              <small className={tone(w.net)}>{s2(w.net)}</small>
            </li>
          ))}
          {weeks && !weeks.length && <li className="muted jr-note">No weeks yet.</li>}
          {!weeks && <li className="muted jr-note">{err ? 'Weeks could not be loaded.' : 'Loading…'}</li>}
        </ul>
      </aside>
      {rv ? (
        <section className="jx-week" aria-label={`Review of ${rv.week}`}>
          <div className="jx-week-head">
            <h3>{rv.week} <span className="muted">{weekRangeLabel(rv.from_ms, rv.to_ms)}</span></h3>
            {!rv.final && <span className="warn jx-small">Week still running: the numbers update as you trade.</span>}
            <span className="jr-spacer" />
            <button onClick={regen} disabled={busy}>{busy ? 'Rebuilding…' : 'Rebuild'}</button>
          </div>
          <ul className="jx-notes">{rv.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
          <div className="metric-grid jr-cards">
            <div><span>Net</span><b className={tone(rv.stats.net)}>{s2(rv.stats.net ?? 0)}</b></div>
            <div><span>Trades</span><b>{rv.stats.trades ?? 0}</b></div>
            <div><span>Win rate</span><b>{fin(rv.stats.win_rate) ? `${Math.round(rv.stats.win_rate * 100)}%` : '—'}</b></div>
            <div><span>Avg R</span><b className={tone(rv.stats.avg_r)}>{f2(rv.stats.avg_r)}</b></div>
            <div><span>Plan followed</span><b>{rv.adherence.rate != null ? `${Math.round(rv.adherence.rate * 100)}%` : '—'}</b></div>
            <div><span>Kept of MFE</span><b className={capturedLabel(rv.exits.avg_captured).tone}>{capturedLabel(rv.exits.avg_captured).text}</b></div>
            <div><span>Tilt peak</span><b className={rv.tilt.peak ? tiltTone(rv.tilt.peak.level as Tilt['level']) : ''}>{rv.tilt.peak ? Math.round(rv.tilt.peak.score) : '—'}</b></div>
            <div><span>Missed</span><b>{rv.missed.count}{rv.missed.decided ? ` (${rv.missed.total_r >= 0 ? '+' : ''}${rv.missed.total_r.toFixed(1)}R)` : ''}</b></div>
          </div>
          <div className="jx-cols">
            <div>
              <h4>Tilt by day</h4>
              <div className="jx-tiltbars" role="img" aria-label={`Tilt by day: ${rv.tilt.days.map((d) => `${d.date} ${Math.round(d.score)}`).join(', ')}`}>
                {rv.tilt.days.map((d) => (
                  <div key={d.date} title={`${d.date}: ${Math.round(d.score)} (${d.level}), ${d.trades} trades`}>
                    <span className={tiltTone(d.level)} style={{ height: `${Math.max(2, (d.score / maxTilt) * 100)}%` }} />
                    <small>{new Date(d.date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short' })}</small>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <h4>Mistakes</h4>
              {rv.mistakes.length ? <table className="jr-break"><tbody>{rv.mistakes.map((m) => <tr key={m.tag}><td className="jr-text">{m.tag}</td><td>{m.count}x</td><td className={tone(m.net)}>{s2(m.net)}</td></tr>)}</tbody></table>
                : <p className="muted jx-small">No mistake tags this week.</p>}
            </div>
            <div>
              <h4>Setups</h4>
              {rv.setups.length ? <table className="jr-break"><tbody>{rv.setups.map((x) => <tr key={x.key}><td className="jr-text">{x.key}</td><td>{x.trades}</td><td className={tone(x.net)}>{s2(x.net)}</td></tr>)}</tbody></table>
                : <p className="muted jx-small">No closed trades.</p>}
            </div>
          </div>
          <p className="muted jx-small">Built from the journal on {rv.generated_ms ? new Date(rv.generated_ms).toLocaleString() : 'request'}; plain arithmetic, the same every time.</p>
        </section>
      ) : <section className="jx-week muted">{err
        ? <PanelState message={`${err} The weekly review appears here once the journal loads.`} onRetry={() => setRetry((r) => r + 1)} />
        : weeks?.length ? 'Loading…' : 'Close some trades to get a weekly review.'}</section>}
    </div>
  );
}
