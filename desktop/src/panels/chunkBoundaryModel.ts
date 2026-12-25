// Pure state machine for a lazy-chunk error boundary (Manage modal): the React
// boundary in Positions.tsx is a thin shell over these transitions, so the
// retry behaviour is runtime-testable without a DOM (the fail transition is
// React's getDerivedStateFromError partial merge, which preserves attempt). Retry only counts
// from the failed state and bumps `attempt` — the attempt keys a FRESH lazy
// component, because React caches a rejected lazy import and remounting the
// same one would throw again without re-fetching the chunk.
export interface ChunkLoadState { failed: boolean; attempt: number }

export const initialChunkLoad = (): ChunkLoadState => ({ failed: false, attempt: 0 });

/** Retry from the failure card: clear failed, next attempt. No-op (same ref)
 *  when not failed, so a stray retry can never remount a healthy chunk. */
export const chunkLoadRetry = (s: ChunkLoadState): ChunkLoadState =>
  s.failed ? { failed: false, attempt: s.attempt + 1 } : s;
