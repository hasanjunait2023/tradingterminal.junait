// Permanent fixes 2026-12-24: (1) window opens before the engine finishes
// starting (no invisible 30 s launch), renderer waits honestly for engine
// info; (2) hang reload waits for render-process-gone instead of racing the
// forced crash in the same tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// @ts-ignore - plain CommonJS shared with the Electron main process, no types
import hangPolicy from '../electron/hang-reload-policy.cjs';
import { waitForEngineInfo } from '../src/lib/api.ts';

const { createHangReloader } = hangPolicy;
const noSleep = async () => {};

test('hang reload: no reload until render-process-gone, then exactly one', () => {
  const events: string[] = [];
  let fallback: (() => void) | null = null;
  const r = createHangReloader({
    crash: () => events.push('crash'),
    reload: () => events.push('reload'),
    setTimer: (fn: () => void) => { fallback = fn; return 1; },
    clearTimer: () => { fallback = null; },
  });
  assert.equal(r.request(), true);
  assert.deepEqual(events, ['crash']); // the old bug reloaded right here
  assert.equal(r.request(), false); // double-click cannot double-crash
  assert.equal(r.onRenderProcessGone(), true);
  assert.deepEqual(events, ['crash', 'reload']);
  assert.equal(fallback, null); // fallback disarmed
  assert.equal(r.onRenderProcessGone(), false); // later real crash is not ours
});

test('hang reload: fallback timer reloads if gone never arrives', () => {
  const events: string[] = [];
  let fallback: (() => void) | null = null;
  const r = createHangReloader({
    crash: () => events.push('crash'),
    reload: () => events.push('reload'),
    setTimer: (fn: () => void) => { fallback = fn; return 1; },
    clearTimer: () => {},
  });
  r.request();
  fallback!();
  assert.deepEqual(events, ['crash', 'reload']);
  assert.equal(r.onRenderProcessGone(), false);
});

test('waitForEngineInfo: null (starting) and transient error, then info', async () => {
  const seq: any[] = [null, null, { error: 'engine did not start in 30 s' }, { port: 9, token: 't' }];
  const got = await waitForEngineInfo(async () => seq.shift() ?? null, 10_000, 1, noSleep);
  assert.equal(got.port, 9);
});

test('waitForEngineInfo: timeout surfaces the last engine error', async () => {
  await assert.rejects(
    waitForEngineInfo(async () => ({ error: 'boom' } as any), 5, 1, noSleep), /boom/);
});

test('main.cjs: window created before engine start, no same-tick hang reload', () => {
  const src = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  const ready = src.slice(src.indexOf('app.whenReady()'));
  assert.ok(ready.indexOf('createWindow') < ready.indexOf('startEngine()'),
    'createWindow must precede startEngine in whenReady');
  assert.doesNotMatch(src, /await startEngine\(\)/);
  assert.doesNotMatch(src, /forcefullyCrashRenderer\(\);\s*\n\s*win\.webContents\.reload\(\)/);
  assert.match(src, /hangReloader\.onRenderProcessGone\(\)/);
});

test('order lines: clean by default, only Boss action prepares', () => {
  const src = readFileSync(new URL('../src/panels/OrderTicket.tsx', import.meta.url), 'utf8');
  assert.match(src, /const \[preparing, setPreparing\] = useState\(false\)/);
  assert.doesNotMatch(src, /useState\(true\);\n  const \[riskUnit/);
  // symbol switch clears preparation + auto levels
  assert.match(src, /prevPrepSymbol\.current === symbol/);
  assert.match(src, /setPreparing\(false\); autoKeyDone\.current = '';/);
  // explicit actions still enter preparation: side click, signal Prepare, preset
  assert.match(src, /onSide=\{\(s\) => \{ setSide\(s\); setPreparing\(true\)/);
  assert.match(src, /tt-signal-prep[\s\S]*?setPreparing\(true\)/);
});
