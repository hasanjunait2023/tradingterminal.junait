// Multi-window drawing guard: an older window must not overwrite drawings
// saved by a newer window (Vela persist + chart tabs share localStorage).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PersistGuard, VELA_PERSIST_KEY, unwrapGuarded, type GuardStorageLike,
} from '../src/lib/persistGuard.ts';

const fakeStorage = (seed: Record<string, string> = {}) => {
  const map = new Map(Object.entries(seed));
  const storage: GuardStorageLike = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
  return { map, storage };
};

test('legacy raw value reads as-is; first guarded write migrates to envelope', () => {
  const { map, storage } = fakeStorage({ [VELA_PERSIST_KEY]: '{"doc":"old"}' });
  const g = new PersistGuard(storage, 'win-a', () => 1000);
  assert.equal(g.read(VELA_PERSIST_KEY), '{"doc":"old"}');
  assert.equal(g.write(VELA_PERSIST_KEY, '{"doc":"new"}'), true);
  assert.equal(unwrapGuarded(map.get(VELA_PERSIST_KEY)!).value, '{"doc":"new"}');
  assert.equal(unwrapGuarded(map.get(VELA_PERSIST_KEY)!).writer, 'win-a');
  // A fresh instance (reload) unwraps transparently.
  const g2 = new PersistGuard(storage, 'win-b', () => 2000);
  assert.equal(g2.read(VELA_PERSIST_KEY), '{"doc":"new"}');
  assert.deepEqual(unwrapGuarded(null), { value: null, savedAt: 0, writer: null });
  assert.deepEqual(unwrapGuarded('not json'), { value: 'not json', savedAt: 0, writer: null });
  assert.equal(unwrapGuarded('{"ttGuard":2,"value":"x"}').value, '{"ttGuard":2,"value":"x"}');
});

test('older window cannot overwrite newer window drawings', () => {
  const { storage } = fakeStorage();
  let now = 1000;
  const blocked: string[] = [];
  const older = new PersistGuard(storage, 'win-old', () => now,
    (k, r) => blocked.push(`${k}:${r}`));
  const newer = new PersistGuard(storage, 'win-new', () => now);
  // Both windows load the same (empty) document.
  assert.equal(older.read(VELA_PERSIST_KEY), null);
  assert.equal(newer.read(VELA_PERSIST_KEY), null);
  // Newer window draws and saves.
  now = 2000;
  assert.equal(newer.write(VELA_PERSIST_KEY, 'drawings-v2'), true);
  // Older window's debounced save of its stale document is refused, and
  // the newer drawings survive untouched. Warned once, not per save.
  now = 3000;
  assert.equal(older.write(VELA_PERSIST_KEY, 'stale-v1'), false);
  assert.equal(older.write(VELA_PERSIST_KEY, 'stale-v1-again'), false);
  assert.deepEqual(blocked, [`${VELA_PERSIST_KEY}:newer-window`]);
  const check = new PersistGuard(storage, 'win-check', () => now);
  assert.equal(check.read(VELA_PERSIST_KEY), 'drawings-v2');
  // The newer window itself keeps saving normally.
  now = 4000;
  assert.equal(newer.write(VELA_PERSIST_KEY, 'drawings-v3'), true);
});

test('window opened after a save adopts it and may write; the first window then blocks', () => {
  const { storage } = fakeStorage();
  let now = 1000;
  const first = new PersistGuard(storage, 'win-1', () => now);
  first.read(VELA_PERSIST_KEY);
  assert.equal(first.write(VELA_PERSIST_KEY, 'v1'), true);
  // Second window opens later, loads v1, draws, saves v2.
  now = 2000;
  const second = new PersistGuard(storage, 'win-2', () => now);
  assert.equal(second.read(VELA_PERSIST_KEY), 'v1');
  assert.equal(second.write(VELA_PERSIST_KEY, 'v2'), true);
  // First window is now the older one: its stale save must not clobber v2.
  now = 3000;
  assert.equal(first.write(VELA_PERSIST_KEY, 'v1-stale'), false);
  // Reloading the first window (new instance, loads v2) unblocks it.
  const reloaded = new PersistGuard(storage, 'win-1b', () => now);
  assert.equal(reloaded.read(VELA_PERSIST_KEY), 'v2');
  assert.equal(reloaded.write(VELA_PERSIST_KEY, 'v3'), true);
});

test('same-window panels share a writer: main/grid last-writer-wins unchanged', () => {
  const { storage } = fakeStorage();
  const main = new PersistGuard(storage, 'win-same', () => 1000);
  const grid = new PersistGuard(storage, 'win-same', () => 1000);
  main.read(VELA_PERSIST_KEY);
  grid.read(VELA_PERSIST_KEY);
  assert.equal(main.write(VELA_PERSIST_KEY, 'main-doc'), true);
  assert.equal(grid.write(VELA_PERSIST_KEY, 'grid-doc'), true); // not blocked
  assert.equal(main.write(VELA_PERSIST_KEY, 'main-doc-2'), true);
});

test('same-millisecond saves still order strictly (monotonic savedAt)', () => {
  const { storage } = fakeStorage();
  const a = new PersistGuard(storage, 'win-a', () => 5000);
  a.read('k');
  assert.equal(a.write('k', 'v1'), true);
  const b = new PersistGuard(storage, 'win-b', () => 5000); // same clock tick
  assert.equal(b.read('k'), 'v1');
  assert.equal(b.write('k', 'v2'), true);
  assert.equal(a.write('k', 'v1-stale'), false); // b's save is strictly newer
});

test('never-read instance cannot clobber a guarded save, but may write legacy/absent', () => {
  const { storage } = fakeStorage();
  const writer = new PersistGuard(storage, 'win-w', () => 1000);
  writer.write('k', 'saved');
  const blind = new PersistGuard(storage, 'win-blind', () => 2000);
  assert.equal(blind.write('k', 'clobber'), false); // never loaded it: oldest
  const legacy = fakeStorage({ k: 'raw-legacy' });
  const g = new PersistGuard(legacy.storage, 'win-x', () => 1000);
  assert.equal(g.write('k', 'migrated'), true);
  assert.equal(g.write('absent', 'first'), true);
});

test('re-reading a newer doc does not authorise overwriting it from stale state', () => {
  const { storage } = fakeStorage();
  let now = 1000;
  const older = new PersistGuard(storage, 'win-old', () => now);
  const newer = new PersistGuard(storage, 'win-new', () => now);
  older.read('k'); newer.read('k');
  now = 2000; newer.write('k', 'v2');
  assert.equal(older.read('k'), 'v2'); // peeked, not adopted
  now = 3000;
  assert.equal(older.write('k', 'stale'), false);
});

test('storage event: noteExternal warns once for newer external saves only', () => {
  const { storage } = fakeStorage();
  const warnings: string[] = [];
  const older = new PersistGuard(storage, 'win-old', () => 1000,
    (k, r) => warnings.push(`${k}:${r}`));
  older.read('k');
  const newer = new PersistGuard(storage, 'win-new', () => 2000);
  newer.read('k');
  newer.write('k', 'v2');
  const raw = storage.getItem('k');
  assert.equal(older.noteExternal('k', raw), true);
  assert.equal(older.noteExternal('k', raw), true); // still newer…
  assert.deepEqual(warnings, ['k:newer-window']); // …but warned once
  assert.equal(older.noteExternal('k', null), false);
  assert.equal(older.noteExternal('other', raw), true); // per-key baseline
  const own = new PersistGuard(storage, 'win-new', () => 3000);
  own.read('k');
  assert.equal(own.noteExternal('k', raw), false); // own writer: not external
});

test('remove is guarded the same way', () => {
  const { storage } = fakeStorage();
  const older = new PersistGuard(storage, 'win-old', () => 1000);
  const newer = new PersistGuard(storage, 'win-new', () => 2000);
  older.read('k'); newer.read('k');
  newer.write('k', 'v2');
  assert.equal(older.remove('k'), false); // cannot delete newer drawings
  assert.equal(newer.remove('k'), true);
  assert.equal(storage.getItem('k'), null);
});

test('storage failures fail closed on write, never throw', () => {
  const reasons: string[] = [];
  const throwing: GuardStorageLike = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('quota'); },
    removeItem: () => { throw new Error('denied'); },
  };
  const g = new PersistGuard(throwing, 'win-a', () => 1000, (_k, r) => reasons.push(r));
  assert.equal(g.read('k'), null);
  assert.equal(g.write('k', 'v'), false);
  assert.equal(g.remove('k'), false);
  assert.deepEqual(reasons, ['storage-error']); // once per key
  // setItem-only failure (quota) also reports, baseline not advanced.
  const { storage } = fakeStorage();
  const quota: GuardStorageLike = {
    getItem: storage.getItem,
    setItem: () => { throw new Error('quota'); },
  };
  const g2 = new PersistGuard(quota, 'win-a', () => 1000);
  assert.equal(g2.write('k', 'v'), false);
});

test('velaStorage adapter round-trips through the guard', () => {
  const { storage } = fakeStorage();
  const older = new PersistGuard(storage, 'win-old', () => 1000).velaStorage();
  const newer = new PersistGuard(storage, 'win-new', () => 2000).velaStorage();
  assert.equal(older.get(VELA_PERSIST_KEY), null);
  assert.equal(newer.get(VELA_PERSIST_KEY), null);
  newer.set(VELA_PERSIST_KEY, 'vela-doc-v2');
  older.set(VELA_PERSIST_KEY, 'vela-doc-stale'); // refused silently, as Vela expects
  assert.equal(newer.get(VELA_PERSIST_KEY), 'vela-doc-v2');
  newer.remove(VELA_PERSIST_KEY);
  assert.equal(newer.get(VELA_PERSIST_KEY), null);
});

test('ChartPanel wires the guard into Vela persist, tabs, links, favourites (source guard)', () => {
  const tsx = readFileSync(new URL('../src/panels/ChartPanel.tsx', import.meta.url), 'utf8');
  assert.match(tsx, /persist: VELA_PERSIST_KEY/);
  assert.match(tsx, /storage: guard\.velaStorage\(\)/);
  assert.match(tsx, /parseTabsOrNull\(guard\.read\(TABS_KEY\)\)/);
  assert.match(tsx, /guard\.write\(TABS_KEY, json\)/);
  assert.match(tsx, /guard\.write\(LINKS_KEY/);
  assert.match(tsx, /guard\.write\(FAV_KEY/);
  assert.match(tsx, /window\.addEventListener\('storage', onStorage\)/);
  assert.match(tsx, /guard\.noteExternal\(e\.key, e\.newValue\)/);
  // No unguarded writes of the drawing-bearing keys remain.
  assert.doesNotMatch(tsx, /localStorage\.setItem\((TABS_KEY|LINKS_KEY|FAV_KEY)/);
  assert.doesNotMatch(tsx, /persist: true/);
});
