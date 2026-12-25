import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useDialogFocus } from './dialogFocus';
import { PanelState, StaleNote, loadError } from './PanelState';
import { asArray, asRecord, unreadable } from '../lib/payload';
import { api, isRemote } from '../lib/api';
import { toast, useApp, type AccountView } from '../lib/store';
import { NOTIFY_LABEL, buildNotify, fmtBytes, notifyToForm, restoreConfirmed, type NotifyForm } from './manageRules';
import { NewsLockRules } from './NewsLockRules';
import { newsLockProblem } from './newsLock';
import { riskFormToLoad } from './riskForm';
import { SETTINGS_SECTIONS, moveSelection, searchSettings } from './navRules';

// Payload shapes for this panel (engine settings routes). Fields the form only
// passes through (risk/prop rules of an existing account) stay `unknown`:
// they are echoed back untouched, never read or logged here.
interface SettingsAccount {
  id: string; name: string; kind: string; platform: string;
  login?: number | string; server?: string; color?: string;
  has_password?: boolean; api_environment?: string; allow_live_trading?: boolean;
  risk?: unknown; prop?: unknown;
}
interface AiProvider { id: string; label: string; key_ref?: string; has_key?: boolean }
interface SettingsPayload { accounts: SettingsAccount[]; ai?: { providers?: AiProvider[] } }
/** Risk form state: the account's saved rules plus the exposure-guard fields edited below. */
type RiskForm = AccountView['risk'] & {
  max_currency_risk_pct?: number; max_correlated_risk_pct?: number;
  max_trades_per_day?: number; max_trades_per_symbol_per_day?: number;
  use_builtin_correlation?: boolean;
  asset_class_risk_pct?: Record<string, number>;
  correlation_groups?: Record<string, string[]>;
  [k: string]: unknown;
};
interface RemoteDevice { id: string; name: string; ip: string; approved_ms?: number | null }
interface RemoteStatus {
  enabled: boolean; allow_trading: boolean; port: number; host: string;
  totp_set?: boolean; devices: RemoteDevice[];
}
interface RithmicCfg {
  enabled: boolean; user: string; system_name: string; url: string;
  app_name: string; app_version: string; password_ref: string; has_password?: boolean;
}
interface SignalsCfg { relay_url: string; run_url: string; poll_seconds: number | string; has_token?: boolean }
interface SaraCfg { relay_url: string; poll_seconds: number | string; has_token?: boolean }
interface BackupEntry {
  name: string; created_ms: number; reason: string; db_bytes: number;
  ok: boolean; integrity?: string; settings?: boolean;
}
interface BackupsPayload {
  backups: BackupEntry[] | null; keep?: number; error?: string;
  scheduler?: { hour: number; last_error?: string } | null;
}

// Replacing a saved secret needs the ref typed back (the engine refuses a blind overwrite, SEC-06).
function confirmReplace(ref: string, exists: boolean): string | null {
  if (!exists) return ref;
  const typed = window.prompt(`A secret is already saved for ${ref}. Type ${ref} to replace it:`);
  return typed === ref ? ref : null;
}

// Accounts and AI keys. Passwords and keys go straight to the Windows Credential Manager through
// the engine (/secrets is write-only); they are never stored in settings.json or shown again.
export function Settings({ onClose, initialSection }: { onClose: () => void; initialSection?: string }) {
  const [s, setS] = useState<SettingsPayload | null>(null);
  const [form, setForm] = useState({ id: '', name: '', kind: 'demo', platform: 'mt5', broker: 'Exness', server: '', login: '', terminal_path: '', color: '#4c8dff', password: '', symbol_map: '',
    api_host: '', api_environment: 'demo', allow_live_trading: false, allowed_symbols: '', api_key: '', private_key: '' });
  const [query, setQuery] = useState('');
  const [resultSel, setResultSel] = useState(0);
  const [active, setActive] = useState(initialSection || 'accounts');
  const [flash, setFlash] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const results = query.trim() ? searchSettings(query, 6) : [];
  // UX-08: rail + search jump to a section and flash it, instead of scroll-and-hunt.
  const jump = (id: string) => {
    setActive(id); setQuery(''); setFlash(id);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(''), 1600);
    document.getElementById(`settings-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  useEffect(() => {
    if (!initialSection) return;
    const t1 = setTimeout(() => jump(initialSection), 60);
    const t2 = setTimeout(() => document.getElementById(`settings-${initialSection}`)?.scrollIntoView({ block: 'start' }), 450);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const onScroll = () => {
    const box = scrollRef.current; if (!box) return;
    let current = SETTINGS_SECTIONS[0].id;
    for (const sec of SETTINGS_SECTIONS) {
      const el = document.getElementById(`settings-${sec.id}`);
      if (el && el.getBoundingClientRect().top - box.getBoundingClientRect().top <= 90) current = sec.id;
    }
    setActive((a) => (a === current ? a : current));
  };
  const secProps = (id: string) => ({
    id: `settings-${id}`, 'data-settings-section': id,
    className: `settings-sec${flash === id ? ' flash' : ''}`,
  });
  const [keyFor, setKeyFor] = useState('');
  const [keyVal, setKeyVal] = useState('');
  const [providersErr, setProvidersErr] = useState('');

  const load = () => api<SettingsPayload>('/settings').then((r) => {
      if (!asRecord(r) || !asArray(r.accounts)) { toast(unreadable('Settings'), 'bad'); return; }
      // Accounts can still be shown, but an unreadable provider list must not
      // masquerade as "no providers" in the AI-keys dropdown below.
      setProvidersErr(asArray(r.ai?.providers) ? '' : unreadable('AI providers'));
      setS(r);
    }).catch((e) => toast(e.message, 'bad'));
  useEffect(() => { load(); }, []);
  const cardRef = useRef<HTMLDivElement>(null);
  // Escape closes, except in the search box where it first clears the query
  // (that handler stops propagation before this one sees it).
  useDialogFocus(cardRef, onClose);

  const isApi = form.platform === 'exness_api';
  async function saveAccount() {
    const id = form.id.trim() || form.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (isApi) {
      if (!id || !/^[1-9][0-9]*$/.test(form.login.trim()) || !form.api_host.trim()) { toast('Name, account number and Gateway host are required', 'bad'); return; }
      if (!/^https:\/\/[^/]+$/.test(form.api_host.trim().replace(/\/$/, ''))) { toast('Gateway host must look like https://host (from API Management > DNS Hostnames)', 'bad'); return; }
      if ((form.api_key && !form.private_key) || (!form.api_key && form.private_key)) { toast('Enter both the API key and the private key, or neither to keep the saved ones', 'bad'); return; }
      if (form.api_environment === 'live' && !(form.kind === 'live' && form.allow_live_trading)) { toast('Live needs Type live and "Allow live trading" ticked. Use a demo/trial account first', 'bad'); return; }
    } else if (!id || !form.login || !form.server || !form.terminal_path) { toast('Name, login, server and terminal path are required', 'bad'); return; }
    const ref = isApi ? `exness_api:${id}` : `mt5:${id}`;
    const prev = s?.accounts.find((a) => a.id === id);
    const secretValue = isApi && form.api_key && form.private_key
      ? JSON.stringify({ api_key: form.api_key.trim(), private_key: form.private_key.trim() })
      : (!isApi && form.password ? form.password : '');
    const secretConfirm = secretValue ? confirmReplace(ref, !!prev?.has_password) : '';
    if (secretValue && !secretConfirm) { toast('Secret not replaced: confirmation did not match', 'bad'); return; }
    // dangerous flips need the typed word(s) the engine checks (SEC-06)
    const allowLive = isApi && form.api_environment === 'live' && form.kind === 'live' && form.allow_live_trading;
    const need: string[] = [];
    if ((form.kind === 'live' || form.kind === 'prop') && prev?.kind !== form.kind) need.push(form.kind.toUpperCase());
    if (allowLive && !prev?.allow_live_trading) need.push('LIVE');
    if (isApi && form.api_environment === 'live' && prev?.api_environment !== 'live') need.push('LIVE');
    let confirm = '';
    if (need.length) {
      const words = [...new Set(need)].join(' ');
      confirm = window.prompt(`This ${prev ? 'changes' : 'creates'} a ${form.kind} account${allowLive ? ' with live trading allowed' : ''}. Type ${words} to confirm:`) || '';
      if (confirm.trim().toUpperCase() !== words) { toast('Account not saved: confirmation did not match', 'bad'); return; }
    }
    try {
      const symbol_map: Record<string, string> = {};
      for (const pair of form.symbol_map.split(',').map((x) => x.trim()).filter(Boolean)) {
        const [canon, broker] = pair.split('=').map((x) => x.trim());
        if (canon && broker) symbol_map[canon.toUpperCase()] = broker;
      }
      const common = { id, name: form.name || id, kind: form.kind, platform: form.platform, broker: form.broker, login: Number(form.login),
        color: form.color, credential_ref: ref, symbol_map, confirm,
        // keep the saved risk and prop-firm rules of an existing account (this form doesn't edit them)
        ...(prev ? { risk: prev.risk, prop: prev.prop } : {}) };
      // account first, then its secret: /secrets only writes refs of configured accounts (SEC-06)
      await api('/settings/accounts', { method: 'PUT', json: isApi ? {
        ...common, broker: 'Exness', api_host: form.api_host.trim().replace(/\/$/, ''), api_environment: form.api_environment,
        allow_live_trading: allowLive,
        allowed_symbols: form.allowed_symbols.split(',').map((x) => x.trim()).filter(Boolean),
      } : { ...common, server: form.server, terminal_path: form.terminal_path } });
      // secrets go only to the OS credential store (write-only route); they are cleared from the form after saving
      if (secretValue) await api('/secrets', { json: { ref, value: secretValue, confirm: secretConfirm } });
      setForm({ ...form, password: '', api_key: '', private_key: '' });
      toast('Account saved. Restart the app to connect it.', 'good');
      load();
    } catch (e) { toast((e as Error).message, 'bad'); }
  }

  async function saveKey() {
    const providers = asArray<AiProvider>(s?.ai?.providers);
    if (!providers) { toast(unreadable('AI providers'), 'bad'); return; }
    const p = providers.find((x) => x.id === keyFor);
    if (!p?.key_ref || !keyVal) return;
    const confirm = confirmReplace(p.key_ref, !!p.has_key);
    if (!confirm) { toast('Key not replaced: confirmation did not match', 'bad'); return; }
    try { await api('/secrets', { json: { ref: p.key_ref, value: keyVal, confirm } }); setKeyVal(''); toast(`Key saved for ${p.label}`, 'good'); load(); }
    catch (e) { toast((e as Error).message, 'bad'); }
  }

  const f = (k: keyof typeof form) => ({ value: String(form[k] ?? ''), onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [k]: e.target.value }) });
  return (
    <div className="modal" onClick={onClose}>
      <div ref={cardRef} tabIndex={-1} className="modal-card wide settings-card" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <h3>Settings</h3>
          <div className="settings-search">
            <input value={query} placeholder="Search settings — news lock, exposure, backup…" aria-label="Search settings"
              role="combobox" aria-expanded={results.length > 0} aria-controls="settings-results"
              aria-activedescendant={results.length ? `settings-result-${Math.min(resultSel, results.length - 1)}` : undefined}
              onChange={(e) => { setQuery(e.target.value); setResultSel(0); }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setResultSel((x) => moveSelection(x, e.key === 'ArrowDown' ? 1 : -1, results.length)); }
                else if (e.key === 'Enter' && results.length) jump(results[Math.min(resultSel, results.length - 1)].id);
                else if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); }
              }} />
            {query.trim() && (
              <div id="settings-results" role="listbox" aria-label="Matching settings sections" className="settings-results">
                {results.map((r, i) => (
                  <button key={r.id} id={`settings-result-${i}`} role="option" aria-selected={i === resultSel}
                    className={i === resultSel ? 'sel' : ''} onMouseEnter={() => setResultSel(i)} onClick={() => jump(r.id)}>{r.label}</button>
                ))}
                {!results.length && <div className="muted">No matching section</div>}
              </div>
            )}
          </div>
          <button onClick={onClose} aria-label="Close settings">×</button>
        </div>
        <div className="settings-body">
          <nav className="settings-rail" aria-label="Settings sections">
            {SETTINGS_SECTIONS.map((sec) => (
              <button key={sec.id} className={active === sec.id ? 'on' : ''} aria-current={active === sec.id || undefined}
                onClick={() => jump(sec.id)}>{sec.label}</button>
            ))}
          </nav>
          <div className="settings-scroll" ref={scrollRef} onScroll={onScroll}>
        <section {...secProps('accounts')}>
        <h3>Accounts</h3>
        <table><tbody>
          {s?.accounts.map((a) => (
            <tr key={a.id}><td style={{ color: a.color }}>{a.name}</td><td>{a.kind}</td><td>{a.platform}</td><td>{a.login || ''}</td><td>{a.server}</td>
              <td>{a.platform === 'mt5' ? (a.has_password ? 'password saved' : 'no password') : a.platform === 'exness_api' ? `${a.api_environment ?? 'demo'} · ${a.has_password ? 'API key saved' : 'no API key'}` : ''}</td></tr>
          ))}
        </tbody></table>
        <h4>Add or update an account</h4>
        <div className="form-grid">
          <label>Connection<select {...f('platform')}><option value="mt5">MT5 terminal (Exness, Vantage, prop firms)</option><option value="exness_api">Exness Trader API</option></select></label>
          <label>Name<input {...f('name')} placeholder={isApi ? 'Exness API demo' : 'Exness Pro 1'} /></label>
          <label>Type<select {...f('kind')}><option value="demo">demo</option><option value="live">live</option>{!isApi && <option value="prop">prop</option>}</select></label>
          {!isApi && <label>Broker / firm<input {...f('broker')} /></label>}
          {!isApi && <label>Server<input {...f('server')} placeholder="Exness-MT5Real8" /></label>}
          <label>{isApi ? 'Account number' : 'Login'}<input {...f('login')} inputMode="numeric" /></label>
          {!isApi && <label>Password<input type="password" autoComplete="new-password" {...f('password')} placeholder="kept in Windows Credential Manager" /></label>}
          {!isApi && <label className="span2">Portable terminal path<input {...f('terminal_path')} placeholder="C:\MT5\exness-1\terminal64.exe" /></label>}
          {isApi && <>
            <label className="span2">Gateway host (API Management &gt; DNS Hostnames)<input {...f('api_host')} placeholder="https://…exness….com" /></label>
            <label>Environment<select {...f('api_environment')}><option value="demo">demo / trial</option><option value="live">live (real money)</option></select></label>
            {form.api_environment === 'live' && <label>Allow live trading<input type="checkbox" checked={form.allow_live_trading} disabled={form.kind !== 'live'}
              onChange={(e) => setForm({ ...form, allow_live_trading: e.target.checked })} /></label>}
            <label>API key id<input type="password" autoComplete="off" {...f('api_key')} placeholder="exnsk-… (write-only)" /></label>
            <label className="span2">Private signing key<textarea rows={3} autoComplete="off" spellCheck={false} value={form.private_key}
              onChange={(e) => setForm({ ...form, private_key: e.target.value })} placeholder="128 hex characters, or PEM; kept in Windows Credential Manager, never shown again" /></label>
            <label className="span2">Allowed symbols (empty = all)<input {...f('allowed_symbols')} placeholder="XAUUSD, EURUSD" /></label>
          </>}
          <label className="span2">Symbol map (chart=broker)<input {...f('symbol_map')} placeholder="XAUUSD=XAUUSDm, EURUSD=EURUSDm" /></label>
          <label>Color<input type="color" {...f('color')} /></label>
        </div>
        {isApi && <div className="muted">Create the key in Exness Personal Area &gt; API Management (Trading: Full access for one account, or Read-only), add allowed IPs there, and start with a demo/trial account. Orders still pass the risk engine.</div>}
        <div className="modal-actions"><button className="primary" onClick={saveAccount}>Save account</button></div>
        </section>
        <section {...secProps('risk')}><RiskRules accounts={s?.accounts ?? []} /></section>
        <section {...secProps('ai-keys')}>
        <h4>AI provider keys</h4>
        <div className="muted">Canonical place: AI panel → AI settings → Providers (presets, models, fallback order). This quick key entry writes the same credential store.
          {' '}<button onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'ai', title: 'AI' } })); }}>Open AI panel</button></div>
        <div className="form-grid">
          <label>Provider<select value={keyFor} onChange={(e) => setKeyFor(e.target.value)}>
            <option value="">{providersErr ? 'providers could not be read' : 'choose…'}</option>
            {(asArray<AiProvider>(s?.ai?.providers) ?? []).filter((p) => p.key_ref).map((p) => <option key={p.id} value={p.id}>{p.label}{p.has_key ? ' (key saved)' : ''}</option>)}
          </select></label>
          <label>API key<input type="password" autoComplete="off" value={keyVal} onChange={(e) => setKeyVal(e.target.value)} /></label>
        </div>
        {providersErr && <StaleNote message={`${providersErr} An empty provider list above does not mean no providers are configured.`} onRetry={load} />}
        <div className="muted">Base URL and model of each provider (OpenAI, OpenRouter, Ollama, your proxy, Claude CLI) are in settings.json in the data folder.</div>
        <div className="modal-actions"><button onClick={saveKey} disabled={!keyFor || !keyVal}>Save key</button></div>
        </section>
        <section {...secProps('signals')}><SignalsSettings /></section>
        <section {...secProps('sara')}><SaraSettings /></section>
        <section {...secProps('telegram')}><TelegramKey /></section>
        <section {...secProps('notifications')}><NotifySettings /></section>
        <section {...secProps('backups')}><BackupSettings /></section>
        <section {...secProps('rithmic')}><RithmicSettings /></section>
        <section {...secProps('remote')}><RemoteSettings /></section>
        <div className="modal-actions"><button onClick={onClose}>Close</button></div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Per-account risk rules, applied live. The engine refuses anything looser than the ceiling in settings.json. */
function RiskRules({ accounts }: { accounts: SettingsAccount[] }) {
  const live = Object.values(useApp((st) => st.accounts));
  const [id, setId] = useState('');
  const [r, setR] = useState<RiskForm | null>(null);
  const [loadedFor, setLoadedFor] = useState('');
  // Load saved rules only when the chosen account changes: a connect or disconnect must not wipe unsaved edits.
  useEffect(() => {
    const want = riskFormToLoad(id, live.map((x) => x.id), loadedFor);
    const a = want ? live.find((x) => x.id === want) : null;
    if (a) { setId(a.id); setR({ ...a.risk }); setLoadedFor(a.id); }
  }, [id, live.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!r || !accounts.length) return null;
  const num = (k: string, label: string, step = 1, hint = '') => (
    <label>{label}<input type="number" step={step} min={0} value={(r[k] as number | undefined) ?? 0} onChange={(e) => setR({ ...r, [k]: Number(e.target.value) })} />{hint ? <small className="muted">{hint}</small> : null}</label>
  );
  const save = async () => {
    const nl = newsLockProblem(r);
    if (nl) { toast(nl, 'bad'); return; }
    try { await api(`/settings/accounts/${encodeURIComponent(id)}/risk`, { method: 'PUT', json: r }); toast('Risk rules saved and active now', 'good'); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <>
      <h4>Risk rules</h4>
      <div className="form-grid">
        <label>Account<select value={id} onChange={(e) => setId(e.target.value)}>{live.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        {num('risk_per_trade_pct', 'Risk per trade, %', 0.1)}
        {num('daily_loss_pct', 'Daily loss limit, %', 0.5)}
        {num('max_dd_pct', 'Max drawdown, %', 1)}
        {num('max_open_risk_pct', 'Open risk cap, %', 0.5)}
        {num('max_losses_in_row', 'Pause after losses in a row', 1, '0 = off')}
        {num('pause_minutes', 'Pause length, minutes', 15)}
        {num('symbol_cooldown_minutes', 'Same-symbol cooldown after a loss, min', 5, '0 = off')}
      </div>
      <ExposureCaps key={id} r={r} setR={setR} />
      <NewsLockRules r={r} setR={setR} />
      <div className="modal-actions"><button className="primary" onClick={save}>Save risk rules</button></div>
    </>
  );
}

/** Exposure guard caps (risk if the stops are hit, % of equity; 0 = off). Only tighter than the ceiling is accepted. */
const ASSET_CLASSES = ['fx', 'metals', 'indices', 'crypto', 'energy', 'other'];
function ExposureCaps({ r, setR }: { r: RiskForm; setR: (x: RiskForm) => void }) {
  const [groups, setGroups] = useState(() => Object.entries(r.correlation_groups || {}).map(([k, v]) => `${k}: ${v.join(', ')}`).join('; '));
  const n = (k: string, label: string, step: number, hint: string) => (
    <label>{label}<input aria-label={label} type="number" step={step} min={0} value={(r[k] as number | undefined) ?? 0} onChange={(e) => setR({ ...r, [k]: Number(e.target.value) })} /><small className="muted">{hint}</small></label>
  );
  const cls = r.asset_class_risk_pct || {};
  const setGroupsText = (t: string) => {
    setGroups(t);
    const out: Record<string, string[]> = {};
    for (const part of t.split(';')) {
      const [name, list] = part.split(':');
      const ms = (list || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
      if (name?.trim() && ms.length >= 2) out[name.trim()] = ms;
    }
    setR({ ...r, correlation_groups: out });
  };
  return (
    <>
      <h5 className="muted">Exposure guard</h5>
      <div className="form-grid three exposure-caps">
        {n('max_currency_risk_pct', 'Max net risk per currency, %', 0.5, '0 = off; long EURUSD + long GBPUSD = USD twice')}
        {n('max_correlated_risk_pct', 'Max risk in a correlated group, %', 0.5, '0 = off')}
        <label className="inline"><input type="checkbox" checked={r.use_builtin_correlation !== false} onChange={(e) => setR({ ...r, use_builtin_correlation: e.target.checked })} /> Built-in correlated groups</label>
        {n('max_trades_per_day', 'Max trades per day', 1, '0 = off')}
        {n('max_trades_per_symbol_per_day', 'Max trades per symbol per day', 1, '0 = off')}
        {ASSET_CLASSES.map((c) => (
          <label key={c}>{`Max ${c} risk, %`}<input aria-label={`Max ${c} risk`} type="number" step={0.5} min={0} value={cls[c] ?? 0}
            onChange={(e) => { const v = Number(e.target.value); const next = { ...cls }; if (v > 0) next[c] = v; else delete next[c]; setR({ ...r, asset_class_risk_pct: next }); }} /></label>
        ))}
        <label className="span2">Own correlated groups (name: SYM, SYM; …  "-" in front = moves the other way)
          <input value={groups} onChange={(e) => setGroupsText(e.target.value)} placeholder="gold miners: XAUUSD, XAGUSD; usd: EURUSD, -USDCHF" /></label>
      </div>
    </>
  );
}

/** Telegram bot token for alert delivery (create a bot with @BotFather; the chat id goes in each alert). */
function RemoteSettings() {
  const [st, setSt] = useState<RemoteStatus | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const load = () => api<RemoteStatus>('/remote/status').then((d) => { setSt(d); setLoadErr(''); })
    .catch((e) => setLoadErr(loadError('Remote access settings', e)));
  useEffect(() => { load(); }, []);
  if (isRemote()) return null; // remote access is managed on the PC only
  if (!st) return loadErr
    ? <><h4>Remote access (phone and browser through Tailscale)</h4><PanelState message={loadErr} onRetry={load} /></>
    : null;
  const save = async (patch: Partial<RemoteStatus>) => {
    const { totp_set, devices, ...cfg } = { ...st, ...patch };
    try { await api('/settings/remote', { method: 'PUT', json: cfg }); setSt({ ...st, ...patch }); toast('Saved. Restart the app to apply.', 'good'); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  const makeSecret = async (rotate: boolean) => {
    if (rotate && !window.confirm('Replace the authenticator secret? Every remote device is signed out.')) return;
    try { setSetup(await api(`/remote/setup${rotate ? '?rotate=true' : ''}`, { method: 'POST' })); load(); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  const act = async (id: string, what: 'approve' | 'revoke') => {
    try { await api(`/remote/devices/${id}/${what}`, { method: 'POST' }); load(); } catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <>
      <h4>Remote access (phone and browser through Tailscale) {st.totp_set && <span className="badge">authenticator set</span>}</h4>
      <div className="form-grid">
        <label><span><input type="checkbox" checked={st.enabled} onChange={(e) => save({ enabled: e.target.checked })} /> Enabled</span></label>
        <label><span><input type="checkbox" checked={st.allow_trading} onChange={(e) => save({ allow_trading: e.target.checked })} /> Allow orders from remote devices</span></label>
        <label>Port (127.0.0.1)<input type="number" value={st.port} onChange={(e) => setSt({ ...st, port: Number(e.target.value) })} onBlur={() => save({ port: st.port })} /></label>
        <label>Tailscale name<input value={st.host} placeholder="pc-name.tailxxxx.ts.net" onChange={(e) => setSt({ ...st, host: e.target.value })} onBlur={() => save({ host: st.host })} /></label>
      </div>
      <div className="modal-actions">
        {!st.totp_set ? <button onClick={() => makeSecret(false)}>Set up authenticator</button> : <button onClick={() => makeSecret(true)}>Replace authenticator</button>}
      </div>
      {setup && (
        <div className="muted" style={{ userSelect: 'text' }}>
          Add this key to Google Authenticator, Microsoft Authenticator or Aegis (manual entry, time based). It is shown once.
          <pre>{setup.secret.match(/.{1,4}/g)?.join(' ')}</pre>
          <small>{setup.otpauth}</small>
          <div><button onClick={() => setSetup(null)}>I added it</button></div>
        </div>
      )}
      {st.devices.length > 0 && (
        <table><thead><tr><th>Device</th><th>From</th><th>State</th><th /></tr></thead><tbody>
          {st.devices.map((d) => (
            <tr key={d.id}><td title={d.name}>{d.name.slice(0, 40)}</td><td>{d.ip}</td><td>{d.approved_ms ? 'approved' : 'pending'}</td>
              <td>{!d.approved_ms && <button onClick={() => act(d.id, 'approve')}>Approve</button>} <button className="danger" onClick={() => act(d.id, 'revoke')}>Remove</button></td></tr>
          ))}
        </tbody></table>
      )}
    </>
  );
}

function RithmicSettings() {
  const [cfg, setCfg] = useState<RithmicCfg | null>(null);
  const [pw, setPw] = useState('');
  const [loadErr, setLoadErr] = useState('');
  const load = () => api<{ rithmic: RithmicCfg }>('/settings').then((s) => { setCfg(s.rithmic); setLoadErr(''); })
    .catch((e) => setLoadErr(loadError('Rithmic settings', e)));
  useEffect(() => { load(); }, []);
  if (!cfg) return loadErr
    ? <><h4>Rithmic (CME futures order flow, read-only)</h4><PanelState message={loadErr} onRetry={load} /></>
    : null;
  const set = <K extends keyof RithmicCfg>(k: K, v: RithmicCfg[K]) => setCfg({ ...cfg, [k]: v } as RithmicCfg);
  const save = async () => {
    try {
      const { has_password, ...body } = cfg;
      await api('/settings/rithmic', { method: 'PUT', json: body });
      if (pw) {
        const confirm = confirmReplace(cfg.password_ref, !!cfg.has_password);
        if (!confirm) { toast('Password not replaced: confirmation did not match', 'bad'); return; }
        await api('/secrets', { json: { ref: cfg.password_ref, value: pw, confirm } }); setPw(''); setCfg({ ...cfg, has_password: true });
      }
      toast('Rithmic settings saved. Reopen the order-flow stream to use them.', 'good');
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <>
      <h4>Rithmic (CME futures order flow, read-only) {cfg.has_password && <span className="badge">password saved</span>}</h4>
      <div className="form-grid">
        <label><span><input type="checkbox" checked={cfg.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Enabled</span></label>
        <label>User<input value={cfg.user} autoComplete="off" onChange={(e) => set('user', e.target.value)} /></label>
        <label>System<input value={cfg.system_name} onChange={(e) => set('system_name', e.target.value)} title="Rithmic Paper Trading, Rithmic Test, or your prop firm's system" /></label>
        <label>Gateway URL<input value={cfg.url} onChange={(e) => set('url', e.target.value)} /></label>
        <label>App name<input value={cfg.app_name} onChange={(e) => set('app_name', e.target.value)} title="The name Rithmic approves in conformance" /></label>
        <label>App version<input value={cfg.app_version} onChange={(e) => set('app_version', e.target.value)} /></label>
        <label className="span2">Password (stored in Windows Credential Manager)<input type="password" autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
      </div>
      <div className="modal-actions"><button onClick={save}>Save Rithmic</button></div>
    </>
  );
}

/** Seating Time signals: n8n is the brain, the terminal displays + triggers (top-bar strip). */
function SignalsSettings() {
  const [cfg, setCfg] = useState<SignalsCfg | null>(null);
  const [token, setToken] = useState('');
  const [loadErr, setLoadErr] = useState('');
  const load = () => api<{ signals: SignalsCfg }>('/settings').then((s) => { setCfg(s.signals); setLoadErr(''); })
    .catch((e) => setLoadErr(loadError('Signals settings', e)));
  useEffect(() => { load(); }, []);
  if (!cfg) return loadErr
    ? <><h4>Signals — Seating Time (n8n)</h4><PanelState message={loadErr} onRetry={load} /></>
    : null;
  const set = <K extends keyof SignalsCfg>(k: K, v: SignalsCfg[K]) => setCfg({ ...cfg, [k]: v } as SignalsCfg);
  const save = async () => {
    try {
      const { has_token, ...body } = cfg;
      await api('/settings/signals', { method: 'PUT', json: { ...body, poll_seconds: Number(body.poll_seconds) || 5 } });
      if (token) { await api('/secrets', { json: { ref: 'signals:relay', value: token } }); setToken(''); setCfg({ ...cfg, has_token: true }); }
      toast('Signals settings saved', 'good');
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <>
      <h4>Signals — Seating Time (n8n) {cfg.has_token && <span className="badge">token saved</span>}</h4>
      <div className="muted">The n8n workflow stays the single brain. It posts each result to the relay; the engine polls the relay and shows GO / WAIT / SKIP in the top bar. “hi · Run now” in the strip triggers the workflow through the relay.</div>
      <div className="form-grid">
        <label className="span2">Relay base URL (e.g. https://n8n.ecomex.cloud/seating-relay)<input value={cfg.relay_url} autoComplete="off" onChange={(e) => set('relay_url', e.target.value)} /></label>
        <label className="span2">Run URL override for “hi” (empty = relay base + /hi)<input value={cfg.run_url} autoComplete="off" onChange={(e) => set('run_url', e.target.value)} /></label>
        <label>Poll every (seconds)<input inputMode="numeric" value={cfg.poll_seconds} onChange={(e) => set('poll_seconds', e.target.value)} /></label>
        <label>Relay token (Windows Credential Manager)<input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></label>
      </div>
      <div className="modal-actions"><button onClick={save}>Save signals</button></div>
    </>
  );
}

/** Sara bridge: left-rail Sara panel <-> HTTPS relay <-> Sara (docs/SARA-BRIDGE.md).
 * Boss pastes the relay base URL + token here; token goes to Windows Credential
 * Manager (write-only), never settings.json. Empty URL = bridge off, queue local. */
function SaraSettings() {
  const [cfg, setCfg] = useState<SaraCfg | null>(null);
  const [token, setToken] = useState('');
  const [loadErr, setLoadErr] = useState('');
  const load = () => api<{ sara: SaraCfg }>('/settings').then((s) => { setCfg(s.sara); setLoadErr(''); })
    .catch((e) => setLoadErr(loadError('Sara settings', e)));
  useEffect(() => { load(); }, []);
  if (!cfg) return loadErr
    ? <><h4>Sara bridge</h4><PanelState message={loadErr} onRetry={load} /></>
    : null;
  const set = <K extends keyof SaraCfg>(k: K, v: SaraCfg[K]) => setCfg({ ...cfg, [k]: v } as SaraCfg);
  const save = async () => {
    try {
      const confirm = token ? confirmReplace('sara:relay', !!cfg.has_token) : '';
      if (token && !confirm) { toast('Sara token not replaced: confirmation did not match', 'bad'); return; }
      const { has_token, ...body } = cfg;
      await api('/settings/sara', { method: 'PUT', json: { ...body, poll_seconds: Number(body.poll_seconds) || 1 } });
      if (token) {
        await api('/secrets', { json: { ref: 'sara:relay', value: token, confirm } });
        setToken(''); setCfg({ ...cfg, has_token: true });
      }
      toast('Sara settings saved', 'good');
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <>
      <h4>Sara bridge {cfg.has_token && <span className="badge">token saved</span>}</h4>
      <div className="muted">Message Sara from the left rail (below AI), like Telegram. The terminal cannot reach Sara directly, so both sides meet at your HTTPS relay (scripts/sara_relay.py). Paste the relay base URL and its token here — the token is kept in Windows Credential Manager and never shown again. Propose-only: Sara can Prepare a ticket, never place an order.</div>
      <div className="form-grid">
        <label className="span2">Relay base URL (https, e.g. https://example.com/sara-relay)<input value={cfg.relay_url} autoComplete="off" onChange={(e) => set('relay_url', e.target.value)} /></label>
        <label>Reply poll every (seconds)<input inputMode="numeric" value={cfg.poll_seconds} onChange={(e) => set('poll_seconds', e.target.value)} /></label>
        <label>Relay token (Windows Credential Manager)<input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></label>
      </div>
      <div className="modal-actions"><button onClick={save}>Save Sara bridge</button></div>
    </>
  );
}

function TelegramKey() {
  const [val, setVal] = useState('');
  // null = not known yet (check running or failed). Saving stays blocked
  // while unknown: treating a failed check as "no token saved" would skip
  // the type-to-replace confirmation and blindly overwrite a saved token.
  const [has, setHas] = useState<boolean | null>(null);
  const [hasErr, setHasErr] = useState('');
  const check = () => { api<{ exists: boolean }>('/secrets/telegram:bot')
    .then((r) => { setHas(r.exists); setHasErr(''); })
    .catch((e) => { setHas(null); setHasErr(loadError('Whether a Telegram token is saved', e)); }); };
  useEffect(check, []);
  const save = async () => {
    if (has === null) { toast('Token not saved: whether one is already saved is unknown. Retry the check first.', 'bad'); return; }
    const confirm = confirmReplace('telegram:bot', has);
    if (!confirm) { toast('Token not replaced: confirmation did not match', 'bad'); return; }
    try { await api('/secrets', { json: { ref: 'telegram:bot', value: val, confirm } }); setVal(''); setHas(true); setHasErr(''); toast('Telegram bot token saved', 'good'); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <>
      <h4>Telegram alerts {has === true && <span className="badge">token saved</span>}</h4>
      {hasErr
        ? <StaleNote message={`${hasErr} Saving is blocked until the check succeeds, so a saved token is never replaced without confirmation.`} onRetry={check} />
        : has === null && <div className="small-note panel-stale" role="status">Checking whether a Telegram token is already saved…</div>}
      <div className="form-grid">
        <label className="span2">Bot token (from @BotFather)<input type="password" autoComplete="off" value={val} onChange={(e) => setVal(e.target.value)} /></label>
      </div>
      <div className="modal-actions"><button onClick={save} disabled={!val || has === null}>Save token</button></div>
    </>
  );
}

/** Account notifications (engine alerts.py): in the app and to Telegram, with thresholds and a cooldown. */
function NotifySettings() {
  const [f, setF] = useState<NotifyForm | null>(null);
  const [err, setErr] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const load = () => api<unknown>('/settings/notify').then((n) => { setF(notifyToForm(n)); setLoadErr(''); })
    .catch((e) => setLoadErr(loadError('Notification settings', e)));
  useEffect(() => { load(); }, []);
  if (!f) return loadErr
    ? <><h4 id="notify-h">Notifications</h4><PanelState message={`${loadErr} Existing notification rules are unchanged.`} onRetry={load} /></>
    : null;
  const set = (patch: Partial<NotifyForm>) => { setF({ ...f, ...patch }); setErr({}); };
  const txt = (k: keyof NotifyForm, label: string, hint = '', mode: 'decimal' | 'numeric' | 'text' = 'numeric') => (
    <label className={err[k] ? 'has-err' : undefined}>{label}
      <input inputMode={mode} aria-invalid={err[k] ? true : undefined} value={String(f[k])} onChange={(e) => set({ [k]: e.target.value } as Partial<NotifyForm>)} />
      {err[k] ? <small className="field-err" role="alert">{err[k]}</small> : hint ? <small className="muted">{hint}</small> : null}
    </label>
  );
  const save = async () => {
    const r = buildNotify(f);
    if (!r.ok) { setErr(r.errors); toast('Check the highlighted fields', 'bad'); return; }
    setBusy(true);
    try { setF(notifyToForm(await api('/settings/notify', { method: 'PUT', json: r.body }))); toast('Notification settings saved', 'good'); }
    catch (e) { toast(`Notifications: ${(e as Error).message}`, 'bad'); }
    finally { setBusy(false); }
  };
  return (
    <section className="settings-sec" aria-labelledby="notify-h">
      <h4 id="notify-h">Notifications</h4>
      <div className="muted">Account alerts: margin level, drawdown, locks, broker disconnects, positions without a stop loss, the equity guard and trade management. Each condition is sent at most once per cooldown.</div>
      <div className="form-grid">
        <label className="inline"><input type="checkbox" checked={f.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Notifications on</label>
        <label className="inline"><input type="checkbox" checked={f.app} disabled={!f.enabled} onChange={(e) => set({ app: e.target.checked })} /> In the app (toast and bell)</label>
        <label className="inline"><input type="checkbox" checked={f.telegram} disabled={!f.enabled} onChange={(e) => set({ telegram: e.target.checked })} /> To Telegram (uses the bot token above)</label>
        {txt('telegram_chat_id', 'Telegram chat id', 'Message your bot, then read the id from @userinfobot', 'text')}
        {txt('margin_level_pct', 'Alert below margin level, %', '0 = off', 'decimal')}
        {txt('disconnect_s', 'Broker down for, seconds')}
        {txt('no_sl_grace_s', 'Position without stop loss after, seconds')}
        {txt('cooldown_min', 'Repeat the same alert after, minutes')}
      </div>
      <fieldset className="kinds" disabled={!f.enabled}>
        <legend className="muted">Send these</legend>
        {Object.keys(f.kinds).map((k) => (
          <label key={k} className="inline"><input type="checkbox" checked={!!f.kinds[k]} onChange={(e) => set({ kinds: { ...f.kinds, [k]: e.target.checked } })} /> {NOTIFY_LABEL[k] ?? k}</label>
        ))}
      </fieldset>
      <div className="modal-actions"><button className="primary" disabled={busy} onClick={save}>Save notifications</button></div>
    </section>
  );
}

/** Database and settings backups (engine backup.py): list, back up now, restore with a typed confirm. */
function BackupSettings() {
  const [d, setD] = useState<BackupsPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [word, setWord] = useState('');
  const [withSettings, setWithSettings] = useState(false);
  const [restored, setRestored] = useState<string | null>(null);
  const remote = isRemote();
  const load = () => api<BackupsPayload>('/backups').then((r) => {
      const backups = asArray<BackupEntry>(r?.backups);
      // unreadable list must not read as "No backups yet"
      setD(backups ? { ...r, backups } : { error: unreadable('Backups'), backups: null });
    }).catch((e) => setD({ error: loadError('Backups', e), backups: null }));
  useEffect(() => { load(); }, []);
  if (!d) return null;
  const now = async () => {
    setBusy(true);
    try { const b = await api<{ name?: string }>('/backups', { method: 'POST' }); toast(`Backup ${b?.name ?? ''} made`, 'good'); load(); }
    catch (e) { toast(`Backup: ${(e as Error).message}`, 'bad'); }
    finally { setBusy(false); }
  };
  const restore = async () => {
    if (!restoring || !restoreConfirmed(word)) return;
    setBusy(true);
    try {
      await api(`/backups/${encodeURIComponent(restoring)}/restore`, { json: { confirm: 'RESTORE', settings: withSettings } });
      setRestored(restoring); setRestoring(null); setWord('');
      toast('Backup restored. Restart the app now.', 'good');
      load();
    } catch (e) { toast(`Restore: ${(e as Error).message}`, 'bad'); }
    finally { setBusy(false); }
  };
  const sched = d.scheduler;
  const when = (ms: number) => new Date(ms).toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return (
    <section className="settings-sec" aria-labelledby="backups-h">
      <h4 id="backups-h">Backups</h4>
      <div className="muted">
        The journal database and settings.json are copied and checked every night{sched ? ` at ${String(sched.hour).padStart(2, '0')}:00` : ''}; the newest {d.keep ?? 14} are kept.
        {sched?.last_error ? <span className="bad"> Last nightly backup failed: {sched.last_error}</span> : null}
      </div>
      {d.error && <div className="bad">{d.error}</div>}
      {restored && <div className="restart-note" role="alert"><b>Backup {restored} restored.</b> Restart the app now: close every window and open it again, so every part reads the restored data. Your previous data was saved as a pre-restore backup.</div>}
      <table className="backups">
        <thead><tr><th>Made</th><th>Why</th><th>Size</th><th>Check</th><th>Settings</th><th /></tr></thead>
        <tbody>
          {(d.backups ?? []).map((b) => (
            <tr key={b.name}>
              <td title={b.name}>{when(b.created_ms)}</td><td>{b.reason}</td><td>{fmtBytes(b.db_bytes)}</td>
              <td className={b.ok ? 'good' : 'bad'} title={b.integrity}>{b.ok ? 'OK' : b.integrity || 'failed'}</td>
              <td>{b.settings ? 'yes' : 'no'}</td>
              <td className="row-actions">{!remote && b.ok && <button onClick={() => { setRestoring(b.name); setWord(''); setWithSettings(false); }}>Restore…</button>}</td>
            </tr>
          ))}
          {d.backups && !d.backups.length && <tr><td colSpan={6} className="muted">No backups yet</td></tr>}
          {!d.backups && <tr><td colSpan={6} className="muted">Backup list unknown — see the note above. This does not mean there are none.</td></tr>}
        </tbody>
      </table>
      {restoring && (
        <div className="restore-confirm" role="group" aria-labelledby="restore-h">
          <b id="restore-h">Restore {restoring}?</b>
          <span>This replaces the journal, trade history and management rules with the backup. The current data is saved first as a pre-restore backup. Restart the app after the restore.</span>
          <label className="inline"><input type="checkbox" checked={withSettings} onChange={(e) => setWithSettings(e.target.checked)} /> Also restore settings.json (accounts, risk rules, AI providers)</label>
          <label>Type RESTORE to confirm<input aria-label="Type RESTORE to confirm" autoComplete="off" spellCheck={false} value={word} onChange={(e) => setWord(e.target.value)} placeholder="RESTORE" /></label>
          <div className="modal-actions">
            <button onClick={() => setRestoring(null)}>Cancel</button>
            <button className="danger" disabled={busy || !restoreConfirmed(word)} onClick={restore}>Restore backup</button>
          </div>
        </div>
      )}
      <div className="modal-actions">
        {remote ? <span className="muted">Backups and restores run on the PC only.</span> : <button disabled={busy} onClick={now}>Back up now</button>}
      </div>
    </section>
  );
}
