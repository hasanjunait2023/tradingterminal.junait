// UX-08/UX-09: settings search + section nav, command-bar ranking and arrow-key selection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PANEL_COMMANDS, SETTINGS_SECTIONS, buildCommands, fuzzyScore, moveSelection,
  parseSymbolQuery, rankCommands, searchSettings, symbolCommands,
} from '../src/panels/navRules.ts';

test('settings sections are unique and cover every block in the modal', () => {
  const ids = SETTINGS_SECTIONS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['accounts', 'risk', 'ai-keys', 'telegram', 'notifications', 'backups', 'rithmic', 'remote'])
    assert.ok(ids.includes(id), id);
});

test('settings search: "news" lands on risk rules (news lock) first', () => {
  assert.equal(searchSettings('news')[0]?.id, 'risk');
  assert.equal(searchSettings('news lock')[0]?.id, 'risk');
});

test('settings search finds exposure, telegram, backup, remote by keyword', () => {
  assert.equal(searchSettings('exposure cap')[0]?.id, 'risk');
  assert.equal(searchSettings('bot token')[0]?.id, 'telegram');
  assert.equal(searchSettings('restore')[0]?.id, 'backups');
  assert.equal(searchSettings('tailscale')[0]?.id, 'remote');
  assert.equal(searchSettings('')[0]?.id, 'accounts'); // empty query = full rail order
  assert.deepEqual(searchSettings('zzzzqq'), []);
});

test('fuzzyScore: substring and word starts beat scattered letters; no match is null', () => {
  assert.ok(fuzzyScore('cop', 'Open Trade copier')! > fuzzyScore('cop', 'Close profitable positions')!);
  assert.equal(fuzzyScore('xyz', 'Open Trade copier'), null);
  assert.equal(fuzzyScore('', 'anything'), 0);
});

test('arrow-key selection wraps and survives empty lists', () => {
  assert.equal(moveSelection(0, 1, 3), 1);
  assert.equal(moveSelection(2, 1, 3), 0); // wraps past the end
  assert.equal(moveSelection(0, -1, 3), 2); // wraps past the start
  assert.equal(moveSelection(0, 1, 0), 0);
  assert.equal(moveSelection(5, 1, 3), 0); // stale index after the list shrank
});

test('parseSymbolQuery keeps the old Bloomberg forms and timeframe conversion', () => {
  assert.deepEqual(parseSymbolQuery('XAUUSD 5'), { prefix: 'XAUUSD', tf: '5', tfLabel: '5' });
  assert.deepEqual(parseSymbolQuery('eurusd h1'), { prefix: 'EURUSD', tf: '60', tfLabel: 'H1' });
  assert.deepEqual(parseSymbolQuery('US30 D'), { prefix: 'US30', tf: 'D', tfLabel: 'D' });
  assert.deepEqual(parseSymbolQuery('gold mn'), { prefix: 'GOLD', tf: 'M', tfLabel: 'MN' });
  assert.equal(parseSymbolQuery('close all'), null);
  assert.equal(parseSymbolQuery(''), null);
});

test('symbolCommands: prefix matches first, timeframe carried through', () => {
  const out = symbolCommands(['EURUSD', 'XAUUSD', 'XAUUSDm', 'GBPUSD'], 'xauusd m5');
  assert.equal(out[0].label, 'Chart XAUUSD M5');
  assert.equal(out[0].kind, 'symbol');
  assert.equal(out[0].tf, '5');
  assert.deepEqual(symbolCommands(['EURUSD'], 'close all'), []);
});

test('panel commands cover every dock panel id in App.tsx', () => {
  const ids = PANEL_COMMANDS.map((p) => p.panelId);
  for (const id of ['chart', 'grid4', 'ticket', 'positions', 'journal', 'ai', 'watchlist', 'calendar', 'news',
    'backtest', 'alerts', 'screener', 'strength', 'orderflow', 'venues', 'derivs', 'technicals', 'calculator',
    'prop', 'copier', 'data', 'signalsdesk']) assert.ok(ids.includes(id), id);
});

test('buildCommands expands to panels, accounts, settings sections and alert-on-symbol', () => {
  const cmds = buildCommands({
    accounts: [{ id: 'a1', name: 'Exness Pro 1', kind: 'demo' }, { id: 'a2', name: 'FTMO', kind: 'prop' }],
    activeAccount: 'a1', activeSymbol: 'XAUUSD',
  });
  const kinds = new Set(cmds.map((c) => c.kind));
  for (const k of ['panel', 'workspace', 'account', 'settings', 'action']) assert.ok(kinds.has(k as any), k);
  const acct = cmds.find((c) => c.kind === 'account' && c.accountId === 'a2')!;
  assert.match(acct.label, /FTMO/);
  assert.ok(cmds.some((c) => c.kind === 'settings' && c.section === 'risk'));
  assert.ok(cmds.some((c) => c.action === 'alert-symbol' && /XAUUSD/.test(c.label)));
  // destructive close commands stay, still confirm-gated in the component
  assert.ok(cmds.some((c) => c.action === 'close-all'));
});

test('rankCommands: "cop" puts Copier at the top; empty query keeps curated order', () => {
  const cmds = buildCommands({ accounts: [], activeAccount: '', activeSymbol: 'XAUUSD' });
  assert.match(rankCommands(cmds, 'cop')[0].label, /copier/i);
  assert.match(rankCommands(cmds, 'news lock')[0].label, /risk/i);
  assert.match(rankCommands(cmds, 'backtest')[0].label, /strategy tester|backtest/i);
  assert.equal(rankCommands(cmds, '')[0], cmds[0]);
  assert.deepEqual(rankCommands(cmds, 'zzzzqq'), []);
});
