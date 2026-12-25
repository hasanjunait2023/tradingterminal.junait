// Shared lazy-chunk boundary (2026-12-25, chunk-split2 review follow-up):
// lazy Settings had only <Suspense fallback={null}> and no error boundary,
// so a chunk-load failure threw to the app-level boundary and blanked the
// whole terminal; the ticket's lazy settings modes sat behind the panel
// boundary, whose Retry remounts the SAME lazy component — React caches a
// rejected lazy import, so that retry could never re-fetch the chunk.
// LazyChunk is the Manage-modal pattern (Positions.tsx) generalised: own
// boundary stops only this surface with the caller's failure card, and
// Retry bumps `attempt`, which builds a FRESH lazy component that really
// re-imports. Transitions run through chunkBoundaryModel (runtime-tested).
// Console only on failure: no toast, no sound (alerts stay OFF).
import { Component, Suspense, lazy, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { chunkLoadRetry, initialChunkLoad, type ChunkLoadState } from './chunkBoundaryModel';

class ChunkBoundary extends Component<
  { name: string; onRetry: (attempt: number) => void; failure: (retry: () => void) => ReactNode; children: ReactNode },
  ChunkLoadState
> {
  state = initialChunkLoad();
  static getDerivedStateFromError() { return { failed: true }; } // partial merge keeps attempt
  componentDidCatch(error: unknown) {
    console.error(`[lazy-chunk] ${this.props.name} failed to load:`, error);
  }
  private retry = () => {
    const next = chunkLoadRetry(this.state);
    if (next === this.state) return; // not failed: never remount a healthy chunk
    this.setState(next);
    this.props.onRetry(next.attempt);
  };
  render() {
    if (this.state.failed) return this.props.failure(this.retry);
    return this.props.children;
  }
}

/** Lazy panel/modal with its own boundary + retry. `load` must be a stable
 *  module-level loader; `loading` shows while the chunk loads and
 *  `failure(retry)` is the recoverable card shown instead of blank/crash. */
export function LazyChunk<P extends object>({ name, load, componentProps, loading, failure }: {
  name: string;
  load: () => Promise<{ default: ComponentType<P> }>;
  componentProps: P;
  loading: ReactNode;
  failure: (retry: () => void) => ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  // Fresh lazy per attempt so Retry really re-imports after a chunk failure.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load is module-stable by contract
  const Chunk = useMemo(() => lazy(load), [attempt]);
  return (
    <ChunkBoundary name={name} onRetry={setAttempt} failure={failure}>
      <Suspense fallback={loading}>
        <Chunk {...componentProps} />
      </Suspense>
    </ChunkBoundary>
  );
}
