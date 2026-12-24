import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Guards the 2026-12-23 chunk split: heavy/non-critical panels must stay
// code-split and vendor code must stay in named chunks, while the
// chart/order critical path stays eager (no waterfall before first paint).
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../src/App.tsx');
const topBar = read('../src/panels/TopBar.tsx');
const vite = read('../vite.config.ts');

test('chunk split: heavy panels are lazy, critical path is eager', () => {
  for (const mod of ['./panels/Journal', './panels/StrategyTester', './panels/MarketPanels',
    './panels/Technicals', './panels/Calculator', './orderflow/OrderFlow',
    './orderflow/MultiVenue', './panels/PropTracker', './panels/Copier',
    './panels/DataManager', './panels/Alerts', './panels/AIChat', './panels/OnboardingTour']) {
    assert.ok(app.includes(`import('${mod}')`), `${mod} must be dynamically imported`);
    assert.ok(!new RegExp(`^import .* from '${mod.replace('/', '\\/')}'`, 'm').test(app),
      `${mod} must not be statically imported in App.tsx`);
  }
  for (const mod of ['./panels/ChartPanel', './panels/OrderTicket', './panels/Positions', './panels/Watchlist']) {
    assert.ok(app.includes(`from '${mod}'`), `${mod} stays eager for first paint`);
  }
  assert.ok(topBar.includes("import('./Settings')"), 'Settings loads on first open');
  assert.ok(!topBar.includes("from './Settings'"), 'Settings must not be statically imported');
});

test('chunk split: status-bar tilt meter does not drag Journal2 into first paint', () => {
  // 2026-12-24 perf: AppChrome (StatusBar, eager) statically imported
  // TiltMeter from Journal2, so the whole journal-upgrade module + its CSS +
  // journalReplay parsed before the chart could paint, defeating the lazy
  // Journal split. The meter now lives in its own small eager module.
  const chrome = read('../src/panels/AppChrome.tsx');
  const journal = read('../src/panels/Journal.tsx');
  const tilt = read('../src/panels/TiltMeter.tsx');
  assert.ok(chrome.includes("from './TiltMeter'"), 'AppChrome imports the meter from TiltMeter');
  assert.ok(!chrome.includes("from './Journal2'"), 'AppChrome must not statically import Journal2');
  assert.ok(journal.includes("import { TiltCard } from './TiltMeter';"), 'Journal takes TiltCard from TiltMeter');
  for (const heavy of ['./Journal2', 'journalReplay', 'journalShots', './journal2.css']) {
    assert.ok(!tilt.includes(heavy), `TiltMeter must not pull ${heavy} into the entry chunk`);
  }
  assert.ok(tilt.includes("import './tilt.css';"), 'tilt styles ride with the meter, not journal2.css');
});

test('chunk split: Manage modal loads on first Manage click, not first paint', () => {
  // 2026-12-24 perf: entry chunk was 389.3/400 KiB budget. ManagePosition
  // (~13.7 KB source, modal-only) was statically imported by eager Positions.
  const positions = read('../src/panels/Positions.tsx');
  assert.ok(positions.includes("import('./ManagePosition')"), 'ManagePosition must be dynamically imported');
  assert.ok(!/^import .* from '\.\/ManagePosition'/m.test(positions),
    'ManagePosition must not be statically imported in Positions.tsx');
  assert.ok(positions.includes('Loading manage panel'), 'honest loading fallback while the chunk loads');
});

test('chunk split: vendor manualChunks cover the big libraries', () => {
  for (const chunk of ['vendor-react', 'vendor-dockview', 'vendor-vela', 'vendor-vela-ui',
    'vendor-vela-pine', 'vendor-pinets', 'vendor-editor']) {
    assert.ok(vite.includes(`'${chunk}'`), `manualChunks must emit ${chunk}`);
  }
  assert.ok(vite.includes('manualChunks'), 'vite config wires manualChunks');
});
