#!/usr/bin/env node
// Perf-budget gate: production JS chunk sizes must stay under budget, so a
// new heavy import cannot silently re-bloat first paint (the 2026-12-23
// chunk split took the entry from ~5.3 MB to a small shell + vendor chunks;
// this gate is what keeps it that way). See docs/PERF-BUDGET.md.
//
// Budgets are raw (uncompressed) bytes of the .js files Vite emits into
// dist/ — that is what the renderer parses. Sourcemaps (.js.map) and CSS
// are excluded: maps are never parsed at runtime. public/pine-worker.js is
// copied verbatim into dist/ and IS counted in total JS (it is shipped and
// parsed, in its worker), but it is neither the entry nor a vendor chunk.
//
// Usage: node scripts/perf-budget.mjs [distDir]   (default: ../dist)
// Exit codes: 0 = within budget, 1 = over budget / missing chunk,
//             2 = dist missing or contains no JS (build first).
import { readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Measured from the production dist built 2026-12-23 21:56 BD, minutes after pc-fixes @b97b105 landed (a fresh build in this worktree OOM-killed on the shared VM, 2026-12-24):
//   entry index-*.js        372,940 bytes
//   largest vendor chunk    1,485,373 bytes (vendor-vela)
//   total JS                6,524,413 (25 JS files, incl. pine-worker.js 1,029,619) bytes
// Budgets = measured + ~10% headroom, rounded up to a clean KiB figure.
// Ratchet rule (docs/PERF-BUDGET.md): a budget may only be raised in the
// same commit that documents why, with the new measured numbers.
export const BUDGETS = {
  entryBytes: 400 * 1024,
  largestVendorBytes: 1600 * 1024,
  totalJsBytes: 7000 * 1024,
};

/** Classify a build manifest ([{name, size}] — any path, sizes in bytes). */
export function classifyChunks(files) {
  const js = files.filter((f) => basename(f.name).endsWith('.js'));
  const bySizeDesc = [...js].sort((a, b) => b.size - a.size);
  const entry = bySizeDesc.find((f) => /^index-[^/]+\.js$/.test(basename(f.name))) || null;
  const largestVendor = bySizeDesc.find((f) => basename(f.name).startsWith('vendor-')) || null;
  return {
    entry,
    largestVendor,
    totalJsBytes: js.reduce((sum, f) => sum + f.size, 0),
    jsCount: js.length,
    largest: bySizeDesc.slice(0, 5),
  };
}

/**
 * Pure budget check over a manifest. Returns {ok, rows, failures}; a missing
 * entry/vendor chunk is a failure, never a silent pass (a renamed entry
 * would otherwise disable the gate).
 */
export function checkBudgets(files, budgets = BUDGETS) {
  const c = classifyChunks(files);
  const rows = [
    { metric: 'entry chunk', name: c.entry?.name ?? null, actual: c.entry?.size ?? null, budget: budgets.entryBytes },
    { metric: 'largest vendor chunk', name: c.largestVendor?.name ?? null, actual: c.largestVendor?.size ?? null, budget: budgets.largestVendorBytes },
    { metric: 'total JS', name: `${c.jsCount} files`, actual: c.jsCount ? c.totalJsBytes : null, budget: budgets.totalJsBytes },
  ];
  const failures = [];
  for (const r of rows) {
    if (r.actual === null) failures.push(`${r.metric}: not found in build output (gate cannot pass blind)`);
    else if (r.actual > r.budget) failures.push(`${r.metric} ${r.name}: ${r.actual} bytes > budget ${r.budget} bytes (+${r.actual - r.budget})`);
  }
  return { ok: failures.length === 0, rows, failures, classified: c };
}

export function readDistManifest(distDir) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push({ name: e.name, size: statSync(p).size });
    }
  };
  walk(distDir);
  return out;
}

const kb = (n) => (n === null ? '  —  ' : `${(n / 1024).toFixed(1)} KiB`);

function main(argv) {
  const distDir = argv[2] || fileURLToPath(new URL('../dist', import.meta.url));
  let files;
  try {
    files = readDistManifest(distDir);
  } catch {
    console.error(`PERF BUDGET: dist not readable at ${distDir} — run "npm run build" first.`);
    return 2;
  }
  if (!files.some((f) => f.name.endsWith('.js'))) {
    console.error(`PERF BUDGET: no JS files under ${distDir} — run "npm run build" first.`);
    return 2;
  }
  const { ok, rows, failures } = checkBudgets(files);
  for (const r of rows) {
    const mark = r.actual !== null && r.actual <= r.budget ? 'ok  ' : 'OVER';
    console.log(`${mark} ${r.metric.padEnd(22)} ${kb(r.actual).padStart(11)} / ${kb(r.budget).padStart(11)}  ${r.name ?? ''}`);
  }
  if (!ok) {
    console.error('\nPERF BUDGET FAILED:');
    for (const f of failures) console.error(`  - ${f}`);
    console.error('Split the chunk (React.lazy / manualChunks) or raise the budget in');
    console.error('desktop/scripts/perf-budget.mjs WITH the reason + new numbers in docs/PERF-BUDGET.md.');
    return 1;
  }
  console.log('PERF BUDGET: within budget.');
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv));
}
