import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  dayChange, digitsFor, filterByFlag, formatChange, formatPct, formatPrice,
  formatSpreadPips, groupOf, groupSymbols, moveWithinGroup, nextListName,
  parseState, resolveSymbol, sortSymbols, splitSup,
} from '../src/panels/watchlistRules.ts';

test('grouping matches Boss screenshot structure', () => {
  assert.equal(groupOf('XAUUSD'), 'Metals & Energy');
  assert.equal(groupOf('OILUSD'), 'Metals & Energy');
  assert.equal(groupOf('EURUSD'), 'USD');
  assert.equal(groupOf('USDJPY'), 'USD');
  assert.equal(groupOf('EURAUD'), 'EUR');
  assert.equal(groupOf('GBPJPY'), 'GBP');
  assert.equal(groupOf('AUDNZD'), 'AUD');
  assert.equal(groupOf('NZDCAD'), 'NZD');
  assert.equal(groupOf('CADCHF'), 'CAD');
  assert.equal(groupOf('CHFJPY'), 'CHF');
  assert.equal(groupOf('BTCUSD'), 'Crypto');
  const g = groupSymbols(['EURUSD', 'XAUUSD', 'GBPUSD', 'EURAUD']);
  assert.deepEqual(g.map((x) => x.name), ['Metals & Energy', 'USD', 'EUR']);
  assert.deepEqual(g[1].symbols, ['EURUSD', 'GBPUSD']);
});

test('alias resolves to account symbol, unresolved stays locked-name', () => {
  const avail = new Set(['USOIL', 'EURUSD']);
  assert.equal(resolveSymbol('OILUSD', avail), 'USOIL');
  assert.equal(resolveSymbol('NZDCAD', avail), 'NZDCAD');
  assert.equal(resolveSymbol('OILUSD', null), 'OILUSD');
});

test('price formatting: never raw float (GBPUSD 1.2797399999999999 bug)', () => {
  assert.equal(formatPrice(1.2797399999999999, digitsFor('GBPUSD')), '1.27974');
  assert.equal(formatPrice(1.27979, 5), '1.27979');
  assert.equal(formatPrice(3586.6, digitsFor('XAUUSD')), '3,586.600');
  assert.equal(formatPrice(161.681, digitsFor('USDJPY')), '161.681');
  assert.equal(formatPrice(null, 5), '—');
  assert.deepEqual(splitSup(1.06939, 5), ['1.0693', '9']);
  assert.equal(digitsFor('EURUSD', 4), 4); // instrument digits win
});

test('change, pct and spread formatting', () => {
  assert.equal(formatChange(-0.00033, 5), '-0.00033');
  assert.equal(formatChange(2.86, 3), '+2.860');
  assert.equal(formatPct(-0.85), '-0.85%');
  assert.equal(formatPct(3.5), '+3.50%');
  // Boss screenshot: bid 1.27974 ask 1.27979 -> 0.5 pip, not 0.00005
  assert.equal(formatSpreadPips(1.27974, 1.27979, 'GBPUSD', 5), '0.5');
  const dc = dayChange(3586.6, 3617.38);
  assert.ok(dc && Math.abs(dc.change + 30.78) < 1e-9 && Math.abs(dc.pct + 0.851) < 0.001);
  assert.equal(dayChange(1.1, null), null);
});

test('flag filter, sort, drag reorder within group only', () => {
  const flags = { EURUSD: 'red' as const, GBPUSD: 'blue' as const };
  assert.deepEqual(filterByFlag(['EURUSD', 'GBPUSD', 'USDJPY'], flags, 'red'), ['EURUSD']);
  assert.deepEqual(sortSymbols(['GBPUSD', 'EURUSD'], 'symbol', {}), ['EURUSD', 'GBPUSD']);
  assert.deepEqual(sortSymbols(['EURUSD', 'GBPUSD'], 'changePct', { EURUSD: -1, GBPUSD: 2 }), ['GBPUSD', 'EURUSD']);
  assert.deepEqual(moveWithinGroup(['EURUSD', 'GBPUSD', 'EURAUD'], 'GBPUSD', 'EURUSD'),
    ['GBPUSD', 'EURUSD', 'EURAUD']);
  assert.deepEqual(moveWithinGroup(['EURUSD', 'EURAUD'], 'EURAUD', 'EURUSD'), ['EURUSD', 'EURAUD']);
});

test('persist parse: defaults, legacy migration, corrupt fallback', () => {
  const d = parseState(null);
  assert.equal(d.lists[0].name, 'All Pair');
  assert.ok(d.lists[0].symbols.includes('XAUUSD'));
  const legacy = parseState(null, JSON.stringify(['EURUSD', 'USDSEK']));
  assert.ok(legacy.lists[0].symbols.includes('USDSEK'));
  assert.equal(parseState('{broken').lists[0].id, 'all');
  const round = parseState(JSON.stringify({ ...d, flags: { EURUSD: 'red' }, sort: 'changePct' }));
  assert.equal(round.flags.EURUSD, 'red');
  assert.equal(round.sort, 'changePct');
  assert.equal(nextListName(d.lists), 'R');
});

test('watchlist never clips Symbol/Last/price at narrow panel width (Boss 2026-12-24)', () => {
  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'panels', 'watchlist.css'), 'utf8');
  assert.match(css, /container-type:\s*inline-size/);
  for (const w of [330, 260, 200]) assert.match(css, new RegExp(`@container \\(max-width: ${w}px\\)`));
  const tsx = readFileSync(join(import.meta.dirname, '..', 'src', 'panels', 'Watchlist.tsx'), 'utf8');
  assert.doesNotMatch(tsx, /double-click: new tab/); // long native tooltip overlapped chart
});
