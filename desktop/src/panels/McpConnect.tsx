import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/store';

/** Connect Claude / ChatGPT / Codex to this terminal over MCP (propose-only).
 *  The token is shown once in its own row; snippets on screen always mask it
 *  as <token> — Copy inserts the real value, so a screenshot never spreads it. */
export function McpConnect() {
  const [status, setStatus] = useState<any>(null);
  const [statusErr, setStatusErr] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api('/mcp/status')
    .then((s) => { setStatus(s); setStatusErr(false); })
    .catch(() => setStatusErr(true));
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, []);
  const gen = async () => {
    setBusy(true);
    try { const r: any = await api('/mcp/token', { json: {} }); setToken(r.token || ''); load(); }
    catch (e: any) { toast(e.message || 'Could not generate a token', 'bad'); }
    finally { setBusy(false); }
  };
  const revoke = async () => {
    setBusy(true);
    try { await api('/mcp/token', { method: 'DELETE' }); setToken(''); load(); toast('MCP token revoked', 'good'); }
    catch (e: any) { toast(e.message || 'Could not revoke the token', 'bad'); }
    finally { setBusy(false); }
  };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast('Copied', 'good'); }
    catch { toast('Copy failed — select the text and copy it yourself', 'bad'); }
  };
  const url = 'http://127.0.0.1:<engine-port>/mcp';
  const shown = '<token>';
  const real = token || shown;
  // [label, on-screen (masked), copied (real token when just generated)]
  const snippets: [string, string, string][] = [
    ['Claude Code',
      `claude mcp add --transport http trading-terminal ${url} --header "Authorization: Bearer ${shown}"`,
      `claude mcp add --transport http trading-terminal ${url} --header "Authorization: Bearer ${real}"`],
    ['Codex',
      `codex mcp add trading-terminal --url ${url} --bearer-token-env-var TT_MCP_TOKEN`,
      `codex mcp add trading-terminal --url ${url} --bearer-token-env-var TT_MCP_TOKEN`],
    ['ChatGPT / Claude app',
      `Custom connector / MCP server URL: ${url}  (header Authorization: Bearer ${shown})`,
      `Custom connector / MCP server URL: ${url}  (header Authorization: Bearer ${real})`],
    ['Stdio (any client)',
      `command: python engine/mcp_stdio.py   env: TT_MCP_URL=${url} TT_MCP_TOKEN=${shown}`,
      `command: python engine/mcp_stdio.py   env: TT_MCP_URL=${url} TT_MCP_TOKEN=${real}`],
  ];
  return (
    <div className="ai-card" role="group" aria-label="Connect Claude ChatGPT Codex">
      <div className="ai-card-head"><b>Connect Claude / ChatGPT / Codex</b>
        <span className={status?.connected ? 'good' : 'muted'} role="status">
          {statusErr && !status ? 'status unknown — engine did not answer'
            : status?.connected ? 'agent connected' : status?.has_token ? 'token ready' : 'no token yet'}</span></div>
      <div className="muted">Your own AI drives this terminal over MCP: chart, drawings, indicators, scripts,
        backtests, journal, watchlists, alerts, prop sim — propose-only, it can never place an order.</div>
      {status?.clients?.length > 0 && <div className="muted">Clients: {status.clients.map((c: any) => `${c.name} (${c.calls})`).join(' · ')}</div>}
      <div className="p-actions">
        <button className="primary" disabled={busy} onClick={gen}>{status?.has_token ? 'Regenerate token' : 'Generate token'}</button>
        {status?.has_token && <button disabled={busy} onClick={revoke}>Revoke</button>}
      </div>
      {token && <div className="muted">Token (shown once, stored in Credential Manager): <code>{token}</code>{' '}
        <button type="button" className="ai-link" onClick={() => copy(token)}>Copy</button></div>}
      {snippets.map(([k, masked, full]) => (
        <div key={k} className="muted"><b>{k}:</b> <code>{masked}</code>{' '}
          <button type="button" className="ai-link" aria-label={`Copy ${k} snippet`} onClick={() => copy(full)}>Copy</button></div>
      ))}
      {!token && status?.has_token && <div className="muted">Snippets copy with &lt;token&gt; until you regenerate — the saved token is never shown again.</div>}
    </div>
  );
}
