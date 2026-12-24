// Crash-safe autosave flush registry (Boss 2026-12-24): debounced writers
// (layout, AI panel, drawings via Vela) register a flush callback; on
// pagehide / visibility-hidden / beforeunload every pending save runs
// synchronously so closing or crashing never loses the last edit.
type Flush = () => void;
const flushers = new Set<Flush>();
let installed = false;

export function registerAutosaveFlush(fn: Flush): () => void {
  flushers.add(fn);
  if (!installed && typeof window !== 'undefined') {
    installed = true;
    const run = () => { for (const f of [...flushers]) { try { f(); } catch { /* one bad writer must not block others */ } } };
    window.addEventListener('pagehide', run);
    window.addEventListener('beforeunload', run);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') run(); });
  }
  return () => { flushers.delete(fn); };
}

export function flushAutosaves(): void {
  for (const f of [...flushers]) { try { f(); } catch { /* isolated */ } }
}
