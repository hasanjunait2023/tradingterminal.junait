import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_PANEL_DEFAULT, AI_PANEL_MAX, AI_PANEL_MIN,
  aiWidthFromPointer, clampAiWidth, parseAiPanel, serializeAiPanel, toggleAiPanel,
} from '../src/panels/aiPanel.ts';

test('defaults: closed slim rail, sane width (AI never steals chart space unasked)', () => {
  assert.deepEqual(parseAiPanel(null), AI_PANEL_DEFAULT);
  assert.equal(AI_PANEL_DEFAULT.open, false);
});

test('persist round-trip; corrupt/foreign values fall back, never throw', () => {
  const s = { open: true, width: 420 };
  assert.deepEqual(parseAiPanel(serializeAiPanel(s)), s);
  assert.deepEqual(parseAiPanel('{broken'), AI_PANEL_DEFAULT);
  assert.deepEqual(parseAiPanel('"text"'), AI_PANEL_DEFAULT);
  assert.deepEqual(parseAiPanel('{"open":"yes","width":"wide"}'), { open: false, width: AI_PANEL_DEFAULT.width });
});

test('width is clamped both ways so the panel can neither vanish nor swallow the chart', () => {
  assert.equal(clampAiWidth(10), AI_PANEL_MIN);
  assert.equal(clampAiWidth(5000), AI_PANEL_MAX);
  assert.equal(clampAiWidth(NaN), AI_PANEL_DEFAULT.width);
  assert.equal(aiWidthFromPointer(500, 40), 460);
  assert.equal(aiWidthFromPointer(50, 40), AI_PANEL_MIN);
});

test('toggle flips open only, width remembered', () => {
  assert.deepEqual(toggleAiPanel({ open: false, width: 400 }), { open: true, width: 400 });
  assert.deepEqual(toggleAiPanel({ open: true, width: 400 }), { open: false, width: 400 });
});
