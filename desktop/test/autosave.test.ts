import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerAutosaveFlush, flushAutosaves } from '../src/lib/autosave.ts';
test('flush runs all writers, isolates failures, unregister works', () => {
  let a=0,b=0; const off=registerAutosaveFlush(()=>{a++});
  registerAutosaveFlush(()=>{throw new Error('x')});
  registerAutosaveFlush(()=>{b++});
  flushAutosaves(); assert.equal(a,1); assert.equal(b,1);
  off(); flushAutosaves(); assert.equal(a,1); assert.equal(b,2);
});
