// Pure restart policy for the Electron engine supervisor (audit F1). No Electron,
// no timers, no I/O: main.cjs owns spawning and scheduling, this file only decides
// whether a dead engine may restart, after what delay, and what to warn about.
// Unit-tested in desktop/test/supervisorPolicy.test.ts.
//
// Rules (same shape as the renderer crash guard in main.cjs): at most MAX_RESTARTS
// auto-restarts inside WINDOW_MS, with growing backoff; beyond that the supervisor
// gives up and asks the user instead of looping. A long healthy run earns a fresh
// budget, so a crash after hours of stability is not punished for old restarts.
// A clean quit (app shutting down) never restarts and consumes no budget.

const MAX_RESTARTS = 3;
const WINDOW_MS = 5 * 60 * 1000;
const BACKOFF_MS = [1000, 3000, 8000]; // first retry fast: engine back in seconds
const STABLE_RUN_MS = 60 * 1000;       // uptime that counts as "it was healthy"
const POSITIONS_STALE_MS = 60 * 1000;  // older position count is not proof

function createSupervisor() {
  return { restarts: [] }; // timestamps of auto-restarts already granted
}

function resetSupervisor(state) {
  state.restarts.length = 0;
}

// Decide what to do about an engine exit. Mutates state when a restart is granted.
//   { action: 'restart', attempt, delayMs }  schedule a restart after delayMs
//   { action: 'give-up', attempts }          budget spent; ask the user
//   { action: 'none' }                       clean quit; do nothing
function decideOnExit(state, { now, uptimeMs = 0, quitting = false }) {
  if (quitting) return { action: 'none' };
  if (uptimeMs >= STABLE_RUN_MS) state.restarts.length = 0;
  while (state.restarts.length && now - state.restarts[0] > WINDOW_MS) state.restarts.shift();
  if (state.restarts.length >= MAX_RESTARTS) {
    return { action: 'give-up', attempts: state.restarts.length };
  }
  state.restarts.push(now);
  const attempt = state.restarts.length;
  return { action: 'restart', attempt, delayMs: BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)] };
}

// Warning text for the banner/dialog while the engine is down, from the renderer's
// last reported open-position count. null = nothing to warn about. While the engine
// is down only broker-side SL/TP protect positions; trailing/BE/OCO, the equity
// guard, copier and news lock are all stopped, so open positions must be loud and
// an unknown/stale count must never read as "all clear".
function positionsWarning(count, ageMs) {
  const stale = ageMs === null || ageMs === undefined || ageMs > POSITIONS_STALE_MS;
  if (count === null || count === undefined) {
    return 'Open positions could not be confirmed — check MT5. Until the engine is back, only broker-side SL/TP protect them.';
  }
  if (count > 0) {
    const noun = count === 1 ? 'position is' : 'positions are';
    const last = stale ? ' (last known count)' : '';
    return `${count} open ${noun} unmanaged${last}: only broker-side SL/TP protect them — trailing, break-even, OCO, equity guard and copier are stopped.`;
  }
  if (stale) {
    return 'Open positions could not be confirmed — check MT5. Until the engine is back, only broker-side SL/TP protect them.';
  }
  return null;
}

module.exports = {
  MAX_RESTARTS, WINDOW_MS, BACKOFF_MS, STABLE_RUN_MS, POSITIONS_STALE_MS,
  createSupervisor, resetSupervisor, decideOnExit, positionsWarning,
};
