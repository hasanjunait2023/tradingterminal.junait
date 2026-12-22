// Positions reporting to the supervisor (audit F1 repair): the count is only
// reported while connected. Reporting the frozen store during an outage kept
// the supervisor's timestamp fresh forever, so its stale/unknown "check MT5"
// warning could never trigger at give-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { positionsToReport } from '../src/lib/positionsReport.ts';

test('connected: reports the total across accounts, including a fresh zero', () => {
  assert.equal(positionsToReport({ connected: true, positions: { a: [{}, {}], b: [{}] } }), 3);
  assert.equal(positionsToReport({ connected: true, positions: {} }), 0);
});

test('disconnected: reports nothing, so the last count ages into stale', () => {
  assert.equal(positionsToReport({ connected: false, positions: {} }), null);
  assert.equal(positionsToReport({ connected: false, positions: { a: [{}] } }), null);
});
