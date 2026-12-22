// Symbol tabs + layout presets + link toggles (Boss 2026-12-22, TradingView-style).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_PRESETS, CUSTOM_LAYOUTS, LAYOUT_ROWS, MAX_TABS, PairTabQueue, activeTab, addTab,
  activateTab, closeTab, initialTabs, linkSyncKinds, linksFromSyncState, moveTab, newTab,
  normalizePairSymbol, openPairTab, parseLinks,
  parseLinksOrNull, parseTabs, parseTabsOrNull,
  patchTab, presetCells, seedTabsFromWorkspace, serializeTabs, serializeTabsWithReport,
  tabsEnabledForLayout, workspaceBootPlan,
} from '../src/panels/chartTabs.ts';

test('add tab activates it; each tab keeps own symbol/timeframe/layout', () => {
  let s = initialTabs('XAUUSD', '15', '1');
  s = addTab(s, newTab('EURUSD', '60', '4'));
  assert.equal(activeTab(s).symbol, 'EURUSD');
  assert.equal(s.tabs.length, 2);
  s = activateTab(s, s.tabs[0].id);
  assert.equal(activeTab(s).symbol, 'XAUUSD');
  assert.equal(activeTab(s).timeframe, '15');
});

test('close active tab activates neighbour; never zero tabs', () => {
  let s = initialTabs('XAUUSD', '15');
  const a = s.tabs[0].id;
  s = addTab(s, newTab('EURUSD', '15'));
  s = addTab(s, newTab('GBPUSD', '15'));
  s = closeTab(s, s.activeId); // close GBPUSD (last, active)
  assert.equal(activeTab(s).symbol, 'EURUSD');
  s = closeTab(s, a); // close inactive
  assert.equal(activeTab(s).symbol, 'EURUSD');
  const before = s;
  s = closeTab(s, s.activeId); // last tab stays
  assert.equal(s, before);
  assert.equal(s.tabs.length, 1);
});

test('drag reorder moves tab, clamped', () => {
  let s = initialTabs('XAUUSD', '15');
  s = addTab(s, newTab('EURUSD', '15'));
  s = addTab(s, newTab('GBPUSD', '15'));
  s = moveTab(s, s.tabs[2].id, 0);
  assert.deepEqual(s.tabs.map((t) => t.symbol), ['GBPUSD', 'XAUUSD', 'EURUSD']);
  s = moveTab(s, s.tabs[0].id, 99);
  assert.deepEqual(s.tabs.map((t) => t.symbol), ['XAUUSD', 'EURUSD', 'GBPUSD']);
});

test('persist round-trip; corrupt payload falls back; oversized doc dropped', () => {
  let s = initialTabs('XAUUSD', '15', '4');
  s = patchTab(s, s.activeId, { doc: { layout: '4', cells: [] } });
  const back = parseTabs(serializeTabs(s), initialTabs('EURUSD', '60'));
  assert.equal(back.tabs[0].symbol, 'XAUUSD');
  assert.equal(back.tabs[0].layoutId, '4');
  assert.deepEqual(back.tabs[0].doc, { layout: '4', cells: [] });

  const fb = initialTabs('EURUSD', '60');
  assert.equal(parseTabs('not json', fb), fb);
  assert.equal(parseTabs('{"tabs":[]}', fb), fb);
  assert.equal(parseTabs(null, fb), fb);

  const big = patchTab(s, s.activeId, { doc: { blob: 'x'.repeat(2_000_000) } });
  const parsed = parseTabs(serializeTabs(big), fb);
  assert.equal(parsed.tabs[0].doc, undefined);
  assert.equal(parsed.tabs[0].symbol, 'XAUUSD'); // tab itself survives
});

test('layout rows cover TradingView counts 1..16 with honest cell counts', () => {
  assert.deepEqual(LAYOUT_ROWS.map((r) => r.count), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16]);
  for (const row of LAYOUT_ROWS) {
    for (const p of row.presets) assert.equal(p.cells, row.count, p.id);
  }
  assert.equal(presetCells('g4x4'), 16);
  assert.equal(presetCells('2h'), 2);
  assert.equal(presetCells('unknown'), 1);
  assert.equal(new Set(ALL_PRESETS.map((p) => p.id)).size, ALL_PRESETS.length);
});

test('custom asymmetric layouts: areas name exactly the declared cells', () => {
  for (const l of CUSTOM_LAYOUTS) {
    const names = new Set(l.areas.flatMap((r) => r.split(' ')));
    assert.deepEqual([...names].sort(), [...l.cells].sort(), l.id);
    for (const row of l.areas) assert.equal(row.split(' ').length, l.cols.length, l.id);
    assert.equal(l.areas.length, l.rows.length, l.id);
    assert.equal(presetCells(l.id), l.cells.length, l.id);
  }
});

test('link toggles map to Vela sync kinds; date range drives viewport', () => {
  assert.deepEqual(
    linkSyncKinds({ symbol: true, timeframe: false, crosshair: true, dateRange: true }),
    { symbol: true, timeframe: false, crosshair: true, viewport: true });
  assert.deepEqual(parseLinks('{"symbol":true,"dateRange":1}'),
    { symbol: true, timeframe: false, crosshair: false, dateRange: true });
  assert.deepEqual(parseLinks('junk'),
    { symbol: false, timeframe: false, crosshair: false, dateRange: false });
});

test('no saved links = null, never all-false applied over persisted Vela sync', () => {
  // First boot: LINKS_KEY absent. Boot must apply nothing and seed toggles
  // from the restored workspace instead of switching its sync links off.
  assert.equal(parseLinksOrNull(null), null);
  assert.deepEqual(parseLinksOrNull('{"symbol":true}'),
    { symbol: true, timeframe: false, crosshair: false, dateRange: false });
  // An explicitly saved all-false is Boss's choice and still applies.
  assert.deepEqual(parseLinksOrNull('{}'),
    { symbol: false, timeframe: false, crosshair: false, dateRange: false });
  // Seeding from restored sync state: true / cell-group record = on.
  assert.deepEqual(
    linksFromSyncState({ symbol: true, timeframe: { a: 'g1' }, crosshair: false, viewport: true }),
    { symbol: true, timeframe: true, crosshair: false, dateRange: true });
  assert.deepEqual(linksFromSyncState(undefined),
    { symbol: false, timeframe: false, crosshair: false, dateRange: false });
});

test('tabs only on main panel; grid4 layout prop disables tabs (no clobber)', () => {
  assert.equal(tabsEnabledForLayout(false), true);
  assert.equal(tabsEnabledForLayout(undefined), true);
  assert.equal(tabsEnabledForLayout('4'), false);
  assert.equal(tabsEnabledForLayout('1'), false);
});

test('boot plan: grid4 ignores saved tabs, keeps its 4-grid + store market', () => {
  const saved = initialTabs('EURUSD', '60', '1');
  const plan = workspaceBootPlan({ layout: '4', savedTabs: saved, storeSymbol: 'XAUUSD', storeTimeframe: '15' });
  assert.deepEqual(plan, { layout: '4', symbol: 'XAUUSD', timeframe: '15', useSavedTab: false, seedFromRestored: false });
});

test('boot plan: main panel first boot constructs pre-tabs (layout false) and seeds', () => {
  const plan = workspaceBootPlan({ layout: false, savedTabs: null, storeSymbol: 'XAUUSD', storeTimeframe: '15' });
  assert.deepEqual(plan, { layout: false, symbol: 'XAUUSD', timeframe: '15', useSavedTab: false, seedFromRestored: true });
});

test('boot plan: main panel with saved tabs uses active tab', () => {
  let saved = initialTabs('XAUUSD', '15', '1');
  saved = addTab(saved, newTab('EURUSD', '60', 'g2x3'));
  const plan = workspaceBootPlan({ layout: false, savedTabs: saved, storeSymbol: 'GBPUSD', storeTimeframe: '5' });
  assert.deepEqual(plan, { layout: 'g2x3', symbol: 'EURUSD', timeframe: '60', useSavedTab: true, seedFromRestored: false });
});

test('seed tab comes from restored workspace, store only fills gaps', () => {
  const s = seedTabsFromWorkspace({ layoutId: '4', symbol: 'mt5:XAUUSD', timeframe: '60' }, 'EURUSD', '15');
  assert.equal(s.tabs.length, 1);
  assert.deepEqual(
    { symbol: activeTab(s).symbol, timeframe: activeTab(s).timeframe, layoutId: activeTab(s).layoutId },
    { symbol: 'XAUUSD', timeframe: '60', layoutId: '4' });
  const bare = seedTabsFromWorkspace(null, 'EURUSD', '15');
  assert.deepEqual(
    { symbol: activeTab(bare).symbol, timeframe: activeTab(bare).timeframe, layoutId: activeTab(bare).layoutId },
    { symbol: 'EURUSD', timeframe: '15', layoutId: '1' });
  const partial = seedTabsFromWorkspace({ layoutId: null, symbol: '', timeframe: null }, 'EURUSD', '15');
  assert.equal(activeTab(partial).symbol, 'EURUSD');
});

test('parseTabsOrNull: null is the first-boot signal', () => {
  assert.equal(parseTabsOrNull(null), null);
  assert.equal(parseTabsOrNull('junk'), null);
  assert.equal(parseTabsOrNull('{"tabs":[]}'), null);
  const s = initialTabs('XAUUSD', '15');
  assert.equal(parseTabsOrNull(serializeTabs(s))?.tabs[0].symbol, 'XAUUSD');
});

test('serialize report names tabs whose oversized doc was dropped', () => {
  let s = initialTabs('XAUUSD', '15');
  s = addTab(s, newTab('EURUSD', '15'));
  s = patchTab(s, s.tabs[0].id, { doc: { blob: 'x'.repeat(2_000_000) } });
  s = patchTab(s, s.tabs[1].id, { doc: { layout: '1' } });
  const { json, droppedDocTabIds } = serializeTabsWithReport(s);
  assert.deepEqual(droppedDocTabIds, [s.tabs[0].id]);
  const back = parseTabsOrNull(json)!;
  assert.equal(back.tabs[0].doc, undefined);
  assert.deepEqual(back.tabs[1].doc, { layout: '1' });
});

// ----- watchlist double-click: open pair in a new tab --------------------------

test('openPairTab appends + activates a fresh tab, previous tab untouched', () => {
  let s = initialTabs('XAUUSD', '15', '4');
  s = patchTab(s, s.activeId, { doc: { layout: '4', cells: ['gold'] } });
  const before = s.tabs[0];
  const opened = openPairTab(s, 'EURUSD', '60');
  assert.ok(opened);
  assert.equal(opened.state.tabs.length, 2);
  assert.equal(activeTab(opened.state).symbol, 'EURUSD');
  assert.equal(activeTab(opened.state).timeframe, '60');
  assert.equal(activeTab(opened.state).layoutId, '1');
  // the pair Boss was on keeps symbol/timeframe/layout/doc exactly
  assert.deepEqual(opened.state.tabs[0], before);
  // same symbol may open again as its own tab
  const again = openPairTab(opened.state, 'EURUSD', '60');
  assert.equal(again?.state.tabs.length, 3);
  assert.notEqual(again?.tab.id, opened.tab.id);
});

test('openPairTab normalizes and rejects invalid symbols and the tab cap', () => {
  const s = initialTabs('XAUUSD', '15');
  assert.equal(openPairTab(s, ' EURUSD ', '15')?.tab.symbol, 'EURUSD');
  assert.equal(openPairTab(s, 'BTCUSDm', '15')?.tab.symbol, 'BTCUSDm'); // suffix case preserved
  for (const bad of ['', ' ', 'E', 'EUR USD', 'EUR/USD', '<script>', null, undefined, 42, {}]) {
    assert.equal(openPairTab(s, bad, '15'), null, JSON.stringify(bad));
    assert.equal(normalizePairSymbol(bad), null, JSON.stringify(bad));
  }
  let full = s;
  while (full.tabs.length < MAX_TABS) full = addTab(full, newTab('EURUSD', '15'));
  assert.equal(openPairTab(full, 'GBPUSD', '15'), null);
});

test('PairTabQueue holds one request, drains once, expires stale ones', () => {
  const q = new PairTabQueue(10_000);
  assert.equal(q.take(0), null);
  assert.equal(q.push('bad symbol!', 0), false);
  assert.equal(q.push('eurusd', 1_000), true);
  assert.equal(q.push('GBPUSD', 2_000), true); // latest double-click wins
  assert.equal(q.take(3_000), 'GBPUSD');
  assert.equal(q.take(3_000), null); // drained
  q.push('USDJPY', 0);
  assert.equal(q.take(10_001), null); // expired: never pops open later
});
