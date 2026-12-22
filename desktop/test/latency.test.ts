// F3: click-to-ack latency shown in the status bar (engine tt_engine/latency.py).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latencyChip, type LatencyView } from '../src/lib/latency.ts';

const view = (p: Partial<LatencyView>): LatencyView => ({
  n: 20,
  click_to_ack_ms: { p50: 182, p95: 431, p99: 812 },
  segments_ms: { send_to_ack_ms: { p50: 120, p95: 300, p99: 600 } },
  last: {
    status: 'filled',
    stamps: { t_click_ms: 1000, t_engine_ms: 1010, t_preview_ms: 1040, t_risk_ms: 1045, t_send_ms: 1050, t_ack_ms: 1170, t_refresh_ms: 1200 },
    segments: { ui_to_engine_ms: 10, engine_to_preview_ms: 30, preview_to_risk_ms: 5, risk_to_send_ms: 5, send_to_ack_ms: 120, ack_to_refresh_ms: 30, click_to_ack_ms: 170, click_to_refresh_ms: 200 },
  },
  ...p,
});

test('chip: click-to-ack p50/p95/p99 with last-order breakdown in the title', () => {
  const c = latencyChip(view({}));
  assert.equal(c?.text, 'Click→ack 182/431/812 ms');
  assert.match(c?.title || '', /last order \(filled\): click→engine 10 · preview 30 · risk 5 · send 5 · broker 120 · refresh 30 ms/);
  assert.match(c?.title || '', /n=20/);
});

test('chip: nothing before the first acked order', () => {
  assert.equal(latencyChip(undefined), null);
  assert.equal(latencyChip(view({ n: 0, click_to_ack_ms: { p50: null, p95: null, p99: null }, last: null })), null);
});

test('chip: missing segments are shown as dashes, not invented', () => {
  const c = latencyChip(view({
    click_to_ack_ms: { p50: null, p95: null, p99: null },
    last: { status: 'filled', stamps: {}, segments: { send_to_ack_ms: 120 } },
  }));
  assert.equal(c?.text, 'Click→ack —/—/— ms');
  assert.match(c?.title || '', /broker 120/);
  assert.match(c?.title || '', /click→engine —/);
});
