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
    './panels/DataManager', './panels/Alerts', './panels/AIChat', './panels/OnboardingTour', './panels/CommandBar']) {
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

test('chunk split: Manage chunk failure has its own boundary + retry, dialog contract kept', () => {
  const positions = read('../src/panels/Positions.tsx');
  // Own boundary around only the modal: a chunk-load failure must not stop the
  // Positions panel behind it, and must show Retry/Close, not blank/crash.
  assert.ok(positions.includes('class ManageChunkBoundary'), 'Manage modal has its own error boundary');
  assert.ok(positions.includes('getDerivedStateFromError'), 'boundary catches the lazy chunk throw');
  assert.ok(positions.includes('Retry loading manage panel'), 'failure card offers retry');
  assert.ok(positions.includes('Manage panel could not be loaded'), 'failure card says so honestly');
  // Retry builds a FRESH lazy component (React caches a rejected lazy import,
  // so remounting the same one would throw again without re-fetching).
  assert.ok(positions.includes('useMemo(() => lazy(loadManagePosition), [attempt])'),
    'retry recreates the lazy component per attempt');
  assert.ok(positions.includes('onRetry={setAttempt}'), 'boundary retry hands ManageModal the next attempt');
  assert.ok(positions.includes('chunkLoadRetry(this.state)'), 'boundary transitions via the runtime-tested model');
  // ManageFallback dialog contract (b13d700) kept for both loading and failure:
  // focus trap/Escape via useDialogFocus, card click does not dismiss.
  assert.ok(positions.includes('useDialogFocus(cardRef, onClose)'), 'fallback keeps focus trap + Escape');
  assert.ok(positions.includes('role="dialog" aria-modal="true"'), 'fallback is a modal dialog');
  assert.ok(positions.includes('onClick={(e) => e.stopPropagation()}'), 'card click does not dismiss');
  assert.ok(positions.includes('<ManageModal accountId={acc}'), 'Positions opens the modal through the boundary wrapper');
});

test('chunk split: ticket settings modes and journal shots load on demand, hosts stay eager', () => {
  // 2026-12-25 perf: entry chunk was 400.0/400 KiB budget. The One-click and
  // Hotkeys settings forms (only shown in those ticket modes) and the journal
  // entry/exit picture watcher were parsed before first paint.
  const ticket = read('../src/panels/OrderTicket.tsx');
  const main = read('../src/main.tsx');
  const app2 = read('../src/App.tsx');
  for (const mod of ['./OneClickSettings', './HotkeySettings']) {
    assert.ok(ticket.includes(`import('${mod}')`), `${mod} must be dynamically imported`);
    assert.ok(!new RegExp(`^import .* from '${mod.replace('/', '\\/')}'`, 'm').test(ticket),
      `${mod} must not be statically imported in OrderTicket.tsx`);
  }
  assert.ok(ticket.includes('Loading hotkey settings'), 'honest fallback while the hotkey chunk loads');
  assert.ok(ticket.includes('Loading one-click settings'), 'honest fallback while the one-click chunk loads');
  // The safety hosts stay eager: armed-keys listener/indicator from first
  // paint, and the settings forms keep the typed LIVE/PROP switch verbatim.
  assert.ok(app2.includes("from './panels/TradeHotkeys'"), 'TradeHotkeysHost stays eager');
  const hk = read('../src/panels/HotkeySettings.tsx');
  const oc = read('../src/panels/OneClickSettings.tsx');
  assert.ok(hk.includes('realMoneyConfirmed(typed, account?.kind)'), 'hotkey typed switch kept');
  assert.ok(oc.includes('realMoneyConfirmed(typed, account?.kind)'), 'one-click typed switch kept');
  assert.ok(!read('../src/panels/TradeHotkeys.tsx').includes('export function HotkeySettings'),
    'HotkeySettings must not ride the eager host module');
  assert.ok(!read('../src/panels/OneClick.tsx').includes('export function OneClickSettings'),
    'OneClickSettings must not ride the eager strip module');
  // Journal pictures: subscription starts in parallel with engine connect,
  // failure is surfaced (warnings centre), never a silent static import.
  assert.ok(main.includes("import('./lib/journalShots')"), 'journalShots must be dynamically imported');
  assert.ok(!/^import '\.\/lib\/journalShots'/m.test(main), 'journalShots must not be statically imported');
  assert.ok(main.includes("key: 'journal-shots'"), 'a failed journal-shots load is surfaced, not silent');
});

test('chunk split: lazy Settings + ticket settings modes have boundary + retry, dialog contract kept', () => {
  // 2026-12-25 (chunk-split2 review P3): Settings had only
  // <Suspense fallback={null}> in TopBar, so a chunk-load failure threw to
  // the app-level boundary and blanked the terminal; the ticket settings
  // modes' panel-boundary Retry remounted the same cached rejected lazy.
  const lazyChunk = read('../src/panels/LazyChunk.tsx');
  const ticket = read('../src/panels/OrderTicket.tsx');
  // Shared boundary: catches the lazy throw, transitions via the
  // runtime-tested model, retry builds a FRESH lazy per attempt.
  assert.ok(lazyChunk.includes('getDerivedStateFromError'), 'boundary catches the lazy chunk throw');
  assert.ok(lazyChunk.includes('chunkLoadRetry(this.state)'), 'boundary transitions via the runtime-tested model');
  assert.ok(lazyChunk.includes('useMemo(() => lazy(load), [attempt])'), 'retry recreates the lazy component per attempt');
  assert.ok(lazyChunk.includes('onRetry={setAttempt}'), 'boundary retry hands LazyChunk the next attempt');
  // Settings modal: failure card with Retry/Close, dialog contract kept,
  // honest loading fallback instead of blank null.
  assert.ok(topBar.includes('<LazyChunk key={settings} name="Settings" load={loadSettings}'),
    'TopBar opens Settings through the boundary wrapper');
  assert.ok(topBar.includes('Settings could not be loaded'), 'failure card says so honestly');
  assert.ok(topBar.includes('Retry loading settings'), 'failure card offers retry');
  assert.ok(topBar.includes('Loading settings'), 'honest loading fallback while the chunk loads');
  assert.ok(topBar.includes('useDialogFocus(cardRef, onClose)'), 'fallback keeps focus trap + Escape');
  assert.ok(topBar.includes('role="dialog" aria-modal="true"'), 'fallback is a modal dialog');
  assert.ok(!topBar.includes('fallback={null}'), 'no blank fallback left for Settings');
  // Ticket settings modes: same seam, inline recoverable card per mode.
  for (const label of ['Hotkey settings could not be loaded', 'Retry loading hotkey settings',
    'One-click settings could not be loaded', 'Retry loading one-click settings']) {
    assert.ok(ticket.includes(label), `ticket failure card: ${label}`);
  }
  assert.ok(ticket.includes('load={loadHotkeySettings}') && ticket.includes('load={loadOneClickSettings}'),
    'ticket modes load through the boundary wrapper');
});
