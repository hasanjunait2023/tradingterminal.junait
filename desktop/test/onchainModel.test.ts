import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ONCHAIN_STALE_MS, fmtDifficulty, fmtFee, fmtHashrate, fmtInt, fmtSatBtc, fmtSignedPct,
  fmtVsize, hasOnChainData, isOnChainStale, onChainAgeLabel, parseOnChain,
} from '../src/panels/onchainModel.ts';

// Recorded shape of GET /crypto/onchain (engine summarize() over mempool.space).
const RAW = {
  source: 'mempool.space', fetched_at_ms: 1_767_000_000_000, block_height: 929_123,
  mempool_count: 84_210, mempool_vsize: 142_500_000, mempool_total_fee_sat: 123_456_789,
  fees_sat_vb: { fastest: 12, half_hour: 9, hour: 7, economy: 4, minimum: 2 },
  hashrate_hs: 8.42e20, difficulty: 1.495e14,
  difficulty_adjustment: { progress_pct: 62.5, change_pct: -2.31, remaining_blocks: 756, estimated_retarget_ms: 1_767_400_000_000 },
  errors: [],
};

test('parseOnChain maps the engine payload', () => {
  const s = parseOnChain(RAW);
  assert.equal(s.source, 'mempool.space');
  assert.equal(s.blockHeight, 929_123);
  assert.equal(s.mempoolCount, 84_210);
  assert.equal(s.feesSatVb.fastest, 12);
  assert.equal(s.feesSatVb.halfHour, 9);
  assert.equal(s.adjustment.remainingBlocks, 756);
  assert.deepEqual(s.errors, []);
  assert.ok(hasOnChainData(s));
});

test('parseOnChain never invents numbers: junk/missing stays null', () => {
  for (const raw of [null, undefined, 42, 'x', [], { block_height: 'abc', fees_sat_vb: null }]) {
    const s = parseOnChain(raw);
    assert.equal(s.blockHeight, null);
    assert.equal(s.feesSatVb.fastest, null);
    assert.equal(hasOnChainData(s), false);
  }
  const partial = parseOnChain({ ...RAW, fees_sat_vb: { fastest: 5 }, errors: ['hashrate', 7] });
  assert.equal(partial.feesSatVb.fastest, 5);
  assert.equal(partial.feesSatVb.hour, null);
  assert.deepEqual(partial.errors, ['hashrate']);
});

test('stale + age labels are honest about old data', () => {
  const s = parseOnChain(RAW);
  assert.equal(isOnChainStale(s, RAW.fetched_at_ms + ONCHAIN_STALE_MS), false);
  assert.equal(isOnChainStale(s, RAW.fetched_at_ms + ONCHAIN_STALE_MS + 1), true);
  assert.equal(isOnChainStale(parseOnChain({}), RAW.fetched_at_ms), true);
  assert.equal(onChainAgeLabel(null, 0), 'never updated');
  assert.equal(onChainAgeLabel(1000, 3000), 'just now');
  assert.equal(onChainAgeLabel(0, 45_000), '45s ago');
  assert.equal(onChainAgeLabel(0, 5 * 60_000), '5m ago');
});

test('formatters: units, grouping, null as dash', () => {
  assert.equal(fmtInt(929123), '929,123');
  assert.equal(fmtInt(null), '—');
  assert.equal(fmtVsize(142_500_000), '142.50 MB');
  assert.equal(fmtVsize(850_000), '850.0 kB');
  assert.equal(fmtFee(12), '12 sat/vB');
  assert.equal(fmtFee(null), '—');
  assert.equal(fmtSatBtc(123_456_789), '1.235 BTC');
  assert.equal(fmtSatBtc(50_000), '0.00050 BTC');
  assert.equal(fmtHashrate(8.42e20), '842.0 EH/s');
  assert.equal(fmtHashrate(5e15), '5.0 PH/s');
  assert.equal(fmtHashrate(0), '—');
  assert.equal(fmtDifficulty(1.495e14), '149.50 T');
  assert.equal(fmtDifficulty(null), '—');
  assert.equal(fmtSignedPct(-2.31), '-2.31%');
  assert.equal(fmtSignedPct(1.5), '+1.50%');
});
