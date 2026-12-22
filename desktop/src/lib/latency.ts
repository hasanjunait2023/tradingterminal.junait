// Click-to-ack order latency (audit F3; engine tt_engine/latency.py).
// Pure formatting for the status bar: p50/p95/p99 of click→broker-ack over the
// account's last acked orders, with the last order's segment breakdown as the
// title. Segments the engine could not honestly time arrive as null and show
// as a dash, never as an invented number.
export interface LatencyPcts { p50: number | null; p95: number | null; p99: number | null }
export interface LatencyBreakdown {
  status: string;
  stamps: Record<string, number | null | undefined>;
  segments: Record<string, number | null | undefined>;
}
export interface LatencyView {
  n: number;
  click_to_ack_ms: LatencyPcts;
  segments_ms: Record<string, LatencyPcts>;
  last: LatencyBreakdown | null;
}

const fmt = (v: number | null | undefined) => (v == null ? '—' : String(Math.round(v)));

export function latencyChip(lat: LatencyView | undefined): { text: string; title: string } | null {
  if (!lat || !lat.n) return null;
  const c = lat.click_to_ack_ms;
  const seg = lat.last?.segments ?? {};
  const title = [
    `Order latency, click→broker ack over the last ${lat.n} acked order${lat.n === 1 ? '' : 's'} (n=${lat.n}): p50/p95/p99 ms.`,
    lat.last
      ? `last order (${lat.last.status}): click→engine ${fmt(seg.ui_to_engine_ms)} · preview ${fmt(seg.engine_to_preview_ms)} · risk ${fmt(seg.preview_to_risk_ms)} · send ${fmt(seg.risk_to_send_ms)} · broker ${fmt(seg.send_to_ack_ms)} · refresh ${fmt(seg.ack_to_refresh_ms)} ms`
      : '',
  ].filter(Boolean).join('\n');
  return { text: `Click→ack ${fmt(c.p50)}/${fmt(c.p95)}/${fmt(c.p99)} ms`, title };
}
