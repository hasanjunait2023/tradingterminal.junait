// UI/UX follow-through P1 guards: modal focus trap maths, honest load-error
// wording, every aria-modal dialog wired to the shared focus hook, and a
// ratchet on silent catches so empty-on-error cannot creep back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { wrapFocusIndex, insertDialogEntry, isTopmostDialog } from '../src/panels/dialogFocus.ts';
import { connectionLimitNotice, loadError } from '../src/panels/panelStateModel.ts';

const src = join(import.meta.dirname, '..', 'src');
const read = (rel: string) => readFileSync(join(src, rel), 'utf8');
function walk(dir: string): string[] {
  return readdirSync(join(src, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    .filter((f) => /\.tsx?$/.test(f));
}
// ALL of desktop/src (App.tsx, main.tsx, plugins/, …): a ratchet that only
// lists some folders lets silent catches creep back in the unlisted ones.
const files = walk('.');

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

test('connectionLimitNotice: limit refusals get a plain notice, other errors keep theirs', () => {
  assert.match(connectionLimitNotice(new Error('Too many connections for this account'))!, /^Connection limit reached/);
  assert.match(connectionLimitNotice('connection limit exceeded (5)')!, /Close an unused stream/);
  assert.match(connectionLimitNotice(new Error('max connections reached'))!, /^Connection limit reached/);
  assert.match(connectionLimitNotice(new Error('Engine error (HTTP 429) — retry'))!, /^Rate limit reached/);
  assert.match(connectionLimitNotice(new Error('rate limit: wait 2s'))!, /^Rate limit reached/);
  assert.equal(connectionLimitNotice(new Error('unknown symbol NOPE')), null);
  assert.equal(connectionLimitNotice(new Error('Cannot reach the engine')), null);
  assert.equal(connectionLimitNotice(null), null);
  assert.equal(connectionLimitNotice(''), null);
  // detail is kept but bounded
  const long = connectionLimitNotice(new Error('too many connections ' + 'x'.repeat(400)))!;
  assert.ok(long.length < 340 && long.includes('…'));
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
  // 50 at audit (2026-12-23, pc-fixes 6feda25) -> 22 (uiux-follow) -> 4
  // (robustness audit, tt/audit-robust): service-worker registration and
  // fullscreen toggles only, each commented — no UI state depends on them,
  // and their failure is visible on screen. Everything user-facing now
  // shows an honest in-panel state. Walked over all of src with an explicit
  // per-file allowlist: adding a silent catch means editing this list.
  assert.ok(files.some((f) => f.endsWith('App.tsx')) && files.some((f) => f.includes('plugins')),
    'walk covers App.tsx and plugins/');
  const found: Record<string, number> = {};
  for (const f of files) {
    const n = (read(f).match(/\.catch\(\(\) => \{\}\)/g) ?? []).length;
    if (n) found[f.replace(/^\.\//, '')] = n;
  }
  assert.deepEqual(found, { 'main.tsx': 1, 'panels/Watchlist.tsx': 3 },
    'only the commented service-worker + fullscreen catches remain');
});

// ----- P2 repairs (nested dialogs, Journal meta errors, Telegram token check) -----

test('nested dialogs: only the topmost layer answers Escape/Tab', () => {
  // Fake DOM nesting: modal contains lightbox (portal siblings in the app
  // register in open order, which the unrelated case below covers).
  type Node = { name: string; kids: string[] };
  const contains = (outer: Node, inner: Node) => outer.kids.includes(inner.name);
  const modal: Node = { name: 'journal-modal', kids: ['lightbox'] };
  const lightbox: Node = { name: 'lightbox', kids: [] };

  // Lightbox opens after the modal: it is topmost, the modal stays silent.
  const stack: Node[] = [];
  insertDialogEntry(stack, modal, contains);
  insertDialogEntry(stack, lightbox, contains);
  assert.equal(isTopmostDialog(stack, lightbox), true, 'Escape closes the lightbox');
  assert.equal(isTopmostDialog(stack, modal), false, 'modal underneath does not also close');
  // Closing the lightbox hands handling back to the modal.
  stack.splice(stack.indexOf(lightbox), 1);
  assert.equal(isTopmostDialog(stack, modal), true, 'next Escape closes the modal');

  // Whole-tree mount (effects run child-first): outer registering after the
  // inner dialog must still sit below it.
  const stack2: Node[] = [];
  insertDialogEntry(stack2, lightbox, contains);
  insertDialogEntry(stack2, modal, contains);
  assert.equal(isTopmostDialog(stack2, lightbox), true, 'inner stays topmost');
  assert.equal(isTopmostDialog(stack2, modal), false);

  // Unrelated dialogs (portal siblings): most recently opened is topmost.
  const a: Node = { name: 'a', kids: [] };
  const b: Node = { name: 'b', kids: [] };
  const stack3: Node[] = [];
  insertDialogEntry(stack3, a, contains);
  insertDialogEntry(stack3, b, contains);
  assert.equal(isTopmostDialog(stack3, b), true);
  assert.equal(isTopmostDialog(stack3, a), false);
  assert.equal(isTopmostDialog([], a), false, 'empty stack handles nothing');

  // The hook itself gates on the stack and claims the key outright.
  const hook = read('panels/dialogFocus.ts');
  assert.match(hook, /if \(!isTopmostDialog\(dialogStack, entry\)\) return;/,
    'non-topmost dialogs ignore Escape and Tab');
  assert.match(hook, /e\.stopImmediatePropagation\(\)/, 'topmost claims the key');
  assert.match(hook, /dialogStack\.splice\(i, 1\)/, 'closing unregisters the layer');
});

test('Journal sources/playbooks errors are separate and Retry refetches both', () => {
  const journal = read('panels/Journal.tsx');
  assert.doesNotMatch(journal, /metaErr/, 'no shared meta error left');
  assert.match(journal, /loadError\('Journal sources', e\)/, 'sources error named');
  assert.match(journal, /loadError\('Journal playbooks', e\)/, 'playbooks error named');
  assert.match(journal, /setSourcesErr\(''\)/, 'sources success clears only its own error');
  assert.match(journal, /setBooksErr\(''\)/, 'playbooks success clears only its own error');
  // Both loads depend on metaRev and both notes Retry through it, so one
  // Retry refetches sources AND playbooks (playbooks used to load once).
  assert.match(journal, /'\/journal\/sources'[\s\S]*?\}, \[rev, metaRev\]\)/, 'sources refetch on Retry');
  assert.match(journal, /'\/journal\/playbooks'[\s\S]*?\}, \[metaRev\]\)/, 'playbooks refetch on Retry');
  assert.equal((journal.match(/onRetry=\{retryMeta\}/g) ?? []).length, 2,
    'both error notes retry both loads');
});

test('Telegram token check failure blocks save until re-checked', () => {
  const settings = read('panels/Settings.tsx');
  const tg = settings.slice(settings.indexOf('function TelegramKey()'));
  const body = tg.slice(0, tg.indexOf('\n}\n'));
  assert.match(body, /useState<boolean \| null>\(null\)/, 'unknown is not "no token"');
  assert.doesNotMatch(body, /Saving a token still works/, 'old dishonest label gone');
  assert.match(body, /Saving is blocked until the check succeeds/, 'label says save is blocked');
  assert.match(body, /onRetry=\{check\}/, 'Retry re-runs the token check');
  assert.match(body, /disabled=\{!val \|\| has === null\}/, 'Save disabled while unknown');
  assert.match(body, /if \(has === null\) \{ toast\('Token not saved/, 'save() itself refuses while unknown');
  assert.match(body, /setHas\(null\); setHasErr\(loadError\(/, 'failed check resets to unknown, never to false');
});
