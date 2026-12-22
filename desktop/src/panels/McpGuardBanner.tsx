// SEC-01 compact banner: ONE line while MT5's internal MCP/AI server looks ON.
// Boss 2026-12-22: the old 3-line red block ate the screen. Now: single line,
// details on expand (title tooltip too), dismissible for the session — but a
// small red lock chip always remains so the locked state is never hidden.
// Lock behaviour is engine-side and unchanged. Turning MCP off is Boss's clicks.
import { useEffect, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { mcpBanner, parseMcpGuard, type McpGuardStatus } from './mcpGuard';
import './mcpGuard.css';

const DISMISS_KEY = 'tt.mcpBannerDismissed';

export function McpGuardBanner() {
  const [status, setStatus] = useState<McpGuardStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(DISMISS_KEY) === '1');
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
  if (dismissed && !open) {
    return (
      <button type="button" className="mcp-guard-chip" role="alert"
        title={`${banner.title}. ${banner.detail} ${banner.fix}`}
        onClick={() => setOpen(true)}>
        🔒 MT5 MCP ON — new orders locked
      </button>
    );
  }
  return (
    <div className="mcp-guard-banner" role="alert" title={`${banner.detail} ${banner.fix}`}>
      <b>🔒 {banner.title}</b>
      <button type="button" className="mcp-guard-btn" onClick={() => setOpen((v) => !v)}>
        {open ? 'Hide' : 'Details'}
      </button>
      <button type="button" className="mcp-guard-btn" aria-label="Dismiss for this session"
        onClick={() => { sessionStorage.setItem(DISMISS_KEY, '1'); setDismissed(true); setOpen(false); }}>
        ✕
      </button>
      {open && <span className="mcp-guard-detail">{banner.detail} {banner.fix}</span>}
    </div>
  );
}
