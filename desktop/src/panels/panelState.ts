// Message builder for PanelState (kept JSX-free so it is unit-testable).

/** "Alerts could not be loaded (engine unreachable)." — the panel adds what
 *  the empty/stale view does and does not mean. */
export function loadError(what: string, e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  return `${what} could not be loaded${msg ? ` (${msg})` : ''}.`;
}
