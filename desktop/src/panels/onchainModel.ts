// Pure model for the BTC on-chain panel (mempool.space basic chain stats via the
// engine's GET /crypto/onchain). Parsing is defensive: any missing/invalid field
// stays null and renders as "—", never an invented number. SOPR / realized-cap /
// supply-in-profit class metrics need paid data and are not part of this payload.

export interface OnChainStats {
  source: string;
  fetchedAtMs: number | null;
  blockHeight: number | null;
  mempoolCount: number | null;
  mempoolVsize: number | null;
  mempoolTotalFeeSat: number | null;
  feesSatVb: { fastest: number | null; halfHour: number | null; hour: number | null; economy: number | null; minimum: number | null };
  hashrateHs: number | null;
  difficulty: number | null;
  adjustment: { progressPct: number | null; changePct: number | null; remainingBlocks: number | null; estimatedRetargetMs: number | null };
  /** upstream sections that failed this fetch (plain labels from the engine) */
  errors: string[];
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export function parseOnChain(raw: unknown): OnChainStats {
  const r = obj(raw);
  const fees = obj(r.fees_sat_vb);
  const adj = obj(r.difficulty_adjustment);
  return {
    source: typeof r.source === 'string' && r.source ? r.source : 'mempool.space',
    fetchedAtMs: num(r.fetched_at_ms),
    blockHeight: num(r.block_height),
    mempoolCount: num(r.mempool_count),
    mempoolVsize: num(r.mempool_vsize),
    mempoolTotalFeeSat: num(r.mempool_total_fee_sat),
    feesSatVb: {
      fastest: num(fees.fastest), halfHour: num(fees.half_hour), hour: num(fees.hour),
      economy: num(fees.economy), minimum: num(fees.minimum),
    },
    hashrateHs: num(r.hashrate_hs),
    difficulty: num(r.difficulty),
    adjustment: {
      progressPct: num(adj.progress_pct), changePct: num(adj.change_pct),
      remainingBlocks: num(adj.remaining_blocks), estimatedRetargetMs: num(adj.estimated_retarget_ms),
    },
    errors: Array.isArray(r.errors) ? r.errors.filter((e): e is string => typeof e === 'string') : [],
  };
}

/** True when the payload carries at least one real number worth showing. */
export function hasOnChainData(s: OnChainStats): boolean {
  return s.blockHeight != null || s.mempoolCount != null || s.feesSatVb.fastest != null || s.hashrateHs != null;
}

export const ONCHAIN_POLL_MS = 60_000;
/** Older than this (2 missed polls) the panel must say the data is stale. */
export const ONCHAIN_STALE_MS = 150_000;

export function isOnChainStale(s: OnChainStats, nowMs: number): boolean {
  return s.fetchedAtMs == null || nowMs - s.fetchedAtMs > ONCHAIN_STALE_MS;
}

export function onChainAgeLabel(fetchedAtMs: number | null, nowMs: number): string {
  if (fetchedAtMs == null) return 'never updated';
  const sec = Math.max(0, Math.round((nowMs - fetchedAtMs) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 90) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  return min < 90 ? `${min}m ago` : `${Math.round(min / 60)}h ago`;
}

export const fmtInt = (v: number | null): string =>
  v == null ? '—' : Math.round(v).toLocaleString('en-US');

/** Mempool virtual size: vB -> MB (1 MB = 1,000,000 vB), the unit mempool.space shows. */
export function fmtVsize(v: number | null): string {
  if (v == null) return '—';
  return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)} MB` : `${(v / 1000).toFixed(1)} kB`;
}

export const fmtFee = (v: number | null): string => (v == null ? '—' : `${v} sat/vB`);

/** Total mempool fees: satoshi -> BTC. */
export function fmtSatBtc(v: number | null): string {
  if (v == null) return '—';
  const btc = v / 1e8;
  return `${btc >= 1 ? btc.toFixed(3) : btc.toFixed(5)} BTC`;
}

const HASH_UNITS: [number, string][] = [[1e21, 'ZH/s'], [1e18, 'EH/s'], [1e15, 'PH/s'], [1e12, 'TH/s'], [1e9, 'GH/s']];
export function fmtHashrate(hs: number | null): string {
  if (hs == null || hs <= 0) return '—';
  for (const [scale, unit] of HASH_UNITS) if (hs >= scale) return `${(hs / scale).toFixed(1)} ${unit}`;
  return `${hs.toFixed(0)} H/s`;
}

/** Mining difficulty, shown in trillions like mempool.space. */
export function fmtDifficulty(d: number | null): string {
  if (d == null || d <= 0) return '—';
  return d >= 1e12 ? `${(d / 1e12).toFixed(2)} T` : fmtInt(d);
}

export const fmtSignedPct = (v: number | null): string =>
  v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;

export const fmtPct = (v: number | null): string => (v == null ? '—' : `${v.toFixed(1)}%`);
