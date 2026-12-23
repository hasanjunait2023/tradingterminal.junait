// Chart-area audit 2026-12-23 regression guards: the defects found by
// tests-ui/audit_chart_shots.mjs must not come back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fmtPrice } from '../src/plugins/indicators/pravex.ts';

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('pravex table prices are formatted, never raw floats', () => {
  assert.equal(fmtPrice(2650.0347491150724), '2650.03');
  assert.equal(fmtPrice(97400.5), '97400.50');
  assert.equal(fmtPrice(154.61234), '154.61');
  assert.equal(fmtPrice(1.0850123), '1.0850');
  assert.equal(fmtPrice(0.654321), '0.65432');
});

test('watchlist locked rows never take the global .locked alarm style', () => {
  const tsx = src('panels/Watchlist.tsx');
  assert.match(tsx, /wl-locked/);
  assert.doesNotMatch(tsx, /\? 'locked' :/);
  const css = src('panels/watchlist.css');
  assert.match(css, /tr\.wl-row\.wl-locked/);
  assert.doesNotMatch(css, /tr\.wl-row\.locked/);
  // columns fit the rail instead of scrolling prices off-edge
  assert.match(css, /table-layout:fixed/);
  assert.match(css, /\.wl-c-sym/);
});

test('watchlist context menu is clamped into the viewport', () => {
  assert.match(src('panels/Watchlist.tsx'), /innerWidth - 198/);
});

test('screenshot portion selection cancels with plain Escape', () => {
  const s = src('panels/ScreenshotMenu.tsx');
  const esc = s.indexOf("e.key === 'Escape'");
  const alt = s.indexOf('!e.altKey');
  assert.ok(esc >= 0 && alt > esc, 'Escape handled before the Alt-shortcut gate');
  assert.doesNotMatch(s, /📷|⬇|⧉|⌗/);
});

test('layout menu closes when a preset is picked; favourites sit in the tabs bar', () => {
  const bar = src('panels/ChartTabsBar.tsx');
  assert.match(bar, /p\.onLayout\(preset\.id\); setMenu\(false\)/);
  assert.match(bar, /fav-tools fav-inline/);
  const panel = src('panels/ChartPanel.tsx');
  assert.match(panel, /!tabsEnabled && favs\.length > 0/);
  assert.match(panel, /favs=\{favs\} onFavs=\{applyFavs\}/);
});

test('replay menus close on outside click and Escape', () => {
  const s = src('orderflow/ReplayBar.tsx');
  assert.match(s, /rootRef\.current\.contains/);
  assert.match(s, /e\.key === 'Escape'/);
});

test('footprint analytics overlay tolerates missing arrays (no page-error loop)', () => {
  const s = src('orderflow/analytics.ts');
  for (const f of ['stacked', 'naked_pocs', 'unfinished', 'absorption'])
    assert.match(s, new RegExp(`a\\.${f} \\?\\? \\[\\]`), f);
});

test('wave drawings slice anchors to their labels (no undefined text shapes)', () => {
  const s = src('plugins/drawings/register.ts');
  assert.match(s, /slice\(0, labels\.length\)/);
});

test('active tab label follows chart market changes in single layout', () => {
  const s = src('panels/ChartPanel.tsx');
  assert.match(s, /chart\?\.on\?\.\('market:changed', \(e: any\) => reflectActive/);
});
