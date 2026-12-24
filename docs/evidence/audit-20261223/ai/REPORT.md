# Exhaustive audit — AI / Quant / MCP connect / warnings / settings / signals / onboarding / top bar (2026-12-23, tt/audit-ai)

Method: `node tests-ui/audit_ai_shots.mjs` — headless Chromium + one Vite server (sequential, load-controlled)
against a deterministic in-process MOCK engine. Paper numbers are mock, layout/click evidence only; no order
can be placed; the MCP token in shots is a labelled fake (`mock-token-not-a-secret`), masked as `<token>` in
every snippet. AI stays propose-only, alerts OFF by default, warnings badge-only, secrets never typed in tests.

## Counts (final full run + targeted AI-settings re-proof)

- Full run: **38 screens, 24 inventory surfaces, 254 elements, 164 click-tested, 8 untestable** (listed below).
  Its only hard failures were the AI-settings Evals tab crash chain (Instructions/RoutingBox), fixed after.
- Targeted re-proof `node tests-ui/audit_ai_shots.mjs --only ai-settings`: **PASS — 7 screens (all 7 tabs),
  8 surfaces, 75 elements, 11 click-tested, hard=0, pageErrors=0** (`report-ai-settings.json`).
- Desktop unit tests **365/365**, `npm run typecheck` clean. New guards: `desktop/test/auditAi.test.ts` (10 tests).

| Surface | Elements | Click-tested paths |
|---|---:|---|
| Onboarding | 8 | dots, Back, Next→Done, Escape, Skip, ✕ |
| Top bar (1600/1366/1100/390) | 12 | 5 workspaces, bell, menu, settings, kill (confirm dismissed, stayed off) |
| Bell | 7 | 6 filters, Clear, Escape |
| App menu | 6 | theme light/dark, alert sound on→OFF, close sound, shortcuts, export |
| Shortcuts sheet | 2 | search, Escape |
| Signals popover | 11 | JSON/Result, history, Run now (mock), GO item, Prepare (ticket only), backdrop, Escape |
| Warnings centre | 6 | dismiss one, Clear all, Escape, outside click |
| AI chat | 17 | chips, /commands, /go, send (mock stream), Deep, provider select, Mic, briefs, New chat |
| AI slash list / More menu | 6 / 4 | pick command; setup questions, MCP, AI settings, Escape |
| AI All chats | 12 | search + empty state, folders, +Folder prompt, rename prompt, move, resume, delete |
| AI Quant | 16 | detail text, every flow button, mini-chart Refresh, scroll probe |
| Connect MCP | 6 | regenerate (mock), token masked in snippets (probe), 4× Copy, Revoke (mock) |
| AI settings (7 tabs) | 75 (targeted) | Providers, Knowledge, Skills, Memory, Analyses, Instructions, Evals, Escape |
| Settings | 83 | search + jump, every rail section, platform switch, Save account/risk/signals (mock), Save-key disabled probe, Escape, ✕ |

Untestable here (8): Technicals workspace blank under mock (below); accounts-menu button (account is a
`<select>` in mock top bar); Import workspace + AI attach + Quant screenshot (native file chooser, headless);
New window (Electron-only); secret fields (never typed, by rule); Restore backup / authenticator (destructive/secret).

## Defects found by the screenshot/click pass and fixed

| # | Defect (evidence) | Fix |
|---|---|---|
| 1 | Top bar wrapped/clipped readouts at ≤1600px | no shrink-wrap, nowrap readouts, width-stepped hide (broker/today/equity), signals age/session drop |
| 2 | Settings card ran past bottom fold; Save account unreachable | card fits viewport, body scrolls, Save bar sticky |
| 3 | Quant/All-chats tabs clipped flows (no scroll) | `overflow-y:auto`, children `flex:none` |
| 4 | Onboarding dots were ovals, tiny hit area | round dots, `::after` hit area |
| 5 | Warnings/signals chrome used emoji glyphs; panel could overflow phone width | text chips GO/WAIT/SKIP, badge-only, `min(360px,100vw-16px)`, Escape + aria-expanded |
| 6 | MCP token repeated in every connect snippet | snippets show `<token>`; Copy inserts the real token; probe asserts ≤1 occurrence |
| 7 | AI panel: duplicate provider select, emoji chrome, More menu didn't close | one select, text labels, outside-click/Escape close, "No chat matches" empty state |
| 8 | Bell: System tab + Clear clipped off the 420px panel (PNG) | filter tabs wrap to row 2 |
| 9 | AI settings Knowledge tab blanked whole app if `embeddings` missing | guarded merge; items array-guarded |
| 10 | AI settings Providers tab blanked app if `providers`/`presets` missing | array guards |
| 11 | AI settings Instructions/Routing blanked app on missing `text`/`chain`/`spend` | defaults merged on load/save; routing normalized; brief settings guarded |
| 12 | Audit script deadlocked on native confirm/prompt (kill switch, folder/rename) | CDP dialog auto-handle on open |
| 13 | Mock engine shapes diverged from engine contract (calendar/news/derivs/skills/memory/evals lists, knowledge/presets/routing/brief objects) | mock aligned to `engine/tt_engine/ai/routes.py` shapes |

## Out-of-scope findings for owning streams (not fixed here)

- **Technicals workspace blanks the app under mock**: `Technicals.tsx` reading `rating` of undefined;
  **Order-flow**: `MultiVenue.tsx`/`ReplayBar.tsx` reading `map`/`find` of undefined. Mock-shape crashes,
  but they prove there is **no per-panel error boundary** — one panel crash blanks the whole terminal.
  Panel/robustness streams own this.
- **Phone width 390px**: content renders tiny in the top-left with most of the screen black
  (`topbar-390-390x844.png`). Mobile stream owns.
- Settings inventory counts vary by section (29 vs 83) because all sections stay mounted; harmless.

## Safety fences verified

AI propose-only copy on chat + MCP connect; Prepare fills ticket only; kill-switch confirm dismissed and
stayed off; alert sound toggled back OFF; warnings badge-only; MCP token masked in snippets and shots;
no secret field typed; no order placed (mock preview blocks).
