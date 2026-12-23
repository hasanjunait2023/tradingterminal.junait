// Malformed-payload guards (robustness audit 2026-12-23). The engine's shapes
// are correct in production, but one missing field used to throw during render
// and blank the whole app (no error boundary). These helpers are the first
// line: a panel that receives a shape it cannot read says so in-panel instead
// of crashing; the error boundary is the second line for anything missed.
// Pure and JSX-free so they are unit-testable without a DOM.

/** The array, or null when the payload field is not an array at all.
 *  Null (not []) so callers can tell "engine said none" from "unreadable". */
export function asArray<T = any>(v: unknown): T[] | null {
  return Array.isArray(v) ? (v as T[]) : null;
}

/** The plain object, or null for arrays/null/primitives. */
export function asRecord(v: unknown): Record<string, any> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, any>) : null;
}

/** A finite number, or null. Strings that look numeric are NOT coerced:
 *  a price arriving as "2650.25" is a contract break, not a price. */
export function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** One WebSocket / NDJSON frame -> event object, or null when the frame is
 *  not JSON, not an object, or has no string `type`. Callers skip null
 *  frames (and count them) instead of throwing inside the socket handler. */
export function parseEngineEvent(raw: unknown): { type: string; [k: string]: any } | null {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch { return null; }
  }
  const rec = asRecord(v);
  if (!rec || typeof rec.type !== 'string' || !rec.type) return null;
  return rec as { type: string; [k: string]: any };
}

/** Validate the store's `account` event before it touches state. Returns a
 *  plain reason string when the payload is unreadable, else null. Positions
 *  and pendings must be arrays: a non-array here used to reach Positions'
 *  render and blank the app. */
export function accountEventProblem(e: Record<string, unknown>): string | null {
  const a = asRecord(e?.account);
  if (!a || typeof a.id !== 'string' || !a.id) return 'account event without an account id';
  if (!Array.isArray(e.positions)) return `positions for ${a.id} were not a list`;
  if (!Array.isArray(e.pendings)) return `pending orders for ${a.id} were not a list`;
  return null;
}

/** Honest in-panel wording for an unreadable payload. Never claims the
 *  thing is absent: "could not be read" is not "none". */
export function unreadable(what: string): string {
  return `${what} could not be read from the engine's answer. This does not mean there are none — retry, and check the broker terminal if it matters.`;
}

/** Boundary copy (panel and app level). Calm, no warning colour, states what
 *  is still true: the engine and any open positions are untouched by a
 *  display failure. */
export function boundaryCopy(name: string, appLevel: boolean): { title: string; body: string } {
  return appLevel
    ? {
        title: 'The terminal display stopped',
        body: 'Something in the app window failed to draw, so it stopped instead of showing numbers it could not trust. '
          + 'The engine and any open positions are not changed by this. Reload the app; if it stops again, '
          + 'check your positions in the broker terminal (MT5) and send the detail below with a bug report.',
      }
    : {
        title: `${name} stopped drawing`,
        body: `The ${name} panel hit data it could not draw and stopped, so the rest of the terminal keeps working. `
          + 'Nothing was sent to the broker. Retry the panel; if it stops again, the engine answer for this panel needs a look.',
      };
}

/** Short, safe error detail for the collapsed "detail" line: message only,
 *  truncated, never a stack with local paths in the headline. */
export function errorDetail(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (msg || 'unknown error').slice(0, 300);
}
