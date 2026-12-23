// UI/UX follow-through P1 guards: modal focus trap maths, honest load-error
// wording, every aria-modal dialog wired to the shared focus hook, and a
// ratchet on silent catches so empty-on-error cannot creep back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { wrapFocusIndex } from '../src/panels/dialogFocus.ts';
import { loadError } from '../src/panels/panelState.ts';

const src = join(import.meta.dirname, '..', 'src');
const read = (rel: string) => readFileSync(join(src, rel), 'utf8');
function walk(dir: string): string[] {
  return readdirSync(join(src, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    .filter((f) => /\.tsx?$/.test(f));
}
const files = [...walk('panels'), ...walk('orderflow'), ...walk('lib')];

test('Tab wraps at both ends and enters from the shell', () => {
  assert.equal(wrapFocusIndex(3, 0, false), 1);
  assert.equal(wrapFocusIndex(3, 2, false), 0, 'last -> first');
  assert.equal(wrapFocusIndex(3, 0, true), 2, 'first -> last on Shift+Tab');
  assert.equal(wrapFocusIndex(3, -1, false), 0, 'focus on shell -> first');
  assert.equal(wrapFocusIndex(3, -1, true), 2, 'focus on shell, Shift+Tab -> last');
  assert.equal(wrapFocusIndex(1, 0, false), 0);
  assert.equal(wrapFocusIndex(0, -1, false), -1, 'nothing focusable');
});

test('loadError names what failed and why, plainly', () => {
  assert.equal(loadError('Alerts', new Error('engine unreachable')),
    'Alerts could not be loaded (engine unreachable).');
  assert.equal(loadError('Alerts', null), 'Alerts could not be loaded.');
  assert.equal(loadError('Alerts', 'boom'), 'Alerts could not be loaded (boom).');
});

test('every aria-modal dialog uses the shared focus trap', () => {
  const modalFiles = files.filter((f) => read(f).includes('aria-modal'));
  assert.ok(modalFiles.length >= 8, `modal files found: ${modalFiles.join(', ')}`);
  for (const f of modalFiles) {
    assert.match(read(f), /useDialogFocus\(/, `${f} traps Tab, Escape closes, focus returns`);
  }
  const hook = read('panels/dialogFocus.ts');
  assert.match(hook, /opener\.focus/, 'focus returns to the opener');
  assert.match(hook, /e\.key === 'Escape'/, 'Escape closes');
  assert.match(hook, /e\.key !== 'Tab'/, 'Tab is trapped');
});

test('top panels render an honest in-panel state instead of silent empty', () => {
  for (const f of ['panels/Positions.tsx', 'panels/Alerts.tsx', 'panels/Copier.tsx',
    'panels/UnknownOrders.tsx', 'panels/Watchlist.tsx', 'panels/MarketPanels.tsx',
    'panels/Technicals.tsx', 'panels/Journal.tsx', 'panels/Settings.tsx',
    'panels/OrderTicket.tsx', 'panels/SignalsStrip.tsx', 'panels/AIChat.tsx']) {
    assert.match(read(f), /PanelState|StaleNote/, `${f} shows a muted empty/error state`);
    assert.match(read(f), /loadError\(/, `${f} names the failed load`);
  }
  // quiet by design: the shared state is muted placeholder text, no warning colour
  const panelState = read('panels/PanelState.tsx');
  assert.match(panelState, /className="placeholder panel-state"/);
  assert.doesNotMatch(panelState, /className="[^"]*(bad|warn)/, 'no warning colour');
  assert.doesNotMatch(panelState, /toast\(/, 'no toast');
});

test('silent catches ratchet: only background/secondary ones remain', () => {
  // 50 at audit (2026-12-23, pc-fixes 6feda25) -> 22 after this pass. The rest
  // are keepalives, fullscreen, service worker, chart-ready, reconnect
  // reopens whose status line already speaks, and secondary loads covered by
  // a sibling error note in the same panel. Lower this number, never raise it.
  let count = 0;
  for (const f of [...files, 'main.tsx']) {
    count += (read(f).match(/\.catch\(\(\) => \{\}\)/g) ?? []).length;
  }
  assert.ok(count <= 22, `silent .catch(() => {}) count is ${count}, ceiling 22`);
});
