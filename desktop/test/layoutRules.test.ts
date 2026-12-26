import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_PANEL_MIN, ORDER_PANEL_WIDTH, SETTINGS_SECTIONS, orderPanelWidth } from '../src/lib/layoutRules.ts';

test('a narrow order panel is widened, a wide one is left alone', () => {
  assert.equal(orderPanelWidth(268), ORDER_PANEL_WIDTH);
  assert.equal(orderPanelWidth(ORDER_PANEL_MIN - 1), ORDER_PANEL_WIDTH);
  assert.equal(orderPanelWidth(ORDER_PANEL_MIN), null);
  assert.equal(orderPanelWidth(420), null);
  assert.equal(orderPanelWidth(0), null);
  assert.equal(orderPanelWidth(Number.NaN), null);
});

test('settings sections have unique ids', () => {
  const ids = SETTINGS_SECTIONS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('set-accounts') && ids.includes('set-risk'));
});
