# Self-healing system (Boss order 2026-12-24 9:24 PM BD)

Boss: any error must reach the team immediately, be found, planned and solved
ASAP so everything runs perfectly again — ideally before Boss even notices —
and must never be repetitive. Money chapter is the priority.

## How it works (`engine/tt_engine/selfheal.py`, wired in `engine.py`)

1. **Catch** — broker/worker failures, refresh failures, and every engine loop
   (poll/tick/journal/alert/calendar) report errors to the healer instead of
   only logging them.
2. **Classify** — error taxonomy: `worker_dead`, `broker_disconnect`,
   `broker_timeout`, `queue_full`, `bars_stale`, `loop_crash`, `auth`,
   `data_malformed`, `unknown`. Each category carries a severity and an
   automatic recovery **playbook**.
3. **Recover automatically**
   - Account worker dead → supervisor restart with bounded backoff (2–30 s);
     last-good symbol list / bars served meanwhile (no frontline error).
   - Engine loop crashed → watchdog restarts it within ~2 s; other loops
     (equity guard, trade manager) keep running.
   - Repeated refresh failures → circuit breaker (3 failures → open,
     doubling cooldown 5–60 s, one half-open probe) so a dead terminal is
     never retry-stormed. Trade sends never consult the breaker — risk
     engine + broker stay the authority; nothing here places/modifies/closes
     an order or weakens a risk check.
   - Broker back → incidents resolve, warnings-centre entry clears itself.
4. **Ledger** — SQLite `incidents` table, one row per fingerprint
   (source+category+account+normalised message; volatile numbers stripped,
   so "down for 60s" and "down for 142s" are one incident). Repeats bump
   `count`; recovery records `last_recovery_ms`; a recurrence after
   resolution bumps `episodes` and sets `regression=1` — the
   never-repetitive guard: a returning error is flagged, never silent.
5. **Surface** — warnings centre only (Boss rule: no frontline warnings, no
   sound). One deduped entry per episode with the playbook as detail;
   resolved on recovery. API: `GET /reliability/incidents`,
   `GET /reliability/status` (`self_heal` block: open count, regressions,
   open breakers, loop heartbeat ages).

## Team workflow

The incident ledger is the team's inbox: open incidents = findings with
playbook already running; `regression=1` rows = fix the root cause and add a
regression test before closing. Acceptance: a fresh real failure (worker
kill / loop crash) recovers automatically and appears resolved in the
ledger with recovery time.

## Honest limits

- A dead MT5 terminal / broker outage itself cannot be fixed from here; the
  system reconnects, serves last-good, and keeps broker-side SL/TP as the
  protection while down. Auth failures need Boss (secrets are his hands).
- Engine-process death is covered by the desktop supervisor relaunching the
  engine (window-first launch, hang-reload policy), not by this module.
