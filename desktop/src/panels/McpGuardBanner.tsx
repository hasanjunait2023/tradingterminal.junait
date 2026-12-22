// SEC-01 red banner: shown while the engine's probe sees MT5's internal MCP/AI server ON.
// Polls GET /mcp-guard and also reacts to the engine's mcp_guard transition event, so the banner
// appears/clears without a reload. It can only report — turning the server off is Boss's clicks
// inside MT5, and nothing here connects to it.
import { useEffect, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { mcpBanner, parseMcpGuard, type McpGuardStatus } from './mcpGuard';
import './mcpGuard.css';

export function McpGuardBanner() {
  const [status, setStatus] = useState<McpGuardStatus | null>(null);
  useEffect(() => {
    let dead = false;
    const load = () => api('/mcp-guard')
      .then((r) => { if (!dead) setStatus(parseMcpGuard(r)); })
      .catch(() => { /* engine not up yet; keep last known state, next poll retries */ });
    load();
    const off = onEvent((e) => { if (e.type === 'mcp_guard') setStatus(parseMcpGuard(e)); });
    const t = setInterval(load, 15_000);
    return () => { dead = true; off(); clearInterval(t); };
  }, []);
  const banner = mcpBanner(status);
  if (!banner) return null;
  return (
    <div className="mcp-guard-banner" role="alert">
      <b>{banner.title}</b>
      <span>{banner.detail}</span>
      <span className="mcp-guard-fix">{banner.fix}</span>
    </div>
  );
}
