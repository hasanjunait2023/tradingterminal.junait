// Cursor modes (cross / horizontal-only / vertical-only) via Vela's
// crosshairOverride seam: parsing, override shape, and apply failure honesty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CROSSHAIR_MODES, applyCrosshairMode, crosshairOverride, parseCrosshairMode,
} from '../src/panels/crosshairMode.ts';

test('parse: real modes round-trip, anything else is the full cross', () => {
  assert.equal(parseCrosshairMode('cross'), 'cross');
  assert.equal(parseCrosshairMode('horizontal'), 'horizontal');
  assert.equal(parseCrosshairMode('vertical'), 'vertical');
  assert.equal(parseCrosshairMode('h'), 'horizontal');
  assert.equal(parseCrosshairMode('v'), 'vertical');
  for (const bad of [null, undefined, '', 'both', 'diagonal', 1, {}, []]) {
    assert.equal(parseCrosshairMode(bad), 'cross');
  }
});

test('override hides exactly the other line; cross restores with null', () => {
  assert.deepEqual(crosshairOverride('horizontal'), { vertical: false });
  assert.deepEqual(crosshairOverride('vertical'), { horizontal: false });
  assert.equal(crosshairOverride('cross'), null);
  // Fresh object per call: mutating one result cannot poison the next.
  const a = crosshairOverride('horizontal') as { vertical: boolean };
  a.vertical = true;
  assert.deepEqual(crosshairOverride('horizontal'), { vertical: false });
});

test('mode catalogue covers the three modes once, in menu order', () => {
  assert.deepEqual(CROSSHAIR_MODES.map((m) => m.mode), ['cross', 'horizontal', 'vertical']);
  assert.ok(CROSSHAIR_MODES.every((m) => m.label && m.title));
});

test('apply sends the override patch to the renderer', () => {
  const seen: unknown[] = [];
  const chart = { renderer: { set: (patch: unknown) => { seen.push(patch); } } };
  assert.equal(applyCrosshairMode(chart, 'vertical'), true);
  assert.equal(applyCrosshairMode(chart, 'cross'), true);
  assert.deepEqual(seen, [
    { crosshairOverride: { horizontal: false } },
    { crosshairOverride: null },
  ]);
});

test('apply is honest when the seam is missing or throws (older Vela)', () => {
  assert.equal(applyCrosshairMode(null, 'horizontal'), false);
  assert.equal(applyCrosshairMode(undefined, 'horizontal'), false);
  assert.equal(applyCrosshairMode({}, 'horizontal'), false);
  assert.equal(applyCrosshairMode({ renderer: {} }, 'horizontal'), false);
  assert.equal(applyCrosshairMode(
    { renderer: { set: () => { throw new Error('nope'); } } }, 'horizontal'), false);
});
