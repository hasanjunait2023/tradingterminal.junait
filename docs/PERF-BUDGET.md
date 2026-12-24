# Perf budget — production JS chunk sizes

Gate: `desktop/scripts/perf-budget.mjs` · run `cd desktop && npm run perf:budget`
(after `npm run build`; optional arg = another dist dir). Exit 0 within
budget, 1 over budget / missing chunk, 2 dist missing or empty.
Unit tests: `desktop/test/perfBudget.test.ts` (fixture manifests, no build
needed).

## Why

No lag / no blinking is a hard rule. The 2026-12-23 chunk split
(`desktop/vite.config.ts` manualChunks + `React.lazy` panels) took the entry
from a single ~5.3 MB chunk to a small shell plus named vendor chunks, so
first paint no longer parses every panel and library. Nothing stopped a
future import from silently undoing that. This gate does: it checks the
entry chunk, the largest vendor chunk, and total JS in `dist/` against
fixed budgets and fails loudly, naming the chunk and the overage.

Counted: every `.js` file under `dist/`, raw bytes (what the renderer
parses), including `pine-worker.js` (copied verbatim, parsed in its
worker). Not counted: `.js.map` sourcemaps (never parsed at runtime) and
CSS. A missing entry or vendor chunk fails — a renamed entry must not
disable the gate.

## Measured baseline and budgets

Measured from the production `dist/` built 2026-12-23 21:56 BD, minutes
after `pc-fixes @b97b105` landed (a fresh build inside the perf-budget
worktree on 2026-12-24 was OOM-killed twice on the shared VM during chunk
rendering, so the just-built dist was measured instead — same tree).

| Metric | Measured | Budget | Headroom |
|---|---|---|---|
| Entry chunk (`index-*.js`) | 372,940 B (364.2 KiB) | 400 KiB | +9.8% |
| Largest vendor chunk (`vendor-vela-*.js`) | 1,485,373 B (1,450.6 KiB) | 1,600 KiB | +10.3% |
| Total JS (25 files, incl. `pine-worker.js` 1,029,619 B) | 6,524,413 B (6,371.5 KiB) | 7,000 KiB | +9.9% |

Next-largest chunks at measurement: `vendor-vela-pine` 1,038,712 B,
`vendor-pinets` 809,228 B, `vendor-dockview` 435,828 B,
`vendor-vela-ui` 407,703 B, `vendor-editor` 299,340 B,
`vendor-react` 221,918 B. Largest lazy panel: `AIChat` 115,331 B.

## Ratchet rule

- Over budget → first split: `React.lazy` the panel, or add a named
  `manualChunks` vendor group (see `desktop/test/chunkSplit.test.ts` for
  the eager/lazy contract — chart/order critical path stays eager).
- A budget may only be raised in the same commit that updates this file
  with the new measured numbers and the reason the growth is worth its
  parse cost. Never raise a budget just to make the gate green.
- When a split shrinks a chunk well under budget, lower the budget in the
  same commit so the win is locked in.
