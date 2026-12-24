// What the renderer reports to the Electron supervisor about open positions
// (audit F1). Only a connected engine's count is fresh evidence: while the
// engine is down the store is frozen, so reporting it would keep refreshing
// the supervisor's timestamp and its staleness warning ("count unknown/stale
// — check MT5") could never trigger. Returning null = report nothing, let
// the last connected count age.
export function positionsToReport(state: {
  connected: boolean;
  positions: Record<string, unknown[]>;
}): number | null {
  if (!state.connected) return null;
  return Object.values(state.positions).reduce((sum, list) => sum + list.length, 0);
}

// Close-app guard (ATAS-style close warning): the detailed exposure the renderer
// reports so the main process can name counts/symbols and highlight missing
// SL/TP before the app (and engine) goes away. Read-only facts only. Same
// freshness rule as above: disconnected = report nothing, let the last report
// age into the guard's "could not be confirmed" warning.
export interface CloseGuardRow {
  symbol: string; side: 'buy' | 'sell'; volume: number;
  sl: number | null; tp: number | null; account: string;
}
export interface CloseGuardReport { positions: CloseGuardRow[]; pendings: CloseGuardRow[] }

interface ExposureRow {
  symbol: string; side: 'buy' | 'sell'; volume: number; sl: number | null; tp: number | null;
}

export function closeGuardReport(state: {
  connected: boolean;
  accounts: Record<string, { name?: string }>;
  positions: Record<string, ExposureRow[]>;
  pendings: Record<string, ExposureRow[]>;
}): CloseGuardReport | null {
  if (!state.connected) return null;
  const rows = (byAccount: Record<string, ExposureRow[]>): CloseGuardRow[] =>
    Object.entries(byAccount).flatMap(([accountId, list]) =>
      (Array.isArray(list) ? list : []).map((r) => ({
        symbol: r.symbol, side: r.side, volume: r.volume,
        sl: r.sl ?? null, tp: r.tp ?? null,
        account: state.accounts[accountId]?.name ?? '',
      })));
  return { positions: rows(state.positions), pendings: rows(state.pendings) };
}
