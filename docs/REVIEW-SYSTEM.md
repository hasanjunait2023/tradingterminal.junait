# Review system: how a change earns "done"

Boss's order (2026-12-23): the review system was weak. Code that compiles and tests that pass
were being reported as finished while nobody had looked at the rendered screen. This document is
the fix. It binds every stream that touches this repo — builder, reviewer and merger alike.
`docs/DESIGN.md` says what the interface should look like; this document says how we prove it does.

## 0. Non-negotiables

1. **No UI change is "done" without a rendered screenshot a reviewer actually looked at.**
   Typecheck, unit tests and a green build are necessary and never sufficient for UI.
2. **Builder ≠ reviewer.** Whoever wrote the change never approves it, never grades its
   screenshots, and never blesses its own visual baseline. Self-review is a defect in the process,
   recorded like a code defect.
3. **A claim carries its evidence tier (§5).** "Works", "looks right" and "verified" without a
   tier and a pointer to evidence are not statements anyone may merge or report on.
4. **Only Boss waives a gate**, and a waiver is written down (what, why, expiry) in the branch's
   review note. Schedule pressure, a green CI and "it is only CSS" waive nothing.
5. **Trading safety outranks polish.** Anything that can place, modify, close or misreport an
   order, misstate account kind (live/prop/demo/paper), hide an unknown result, or weaken a risk
   check is P0/P1 territory (§4) and stops the merge, however small the diff.

## 1. Roles

| Role | Owns | Never |
|---|---|---|
| Builder | Implementation, unit tests, first screenshots, acceptance criteria draft (§6), honest list of what was *not* checked | Approving own work; marking own findings fixed without re-review |
| Reviewer (different agent/person) | Rendered gate (§2), UX checklist (§3), severity calls (§4), regression check (§7), verdict | Fixing silently inside the review — findings go back, or a separate fix commit the builder re-reviews |
| Merger | Confirming evidence exists at the required tier, branch hygiene, no stray symlinks/artifacts | Merging on builder's word, screenshots of a different commit, or stale evidence |
| Boss | Final screen acceptance (§8), waivers, live-money decisions | Being asked to debug: he gets a prepared build, exact clicks, and a pass/fail question |

Small, non-UI, reversible changes (docs, engine internals with tests) keep the fast path:
builder + one reviewer read. The moment pixels, layout, copy on screen, or interaction change,
§2 applies in full.

## 2. Mandatory rendered / visual screenshot gate

### 2.1 When it applies
Any change to `desktop/src/**` (tsx/css), `desktop/index.html`, Electron window behaviour, chart
plugins/drawings/indicators, or copy rendered on screen. Engine changes that alter a number,
label or state the UI shows also apply (the screenshot proves the new value reaches the screen).

### 2.2 Evidence pack (attached to the branch review note, files under `docs/screens/review/`)
- **Commit hash** the screenshots were taken from. A screenshot from another commit is invalid;
  any later UI commit invalidates the pack and the gate re-runs.
- **Before / after pairs** from the same data state (same account kind, symbol, timeframe, layout),
  so the reviewer sees the change, not a different market.
- **Viewport matrix:** Boss's actual PC resolution (record it once known) plus 1920×1080,
  1366×768, the narrow breakpoint (≤820px) and a phone width (~390px) for anything reachable there.
  A panel change needs the panel at its smallest usable dock size, not only full-screen.
- **Both themes** (dark and light) for any colour, token or surface change.
- **Every state the change touches:** empty, loading, populated, error/disconnected, stale quote,
  disabled-with-reason, hover/focus, selected, and — for trading surfaces — live (red frame),
  prop (amber), demo and paper framing.
- **Data honesty:** label the data source on the pack (Paper / demo / mock / replay). Mock numbers
  prove layout only; they never prove a trading figure. Unknown or stale data must *look* unknown
  or stale in the screenshot, not silently plausible.
- File naming: `docs/screens/review/<yyyymmdd>-<branch>/<surface>-<state>-<theme>-<w>x<h>.png`.

### 2.3 How the reviewer judges
- Opens images **full-size**, not thumbnails; reads every number and label in the changed area.
- Runs the §3 checklist against the pixels, then against the code — in that order. Code-first
  review is how "correct" code shipped an unreadable screen.
- Compares before/after for regressions outside the intended change (shifted panels, clipped
  text, new scrollbars, chart area shrunk).
- Verdict is one of: **PASS** (evidence tier named), **PASS WITH FINDINGS** (P2/P3 logged with
  owners), **FAIL** (any P0/P1, or evidence missing/stale). "Looks fine" is not a verdict.

### 2.4 Tooling
Headless UI tests (`tests-ui/*.mjs`) and the app's own screenshot helpers produce the images;
`docs/screens/before|after/` holds the historical design-pass set. New packs go in
`docs/screens/review/` and are committed with the branch (PNGs only — never node_modules,
build output or symlinks). If rendering is impossible in the current environment, the gate is
**not** skipped: the change is labelled "rendered gate pending", merged only on Boss's waiver,
and the pending gate is the first item of the next session on a machine that can render.

### 2.5 Screenshot gate command (automated pack, 2026-12-23)

```powershell
node tests-ui/screenshot_gate.mjs            # default pack: docs/evidence/screenshots-<yyyymmdd>/
node tests-ui/screenshot_gate.mjs --out docs/screens/review/<yyyymmdd>-<branch> --strict
$env:CHROME_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"  # if discovery fails
```

- **What it does:** starts Vite + a deterministic in-process **mock engine** (seeded bars/ticks,
  one demo "Paper (mock)" account, no secrets, no order can be placed), drives headless Chrome
  over CDP (zero new dependencies; Chrome discovered via `CHROME_PATH`, Playwright's cache, or
  the usual install paths), and captures: chart workspace + order ticket at 1920×1080 and
  1366×768, watchlist, AI panel, warnings centre, settings (1366×768, dark), workspace light
  theme (1366×768), and the phone chart (390×844). Mock numbers prove layout only (§2.2).
- **Evidence dir:** `--out` holds the PNGs plus `REPORT.md` / `report.json` (commit, Chrome
  path, per-screen size/colour count, findings, page/console errors, mock routes hit).
  Commit the pack with the branch when it is the §2.2 evidence; keep PNGs small (the default
  pack is ~1.2 MB total) and never commit the Chrome profile (it lives in the OS temp dir).
- **Script pass criteria (exit 0):** every screen renders its expected surface (no blank or
  near-uniform PNG, chart-sized canvas where a chart belongs), no page errors, no horizontal
  page overflow, no dialog off-screen, no engine-unreachable copy. **Warnings** (exit 0,
  `--strict` makes them fail): text under 3:1 contrast, top-bar overlaps, ticket/top-bar
  controls clipped at the right viewport edge. A warning is a finding for the reviewer to
  severity-rate (§4), never a silent pass.
- **The script is not the verdict.** It produces the pack; E2 still requires a non-builder
  reviewer to open every PNG full-size and run §2.3/§3. First pack:
  `docs/evidence/screenshots-20261223/` (PASS WITH FINDINGS — order-ticket controls clipped
  at the right edge of the 280px rail, incl. the BUY quote button at 1920×1080).

## 3. UX checklist (reviewer runs every line that applies)

### Hierarchy
- [ ] One obvious primary action per surface; Buy/Sell, Close, Kill are findable in <1s.
- [ ] Account kind (live/prop/demo/paper) is unmistakable before any order control is reachable.
- [ ] Headings, panel titles and the active tab/selection read in one glance; nothing competes
      with the chart or the P/L figure for first attention.
- [ ] Destructive actions look destructive and are separated from routine ones.

### Contrast & colour
- [ ] Text ≥4.5:1 on its actual background (including hover/raised surfaces, not just panel);
      large text and essential icons ≥3:1. Compute it — do not eyeball. (Token table in
      `docs/DESIGN.md`; muted/bad on `--hover` are known tight spots, see §9.)
- [ ] Red/green only for profit, loss, direction, error. Colour is never the *only* carrier of
      meaning (sign, label or icon backs it up) — colour-blind and washed-out-screen safe.
- [ ] Both themes checked; no hard-coded colour outside the token set (canvas literals excepted
      and listed), no opacity-dimming that drops text under the contrast floor.

### Alignment & layout
- [ ] 4px spacing grid, shared baselines, tabular numbers right-aligned in columns, one number
      format (`10,000.00`), consistent decimals per instrument.
- [ ] No clipped, truncated-without-title, overlapping or wrapping-into-junk text at the smallest
      dock size and at 1366×768; scrollbars appear only where designed.
- [ ] Controls ~26px (32px top bar), hit targets not smaller than the visual control; menus open
      inside the viewport and close on outside click and Escape.
- [ ] Layout survives resize, panel drag, workspace switch and reload (persisted state sane).

### States
- [ ] Empty ≠ loading ≠ error ≠ stale ≠ disconnected: each has its own words and next action.
      A silent `catch(() => {})` that renders "empty" for a failure fails this line.
- [ ] Disabled controls state the reason (title or inline text), especially order buttons.
- [ ] Busy states prevent double-submit; an unknown order result is shown as unknown, never
      guessed into success or failure.
- [ ] Toasts/alerts: critical ones persist until dismissed; routine ones are announced
      (`role="status"`/`alert`) and do not steal focus.

### Chart-first
- [ ] The chart keeps the largest area; new chrome never shrinks it without Boss's say-so.
- [ ] Symbol, timeframe, quote age and data source (real/proxy/stale) are visible on or beside
      the chart; a proxy or mapped symbol is never labelled as the real one.
- [ ] Drawings, SL/TP lines and one-click strip never obscure price or each other; Vela
      attribution stays visible (Apache NOTICE).

### No-lag
- [ ] No React state per tick; ticks reach the chart via provider/canvas/raf, redraw only on change.
- [ ] No new polling interval without a stated reason, cadence and hidden-panel behaviour;
      per-row timers are counted (N rows = N timers) before they are approved.
- [ ] Typing, dragging panels/splitters and scrolling tables stay smooth with live data;
      animations are ≤150ms colour/opacity, nothing loops except the recording dot, and
      `prefers-reduced-motion` is honoured.
- [ ] Bundle/chunk impact stated for new panels or dependencies; lazy-load what is not first paint.

### Keyboard, focus, semantics
- [ ] Every clickable thing is a real `<button>`/`<a>`/input (no `div`/`span` onClick), reachable
      by Tab, operable by Enter/Space, with a visible focus ring.
- [ ] Icon-only controls have `aria-label` (a `title` alone is not a name); toggles expose
      `aria-pressed`/`aria-selected`; tabs, menus, dialogs use their roles.
- [ ] Dialogs: `role="dialog"`, `aria-modal`, labelled, Escape closes, focus moves in on open and
      returns to the opener on close; focus cannot tab into the page behind.
- [ ] Buttons inside forms declare `type` (submit only where submission is intended).

### Copy
- [ ] Sentence case, plain trader words, units on every number, no internal code names, no
      emoji as UI, error text says what happened and what to do next.

## 4. Defect taxonomy

Severity is about harm, not diff size. Priority (order of fixing) may differ; severity may not be
talked down to meet a date. Downgrading needs the reviewer's written reason.

| Level | Definition | Examples here | Merge rule |
|---|---|---|---|
| **P0** | Can lose money, mislead a trading decision, or break the app | Order sent to wrong account/kind; unknown result shown as filled; risk check bypassed or ceiling raised; live/prop framing missing; crash/blank screen; secret printed or committed | **Stops everything.** Fix + regression test + re-review before any merge; Boss told same day |
| **P1** | A core task is broken, unreachable or silently wrong | Panel/menu/dialog unusable by keyboard or mouse; numbers stale/wrong without a stale label; error rendered as empty; chart area or quote hidden; severe lag/blinking; contrast so low text is unreadable | **Blocks merge** of the branch that introduced or touches it |
| **P2** | Task works but with friction, inconsistency or a11y debt | Contrast 3.9–4.5:1 on secondary text; missing aria-labels; no reduced-motion; native `confirm()` amid designed dialogs; inconsistent states/copy; extra polling | Merge allowed only logged with owner + fix-by; counted in the review note |
| **P3** | Cosmetic / hygiene | Theme-colour mismatch, 1–2px misalignment, dead code, oversized file, inline-style sprawl | Log it; fix opportunistically; never let P3s accumulate unlisted |

Every finding is written as: `P<level> · <surface/file:line> · what the user sees · evidence
(screenshot/test/static) · proposed fix · owner`. A finding without "what the user sees" is not
ready. "Fixed" means re-reviewed at the same evidence tier that found it.

## 5. Evidence tiers

| Tier | Evidence | Proves | Minimum for |
|---|---|---|---|
| E0 | Claim ("should work") | Nothing | Nothing — never reported as done |
| E1 | Code read + unit tests + typecheck + build | Logic as written | Engine/internal change |
| E2 | Rendered screenshot pack (§2) reviewed by non-builder | It looks right in the states shown | **Any UI merge** |
| E3 | Interactive rendered session: clicks, keyboard-only path, resize, error injection, live-ish data | It behaves right, incl. failure paths | Interactive/trading-adjacent UI merge |
| E4 | Boss's screen: installed build on his PC, his accounts (demo/paper first), his resolution | It works where it will be used | Calling a feature delivered to Boss |
| E5 | Soak: hours/days of real use, latency and error logs | It keeps working | Removing a guard, widening a limit, live-money talk |

Rules: report the tier you actually reached ("E2 PASS, E4 pending Boss install"), never the tier
you intend. A higher tier never retroactively covers a skipped lower one (Boss seeing it work
once does not replace the screenshot pack). Evidence expires when the code it depicts changes.

## 6. Acceptance criteria template (per feature — copy into the branch/PR)

```markdown
## Feature: <name>            Branch: tt/<name>   Builder: <who>   Reviewer: <who, ≠ builder>
### Boss's ask (his words, one line)
### User-visible behaviour
- [ ] <observable outcome 1 — what Boss sees/does, with exact labels>
- [ ] <outcome 2>
### States covered: empty / loading / error / stale / disabled+reason / live-prop-demo-paper framing
### Safety: order path touched? account-kind framing? unknown-result handling? risk ceilings unchanged?
### No-lag: per-tick path, new timers/polling, bundle delta
### Evidence plan: tests (names) · screenshot pack path · interactive checks · Boss-screen step (§8)
### Out of scope / known limits (named, not discovered later)
### Verdict: PASS / PASS WITH FINDINGS (list) / FAIL — tier E_ — reviewer + date + commit
```

Criteria are written **before** building (builder drafts, reviewer challenges). Criteria invented
after the fact to match what was built are a review failure, not a template.

## 7. Regression rules

1. Every fix gets a test (repo rule) at the lowest level that would have caught it; UI fixes also
   get a screenshot pair when the defect was visual.
2. Visual baselines (`docs/screens/review/`) change only with reviewer approval; the builder
   never re-blesses a baseline to make a diff disappear. Baseline updates show old vs new.
3. A regression found after merge is severity-rated like any defect, fixed forward on a branch,
   and the review note records which gate should have caught it and what changed so it does next
   time. Blame-free, gate-focused.
4. Re-review scope: the fix plus its neighbours (same panel, same state machine, same token).
   A token/colour change re-runs contrast for every surface using it, both themes.
5. Flaky UI tests are defects (P2, P1 if they guard an order path): quarantine only with an
   owner and a date; a quarantined test never silently becomes the new normal.
6. Branch hygiene at merge: clean tree, no symlinks, no build output, no secrets, commit message
   states evidence tier and verdict.

## 8. Boss-screen acceptance

The last gate is Boss's own screen, prepared so it costs him minutes, not debugging:

1. **Exact build:** branch + commit hash, install/update steps in order, what to restart.
2. **Safe first run:** Paper or Exness demo. Live/prop order tests only on Boss's explicit yes
   in that session; one-click live arming is always his own hand (repo hard rules).
3. **Click script:** ≤7 numbered steps, each with the expected sight ("you should see the amber
   frame and the reason text under the button"), written for his resolution and theme.
4. **One question:** pass / fail / change-this, with the P2/P3 list he is accepting if he passes.
5. **Rollback:** previous build/commit and how to return to it, stated before he starts.
6. His verdict is recorded (date, commit, words) in the branch review note; "Boss saw it" without
   a recorded verdict is E2/E3, not E4. Defects he finds enter §4 like any other — and count
   double against the gate that missed them (§7.3).

## 9. First application: static audit of the merged UI (2026-12-23, pc-fixes @28bd294)

Method: static code/CSS audit only (E1) — no rendered session was run for this pass, so visual
claims below are code-proven or contrast-computed, and the rendered gate (§2) is still owed for
the surfaces named. "Fixed here" = small safe fix in branch `tt/review-system`; "uiux stream" =
larger work deliberately left to that stream to avoid two branches redesigning the same surface
(overlap noted per item).

### P0 — none proven statically
No order-path, account-framing or secret defect was proven by this static pass. That is an E1
statement, not a clean bill: P0 hunting on trading surfaces needs E3/E4.

### P1
| # | Finding (what the user sees) | Evidence | Disposition |
|---|---|---|---|
| P1-1 | Review itself had no rendered gate: UI merged on tests/typecheck alone | Process; `docs/screens/` held only the design-pass set | **Fixed here** — this document (§2, §5) |
| P1-2 | Menus unusable by keyboard: app menu, watchlist menus/context menu and the Positions **bulk-close** menu were `div onClick`; currency-strength heat cells and position/order symbol links likewise | `AppChrome.tsx`, `Watchlist.tsx`, `Positions.tsx`, `MarketPanels.tsx` (35 div/span onClick in tree) | **Fixed here** — real `<button>`s (bulk-close keeps its confirm) |
| P1-3 | Failures render as "empty": 48 `catch(() => {})` across 26 files; a dead engine and a genuinely empty panel look identical | grep count, `Alerts.tsx:51` et al. | **uiux stream** — shared loading/error/stale state component; overlaps any panel redesign |
| P1-4 | Dialog behaviour inconsistent: Settings/Alerts/Shortcuts lacked dialog semantics; Settings/Alerts had no Escape; focus trap/return exists only in Journal/AISettings | `Settings.tsx:125`, `Alerts.tsx:108`, `AppChrome.tsx:230` | **Partly fixed here** (semantics + Escape); shared Modal with trap/return → **uiux stream** |

### P2
| # | Finding | Evidence | Disposition |
|---|---|---|---|
| P2-1 | Contrast under 4.5:1 for small text: dark `--muted` on `--raised` 4.43, on `--hover` 3.93; dark `--bad` on `--raised` 4.32, on `--hover` 3.83; light `--muted`/`--good`/`--bad`/`--warn` on `--hover` 4.33/4.36/4.19/4.03; light `--bad`/`--warn` on `--bg` 4.34/4.18 | Computed from tokens in `styles.css` (WCAG ratio) | **uiux stream** — token values are a design call; overlaps theme work. Do not fix piecemeal per panel |
| P2-2 | No `prefers-reduced-motion` handling; recording dot blinks, signals pulse, buttons scale | 0 matches in CSS; `orderflow-extra.css:12`, `styles.css:448` | **Fixed here** — global reduced-motion block |
| P2-3 | Icon-only `×` buttons without accessible name (title only or nothing): Alerts delete, Copier remove, PropTracker delete, Watchlist remove | `Alerts.tsx:100`, `Copier.tsx:88`, `PropTracker.tsx:218`, `Watchlist.tsx:302` | **Fixed here** — `aria-label`s |
| P2-4 | Routine toasts not announced to assistive tech (only critical had `role="alert"`) | `App.tsx` toasts | **Fixed here** — `role="status"` for non-critical |
| P2-5 | 239 buttons without `type`; 8 `<form>`s exist, so an untyped button inside a form submits by default | grep count; forms in AIChat/AISettings/Journal/Journal2/OrderFlow/MultiVenue | **uiux stream** — needs per-form intent audit, not a blind sweep |
| P2-6 | Native `confirm()` in 15 places (incl. order-adjacent) amid designed dialogs; blocks UI, unstyled, inconsistent wording | grep count | **uiux stream** — designed confirm component; trading wording needs Boss-visible review (E4) |
| P2-7 | Polling/timer load unbudgeted: 28 `setInterval` sites; each watchlist row runs its own 2s clock; hidden-panel behaviour unstated | grep; `Watchlist.tsx` Row | **uiux/perf stream** — needs rendered profiling (E3), not static guessing |
| P2-8 | AI-panel resize grip is mouse-only (`role="separator"` without tabIndex/values); mobile tab bar lacks tab semantics | `App.tsx` LeftAiPanel/MobileView | **uiux stream** |
| P2-9 | Hard-coded colours outside tokens (e.g. `#b58900` warning badge, flag colours) despite DESIGN.md "every colour from tokens" | grep of hex literals in CSS | **uiux stream** — fold into token pass with P2-1 |

### P3
| # | Finding | Evidence | Disposition |
|---|---|---|---|
| P3-1 | `theme-color` meta `#0b0e14` ≠ `--bg` `#0f1012` (browser chrome seam) | `desktop/index.html` | **Fixed here** |
| P3-2 | 8–10px text (badges, superscripts, venue labels, credits) and opacity-dimmed credits (`.55–.75`) sit under comfortable reading size/contrast | CSS grep (12 tiny-font rules) | **uiux stream** — with P2-1 token/type pass |
| P3-3 | Oversized panels (AISettings 912 lines, AIChat 694, Journal 685, Settings 558) and ~60 inline styles slow review itself | `wc -l`, grep | **uiux stream** — split during redesign, not as drive-by refactors |

### Overlap warning for the merger
The uiux stream will likely touch tokens (P2-1/P2-9/P3-2), dialogs (P1-4/P2-6), panel states
(P1-3) and menu components (P1-2). This branch's fixes are deliberately semantic/minimal
(button elements, aria, Escape, reduced-motion) so they should survive that redesign; if the
uiux branch lands first, re-check P1-2/P1-4 fixes against its components instead of re-applying
them blindly. Nothing in this branch changes strategy, risk, sizing or order logic.

## Skill/tool ledger gate (P1-3, Boss order 2026-12-23)
Every stream adds an entry to docs/SKILL-TOOL-LEDGER.md (skills loaded,
tools/connectors used, specialist agents, evidence) before merge.
Reviewer checks the entry exists and is honest ("none"/"not recorded"
is acceptable, invented usage is a FAIL). Screenshot-gate and E2E
evidence paths belong in the entry.

## 9. Pre-deploy PC smoke gate (Boss 2026-12-24, mandatory)

Errors reached Boss's screen (engine killed at a 30 s cold-start budget after
a rebuild, red frontline banner) because no gate proved a cold start before
deploy. From now on, **no PC deploy/rebuild is reported done** until:

1. `python scripts/pre_deploy_smoke.py` PASS (heartbeat → ready inside the
   90 s supervisor budget → `/health` ok → kill → restart → health ok),
   run against a throwaway data dir, never Boss's accounts.
2. Desktop unit tests + typecheck + production build green on the same commit.
3. After relaunch on the PC: `/health` commit matches the deployed commit and
   desktop.log shows no engine-exit in the first 2 minutes.
4. Self-heal is silent: a restarting engine with no confirmed open positions
   goes to the warnings centre only. Frontline red is reserved for critical
   (auto-restart gave up, or confirmed open positions unmanaged).
