// Trade copier: one master account mirrored on followers. Off by default. Every copy is a normal order through the
// follower's own risk rules; config changes are made on the PC only (the phone can read this panel).
import { useEffect, useState } from 'react';
import { api, isRemote, onEvent } from '../lib/api';
import { toast, useApp } from '../lib/store';
import { copierConfirmText } from './copierRules';
import './tradeside.css';
import { PanelState, StaleNote, loadError } from './PanelState';
import { asArray, asRecord, unreadable } from '../lib/payload';

type Follower = { account_id: string; mode: 'risk_pct' | 'multiplier'; risk_pct: number; multiplier: number; symbol_map: Record<string, string>;
  symbols: string[]; paused: boolean; copy_tp: boolean };
type Config = { enabled: boolean; master: string; followers: Follower[]; max_delay_s: number };

const newFollower = (id: string): Follower => ({ account_id: id, mode: 'risk_pct', risk_pct: 0.5, multiplier: 1, symbol_map: {}, symbols: [], paused: false, copy_tp: true });
const mapText = (m: Record<string, string>) => Object.entries(m).map(([a, b]) => `${a}=${b}`).join(', ');
const parseMap = (t: string) => Object.fromEntries(t.split(',').map((x) => x.split('=').map((y) => y.trim())).filter((p) => p.length === 2 && p[0] && p[1]));

export function Copier() {
  const accounts = Object.values(useApp((s) => s.accounts)) as any[];
  const [cfg, setCfg] = useState<Config | null>(null);
  const [saved, setSaved] = useState<Config | null>(null); // as the engine has it: the edits are compared with this
  const [status, setStatus] = useState<any>(null);
  const [warn, setWarn] = useState<string[]>([]);
  const [links, setLinks] = useState<any[]>([]);
  const [log, setLog] = useState<any[]>([]);
  const [dirty, setDirty] = useState(false);
  const [cfgErr, setCfgErr] = useState('');
  const [liveErr, setLiveErr] = useState('');
  const [logErr, setLogErr] = useState('');
  const [statusErr, setStatusErr] = useState('');
  const [warnErr, setWarnErr] = useState('');
  const [maps, setMaps] = useState<Record<string, string>>({});
  const remote = isRemote();

  const loadCfg = () => api('/copier').then((d) => {
    const followers = asArray<Follower>(d?.config?.followers);
    if (!asRecord(d?.config) || !followers) { setCfgErr(unreadable('Copier settings')); return; }
    const config = { ...d.config, followers };
    setCfg(config); setSaved(config); setDirty(false); setCfgErr('');
    // Same honesty as loadLive: an unreadable status/warnings field is not
    // "off"/"no warnings" — keep the last known value and say it may be stale
    // (with no status known yet the pill reads UNKNOWN, never OFF).
    const st = asRecord(d.status);
    if (st) { setStatus(st); setStatusErr(''); } else setStatusErr(unreadable('Copier status'));
    const warnings = asArray<string>(d.warnings);
    if (warnings) { setWarn(warnings); setWarnErr(''); } else setWarnErr(unreadable('Copier warnings'));
    setMaps(Object.fromEntries(followers.map((f) => [f.account_id, mapText(asRecord(f.symbol_map) ?? {})])));
  }).catch((e) => setCfgErr(loadError('Copier settings', e)));
  const loadLive = () => {
    api('/copier/links?status=active').then((d) => { const links = asArray(d?.links);
        if (links) { setLinks(links); setLiveErr(''); } else setLiveErr(unreadable('Active copies')); })
      .catch((e) => setLiveErr(loadError('Active copies', e)));
    api('/copier/log?limit=30').then((d) => { const log = asArray(d?.log);
        if (log) { setLog(log); setLogErr(''); } else setLogErr(unreadable('Copier log')); })
      .catch((e) => setLogErr(loadError('Copier log', e)));
    api('/copier').then((d) => { const st = asRecord(d?.status);
        if (st) { setStatus(st); setStatusErr(''); } else setStatusErr(unreadable('Copier status')); })
      .catch((e) => setStatusErr(loadError('Copier status', e)));
  };
  useEffect(() => {
    loadCfg(); loadLive();
    const id = setInterval(loadLive, 4000);
    const off = onEvent((e) => { if (e.type === 'copier') loadLive(); });
    return () => { clearInterval(id); off(); };
  }, []);

  if (!cfg) return (
    <div className="table-panel">
      {cfgErr
        ? <PanelState message={`${cfgErr} Whether the copier is on cannot be shown until this loads.`} onRetry={loadCfg} />
        : <div className="placeholder">Loading copier settings…</div>}
    </div>
  );
  const edit = (patch: Partial<Config>) => { setCfg({ ...cfg, ...patch }); setDirty(true); };
  const editF = (i: number, patch: Partial<Follower>) => edit({ followers: cfg.followers.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  const free = accounts.filter((a) => a.id !== cfg.master && !cfg.followers.some((f) => f.account_id === a.id));

  const save = async (next: Config = cfg) => {
    const body = { ...next, followers: next.followers.map((f) => ({ ...f, symbol_map: parseMap(maps[f.account_id] ?? mapText(f.symbol_map)) })) };
    // compared with the saved config, not the edited one (which always equals body): turning it on, a new master,
    // or a follower added or un-paused while it runs asks first, naming the live and prop accounts
    const ask = copierConfirmText(saved ?? { enabled: false, master: '', followers: [] }, body, accounts);
    if (ask && !confirm(ask)) return;
    try { const r = await api('/copier', { method: 'PUT', json: body });
      const warnings = asArray<string>(r?.warnings);
      if (warnings) { setWarn(warnings); setWarnErr(''); } else setWarnErr(unreadable('Copier warnings'));
      toast(body.enabled ? 'Copier saved and on' : 'Copier saved (off)', 'good'); loadCfg(); loadLive(); }
    catch (e: any) { toast(e.message, 'bad'); }
  };

  return (
    <div className="table-panel copier-panel">
      <div className="panel-bar wrap">
        <b>Trade copier</b>
        <span className={`pill ${status?.enabled ? 'on' : ''}`}>{statusErr && !status ? 'UNKNOWN' : status?.enabled ? 'ON' : 'OFF'}</span>
        {status?.last_error && <span className="bad small">{status.last_error}</span>}
        <span className="muted small">{status?.active_links ?? 0} active copies{status?.last_pass_ms ? ` · last pass ${new Date(status.last_pass_ms).toLocaleTimeString()}` : ''}</span>
      </div>
      <div className="pad">
        {remote && <div className="muted small">Copier settings can only be changed on the PC.</div>}
        <div className="form-grid three">
          <label className="inline"><input aria-label="Copier on" type="checkbox" disabled={remote} checked={cfg.enabled} onChange={(e) => edit({ enabled: e.target.checked })} /> Copier on</label>
          <label>Master account<select aria-label="Master account" disabled={remote} value={cfg.master} onChange={(e) => edit({ master: e.target.value, followers: cfg.followers.filter((f) => f.account_id !== e.target.value) })}>
            <option value="">choose…</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>Never copy a trade older than, s<input type="number" min={0} disabled={remote} value={cfg.max_delay_s} onChange={(e) => edit({ max_delay_s: Number(e.target.value) })} /></label>
        </div>
        <table className="copier-followers"><thead><tr><th>Follower</th><th>Sizing</th><th>Value</th><th>Symbols (empty = all)</th><th>Symbol map</th><th>TP</th><th>Paused</th><th /></tr></thead><tbody>
          {cfg.followers.map((f, i) => (
            <tr key={f.account_id}>
              <td>{accounts.find((a) => a.id === f.account_id)?.name || f.account_id}</td>
              <td><select aria-label={`Sizing ${f.account_id}`} disabled={remote} value={f.mode} onChange={(e) => editF(i, { mode: e.target.value as Follower['mode'] })}><option value="risk_pct">own risk %</option><option value="multiplier">lot multiplier</option></select></td>
              <td>{f.mode === 'risk_pct'
                ? <input aria-label={`Risk ${f.account_id}`} type="number" step={0.1} min={0.01} disabled={remote} value={f.risk_pct} onChange={(e) => editF(i, { risk_pct: Number(e.target.value) })} />
                : <input aria-label={`Multiplier ${f.account_id}`} type="number" step={0.1} min={0.01} disabled={remote} value={f.multiplier} onChange={(e) => editF(i, { multiplier: Number(e.target.value) })} />}</td>
              <td><input disabled={remote} value={f.symbols.join(', ')} onChange={(e) => editF(i, { symbols: e.target.value.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean) })} placeholder="XAUUSD, EURUSD" /></td>
              <td><input disabled={remote} value={maps[f.account_id] ?? ''} onChange={(e) => { setMaps({ ...maps, [f.account_id]: e.target.value }); setDirty(true); }} placeholder="XAUUSD=GOLD" /></td>
              <td><input type="checkbox" disabled={remote} checked={f.copy_tp} onChange={(e) => editF(i, { copy_tp: e.target.checked })} /></td>
              <td><input aria-label={`Pause ${f.account_id}`} type="checkbox" disabled={remote} checked={f.paused} onChange={(e) => editF(i, { paused: e.target.checked })} /></td>
              <td className="row-actions"><button className="x" disabled={remote} title="Remove" aria-label="Remove follower" onClick={() => edit({ followers: cfg.followers.filter((_, j) => j !== i) })}>×</button></td>
            </tr>
          ))}
        </tbody></table>
        {!remote && free.length > 0 && (
          <div className="copier-add"><select aria-label="Add follower" value="" onChange={(e) => e.target.value && edit({ followers: [...cfg.followers, newFollower(e.target.value)] })}>
            <option value="">+ add follower…</option>{free.map((a) => <option key={a.id} value={a.id}>{a.name}{a.kind === 'prop' ? ' (prop: needs "allow copy trading")' : ''}</option>)}</select></div>
        )}
        {warn.map((w) => <div key={w} className="warn small">{w}</div>)}
        {warnErr && <StaleNote message={`${warnErr} No warnings shown above does not mean there are none.`} onRetry={loadCfg} />}
        <div className="muted small">Only trades opened after the copier is turned on are copied. Each copy is checked by the follower's own risk rules, exposure caps,
          prop rules, kill switch and lock; a refused copy is not retried. Closes and tighter stops follow the master; a wider stop only if the follower's rules allow it.
          The copier runs on this PC: when it is off or the PC sleeps, copies keep their broker stop loss but are no longer managed.</div>
        {!remote && <div className="modal-actions"><button className="primary" disabled={!dirty} onClick={() => save()}>Save copier</button></div>}

        {statusErr && <StaleNote message={`${statusErr} Whether the copier is on may be out of date above.`} onRetry={loadLive} />}
        {liveErr && <StaleNote message={`${liveErr} The copies below may be out of date.`} onRetry={loadLive} />}
        <h4>Active copies</h4>
        <table className="copier-links"><thead><tr><th>Master</th><th>Follower</th><th>Symbol</th><th>Side</th><th>Lots</th><th>Status</th></tr></thead><tbody>
          {links.length === 0 && <tr><td colSpan={6} className="placeholder">{liveErr ? 'Unknown while copies cannot be loaded.' : 'No active copies. Copies appear here while a copied trade is open.'}</td></tr>}
          {links.map((l) => <tr key={l.client_order_id}><td>{l.master_account} #{l.master_ticket}</td><td>{l.follower_account} {l.follower_ticket ? `#${l.follower_ticket}` : ''}</td>
            <td>{l.follower_symbol || l.symbol}</td><td>{l.side}</td><td>{l.follower_volume0 ?? '–'}</td><td>{l.status}</td></tr>)}
        </tbody></table>
        <h4>Log</h4>
        {logErr && <StaleNote message={`${logErr} An empty log below does not mean nothing was copied.`} onRetry={loadLive} />}
        <table className="copier-log"><tbody>
          {log.map((r) => <tr key={r.id}><td className="muted">{new Date(r.time_ms).toLocaleTimeString()}</td><td>{r.follower_account}</td><td>{r.action}</td>
            <td className={r.ok ? '' : 'warn'} style={{ textAlign: 'left' }}>{r.detail}</td></tr>)}
        </tbody></table>
      </div>
    </div>
  );
}
