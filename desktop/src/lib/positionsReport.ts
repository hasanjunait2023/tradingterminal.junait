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
