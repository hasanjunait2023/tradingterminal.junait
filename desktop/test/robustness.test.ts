// Robustness audit 2026-12-23: malformed engine payloads must not blank the
// app. Payload guards are pure; boundary wiring is asserted on source (the
// node test runner has no DOM), and the screenshot gate proves the rendered
// recovery with a deliberately malformed mock payload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountEventProblem, asArray, asNumber, asRecord, boundaryCopy,
  errorDetail, parseEngineEvent, unreadable,
} from '../src/lib/payload.ts';
import { analyticsVerdict } from '../src/orderflow/analytics.ts';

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
    ['panels/TiltMeter.tsx', /asArray\(x\?\.drivers\)/],
    ['panels/Copier.tsx', /asArray<Follower>\(d\?\.config\?\.followers\)/],
    ['panels/PropTracker.tsx', /asArray\(d\.checks\)/],
    ['panels/AIChat.tsx', /asArray\(s\?\.ai\?\.providers\)/],
    ['panels/Settings.tsx', /asArray\(r\?\.backups\)/],
    ['lib/store.ts', /accountEventProblem\(e\)/],
    ['lib/api.ts', /parseEngineEvent\(m\.data\)/],
  ];
  for (const [file, re] of spots) assert.match(read(file), re, `${file} guards its payload`);
});

test('silent catches: only justified background ones remain, anywhere in src', () => {
  // 22 at audit start -> 4: service-worker registration + 3 fullscreen
  // toggles, each with a comment saying why no UI state depends on it.
  // Walk ALL of desktop/src (App.tsx, plugins/, … included) so a silent
  // catch cannot creep back in a folder this test forgot to list; the
  // allowlist is explicit per file — adding one means editing it here.
  const walk = (dir: string): string[] => readdirSync(join(src, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
    .filter((f) => /\.tsx?$/.test(f));
  const all = walk('.').map((f) => f.replace(/^\.\//, ''));
  assert.ok(all.includes('App.tsx') && all.some((f) => f.startsWith('plugins/')),
    'walk covers App.tsx and plugins/');
  const found: Record<string, number> = {};
  for (const f of all) {
    const n = (read(f).match(/\.catch\(\(\) => \{\}\)/g) ?? []).length;
    if (n) found[f] = n;
  }
  assert.deepEqual(found, { 'main.tsx': 1, 'panels/Watchlist.tsx': 3 },
    'only the commented service-worker + fullscreen catches remain');
});

// ----- P2 repairs (review of fb8a0fe): unreadable must not read as none/off -----

test('Copier loadCfg treats unreadable status/warnings like loadLive does', () => {
  const copier = read('panels/Copier.tsx');
  assert.doesNotMatch(copier, /setWarn\(asArray<string>\(d\.warnings\) \?\? \[\]\)/,
    'unreadable warnings are not masked as none');
  assert.doesNotMatch(copier, /setStatus\(asRecord\(d\.status\)\)/,
    'unreadable status does not null the pill to OFF');
  assert.match(copier, /else setStatusErr\(unreadable\('Copier status'\)\)/);
  assert.match(copier, /else setWarnErr\(unreadable\('Copier warnings'\)\)/);
  assert.match(copier, /warnErr && <StaleNote/, 'warnings note is rendered');
});

test('Settings guards ai.providers in load and labels the dropdown honestly', () => {
  const settings = read('panels/Settings.tsx');
  assert.match(settings, /setProvidersErr\(asArray\(r\.ai\?\.providers\) \? '' : unreadable\('AI providers'\)\)/,
    'load() guards providers, not only accounts');
  assert.match(settings, /providersErr \? 'providers could not be read' : 'choose…'/,
    'dropdown says unreadable instead of offering an empty choice');
  assert.match(settings, /providersErr && <StaleNote/, 'provider note is rendered');
});

test('analyticsVerdict: stale-key race is silent, malformed current answer is not', () => {
  const good = { key: 'binance:BTCUSDT', stacked: [], naked_pocs: [], unfinished: [], walls: [], absorption: [] };
  assert.equal(analyticsVerdict(good, 'binance:BTCUSDT'), 'apply');
  assert.equal(analyticsVerdict(good, 'binance:ETHUSDT'), 'ignore-stale-key',
    'symbol-switch race: ignore silently, no false stale label');
  assert.equal(analyticsVerdict({ ...good, stacked: 'x' }, 'binance:ETHUSDT'), 'ignore-stale-key',
    'shape of a stale answer does not matter');
  assert.equal(analyticsVerdict({ ...good, walls: null }, 'binance:BTCUSDT'), 'unreadable',
    'malformed shape for the current key earns the stale label');
  assert.equal(analyticsVerdict({ stacked: [] }, 'binance:BTCUSDT'), 'unreadable', 'no key');
  assert.equal(analyticsVerdict(null, 'binance:BTCUSDT'), 'unreadable');
  assert.equal(analyticsVerdict('x', 'binance:BTCUSDT'), 'unreadable');
  const flow = read('orderflow/FlowTools.tsx');
  assert.match(flow, /analyticsVerdict\(a, streamKey\)/);
  assert.doesNotMatch(flow, /else setAnalyticsErr\('Analytics answer was unreadable/,
    'key mismatch no longer sets the stale error');
});
