# AGENTS.md: desktop/ rules (for any agent; the root AGENTS.md rules apply too)
- Electron main is `electron/main.cjs` (starts the engine, windows); renderer is Vite + React + TS.
- `contextIsolation`, `sandbox` on, no `nodeIntegration`; the renderer reaches the engine only via the
  token-authenticated local API (`src/lib/api.ts`).
- Charts: `@luxalgo/vela` pinned. Keep the Vela attribution mark visible on every chart (Apache NOTICE).
  Extend through the plugin SDK first; change Vela source only in a fork when the SDK cannot do it.
- Market data comes through `src/lib/engineProvider.ts` (a Vela DataProvider over the engine).
- State: `src/lib/store.ts` (useSyncExternalStore). Avoid re-rendering the chart on ticks: ticks go to
  Vela via provider.subscribe, not through React state.
- Live account tickets show a red frame, demo blue; the order button is disabled with the reason when
  the risk preview blocks.
