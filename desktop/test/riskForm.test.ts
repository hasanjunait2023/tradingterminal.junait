// Settings > Risk rules: the form loads an account's saved rules only when the chosen account changes,
// never because another account connected or disconnected (that used to wipe unsaved edits).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { riskFormToLoad } from '../src/panels/riskForm.ts';

test('first open loads the chosen account, or the first one', () => {
  assert.equal(riskFormToLoad('', ['a', 'b'], ''), 'a');
  assert.equal(riskFormToLoad('b', ['a', 'b'], ''), 'b');
  assert.equal(riskFormToLoad('', [], ''), null);
});

test('an account connecting or disconnecting does not reload the form being edited', () => {
  assert.equal(riskFormToLoad('a', ['a', 'b', 'c'], 'a'), null);
  assert.equal(riskFormToLoad('a', ['a'], 'a'), null);
});

test('choosing another account loads its rules', () => {
  assert.equal(riskFormToLoad('b', ['a', 'b'], 'a'), 'b');
});

test('if the edited account is no longer listed, the form keeps the edits', () => {
  assert.equal(riskFormToLoad('a', ['b'], 'a'), null);
});
