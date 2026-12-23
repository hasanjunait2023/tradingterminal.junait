// Unit tests for the screenshot helper's pure parts (click-safety classifier
// + PNG stats). Run: node --test tests-ui/screenshot_helper.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyInteractive, UNSAFE_CLICK } from './screenshot_helper.mjs';

const el = (over) => ({ tag: 'button', role: '', type: '', label: 'Watchlist', disabled: false, href: '', inTopbar: false, ...over });

test('safe navigation/menu/tab controls are click-tested', () => {
  for (const label of ['Watchlist', 'Settings', 'Notifications', 'Warnings', 'Journal', 'AI', 'Order', 'Chart', 'Retry Positions', 'Close', 'Analytics ▾'])
    assert.equal(classifyInteractive(el({ label })).action, 'click', label);
});

test('trading and state-changing controls are never clicked', () => {
  for (const label of ['BUY 2650.30', 'SELL 2650.05', 'Kill', 'Close all', 'Delete alert on XAUUSD',
    'Save copier', 'Restore…', 'Confirm', 'Approve', 'Refuse', 'Record', 'Reset layout',
    'It was executed', 'It was not executed', 'Link as OCO', 'Send', 'Export workspace']) {
    const r = classifyInteractive(el({ label }));
    assert.equal(r.action, 'skip', label);
    assert.match(r.reason, /never clicked/, label);
  }
});

test('form controls, external links, disabled and panel-close are inventoried, not driven', () => {
  assert.match(classifyInteractive(el({ tag: 'input', type: 'checkbox', label: 'Copier on' })).reason, /form control/);
  assert.match(classifyInteractive(el({ tag: 'select', label: 'Master account' })).reason, /form control/);
  assert.match(classifyInteractive(el({ tag: 'a', label: 'Charts by Vela', href: 'https://github.com/LuxAlgo/Vela' })).reason, /external/);
  assert.equal(classifyInteractive(el({ label: 'Save', disabled: true })).reason, 'disabled');
  assert.match(classifyInteractive(el({ label: '×' })).reason, /panel\/layout close/);
  assert.match(classifyInteractive(el({ label: 'Market', inTopbar: true })).reason, /workspace switch/);
  // the same word outside the top bar is a normal tab
  assert.equal(classifyInteractive(el({ label: 'Market', inTopbar: false })).action, 'click');
});

test('unsafe pattern does not match innocent labels', () => {
  for (const label of ['New alert', 'Sender', 'Lively', 'Clearing house', 'Saved views'])
    assert.equal(UNSAFE_CLICK.test(label), false, label);
});
