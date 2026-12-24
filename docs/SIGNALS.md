# Signals — HVN + absorption first, extensible sources (engine contract)

Status: engine side built (ingest/store/expiry/prepare + read-only relay poller, **off by
default**, no alerts, no order path). Desktop panel and the detector-side relay publisher
are separate steps; this document is the contract both build against.

## 1. What this is, and what it is not

A **trade signal** is one per-symbol idea from one named source: symbol, side, reference
price, the evidence behind it (for HVN + absorption: the zone and the absorption event),
when it was created, and a hard expiry after which it is dead. The terminal displays it,
counts it down, and — only while it is active and only on Boss's click — prefills the order
ticket from it. Boss confirms in the ticket as usual; the risk engine is untouched.

It is **not** an auto-trader, not an alert, and not a verdict. Nothing here places,
previews, modifies or closes an order; no alert is created (alerts stay OFF — a future
desktop alert for new signals must start paused like every other alert, Boss enables it).
The WebSocket event exists only so the desktop list refreshes without polling.

Two different "signals" live in this terminal; do not merge them:

| | Seating Time (`tt_engine/signals.py`) | Trade signals (`tt_engine/trade_signals.py`) |
|---|---|---|
| Shape | one session result: GO / WAIT / SKIP lists | one row per idea: symbol + side + price + evidence |
| Source | n8n workflow via its relay | source registry (below); first source `hvn_absorption` |
| Life | until the next session result | hard `expires_ms`; expired can never prefill |
| Routes | `/signals/*` | `/trade-signals/*` |

## 2. Sources are a registry (extensibility)

`SOURCES` in `engine/tt_engine/trade_signals.py` is the single extension point. Each entry
declares: label, description, default TTL, maximum TTL, and whether an HVN zone and/or an
absorption event are required. Ingest, storage, expiry, relay polling, prepare and the
desktop contract are source-agnostic.

| Source id | Meaning | Default TTL | Max TTL | Requires |
|---|---|---|---|---|
| `hvn_absorption` | Price at a high-volume node + heavy absorption (Contabo detector) | 900 s | 3600 s | HVN zone + absorption |
| `manual` | Typed/pasted by Boss in the terminal | 3600 s | 86400 s | — |
| `external` | Generic authenticated producer, same payload contract | 3600 s | 86400 s | — |

**Unknown sources are rejected (400).** Adding a producer is deliberately a code change —
one registry entry plus a test — so every row in the store is labelled with a source whose
evidence requirements and maximum life were decided up front, not invented by a payload.
A future source with different evidence (e.g. a stacked-imbalance zone) adds its optional
fields to `normalize()` and `meta`; it does not add a table or a route.

## 3. Payload contract (producer → engine)

```json
{
  "external_id": "hvn-20261224-193301-XAUUSD",
  "source": "hvn_absorption",
  "symbol": "XAUUSD",
  "side": "buy",
  "price": 2650.5,
  "hvn": { "lo": 2648.0, "hi": 2652.0, "poc": 2650.0 },
  "absorption": { "time_ms": 1797945120000, "strength": 3.4, "volume": 812.5, "delta": -640.0 },
  "score": 78,
  "timeframe": "1m",
  "note": "HVN hit + heavy absorption",
  "created_ms": 1797945180000,
  "ttl_seconds": 900,
  "meta": { "venue": "binance-futures", "basis": "binance" }
}
```

| Field | Rules |
|---|---|
| `external_id` | Producer's stable id; dedupe key is `(source, external_id)`. Strongly recommended — without it, dedupe falls back to a content hash and a legitimately repeated identical idea is swallowed. Max life of the id is the producer's problem: never reuse one for a different idea. |
| `source` | Must be in the registry. Relay payloads may omit it (the relay feed defaults to `hvn_absorption`); direct ingest defaults to `external`. |
| `symbol` | Raw producer symbol, stored as sent; `chart_symbol` is derived with the Seating alias map (`Gold`→`XAUUSD`, `Silver`→`XAGUSD`, `WTI Oil`→`USOIL`, slashes stripped). The desktop must display `chart_symbol` for chart/ticket and may show the raw symbol as provenance. |
| `side` | `buy` / `sell` (`long` / `short` accepted, stored canonically). |
| `price` | Reference price at signal time, > 0, finite. It is evidence, not a limit price: the ticket uses live broker price unless Boss edits it. Venue basis belongs in `meta.basis` (see §6 — Binance levels are not Exness levels). |
| `hvn` | `{lo, hi, poc}` all-or-nothing; `lo < hi`, `poc` inside `[lo, hi]`. Flat `hvn_lo/hvn_hi/hvn_poc` accepted. |
| `absorption` | `{time_ms, strength}` both required together; `strength` is the volume multiple (e.g. `3.4` = 3.4× the detector's baseline), > 0. Optional `volume`, `delta` pass through. Flat `absorption_time_ms/absorption_strength` accepted. |
| `score` | Optional 0–100 (`confidence` alias). Producer-defined; the engine never ranks or filters by it. |
| `created_ms` | Epoch ms, epoch seconds, or ISO-8601 (`created_at`/`ts` aliases). Defaults to receive time. More than 5 minutes in the future is rejected (producer clock skew). Absorption after creation (+5 min tolerance) is rejected. |
| `expires_ms` / `ttl_seconds` | Explicit expiry (`expires_at` alias) or TTL from creation; default is the source TTL. Expiry must be after creation and within the source maximum life. |
| `note` | Free text, truncated to 500 chars. |
| `meta` | JSON object, ≤ 8 KB. Keys that look like secrets (`token`, `secret`, `password`, `api_key`, …) are rejected — tokens never ride in payloads or land in the store. |

An already-expired payload is **stored as expired, never active** (audit/history), and can
never be prepared. A malformed item in a batch rejects the whole batch (validate-all-first,
no partial writes). Batch max 100.

## 4. Engine API (all routes need the engine token, `X-TT-Token`)

| Route | Purpose |
|---|---|
| `POST /trade-signals/ingest` | One signal object, or `{"signals": [...]}`. → `{ok, created, signals:[…]}` (`created` counts genuinely new rows; re-ingest of the same `external_id` returns the existing row, `created: 0`). |
| `GET /trade-signals?status=active\|expired\|all&source=&symbol=&limit=` | List, newest first. Default `status=active`, limit 100 (max 500). → `{signals, counts:{active,expired}, server_time_ms}`. `symbol` matches `chart_symbol` (aliases accepted). |
| `GET /signals` | Read-only alias of the list with `status=all`, for the desktop Signals workspace (`deskSignals.ts`); rows also carry compat aliases `ts_ms`, `expires_at_ms`, `hvn.low/high`. Canonical route remains `/trade-signals`. |
| `GET /trade-signals/{id}` | One signal with status derived at read time. 404 if unknown. |
| `POST /trade-signals/{id}/prepare` | **The expiry gate.** Active → `{ok, prepared_ms, signal, prefill}`. Expired → **410** `{detail:{error:"signal expired", signal}}`. Unknown → 404. |
| `GET /trade-signals/status` | `{enabled, relay_configured, poll_seconds, has_token, last_error, counts, sources:[registry]}`. Never returns the token. |
| `PUT /settings/trade-signals` | `{enabled, relay_url, poll_seconds, token_ref}`; URL validated, `token_ref` pinned to `trade-signals:relay`. PC-only (remote gateway blocks all `PUT /settings/*`). |

Stored/returned signal shape: `id, external_id, source, symbol, chart_symbol, side, price,
hvn|null, absorption|null, score|null, timeframe, note, meta, created_ms, expires_ms,
received_ms, status` where `status ∈ {active, expired}` is **derived from the engine clock
on every read** (`now >= expires_ms` ⇒ expired), never trusted from the stored column. The
column exists only for indexed filtering and is swept on list/count/prepare.

WebSocket: on each genuinely new row the engine emits `{"type":"trade_signal","signal":{…}}`
— list refresh only, no sound/notification/alert record.

### Prepare / prefill semantics

`prefill = {signal_id, source, symbol (chart_symbol), side, price, expires_ms, note}`.
Deliberately absent: volume, SL, TP — the signal does not know Boss's account, risk or
stops, and inventing them here would bypass the ticket's own defaults and the risk engine.
Prepare places nothing and calls no preview; it is a server-side freshness check plus a
labelled prefill. The desktop contract:

1. Render active signals with a countdown to `expires_ms` (use `server_time_ms` from the
   list response to correct PC clock drift); at expiry, grey the row out and disable its
   action **without waiting for a refetch**.
2. On click, call `POST /trade-signals/{id}/prepare` (numeric `id`) and prefill the ticket
   **only** from its response. A desktop-local expiry check alone is not the enforcement —
   the engine call is. A 410 means
   show "signal expired" and prefill nothing — never fall back to the cached row.
3. If the ticket sits open past `expires_ms`, the prefill is stale: the desktop should mark
   it expired in the ticket (Boss can still trade manually — that is his call, visibly
   labelled as no longer the signal).

**Honest limit:** the order endpoints (`POST /orders`, preview, group) are unchanged by
design in this step, so expiry is enforced at the prepare gate and in the desktop, not
inside order placement. A stale prefill manually submitted is indistinguishable from a
manual order. Closing that last gap means an optional `signal_id` on the order request
checked server-side at placement — a change to the order path that needs Boss's explicit
word, recorded here as the known follow-up, not silently done.

## 5. Relay integration (read-only, Seating pattern)

The detector cannot and must not reach the PC's localhost engine, and must never hold the
engine token. Same shape as Seating Time:

```
Contabo detector ──POST──▶ HTTPS relay (store latest N) ◀──GET poll── engine (PC)
   (its own publish token)        ▲                        X-Trade-Signals-Token
                                  └── token in Windows Credential Manager
```

- Engine side (built): when `settings.trade_signals.enabled` is true **and** `relay_url`
  is set, poll `GET {relay base}/latest?since=<last external_id>` every `poll_seconds`
  (default 5, min 2) with header `X-Trade-Signals-Token`. The engine only ever GETs.
- Relay response contract: `{"changed": bool, "signals": [payload, …]}` with only signals
  newer than `since` (a bare list or single signal object is also accepted). `changed:false`
  or an empty list = nothing new. Payloads follow §3; `source` may be omitted (defaults to
  `hvn_absorption`, so zone + absorption are mandatory).
- Relay side (to build, detector/ops step): accept detector publishes, keep at least the
  last 100 signals, answer `latest?since=` in creation order, require the token on both
  publish and read (separate tokens if the relay supports it), HTTPS only. Idempotency is
  by `external_id` end to end: re-publishing or re-polling the same signal is a no-op.
- Token handling: Boss types the read token in ⚙ Settings (desktop step); it is stored via
  the existing secrets route into Windows Credential Manager under ref
  `trade-signals:relay`. `settings.json` holds only the ref and the relay URL; no API ever
  returns the token (`has_token` boolean only); it is never logged. Rotation = change it on
  the relay, retype it in Settings; the old value dies at the relay.
- Failure behaviour: relay down/slow/malformed never hurts trading — polling backs off to
  the normal cadence, `last_error` carries a plain sentence for the status UI (no raw URL
  or HTTP text), and already-stored signals keep expiring on schedule. A stale feed is
  visible as `last_error` + no new rows, never as silently-active old signals (expiry sees
  to that).

Remote (phone) gateway policy: `POST /trade-signals/ingest` is PC-only (injecting an idea
is like injecting a Seating result); `prepare` follows the remote-trading switch exactly
like placing an order; reads are allowed.

## 6. The existing Contabo detector — honest state

What exists today (from the 2026-12-15/16 records; re-verify before relying on it):

- `hvn-absorption-alert.service` on Contabo, alert-only, low priority under the MT5
  terminals. Rule as ordered by Boss: price hits an HVN zone and a heavy absorption bubble
  appears within 5 minutes → Telegram signal with a candlestick chart screenshot, for BTC,
  Gold, Oil, Silver, EURUSD, ETH.
- HVN zone = rolling-24h volume-by-price bins ≥ 70% of POC volume; absorption = 60 s
  aggressive volume ≥ 3× median 1-minute volume with displacement ≤ 25% of range.
- Data basis is **Binance** (futures for BTC/ETH/XAU/XAG/CL, spot EURUSDT): levels sit near
  ATAS/Rithmic/Exness but are **not identical** to Exness prices. Payloads must therefore
  carry `meta.basis` (e.g. `"binance-futures"`) and the desktop must label the zone as
  Binance-basis, never present it as an Exness level.
- Today it publishes to **Telegram only**. There is no verified terminal relay endpoint for
  it yet — §5 is the contract to build on the detector/relay side (publish the same event
  as a §3 payload next to the Telegram message). Do not claim live terminal delivery until
  a real detector event has travelled detector → relay → engine → desktop list.
- Evidence honesty: the HVN+absorption exit/veto shadows (2026-12-16) had **not** proven an
  edge (placebo matched the replay gain; forward cohort below its gate). These signals are
  therefore display/prefill aids for Boss's judgement — the UI must not label them proven,
  and no sizing, guard or exit may key off them without Boss's word and forward evidence.
  The strategy freeze is untouched: this adds a display feed, changes no strategy.

Detector payload mapping (when the publisher is built): `external_id` =
`hvn-<absorption epoch ms>-<symbol>` (stable across retries), `side` = the absorption
defence side as the detector already determines it for the Telegram message, `price` =
price at the hit, `hvn` = the zone the price hit, `absorption.strength` = the measured
multiple (not a 0–100 score — the desktop must render it as e.g. `3.4×`, not clamp/round it
as a score), `absorption.price` = where the absorption printed (chart marker), `created_ms` = event time, `ttl_seconds` omitted (900 s
default) unless Boss rules otherwise.

## 7. Rollout and acceptance

1. **Engine (this step):** routes + store + expiry gate + relay poller off by default;
   targeted tests `engine/tests/test_trade_signals.py`.
2. **Desktop:** signals list/panel + countdown + prepare-on-click prefill + Settings fields
   (relay URL, enable switch, token via existing secrets UI); alerts OFF. Acceptance on
   Paper: ingest a fixture signal, see it count down, prefill the ticket, watch it expire
   and refuse (410) — no order placed by any of it.
3. **Relay + detector publisher:** stand up the relay, add publish-next-to-Telegram on
   Contabo, Boss types URL + token in Settings and enables. Acceptance: one real detector
   event arrives in the desktop list with zone/absorption/basis intact; killing the relay
   shows the plain stale error and old rows expire on time.
4. **Only on Boss's word later:** signal alert (default OFF), `signal_id` check inside
   order placement, any guard/exit/sizing use (needs forward evidence first, §6).

Open Boss decisions: default TTL (900 s proposed), relay host/name, whether the desktop
shows expired history or active-only, and the order-path `signal_id` follow-up.
