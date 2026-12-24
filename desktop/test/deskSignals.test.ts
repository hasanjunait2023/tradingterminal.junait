import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ageText, canPrepare, deskSignalFixture, expiryText, expiryTone, isExpired,
  normalizeDeskSignal, normalizeDeskSignals, overlaySpec, prepDetail,
  timeMs, velaTimeframe,
} from '../src/panels/deskSignals.ts';

const NOW = 1_700_000_000_000;

test('fixture: live buy/sell + expired, sorted live-soonest-expiry first, expired last', () => {
  const list = normalizeDeskSignals(deskSignalFixture(NOW), NOW);
  assert.deepEqual(list.map((s) => s.id), ['101', '102', '103']);
  const [xau, eur, gbp] = list;
  assert.equal(xau.symbol, 'XAUUSD'); // XAU/USD normalized for the chart
  assert.equal(xau.side, 'buy');
  assert.equal(xau.timeframe, '15');
  assert.equal(xau.engineId, 101);
  assert.equal(xau.refPrice, 2648.2); // engine price = reference, not an entry
  assert.equal(xau.entry, null);
  assert.equal(xau.where, 'London HVN, value-area low retest'); // meta.where
  assert.match(xau.how, /Bid absorption at the zone low/); // note
  assert.equal(xau.basis, 'binance-futures'); // zone basis labelled, not an Exness level
  assert.deepEqual(xau.hvn, { low: 2644, high: 2652.5, poc: 2648.2 });
  assert.equal(xau.absorption?.strength, 3.2); // volume multiple, not a score
  assert.equal(eur.side, 'sell');
  assert.equal(eur.timeframe, '60');
  assert.deepEqual(eur.hvn, { low: 1.0838, high: 1.0862, poc: 1.085 }); // hvn {lo,hi,poc}
  assert.equal(gbp.symbol, 'GBPJPY');
  assert.equal(isExpired(gbp, NOW), true);
  assert.equal(isExpired(xau, NOW), false);
});

test('expired cannot prepare; live can, with levels + expiry riding along', () => {
  const [xau, , gbp] = normalizeDeskSignals(deskSignalFixture(NOW), NOW);
  assert.equal(canPrepare(gbp, NOW), false);
  assert.equal(prepDetail(gbp, NOW), null); // nothing dispatchable for expired
  const d = prepDetail(xau, NOW)!;
  assert.equal(d.symbol, 'XAUUSD');
  assert.equal(d.side, 'buy');
  assert.deepEqual([d.entry, d.sl, d.tp], [null, null, null]); // engine invents no levels
  assert.equal(d.entry, null); // reference price never becomes a limit entry
  assert.equal(d.reference_price, 2648.2);
  assert.equal(d.expires_at_ms, NOW + 11 * 60000); // ticket re-checks this
  // the same signal after its expiry: blocked
  assert.equal(prepDetail(xau, NOW + 11 * 60000), null);
  // watch-only (no side) never prepares
  const watch = normalizeDeskSignal({ symbol: 'EURUSD', created_at_ms: NOW })!;
  assert.equal(watch.side, null);
  assert.equal(canPrepare(watch, NOW), false);
});

test('engine-retired status counts as expired even without an expiry time', () => {
  const s = normalizeDeskSignal({ symbol: 'EURUSD', side: 'buy', status: 'invalidated', created_at_ms: NOW })!;
  assert.equal(isExpired(s, NOW), true);
  assert.equal(prepDetail(s, NOW), null);
  assert.equal(expiryText(s, NOW), 'invalidated');
});

test('age + expiry countdown text and tone', () => {
  const [xau, eur, gbp] = normalizeDeskSignals(deskSignalFixture(NOW), NOW);
  assert.equal(ageText(xau.createdMs, NOW), '4m old');
  assert.equal(ageText(NOW - 20_000, NOW), 'just now');
  assert.equal(ageText(0, NOW), 'age unknown');
  assert.equal(expiryText(xau, NOW), 'expires in 11:00');
  assert.equal(expiryText(eur, NOW), 'expires in 34:00');
  assert.equal(expiryText(gbp, NOW), 'expired 7m ago');
  assert.equal(expiryTone(xau, NOW), 'live');
  assert.equal(expiryTone(xau, NOW + 8 * 60000), 'soon'); // under 5m left
  assert.equal(expiryTone(gbp, NOW), 'expired');
  const noExpiry = normalizeDeskSignal({ symbol: 'EURUSD', side: 'buy', created_at_ms: NOW })!;
  assert.equal(expiryText(noExpiry, NOW), 'no expiry set');
  assert.equal(isExpired(noExpiry, NOW + 86_400_000), false);
});

test('payload envelopes + malformed rows: graceful, never throws', () => {
  const row = { symbol: 'USD/JPY', side: 'long', created_at_ms: NOW, expires_at_ms: NOW + 60000 };
  for (const payload of [[row], { signals: [row] }, { items: [row] }, { data: [row] }]) {
    const list = normalizeDeskSignals(payload, NOW);
    assert.equal(list.length, 1);
    assert.equal(list[0].symbol, 'USDJPY');
    assert.equal(list[0].side, 'buy');
  }
  for (const payload of [null, undefined, {}, { signals: 'nope' }, 42, 'x'])
    assert.deepEqual(normalizeDeskSignals(payload, NOW), []);
  const mixed = normalizeDeskSignals({ signals: [null, {}, { side: 'buy' }, row, row] }, NOW);
  assert.equal(mixed.length, 1); // junk dropped, duplicate id deduped
});

test('field spellings: seconds/ISO times, ttl, where/how fallbacks from HVN+absorption', () => {
  assert.equal(timeMs(NOW / 1000), NOW);
  assert.equal(timeMs(new Date(NOW).toISOString()), NOW);
  assert.equal(timeMs('junk'), 0);
  const s = normalizeDeskSignal({
    pair: 'Gold', direction: 'bullish', timestamp: NOW / 1000, ttl_seconds: 900,
    hvn: { low: 2652.5, high: 2644, poc: 2648.2 }, // reversed bounds repaired
    absorption: { price: 2645.1, strength: 3.25 },
  })!;
  assert.equal(s.symbol, 'XAUUSD');
  assert.equal(s.side, 'buy');
  assert.equal(s.expiresMs, NOW + 900_000);
  assert.deepEqual([s.hvn!.low, s.hvn!.high], [2644, 2652.5]);
  assert.equal(s.absorption!.strength, 3.25); // multiple kept as-is
  assert.match(s.where, /HVN zone 2644–2652\.5 · POC 2648\.2/);
  assert.match(s.how, /Absorption 3\.3× at 2645\.1 inside the HVN zone/);
});

test('velaTimeframe spellings', () => {
  for (const [raw, want] of [['M5', '5'], ['15m', '15'], ['H1', '60'], ['4h', '240'], [30, '30'], ['1D', 'D'], ['D', 'D']] as const)
    assert.equal(velaTimeframe(raw), want, String(raw));
  assert.equal(velaTimeframe(''), null);
  assert.equal(velaTimeframe('banana'), null);
});

test('overlay spec: HVN zone + absorption marker, greyed flag once expired', () => {
  const [xau, , gbp] = normalizeDeskSignals(deskSignalFixture(NOW), NOW);
  const live = overlaySpec(xau, NOW);
  assert.equal(live.symbol, 'XAUUSD');
  assert.equal(live.expired, false);
  assert.match(live.zone!.label, /HVN 2644–2652\.5 · POC 2648\.2 · binance-futures/);
  assert.equal(live.absorption!.price, 2648.2); // no absorption price from engine: marked at reference price
  assert.match(live.absorption!.label, /Absorption 3\.2× @ 2648\.2/);
  const dead = overlaySpec(gbp, NOW);
  assert.equal(dead.expired, true);
  assert.match(dead.zone!.label, /expired/);
  const bare = overlaySpec(normalizeDeskSignal({ symbol: 'EURUSD', side: 'buy', created_at_ms: NOW })!, NOW);
  assert.equal(bare.zone, null);
  assert.equal(bare.absorption, null);
});

test('aliases: flat hvn_lo/hi, explicit entry/sl/tp ride into prepDetail', () => {
  const s = normalizeDeskSignal({
    id: 'ext-1', symbol: 'EURUSD', side: 'short', price: 1.0842,
    entry: 1.084, sl: 1.0871, tp: 1.0784,
    created_at_ms: NOW, expires_at_ms: NOW + 60000,
    hvn_lo: 1.0838, hvn_hi: 1.0862, hvn_poc: 1.085,
    absorption_price: 1.0856, absorption_label: 'Ask absorption', absorption_strength: 2.1,
  })!;
  assert.equal(s.side, 'sell');
  assert.equal(s.engineId, null); // non-numeric id: no server prepare route
  assert.deepEqual(s.hvn, { low: 1.0838, high: 1.0862, poc: 1.085 });
  const d = prepDetail(s, NOW)!;
  assert.deepEqual([d.entry, d.sl, d.tp, d.reference_price], [1.084, 1.0871, 1.0784, 1.0842]);
});
