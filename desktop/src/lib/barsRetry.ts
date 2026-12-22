// Pure: which /bars failures are worth retrying (blank-chart fix 2026-12-22).
/** Queue-full/timeout, worker restart, engine not up yet: worth retrying. A bad
 *  symbol/account answer is not — retrying it only delays the honest error. */
export function isTransientBarsError(e: unknown): boolean {
  const m = String((e as Error)?.message || e || '').toLowerCase();
  return /queue|worker|timed out|timeout|not running|not connected|failed to fetch|network|econn|502|503|504|restart/.test(m);
}

