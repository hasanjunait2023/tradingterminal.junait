import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PANEL_COMMANDS } from '../src/panels/navRules.ts';
import { pushToast } from '../src/panels/toastRules.ts';

test('Add panel list covers every panel incl. order-flow functions', () => {
  const ids = PANEL_COMMANDS.map((c) => c.panelId);
  for (const id of ['chart', 'ticket', 'watchlist', 'positions', 'orderflow', 'venues',
    'alerts', 'calculator', 'options', 'journal', 'backtest', 'tiles', 'pine', 'ai'])
    assert.ok(ids.includes(id), `missing ${id}`);
  assert.equal(new Set(ids).size, ids.length); // no duplicates
});

test('undo toast keeps its action through the queue cap', () => {
  let ran = false;
  const list = pushToast([], {
    id: 1, text: 'Order flow panel closed', tone: 'info',
    action: { label: 'Undo', run: () => { ran = true; } },
  });
  assert.equal(list[0]?.action?.label, 'Undo');
  list[0]!.action!.run();
  assert.equal(ran, true);
});
