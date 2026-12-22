// First-run onboarding tour state: show once, dismiss persists, versioned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOUR_STEPS, TOUR_VERSION, isLastStep, serializeDismissed, shouldShowTour, stepTo,
} from '../src/panels/onboarding.ts';

test('tour shows on first run and after corrupt storage', () => {
  assert.equal(shouldShowTour(null), true);
  assert.equal(shouldShowTour(''), true);
  assert.equal(shouldShowTour('not json'), true);
  assert.equal(shouldShowTour('{}'), true);
  assert.equal(shouldShowTour('{"version":"1"}'), true);
});

test('dismissal persists for this version; a newer tour shows again', () => {
  const raw = serializeDismissed(1_700_000_000_000);
  assert.deepEqual(JSON.parse(raw), { version: TOUR_VERSION, dismissedAt: 1_700_000_000_000 });
  assert.equal(shouldShowTour(raw), false);
  assert.equal(shouldShowTour(raw, TOUR_VERSION + 1), true);
  assert.equal(shouldShowTour(serializeDismissed(0, TOUR_VERSION + 1)), false);
});

test('navigation clamps at both ends, never wraps', () => {
  const n = TOUR_STEPS.length;
  assert.equal(stepTo(0, 1), 1);
  assert.equal(stepTo(0, -1), 0);
  assert.equal(stepTo(n - 1, 1), n - 1);
  assert.equal(stepTo(n - 1, -1), n - 2);
  assert.equal(isLastStep(n - 1), true);
  assert.equal(isLastStep(0), false);
});

test('steps are complete and cover the double-click behaviour', () => {
  assert.ok(TOUR_STEPS.length >= 4);
  const ids = new Set(TOUR_STEPS.map((s) => s.id));
  assert.equal(ids.size, TOUR_STEPS.length);
  for (const s of TOUR_STEPS) {
    assert.ok(s.title.length > 3, s.id);
    assert.ok(s.body.length > 40, s.id);
  }
  assert.match(TOUR_STEPS[0].body, /[Dd]ouble-click/);
  assert.match(TOUR_STEPS[0].body, /NEW chart tab/);
});
