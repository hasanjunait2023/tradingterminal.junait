// SEC-01: MT5's internal MCP/AI server can trade around this app's risk engine. The engine probes
// for it at start-up and periodically, locks new MT5 orders while it looks ON, and reports the state
// at GET /mcp-guard. This module is the pure banner logic (unit-tested); McpGuardBanner.tsx renders.
export interface McpGuardStatus {
  detected: boolean;
  reasons: string[];
  checked_ms: number;
  config_files: number;
  fix_steps: string;
  orders_locked: boolean;
}

export function parseMcpGuard(raw: unknown): McpGuardStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.detected !== 'boolean') return null;
  return {
    detected: r.detected,
    reasons: Array.isArray(r.reasons) ? r.reasons.filter((x): x is string => typeof x === 'string') : [],
    checked_ms: typeof r.checked_ms === 'number' ? r.checked_ms : 0,
    config_files: typeof r.config_files === 'number' ? r.config_files : 0,
    fix_steps: typeof r.fix_steps === 'string' ? r.fix_steps : '',
    orders_locked: r.orders_locked === true,
  };
}

export interface McpBanner { title: string; detail: string; fix: string }

/** Null = no banner (probe clean or status unknown — never cry wolf on a failed fetch). */
export function mcpBanner(status: McpGuardStatus | null): McpBanner | null {
  if (!status || !status.detected) return null;
  const why = status.reasons.length ? status.reasons.join('; ') : 'probe positive';
  return {
    title: "MT5's internal MCP/AI server looks ON — new MT5 orders are locked",
    detail: `${why}. It can send, modify and close orders around this app's risk engine, kill switch and audit trail. Closing or modifying existing positions still works.`,
    fix: status.fix_steps,
  };
}
