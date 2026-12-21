# Trading Terminal (Junait's personal Windows app)

Electron + React + Vela chart UI (`desktop/`) talking to a local Python engine (`engine/`)
that owns accounts, risk, orders, journal and the AI agent. PRD: Claude Doc "Trading Terminal PRD".
Progress and what is verified: `STATUS.md`.

## Run and test (must work on the first try)
- Engine tests: `cd engine && python -m pytest -q` (Linux or Windows; MT5 is faked in tests)
- Engine alone: `cd engine && python -m tt_engine --data-dir ./.data` (prints `{"port","token"}`)
- UI typecheck/build: `cd desktop && npm install && npm run build`
- UI in a browser against a dev engine: `python -m tt_engine --port 8765 --token dev` then `npm run dev`
  and open `http://localhost:5173/?port=8765&token=dev`
- Desktop app (Windows): `cd desktop && npm run build && npm start`

## Non-negotiable rules
<important>
- Every order goes request -> `risk.check_order` -> account worker -> broker. Never add a path around it.
- The AI has no tool that places, modifies or closes orders. It only calls `propose_trade`; the user's
  click on `/proposals/{id}/accept` sends it through the same risk engine.
- Risk defaults 1%/trade, 5% daily, 20% max DD. The UI may lower them, never raise above `risk_ceiling`.
- No password or API key in files, logs, DB or chat: OS credential store only (`secrets.py`, keyring).
- `client_order_id` makes orders idempotent; on an unknown send result never resend, re-read the broker.
- Never edit Junait's own repos or EAs from here; this app is new code.
</important>

## Quality bar: no lag, no bugs
- Every feature ships with tests for its logic; UI changes are checked in a real browser (Playwright).
- Performance budgets: pan/zoom 60 fps on 100k bars, tick-to-paint < 50 ms, symbol switch < 300 ms,
  app overhead click-to-terminal < 10 ms. Measure, don't assume; log numbers in STATUS.md.
- UI never does heavy work: backtests, AI, aggregation run in the engine or a Web Worker.
- After each phase: a fresh-context review pass (subagent) of the diff, findings fixed before moving on.

## Workflow
- Phase-gated plan from the PRD; build vertical slices (engine + API + UI + test) not layers.
- Prove it works: run the tests and the app, paste the numbers. "Should work" is not done.
- Keep `STATUS.md` current: Done, Verified here, VERIFY-ON-PC (needs Windows/MT5/Rithmic), Next.
- Pin dependency versions; check licenses fit personal use before adding a package.

Area rules live in `.claude/rules/` (engine.md, desktop.md) and load only for matching paths.
