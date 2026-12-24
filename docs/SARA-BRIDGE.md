# Sara Bridge — message Sara from inside the Trading Terminal

Boss's order (2026-12-24): a **Sara button in the left bar, below AI**; a Sara
panel where Boss messages Sara and Sara replies **like Telegram, no latency
feel, same behaviour**, with the AI panel's capabilities alongside (AI button
and panel are untouched). This doc is the honest architecture, the latency
budget, and exactly which steps remain whose.

## The honest constraint

The terminal **cannot reach Muse directly**. There is no socket from Boss's
PC into Sara's session, and pretending otherwise would build a dead panel.
So the bridge uses the same proven pattern as the Seating Time signals relay:
both sides meet at an **HTTPS relay Boss controls**.

```
┌──────────────── Boss's PC ────────────────┐        ┌──── relay (VPS) ────┐      ┌── Sara side ──┐
│ Sara panel (left rail, below AI)          │        │ scripts/sara_relay.py│      │ poll /inbox   │
│   │ optimistic bubble, typing, ticks      │        │ SQLite queue,        │      │ (long-poll)   │
│ engine tt_engine/sara_bridge.py           │ HTTPS  │ token auth, dedupe   │      │ wake hook     │
│   POST {relay}/messages  ─────────────────┼───────►│ inbox queue          ├─────►│               │
│   GET  {relay}/replies?since=seq ◄────────┼────────┤ replies queue        │◄─────┤ POST /replies │
│ SQLite queue (offline-safe, dedupe)       │  1s    │                      │      │ chunks/voice/ │
└───────────────────────────────────────────┘  poll  └──────────────────────┘      │ proposal      │
                                                                                   └───────────────┘
```

## What is built (this commit)

| Piece | Where |
|---|---|
| Left rail: **AI button + Sara button below it**, one left column, instant open/close, width shared + persisted, mobile Sara tab | `desktop/src/App.tsx` |
| Sara panel: chat history (persisted local + engine), composer (Enter to send), optimistic bubble, queued/sent ticks (◷/✓✓), typing dots, online/queued status line, context chip (symbol · TF, toggleable), screenshot attach, voice-note playback (`audio_url`), proposal card with **Prepare** | `desktop/src/panels/SaraPanel.tsx`, `saraBridge.ts`, `sara.css` |
| Engine bridge: `POST /sara/send`, `GET /sara/history`, `GET /sara/status`, `PUT /settings/sara`; SQLite queue store, relay client (flush + 1s reply poll, wake-on-send, exponential backoff to 30s), chunk merge, typing state, proposal sanitiser | `engine/tt_engine/sara_bridge.py` |
| Settings: **Settings > Sara bridge** — relay base URL + token; token to Windows Credential Manager (`sara:relay`, write-only, type-to-replace), never settings.json/repo | `desktop/src/panels/Settings.tsx`, `engine/tt_engine/config.py` (`SaraConfig`), `audit_events.py` fixed refs (also fixed `signals:relay` missing from the allowlist) |
| Relay server: stdlib-only, token auth (`X-Sara-Token`, constant-time, refuses to start without a 16+ char token), SQLite queue, dedupe, long-poll inbox, chunked replies, typing | `scripts/sara_relay.py` |
| Tests: engine queue/dedupe/chunks/mock-relay/routes + relay end-to-end; desktop merge/status/Prepare logic | `engine/tests/test_sara_bridge.py`, `desktop/test/saraBridge.test.ts` |

## Latency budget (Telegram feel)

| Segment | Budget | How |
|---|---|---|
| Press Send → bubble on screen | **0 ms wait** | optimistic render before any network call |
| Bubble → engine queue | <50 ms | localhost POST; stored in SQLite first |
| Engine → relay | immediate | send wakes the flush loop (no poll wait); relay ack flips ◷→✓✓ |
| Relay → Sara side | ≤1 s + wake | Sara side long-polls `/inbox?wait=25` (returns the instant a message lands) |
| Sara thinking | typing dots | Sara side posts `{type:"typing"}`; panel shows dots within one 1s poll / event push |
| Reply → screen | ≤1 s | engine polls `/replies` every 1s (configurable) and pushes over the existing WebSocket event stream; panel also polls history 1s as belt-and-braces |
| Long reply | streaming feel | Sara side may post chunks (`{id, chunk, final:false}` … `{final:true}`); panel renders growing text with a caret |

The only irreducible latency is Sara's own thinking time — exactly like
Telegram. Everything transport-side is ≤~1s each way.

## Behaviour contract

- **Offline queue + reconnect:** relay down / URL not set yet → messages stay
  `queued` in engine SQLite (survive restart), panel shows
  "offline — N queued, will send on reconnect", flush retries with backoff
  (1s→30s cap) and dedupes by `client_id` at engine, relay and panel, so a
  reconnect never double-sends or double-shows.
- **Context with every message** (chip toggle on by default): active symbol,
  timeframe, account id/kind ride along, so "eta ki korbo?" means the chart
  Boss is looking at. Screenshot attach (≤2 MB image) sends as an attachment.
- **Voice notes:** a reply may carry `audio_url` (https only); the panel
  renders a native audio player — Sara's Bengali voice note, playable inline.
- **Propose-only orders, never execute:** a reply may carry
  `proposal:{symbol,side,price?,sl?,tp?,volume?,note?}`. The engine sanitises
  it to display fields (anything executable-looking is dropped); the panel's
  only action is **Prepare**, which prefills symbol+side in the order ticket
  (same path as Seating Time GO items). Boss sets SL/TP and confirms. There
  is no order endpoint in the bridge or the relay.
- **Alerts OFF:** a reply updates the panel only. No popup, no sound, no focus
  steal — Boss enables anything louder himself, later, if he wants it.
- **Secrets:** relay token typed by Boss in Settings → Windows Credential
  Manager. Relay server reads its token from `SARA_RELAY_TOKEN` env only.
  Nothing secret in the repo, settings.json, logs or this doc. Public relay
  URL must be https (engine refuses plain http except localhost).

## Relay API (for the Sara side)

All requests need header `X-Sara-Token: <token>` (except `GET /health`).

```
POST /messages            {messages:[{client_id,text,context,attachments,...}]}
                          -> {acked:[client_id,...]}        (terminal side)
GET  /inbox?since=<seq>&wait=25
                          -> {messages:[{seq,client_id,text,context,...}]}
POST /inbox/ack           {seqs:[...]} -> {ok,acked}
POST /replies             {type:"typing"}
                          {id,text,final:true,audio_url?,proposal?,attachments?}
                          {id,chunk,final:false} ... {id,chunk,final:true}
GET  /replies?since=<seq> -> {replies:[{seq,id,...}], typing:bool}  (terminal side)
```

## Remaining steps (not in this commit — named honestly)

1. **Deploy the relay** (next step, Sara-side): run `scripts/sara_relay.py`
   on a VPS behind HTTPS (reverse proxy/tunnel), token in env, e.g.
   `https://<host>/sara-relay`. Generate the token there; it is never typed
   into chat or committed.
2. **Sara-side wake hook** (next step): a watcher long-polls `/inbox`, wakes
   Sara with the message + context, posts typing, then the reply (text,
   optional voice-note URL, optional proposal). Until this hook is live, the
   panel queues and shows status honestly — it does not fake replies.
3. **Boss's one credential step** (prepared in the UI): Settings > Sara
   bridge → paste relay base URL + token → Save. Then send "hi" from the
   Sara panel; expect ◷→✓✓, typing dots, reply in the panel.

## Acceptance

- [x] Sara button below AI in the left rail; panel opens in the left column;
      AI panel/capabilities unchanged alongside.
- [x] Send renders instantly (optimistic), queues offline, dedupes, flushes
      on reconnect with backoff; status line says online/queued/typing plainly.
- [x] Replies render incl. chunked streaming, voice-note playback, proposal
      Prepare (never execute); context chip symbol/TF sent with the message.
- [x] Relay server deployable from the repo, token auth, queue + dedupe;
      no secrets in repo; Boss credential step prepared in Settings.
- [x] Targeted engine + desktop tests pass (see commit / backlog entry).
- [ ] Relay deployed + Sara-side wake hook live + Boss token pasted → first
      real round-trip from the PC panel (next step; not claimed here).
- [ ] PC install / visual pass by Boss (queued behind load gate + his tap).
