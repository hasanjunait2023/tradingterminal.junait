import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushWarning, dismissWarning, clearWarnings, markAllRead, resolveWarning, unreadWarnings, severityFor } from '../src/panels/warnings.ts';

const w = (id:number,key?:string)=>({id,at:id*1000,severity:'warn' as const,title:`w${id}`,key});
test('same key updates instead of stacking',()=>{
  let l=pushWarning([],w(1,'mcp')); l=pushWarning(l,w(2,'mcp'));
  assert.equal(l.length,1); assert.equal(l[0].count,2); assert.equal(l[0].at,2000);
});
test('unread, read, dismiss, clear',()=>{
  let l=pushWarning(pushWarning([],w(1)),w(2));
  assert.equal(unreadWarnings(l),2);
  l=markAllRead(l); assert.equal(unreadWarnings(l),0);
  l=dismissWarning(l,1); assert.equal(l.length,1);
  assert.equal(clearWarnings().length,0);
});
test('severity mapping',()=>{
  assert.equal(severityFor('bad',true),'high');
  assert.equal(severityFor('bad'),'warn');
  assert.equal(severityFor('info'),'info');
});

test('stale error recurrence guard: same key+title repeat keeps read state; recovery resolves', () => {
  const err = (id: number) => ({ id, at: id * 1000, severity: 'warn' as const, title: 'Signals relay: delivery not confirmed', key: 'signals-error' });
  let l = pushWarning([], err(1));
  l = markAllRead(l);
  l = pushWarning(l, err(2)); // same stale error again
  assert.equal(unreadWarnings(l), 0); // badge does not re-light
  assert.equal(l[0].count, 2);
  const changed = { ...err(3), title: 'different error' };
  l = pushWarning(l, changed);
  assert.equal(unreadWarnings(l), 1); // changed error is news
  l = resolveWarning(l, 'signals-error'); // condition recovered
  assert.equal(l.length, 0);
});
