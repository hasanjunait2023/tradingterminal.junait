// Runtime test for the Manage chunk boundary state machine (chunkBoundaryModel):
// the React boundary in Positions.tsx is a thin shell over these transitions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkLoadRetry, initialChunkLoad } from '../src/panels/chunkBoundaryModel.ts';

test('chunk boundary: initial state is healthy attempt 0', () => {
  assert.deepEqual(initialChunkLoad(), { failed: false, attempt: 0 });
});

test('chunk boundary: retry from failed clears failed and bumps attempt (fresh lazy)', () => {
  // failed state as React's getDerivedStateFromError partial merge leaves it
  const failed = { ...initialChunkLoad(), failed: true };
  assert.deepEqual(chunkLoadRetry(failed), { failed: false, attempt: 1 });
  const failedAgain = { failed: true, attempt: 1 };
  assert.deepEqual(chunkLoadRetry(failedAgain), { failed: false, attempt: 2 });
});

test('chunk boundary: retry while healthy is a no-op (same ref, no remount)', () => {
  const healthy = initialChunkLoad();
  assert.equal(chunkLoadRetry(healthy), healthy);
  const healthyLater = { failed: false, attempt: 3 };
  assert.equal(chunkLoadRetry(healthyLater), healthyLater);
});
