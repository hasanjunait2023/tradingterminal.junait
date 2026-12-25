// Message builder for PanelState (kept JSX-free so it is unit-testable).

/** "Alerts could not be loaded (engine unreachable)." — the panel adds what
 *  the empty/stale view does and does not mean. */
export function loadError(what: string, e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  return `${what} could not be loaded${msg ? ` (${msg})` : ''}.`;
}

/** Bookmap-8.1-style connections-limit notice: when a venue/broker/engine refuses a
 *  new connection because a limit was hit, say that plainly (with what to do)
 *  instead of leaving a raw error line. Null for every other error, so callers
 *  keep their existing message. This app sets no connection cap of its own; the
 *  notice fires only on a limit refusal that actually came back. */
export function connectionLimitNotice(e: unknown): string | null {
  const msg = (e instanceof Error ? e.message : String(e ?? '')).trim();
  if (!msg) return null;
  const detail = msg.length > 160 ? `${msg.slice(0, 157)}…` : msg;
  if (/too many (connections|streams|subscriptions)|connections? limit|limit.{0,30}connections?|connections?.{0,30}(limit|exceeded|reached)|max(imum)? (number of )?connections/i.test(msg)) {
    return `Connection limit reached — the venue/broker refused another connection. Close an unused stream or window, wait a little, then retry. (${detail})`;
  }
  if (/\b429\b|too many requests|rate.?limit/i.test(msg)) {
    return `Rate limit reached — too many requests right now. Wait a little, then retry; nothing was sent. (${detail})`;
  }
  return null;
}
