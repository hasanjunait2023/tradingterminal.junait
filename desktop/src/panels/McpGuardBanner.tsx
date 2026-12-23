// SEC-01: MT5 internal MCP/AI looks ON -> warnings centre only.
// Boss 2026-12-22 10:40 PM: warning only, orders allowed.
// Boss 2026-12-22 11:48 PM: no frontline warnings at all.
import { useEffect, useRef, useState } from 'react';
import { warn } from '../lib/store';
import { api, onEvent } from '../lib/api';
import { mcpBanner, parseMcpGuard, type McpGuardStatus } from './mcpGuard';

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
  const sent = useRef('');
  useEffect(() => {
    if (!banner) { sent.current = ''; return; }
    const sig = banner.title + banner.detail;
    if (sent.current === sig) return;
    sent.current = sig;
    warn(banner.title, 'warn', { detail: `${banner.detail} ${banner.fix}`, source: 'MT5 MCP', key: 'mcp-guard' });
  }, [banner?.title, banner?.detail]);
  return null; // warnings centre only — no frontline banner (Boss 2026-12-22)
}
