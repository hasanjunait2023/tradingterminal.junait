import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairIconModel, pairLabel } from '../src/panels/pairIconModel.ts';

test('fx pair: two flag discs', () => {
  const m = pairIconModel('AUD/USD');
  assert.equal(m.kind, 'pair');
  assert.equal(m.label, 'AUD/USD');
  assert.deepEqual([m.base.code, m.base.glyph, m.base.tone], ['AUD', '🇦🇺', 'flag']);
  assert.deepEqual([m.quote?.code, m.quote?.glyph], ['USD', '🇺🇸']);
  assert.equal(pairLabel('GBPJPY'), 'GBP/JPY');
  assert.equal(pairLabel('eur-usd'), 'EUR/USD');
});

test('crypto + metals glyphs, names and broker suffixes', () => {
  assert.equal(pairIconModel('Bitcoin').base.glyph, '₿');
  assert.equal(pairLabel('Bitcoin'), 'BTC/USD');
  assert.equal(pairIconModel('BTCUSD').base.tone, 'btc');
  assert.equal(pairIconModel('ETHUSD').base.glyph, 'Ξ');
  assert.equal(pairIconModel('DOGEUSDT').label, 'DOGE/USD');
  assert.deepEqual(
    [pairIconModel('XAUUSDm').base.glyph, pairIconModel('XAUUSDm').base.tone, pairIconModel('XAUUSDm').label],
    ['Au', 'gold', 'XAU/USD']);
  assert.equal(pairIconModel('Silver').base.glyph, 'Ag');
  assert.equal(pairLabel('Gold'), 'XAU/USD');
  assert.equal(pairLabel('EURUSD.pro'), 'EUR/USD');
});

test('oil + indices are single-disc instruments', () => {
  const oil = pairIconModel('USOIL');
  assert.equal(oil.base.tone, 'oil');
  assert.equal(oil.quote?.code, 'USD');
  assert.equal(pairLabel('Oil'), 'USOIL');
  assert.equal(pairIconModel('NAS100').base.glyph, 'NQ');
  assert.equal(pairIconModel('US30').quote, null);
  assert.equal(pairIconModel('GER40').base.glyph, '🇩🇪');
});

test('fallback letters, never blank, never throws', () => {
  const m = pairIconModel('ZZZZ');
  assert.equal(m.kind, 'unknown');
  assert.equal(m.base.glyph, 'ZZ');
  assert.equal(m.quote, null);
  assert.equal(pairIconModel('').base.glyph, '?');
  assert.equal(pairIconModel(null).label, '—');
  assert.equal(pairIconModel(undefined).kind, 'unknown');
  assert.equal(pairIconModel('USD').kind, 'single');
});
