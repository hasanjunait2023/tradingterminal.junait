import { useEffect, useState } from 'react';
import { api, isRemote } from '../lib/api';
import { toast } from '../lib/store';

// Accounts and AI keys. Passwords and keys go straight to the Windows Credential Manager through
// the engine (/secrets is write-only); they are never stored in settings.json or shown again.
export function Settings({ onClose }: { onClose: () => void }) {
  const [s, setS] = useState<any>(null);
  const [form, setForm] = useState({ id: '', name: '', kind: 'demo', platform: 'mt5', broker: 'Exness', server: '', login: '', terminal_path: '', color: '#4c8dff', password: '', symbol_map: '' });
  const [keyFor, setKeyFor] = useState('');
  const [keyVal, setKeyVal] = useState('');

  const load = () => api('/settings').then(setS).catch((e) => toast(e.message, 'bad'));
  useEffect(() => { load(); }, []);

  async function saveAccount() {
    const id = form.id.trim() || form.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (!id || !form.login || !form.server || !form.terminal_path) { toast('Name, login, server and terminal path are required', 'bad'); return; }
    const ref = `mt5:${id}`;
    try {
      if (form.password) await api('/secrets', { json: { ref, value: form.password } });
      const symbol_map: Record<string, string> = {};
      for (const pair of form.symbol_map.split(',').map((x) => x.trim()).filter(Boolean)) {
        const [canon, broker] = pair.split('=').map((x) => x.trim());
        if (canon && broker) symbol_map[canon.toUpperCase()] = broker;
      }
      await api('/settings/accounts', { method: 'PUT', json: {
        id, name: form.name || id, kind: form.kind, platform: 'mt5', broker: form.broker, server: form.server,
        login: Number(form.login), terminal_path: form.terminal_path, color: form.color, credential_ref: ref, symbol_map,
      } });
      setForm({ ...form, password: '' });
      toast('Account saved. Restart the app to connect it.', 'good');
      load();
    } catch (e: any) { toast(e.message, 'bad'); }
  }

  async function saveKey() {
    const p = s?.ai.providers.find((x: any) => x.id === keyFor);
    if (!p?.key_ref || !keyVal) return;
    try { await api('/secrets', { json: { ref: p.key_ref, value: keyVal } }); setKeyVal(''); toast(`Key saved for ${p.label}`, 'good'); load(); }
    catch (e: any) { toast(e.message, 'bad'); }
  }

  const f = (k: keyof typeof form) => ({ value: form[k], onChange: (e: any) => setForm({ ...form, [k]: e.target.value }) });
  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <h3>Accounts</h3>
        <table><tbody>
          {s?.accounts.map((a: any) => (
            <tr key={a.id}><td style={{ color: a.color }}>{a.name}</td><td>{a.kind}</td><td>{a.platform}</td><td>{a.login || ''}</td><td>{a.server}</td>
              <td>{a.platform === 'mt5' ? (a.has_password ? 'password saved' : 'no password') : ''}</td></tr>
          ))}
        </tbody></table>
        <h4>Add or update an MT5 account (Exness or prop firm)</h4>
        <div className="form-grid">
          <label>Name<input {...f('name')} placeholder="Exness Pro 1" /></label>
          <label>Type<select {...f('kind')}><option value="demo">demo</option><option value="live">live</option><option value="prop">prop</option></select></label>
          <label>Broker / firm<input {...f('broker')} /></label>
          <label>Server<input {...f('server')} placeholder="Exness-MT5Real8" /></label>
          <label>Login<input {...f('login')} inputMode="numeric" /></label>
          <label>Password<input type="password" autoComplete="new-password" {...f('password')} placeholder="kept in Windows Credential Manager" /></label>
          <label className="span2">Portable terminal path<input {...f('terminal_path')} placeholder="C:\MT5\exness-1\terminal64.exe" /></label>
          <label className="span2">Symbol map (chart=broker)<input {...f('symbol_map')} placeholder="XAUUSD=XAUUSDm, EURUSD=EURUSDm" /></label>
          <label>Color<input type="color" {...f('color')} /></label>
        </div>
        <div className="modal-actions"><button className="primary" onClick={saveAccount}>Save account</button></div>
        <h4>AI provider keys</h4>
        <div className="form-grid">
          <label>Provider<select value={keyFor} onChange={(e) => setKeyFor(e.target.value)}>
            <option value="">choose…</option>
            {s?.ai.providers.filter((p: any) => p.key_ref).map((p: any) => <option key={p.id} value={p.id}>{p.label}{p.has_key ? ' (key saved)' : ''}</option>)}
          </select></label>
          <label>API key<input type="password" autoComplete="off" value={keyVal} onChange={(e) => setKeyVal(e.target.value)} /></label>
        </div>
        <div className="muted">Base URL and model of each provider (OpenAI, OpenRouter, Ollama, your proxy, Claude CLI) are in settings.json in the data folder.</div>
        <div className="modal-actions"><button onClick={saveKey} disabled={!keyFor || !keyVal}>Save key</button></div>
        <TelegramKey />
        <RithmicSettings />
        <RemoteSettings />
        <div className="modal-actions"><button onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

/** Telegram bot token for alert delivery (create a bot with @BotFather; the chat id goes in each alert). */
function RemoteSettings() {
  const [st, setSt] = useState<any>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);
  const load = () => api<any>('/remote/status').then(setSt).catch(() => {});
  useEffect(() => { load(); }, []);
  if (!st || isRemote()) return null; // remote access is managed on the PC only
  const save = async (patch: any) => {
    const { totp_set, devices, ...cfg } = { ...st, ...patch };
    try { await api('/settings/remote', { method: 'PUT', json: cfg }); setSt({ ...st, ...patch }); toast('Saved. Restart the app to apply.', 'good'); }
    catch (e: any) { toast(e.message, 'bad'); }
  };
  const makeSecret = async (rotate: boolean) => {
    if (rotate && !window.confirm('Replace the authenticator secret? Every remote device is signed out.')) return;
    try { setSetup(await api(`/remote/setup${rotate ? '?rotate=true' : ''}`, { method: 'POST' })); load(); }
    catch (e: any) { toast(e.message, 'bad'); }
  };
  const act = async (id: string, what: 'approve' | 'revoke') => {
    try { await api(`/remote/devices/${id}/${what}`, { method: 'POST' }); load(); } catch (e: any) { toast(e.message, 'bad'); }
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
          {st.devices.map((d: any) => (
            <tr key={d.id}><td title={d.name}>{d.name.slice(0, 40)}</td><td>{d.ip}</td><td>{d.approved_ms ? 'approved' : 'pending'}</td>
              <td>{!d.approved_ms && <button onClick={() => act(d.id, 'approve')}>Approve</button>} <button className="danger" onClick={() => act(d.id, 'revoke')}>Remove</button></td></tr>
          ))}
        </tbody></table>
      )}
    </>
  );
}

function RithmicSettings() {
  const [cfg, setCfg] = useState<any>(null);
  const [pw, setPw] = useState('');
  useEffect(() => { api<any>('/settings').then((s) => setCfg(s.rithmic)).catch(() => {}); }, []);
  if (!cfg) return null;
  const set = (k: string, v: any) => setCfg({ ...cfg, [k]: v });
  const save = async () => {
    try {
      const { has_password, ...body } = cfg;
      await api('/settings/rithmic', { method: 'PUT', json: body });
      if (pw) { await api('/secrets', { json: { ref: cfg.password_ref, value: pw } }); setPw(''); setCfg({ ...cfg, has_password: true }); }
      toast('Rithmic settings saved. Reopen the order-flow stream to use them.', 'good');
    } catch (e: any) { toast(e.message, 'bad'); }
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

function TelegramKey() {
  const [val, setVal] = useState('');
  const [has, setHas] = useState(false);
  useEffect(() => { api<{ exists: boolean }>('/secrets/telegram:bot').then((r) => setHas(r.exists)).catch(() => {}); }, []);
  const save = async () => {
    try { await api('/secrets', { json: { ref: 'telegram:bot', value: val } }); setVal(''); setHas(true); toast('Telegram bot token saved', 'good'); }
    catch (e: any) { toast(e.message, 'bad'); }
  };
  return (
    <>
      <h4>Telegram alerts {has && <span className="badge">token saved</span>}</h4>
      <div className="form-grid">
        <label className="span2">Bot token (from @BotFather)<input type="password" autoComplete="off" value={val} onChange={(e) => setVal(e.target.value)} /></label>
      </div>
      <div className="modal-actions"><button onClick={save} disabled={!val}>Save token</button></div>
    </>
  );
}
