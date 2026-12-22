// Build stamp shown in the status bar (audit F5/A-5): exactly which commit is
// running, from the engine's /health `build` field (stamp written by
// scripts/bundle-engine.mjs into the installed bundle, or the dev checkout HEAD).
export interface BuildInfo {
  version?: string | null;
  commit?: string | null;
  commit_short?: string | null;
  branch?: string | null;
  dirty?: boolean | null;
  built_at?: string | null;
  source?: string | null;
  repo_head_short?: string | null;
  stale?: boolean | null;
  relation?: string | null;
}

export function buildLabel(b: BuildInfo | null | undefined): string {
  if (!b || !b.commit) return 'build unknown';
  const parts = [`build ${b.version ? `v${b.version} ` : ''}${b.commit_short || b.commit.slice(0, 12)}`];
  if (b.built_at) parts.push(b.built_at.slice(0, 10));
  if (b.dirty) parts.push('dirty');
  return parts.join(' · ');
}

/** Warning text when the running build is known not to be the repo HEAD; null otherwise
 *  (unknown staleness is shown as the plain label, never guessed into a warning). */
export function staleWarning(b: BuildInfo | null | undefined): string | null {
  if (!b || b.stale !== true) return null;
  const rel = b.relation === 'older' ? 'older than' : b.relation === 'newer' ? 'newer than' : 'different from';
  return `⚠ this build is ${rel} repo HEAD${b.repo_head_short ? ` ${b.repo_head_short}` : ''} — rebuild (npm run dist)`;
}
