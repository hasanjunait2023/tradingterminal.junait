import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/store';

/** Connect Claude / ChatGPT / Codex to this terminal over MCP (propose-only). */
export function McpConnect() {
  const [status, setStatus] = useState<any>(null);
  const [token, setToken] = useState('');
  const load = () => api('/mcp/status').then(setStatus).catch(() => setStatus(null));
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, []);
  const gen = async () => { const r: any = await api('/mcp/token', { json: {} }); setToken(r.token); load(); };
  const revoke = async () => { await api('/mcp/token', { method: 'DELETE' }); setToken(''); load(); };
  const copy = (text: string) => { navigator.clipboard?.writeText(text); toast('Copied', 'good'); };
  const url = 'http://127.0.0.1:<engine-port>/mcp';
  const snippets: Record<string, string> = {
    'Claude Code': `claude mcp add --transport http trading-terminal ${url} --header "Authorization: Bearer ${token || '<token>'}"`,
    Codex: `codex mcp add trading-terminal --url ${url} --bearer-token-env-var TT_MCP_TOKEN`,
    'ChatGPT / Claude app': `Custom connector / MCP server URL: ${url}  (header Authorization: Bearer ${token || '<token>'})`,
    'Stdio (any client)': `command: python engine/mcp_stdio.py   env: TT_MCP_URL=${url} TT_MCP_TOKEN=${token || '<token>'}`,
  };
  return (
    <div className="ai-card" role="group" aria-label="Connect Claude ChatGPT Codex">
      <div className="ai-card-head"><b>Connect Claude / ChatGPT / Codex</b>
        <span className={status?.connected ? 'good' : 'muted'}>
          {status?.connected ? '● agent connected' : status?.has_token ? 'token ready' : 'no token yet'}</span></div>
      <div className="muted">Your own AI drives this terminal over MCP: chart, drawings, indicators, scripts,
        backtests, journal, watchlists, alerts, prop sim — propose-only, it can never place an order.</div>
      {status?.clients?.length > 0 && <div className="muted">Clients: {status.clients.map((c: any) => `${c.name} (${c.calls})`).join(' · ')}</div>}
      <div className="p-actions">
        <button className="primary" onClick={gen}>{status?.has_token ? 'Regenerate token' : 'Generate token'}</button>
        {status?.has_token && <button onClick={revoke}>Revoke</button>}
      </div>
      {token && <div className="muted">Token (shown once, stored in Credential Manager): <code>{token}</code>{' '}
        <button type="button" className="ai-link" onClick={() => copy(token)}>Copy</button></div>}
      {Object.entries(snippets).map(([k, v]) => (
        <div key={k} className="muted"><b>{k}:</b> <code>{v}</code>{' '}
          <button type="button" className="ai-link" onClick={() => copy(v)}>Copy</button></div>
      ))}
    </div>
  );
}
