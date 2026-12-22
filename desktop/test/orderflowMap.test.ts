import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OF_MAPPINGS, bannerText, loadMappings, normalizeChartSymbol, resolveFollow, sanitizeMappings,
} from '../src/orderflow/symbolMap.ts';

test('XAUUSD chart maps to the GC futures proxy, never spot/BTC', () => {
  const r = resolveFollow('XAUUSD', DEFAULT_OF_MAPPINGS);
  assert.equal(r.kind, 'mapped');
  if (r.kind !== 'mapped') return;
  assert.equal(r.mapping.source, 'rithmic');
  assert.equal(r.mapping.symbol, 'GC');
  assert.equal(r.mapping.proxy, true);
  const b = bannerText(r);
  assert.match(b, /Proxy/);
  assert.match(b, /GC/);
  assert.match(b, /not XAUUSD spot/);
  assert.match(b, /not your broker price/);
});

test('broker suffixes, prefixes and aliases normalize to the mapped base', () => {
  for (const s of ['XAUUSDm', 'xauusd.', 'EXNESS:XAUUSD', 'GOLD', 'XAUUSD.pro']) {
    const r = resolveFollow(s, DEFAULT_OF_MAPPINGS);
    assert.equal(r.kind, 'mapped', s);
    if (r.kind === 'mapped') assert.equal(r.mapping.symbol, 'GC', s);
  }
  assert.equal(normalizeChartSymbol(' btcusd '), 'BTCUSD');
});

test('crypto chart symbols map to USDT flow symbols', () => {
  const r = resolveFollow('BTCUSD', DEFAULT_OF_MAPPINGS);
  assert.equal(r.kind, 'mapped');
  if (r.kind === 'mapped') {
    assert.equal(r.mapping.symbol, 'BTCUSDT');
    assert.match(bannerText(r), /Proxy/);
  }
});

test('unmapped chart symbol explains itself instead of falling back to BTC', () => {
  const r = resolveFollow('USDZAR', DEFAULT_OF_MAPPINGS);
  assert.equal(r.kind, 'unmapped');
  if (r.kind === 'unmapped') {
    assert.match(r.message, /USDZAR/);
    assert.match(r.message, /no order-flow mapping/i);
    assert.doesNotMatch(r.message, /BTC/);
  }
});

test('editable table: custom rows override defaults and survive a round-trip', () => {
  const edited = sanitizeMappings([
    { chart: 'xauusd', source: 'rithmic', symbol: 'mgc', proxy: true, note: 'micro gold' },
    { chart: 'USDZAR', source: 'binance-futures', symbol: 'USDZARUSDT', proxy: true },
  ]);
  const r = resolveFollow('XAUUSD', edited);
  assert.equal(r.kind, 'mapped');
  if (r.kind === 'mapped') assert.equal(r.mapping.symbol, 'MGC');
  assert.equal(resolveFollow('USDZAR', edited).kind, 'mapped');
  const loaded = loadMappings(JSON.stringify(edited));
  assert.deepEqual(loaded, edited);
});

test('sanitize drops junk, unknown sources and duplicates; bad storage falls back to defaults', () => {
  const clean = sanitizeMappings([
    { chart: 'XAUUSD', source: 'rithmic', symbol: 'GC', proxy: true },
    { chart: 'XAUUSD', source: 'rithmic', symbol: 'MGC', proxy: true }, // duplicate chart: first wins
    { chart: 'EVIL', source: 'not-a-source', symbol: 'X', proxy: false },
    { chart: '', source: 'rithmic', symbol: 'GC', proxy: true },
    { chart: 'BTCUSD', source: 'binance-futures', symbol: 'BTC USDT; rm', proxy: true },
    'nonsense', null,
  ]);
  assert.equal(clean.length, 1);
  assert.equal(clean[0].symbol, 'GC');
  assert.deepEqual(loadMappings('not json'), DEFAULT_OF_MAPPINGS);
  assert.deepEqual(loadMappings(null), DEFAULT_OF_MAPPINGS);
  assert.deepEqual(loadMappings('[]'), []); // an intentionally emptied table stays empty
});

import { resolveVenueFollow } from '../src/orderflow/symbolMap.ts';

test('multi-venue follow: crypto maps, gold futures proxy explains itself', () => {
  const btc = resolveVenueFollow('BTCUSD', DEFAULT_OF_MAPPINGS);
  assert.equal(btc.kind, 'mapped');
  if (btc.kind === 'mapped') assert.equal(btc.mapping.symbol, 'BTCUSDT');
  const gold = resolveVenueFollow('XAUUSD', DEFAULT_OF_MAPPINGS);
  assert.equal(gold.kind, 'unmapped');
  if (gold.kind === 'unmapped') assert.match(gold.message, /Rithmic/);
});
