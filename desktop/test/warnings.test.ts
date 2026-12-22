import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushWarning, dismissWarning, clearWarnings, markAllRead, unreadWarnings, severityFor } from '../src/panels/warnings.ts';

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
