// Engine supervisor restart policy (audit F1): auto-restart on unexpected engine
// death with backoff, max 3 restarts in 5 min, never on clean quit, and the
// positions-open warning shown while the engine is down.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore - plain CommonJS shared with the Electron main process, no types
import policy from '../electron/supervisor-policy.cjs';

const { createSupervisor, decideOnExit, positionsWarning, bannerSeverity, STARTUP_BUDGET_MS, MAX_RESTARTS, WINDOW_MS } = policy;
const T0 = 1_700_000_000_000;

test('unexpected exit restarts with growing backoff, first retry fast (<10 s back)', () => {
  const s = createSupervisor();
  const d1 = decideOnExit(s, { now: T0, uptimeMs: 120_000, quitting: false });
  assert.equal(d1.action, 'restart');
  assert.equal(d1.attempt, 1);
  assert.ok(d1.delayMs <= 2000, `first delay ${d1.delayMs}`);
  const d2 = decideOnExit(s, { now: T0 + 5_000, uptimeMs: 2_000, quitting: false });
  assert.equal(d2.action, 'restart');
  assert.equal(d2.attempt, 2);
  assert.ok(d2.delayMs > d1.delayMs);
  const d3 = decideOnExit(s, { now: T0 + 15_000, uptimeMs: 2_000, quitting: false });
  assert.equal(d3.action, 'restart');
  assert.equal(d3.attempt, 3);
  assert.ok(d3.delayMs > d2.delayMs);
});

test('4th death inside the window gives up instead of looping', () => {
  const s = createSupervisor();
  for (let i = 0; i < MAX_RESTARTS; i++) {
    assert.equal(decideOnExit(s, { now: T0 + i * 10_000, uptimeMs: 1_000, quitting: false }).action, 'restart');
  }
  const d = decideOnExit(s, { now: T0 + 40_000, uptimeMs: 1_000, quitting: false });
  assert.equal(d.action, 'give-up');
  assert.equal(d.attempts, MAX_RESTARTS);
  // still gives up on further deaths inside the window (no silent retry)
  assert.equal(decideOnExit(s, { now: T0 + 50_000, uptimeMs: 1_000, quitting: false }).action, 'give-up');
});

test('restarts older than the window no longer count', () => {
  const s = createSupervisor();
  for (let i = 0; i < MAX_RESTARTS; i++) {
    decideOnExit(s, { now: T0 + i * 10_000, uptimeMs: 1_000, quitting: false });
  }
  const d = decideOnExit(s, { now: T0 + WINDOW_MS + 60_000, uptimeMs: 1_000, quitting: false });
  assert.equal(d.action, 'restart');
  assert.equal(d.attempt, 1);
});

test('a long healthy run earns a fresh restart budget', () => {
  const s = createSupervisor();
  for (let i = 0; i < MAX_RESTARTS; i++) {
    decideOnExit(s, { now: T0 + i * 10_000, uptimeMs: 1_000, quitting: false });
  }
  // engine then ran stably for 10 minutes before dying: fresh budget, attempt 1
  const d = decideOnExit(s, { now: T0 + 40_000 + 600_000, uptimeMs: 600_000, quitting: false });
  assert.equal(d.action, 'restart');
  assert.equal(d.attempt, 1);
});

test('clean quit never restarts and does not consume budget', () => {
  const s = createSupervisor();
  assert.equal(decideOnExit(s, { now: T0, uptimeMs: 60_000, quitting: true }).action, 'none');
  const d = decideOnExit(s, { now: T0 + 1_000, uptimeMs: 1_000, quitting: false });
  assert.equal(d.action, 'restart');
  assert.equal(d.attempt, 1);
});

test('manual reset clears the budget (Boss pressed restart after give-up)', () => {
  const s = createSupervisor();
  for (let i = 0; i < MAX_RESTARTS; i++) {
    decideOnExit(s, { now: T0 + i * 10_000, uptimeMs: 1_000, quitting: false });
  }
  assert.equal(decideOnExit(s, { now: T0 + 40_000, uptimeMs: 1_000, quitting: false }).action, 'give-up');
  policy.resetSupervisor(s);
  const d = decideOnExit(s, { now: T0 + 41_000, uptimeMs: 0, quitting: false });
  assert.equal(d.action, 'restart');
  assert.equal(d.attempt, 1);
});

test('positions warning: open positions are called out as unmanaged', () => {
  const w = positionsWarning(3, 2_000);
  assert.match(w, /3 open position/);
  assert.match(w, /SL\/TP/);
  assert.match(positionsWarning(1, 0), /1 open position(?!s)/);
});

test('positions warning: none open is silent, unknown/stale says check MT5', () => {
  assert.equal(positionsWarning(0, 1_000), null);
  assert.match(positionsWarning(null, null), /check MT5/i);
  assert.match(positionsWarning(0, 10 * 60_000), /check MT5/i); // stale zero is not proof
  assert.match(positionsWarning(2, 10 * 60_000), /2 open position/); // last known still shown
});

test('self-heal silent: restarting flat/unknown is warnings-centre, not frontline', () => {
  assert.equal(bannerSeverity({ restarting: true, giveUp: false, positionsCount: 0 }), 'silent');
  assert.equal(bannerSeverity({ restarting: true, giveUp: false, positionsCount: null }), 'silent');
  assert.equal(bannerSeverity({ restarting: true, giveUp: false, positionsCount: 2 }), 'critical');
  assert.equal(bannerSeverity({ restarting: false, giveUp: true, positionsCount: 0 }), 'critical');
  assert.ok(STARTUP_BUDGET_MS >= 90_000, 'cold-start budget must exceed observed >30s PC start');
});
