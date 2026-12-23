// Robustness audit 2026-12-23: malformed engine payloads must not blank the
// app. Payload guards are pure; boundary wiring is asserted on source (the
// node test runner has no DOM), and the screenshot gate proves the rendered
// recovery with a deliberately malformed mock payload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountEventProblem, asArray, asNumber, asRecord, boundaryCopy,
  errorDetail, parseEngineEvent, unreadable,
} from '../src/lib/payload.ts';

const src = join(import.meta.dirname, '..', 'src');
const read = (rel: string) => readFileSync(join(src, rel), 'utf8');

test('asArray/asRecord/asNumber distinguish unreadable from empty', () => {
  assert.deepEqual(asArray([1, 2]), [1, 2]);
  assert.deepEqual(asArray([]), [], 'engine said none');
  assert.equal(asArray(undefined), null, 'missing field is unreadable, not none');
  assert.equal(asArray({ orders: [] }), null);
  assert.equal(asArray('x'), null);
  assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
  assert.equal(asRecord([]), null);
  assert.equal(asRecord(null), null);
  assert.equal(asNumber(2650.25), 2650.25);
  assert.equal(asNumber('2650.25'), null, 'numeric strings are a contract break, not coerced');
  assert.equal(asNumber(NaN), null);
  assert.equal(asNumber(Infinity), null);
});

test('parseEngineEvent skips malformed frames instead of throwing', () => {
  assert.deepEqual(parseEngineEvent('{"type":"tick","bid":1}'), { type: 'tick', bid: 1 });
  assert.equal(parseEngineEvent('not json'), null);
  assert.equal(parseEngineEvent('{"bid":1}'), null, 'no type');
  assert.equal(parseEngineEvent('[1,2]'), null);
  assert.equal(parseEngineEvent('null'), null);
  assert.equal(parseEngineEvent(42), null);
  assert.deepEqual(parseEngineEvent({ type: 'account' }), { type: 'account' });
});

test('accountEventProblem names the unreadable field', () => {
  const good = { account: { id: 'a1' }, positions: [], pendings: [] };
  assert.equal(accountEventProblem(good), null);
  assert.match(accountEventProblem({ positions: [], pendings: [] })!, /without an account id/);
  assert.match(accountEventProblem({ account: { id: 'a1' }, pendings: [] })!, /positions for a1 were not a list/);
  assert.match(accountEventProblem({ account: { id: 'a1' }, positions: [], pendings: {} })!, /pending orders/);
  assert.match(accountEventProblem({ account: 'x', positions: [], pendings: [] })!, /without an account id/);
});

test('boundary copy is calm, honest, and never claims positions changed', () => {
  const panel = boundaryCopy('Positions', false);
  assert.match(panel.title, /Positions stopped drawing/);
  assert.match(panel.body, /rest of the terminal keeps working/);
  assert.match(panel.body, /Nothing was sent to the broker/);
  const app = boundaryCopy('Terminal', true);
  assert.match(app.body, /engine and any open positions are not changed/);
  assert.match(app.body, /broker terminal \(MT5\)/);
  assert.match(unreadable('Backups'), /does not mean there are none/);
  assert.equal(errorDetail(new Error('x'.repeat(400))).length, 300);
  assert.equal(errorDetail(null), 'unknown error');
});

test('every dock panel, mobile tab, AI column and the app root sit behind a boundary', () => {
  const app = read('App.tsx');
  const components = app.slice(app.indexOf('const components'), app.indexOf('};', app.indexOf('const components')));
  const entries = [...components.matchAll(/^\s+(\w+): (.+),$/gm)].filter((m) => !m[2].startsWith('//'));
  assert.ok(entries.length >= 20, `dock panels found: ${entries.length}`);
  for (const [, id, value] of entries) {
    assert.match(value, new RegExp(`guarded\\('${id}'`), `${id} is boundary-guarded`);
  }
  assert.match(app, /<ErrorBoundary name="AI">/, 'AI column guarded');
  assert.match(app, /mobile-body"><ErrorBoundary/, 'mobile tab guarded');
  assert.match(read('main.tsx'), /<ErrorBoundary name="Terminal" appLevel><App \/>/, 'app root guarded');
  const boundary = read('panels/ErrorBoundary.tsx');
  assert.match(boundary, /getDerivedStateFromError/);
  assert.match(boundary, /attempt \+ 1/, 'Retry remounts');
  assert.doesNotMatch(boundary, /toast\(|warn\(|feedbackToast/, 'no frontline warning from a render throw');
  assert.doesNotMatch(boundary, /className="[^"]*(bad|warn)/, 'no warning colour');
});

test('named malformed-payload spots guard their fields', () => {
  const spots: [string, RegExp][] = [
    ['panels/UnknownOrders.tsx', /asArray<Unknown>\(r\?\.orders\)/],
    ['panels/Journal2.tsx', /asArray\(x\?\.drivers\)/],
    ['panels/Copier.tsx', /asArray<Follower>\(d\?\.config\?\.followers\)/],
    ['panels/PropTracker.tsx', /asArray\(d\.checks\)/],
    ['panels/AIChat.tsx', /asArray\(s\?\.ai\?\.providers\)/],
    ['panels/Settings.tsx', /asArray\(r\?\.backups\)/],
    ['lib/store.ts', /accountEventProblem\(e\)/],
    ['lib/api.ts', /parseEngineEvent\(m\.data\)/],
  ];
  for (const [file, re] of spots) assert.match(read(file), re, `${file} guards its payload`);
});

test('silent catches: only justified background ones remain', () => {
  // 22 at audit start -> 4: service-worker registration + 3 fullscreen
  // toggles, each with a comment saying why no UI state depends on it.
  const files = ['main.tsx', 'panels/Watchlist.tsx'];
  let count = 0;
  for (const f of files) count += (read(f).match(/\.catch\(\(\) => \{\}\)/g) ?? []).length;
  assert.equal(count, 4);
  for (const f of ['lib/chartBridge.ts', 'lib/engineProvider.ts', 'orderflow/FlowTools.tsx',
    'orderflow/MultiVenue.tsx', 'orderflow/OrderFlow.tsx', 'orderflow/ReplayBar.tsx',
    'panels/Alerts.tsx', 'panels/AppChrome.tsx', 'panels/ChartPanel.tsx', 'panels/Copier.tsx',
    'panels/Journal2.tsx', 'panels/OrderTicket.tsx', 'panels/Positions.tsx']) {
    assert.doesNotMatch(read(f), /\.catch\(\(\) => \{\}\)/, `${f} has no silent catch left`);
  }
});
