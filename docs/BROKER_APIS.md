# Broker APIs: Exness Trader API and Vantage

Researched 2026-12-21 from the brokers' own pages. The docs were read as reference only.

## 1. Exness Trader API

Portal: https://www.exness-api.com/ (Docusaurus site, "Exness API Developer Portal").
OpenAPI spec: https://www.exness-api.com/openapi/trading.public.yaml ("Exness Trader API", version 1.0.2).
The adapter is `engine/tt_engine/brokers/exness_api.py`, platform `exness_api`.

### Who can use it
- You need an Exness platform account, full KYC (proof of identity and address), and an active trading
  account for Trading scopes. https://www.exness-api.com/trading/get-started
- Products: Trading, Accounts (leverage, execution type, deposit to a trial account), Partnership, Payments.
  https://www.exness-api.com/
- Stocks are restricted for market data and trading. Indices are available. `tradable_only=true` on the
  instrument list leaves out restricted instruments (it does not check sessions).
  https://www.exness-api.com/trading/get-started

### Keys and scopes (Personal Area > API Management)
https://www.exness-api.com/authentication/api-key-and-host-setup
- Up to 30 active keys per user, 1 to 4 scopes per key.
- Trading **Full access**: place orders, manage positions, change leverage/execution type, deposit to your own
  trial account. **Exactly one trading account** per key.
- Trading **Read-only**: view account, positions, trading data. 1 to 10 trading accounts.
- Transfers scopes (internal, partner) need other scopes. The terminal never needs them. Do not tick them.
- Key creation fields: name, expiry date, **allowed IPs** (when enabled), and the trading account(s).
- Two key-pair options: Exness generates it (the `private_key` is 128 hex characters = 32-byte seed +
  32-byte public key, shown once), or "I'll use my own public key" (Ed25519 SPKI DER as standard padded Base64;
  the private key stays as PKCS#8 PEM on your PC).
- "Do not create API keys through the Exness API." Lost key: create a new one. Leaked: revoke it.
- Values to keep: API key id (`exnsk-...`), private key, account id, the **Gateway** hostname from
  **DNS Hostnames** on the right of API Management.

### Request signing (Ed25519)
https://www.exness-api.com/authentication/request-signing,
https://www.exness-api.com/reference/trading/exness-trader-api
- Six headers on every REST request and on the WebSocket handshake: `EXN-API-KEY`, `EXN-IDEMPOTENCY-KEY`,
  `EXN-TIMESTAMP` (Unix ms), `EXN-SIGN-VERSION` (`1`), `EXN-DATA`, `EXN-SIGN`. `User-Agent` should name the app
  (it is outside the signed payload).
- `EXN-DATA` = base64url (no `=`) of the JSON payload `{api_key, idempotency_key, timestamp, sign_version,
  method, path, body_hash}`; `path` is the path plus query **exactly as sent**; `body_hash` = base64url
  SHA-256 of the exact body (empty body: `47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU`).
- `EXN-SIGN` = Ed25519 signature of the decoded payload bytes, base64url without padding.
- GET: idempotency header present and empty. Mutations: non-empty key, 5..128 chars `A-Za-z0-9._-~`.
- Do not reorder or re-encode the query after signing. Duplicate query parameters are rejected. The
  timestamp must be close to server time.
- Official test vector (RFC 8032 key): https://www.exness-api.com/trading/guides/code-examples#test-vector.
  `tests/test_exness_api.py` checks the adapter against it byte for byte, with the hex and the PEM key.
- Auth errors: 1000 AUTH_INVALID_API_KEY, 1001 AUTH_INVALID_SIGNATURE, 1002 AUTH_PERMISSION_DENIED (account,
  **source IP**, scope).

### Hosts
https://www.exness-api.com/trading/get-started/access-point-host-discovery
- The Gateway host from DNS Hostnames is used only for `GET /v1/trading/access-point?account_id=<id>` (signed
  GET). The reply `{access_point, account_id}` is the base URL for all REST calls of that account; WebSockets use
  the same host with `wss://`. Discovery is rate limited: cache it.
- `https://api.exness.com` and `https://api.exness-api.com` are "review/prototype examples only", not fallbacks.
- The adapter signs only for https hosts under `exness.com` or `exness-api.com` and never follows redirects
  (the official Python example also refuses redirects). VERIFY-ON-PC: the Gateway host shown in your Personal
  Area is under one of these domains; if not, tell me and the allow-list gets that domain.

### REST endpoints (from the OpenAPI spec)
| Operation id | Method and path | Use in the adapter |
| --- | --- | --- |
| getTradingAccessPoint | GET `/v1/trading/access-point?account_id=` (Gateway) | connect |
| getLimits | GET `/v1/configuration/accounts/{id}/limits` | connect: rate limits and request constants |
| getAccountDetails | GET `/v1/configuration/accounts/{id}/account` | is_demo, currency, leverage, trade_mode, account_status, execution_mode |
| getAvailableInstrumentList | GET `.../instruments[?tradable_only=true]` | symbols, suffix resolution, conversion pairs |
| getInstrumentCondition | GET `.../instruments/{instrument}/conditions` | Instrument: point_digits, contract_size, volume_min/max/step, exec_mode, calc_mode, currencies |
| getTradingStateSnapshot | GET `/v1/trading/accounts/{id}/snapshot` | orders, positions, account_state (fallback when the stream is down) |
| openPosition | POST `/v1/trading/accounts/{id}/positions` `{instrument, side, volume, price?, deviation?, stop_loss_price?, take_profit_price?, comment?}` | market orders; `price` required when exec_mode is `instant` |
| placePendingOrder | POST `/v1/trading/accounts/{id}/orders` (`limit`, `stop`, or `sltp` with `position_id`) | pending orders; SL/TP of a position |
| modifyOrder | PATCH `.../orders/{order_id}` `{price?, stop_loss_price?, take_profit_price?}` (`null` removes) | SL/TP of pending orders and of a position's SLTP order; `price` moves a pending order (dragging its line, `move_pending`) |
| cancelPendingOrder | DELETE `.../orders/{order_id}` | cancel pending; remove a position's SL and TP |
| closePosition | DELETE `.../positions/{position_id}?volume=&price=&deviation=&close_by_position_id=` | full or partial close |
| getOperationStatus | GET `.../operations/{operation_id}` (kept 24 h) | result when no event arrives |
| getOrdersHistory / getDealsHistory | GET `/v1/history/accounts/{id}/orders|deals?from=&to=&limit<=200` or `?cursor=` | deals -> journal |
| getCandleHistory | GET `/v1/market-data/accounts/{id}/candles?instrument=&timeframe=&price_type=bid|ask|both&from=&to=|count=` | charts, MAE/MFE, seconds charts |

Facts that shaped the adapter:
- Trading calls are **asynchronous**: 202 ACK `{operation_id, client_request_id, status: accepted}`; the result
  comes as `transaction_event` on the events stream or from operation status (`pending`, `confirmed`,
  `rejected`, `failed`). https://www.exness-api.com/trading/guides/runtime-semantics
- **Idempotency**: the same key, account, operation kind and payload is "accepted with the original
  operation_id and is not executed again"; the same key with another payload is a conflict; records are kept
  for a limited time. The key is echoed as `client_request_id`.
- No stop-limit orders (pending types are limit, stop, sltp). No market orders on the orders endpoint.
- Positions have **no SL/TP fields and no comment**: SL/TP live in a separate SLTP order with `position_id`.
- Prices and volumes are decimal strings, at most `point_digits` decimals; volume must satisfy
  volume_min/max/step. Market data prices are JSON numbers. All times are UTC ISO 8601.
- The conditions endpoint publishes **no tick value and no stops level**. Tick value is computed with the
  docs' formulas: `pnl = volume x (bid - open) x contract_size x ProfitRate`, ProfitRate = quote currency ->
  account currency by direct pair, reverse pair, or two steps through USD (bid/ask by conversion direction).
  https://www.exness-api.com/trading/guides/formulas-calculations
- Candles: `count` from -1000 to 1000 (not 0), `from` inclusive, `to` exclusive; history S1 1 day, S5 5 days,
  S15 15 days, M1/M3 1 year, M5/M10 2 years, M15/M30 3 years, H1+ full. Timeframes: S1 S5 S15 M1 M3 M5 M10 M15
  M30 H1 H2 H4 D1 W1 MN.
- Deal types: open, close, balance, null_compensation, swap_fee, admin_fee, dividend, exness_dollar. History
  window limited by `history_age_days` and `history_range_days` from the limits endpoint.
- Closed positions and final orders are retained about 1 month ("subject to clarification").

### Limits
https://www.exness-api.com/trading/guides/api-configuration-and-limits
- Read `GET .../limits` at start: `rest.global_account_rate {limit, window_seconds}`, `rest.methods[]` (per
  operation id: `rate_limit` and request constants `max_candles_per_request`, `history_range_days`,
  `history_age_days`), `websocket` limits (connections, message size, connection/message token buckets, strikes).
- The endpoint returns configured limits, not remaining quota: count locally. "Do not hardcode limits."
- 429 / REQUEST_RATE_LIMIT (3015): do not retry in a loop; wait for capacity; retry only if still needed and
  safe. SYSTEM_RATE_LIMIT (1) is platform throttling and can be a final async result.

### WebSockets
https://www.exness-api.com/trading/get-started/subscribe-to-websocket-events
- Ticks: `wss://<access point>/v1/server-events/accounts/{id}/ws/ticks`, message
  `{"id": "...", "subscribe": {"event": "ticks", "instruments": ["XAUUSD"], "send-last-ticks-on-subscribe": true}}`;
  ticks `{instrument, bid, ask, timestamp}`, throttled to at most one per 500 ms.
- Events: `.../ws/events`, subscriptions `transactions` (first a `trading_state_snapshot`, then
  `transaction_event`), `account_state` (`account_state_event` every 2 s), `instruments`, `hmr`.
- Handshake signed as GET with the exact path. Subprotocol `exness-ws-protocol` (from the official TypeScript
  helper, marked "not yet verified" there). No replay or resume: on reconnect resubscribe and rebuild from the
  snapshot.

### Errors
https://www.exness-api.com/trading/guides/troubleshooting
REST `{code, error_message, description}`; WebSocket `{id, code, error_message}`. Codes: 1/2/3 system, 1000-1003
auth, 2000-2002 account, 3000-3015 request, 4000-4004 market (4003 session closed), 5000-5010 trading rules
(5005 invalid price levels, 5006 insufficient margin), 6000 requote, 6001 rejected. A 403 that is HTML or plain
text comes from the edge (check Gateway host, User-Agent, allowed IPs); Cloudflare 1010: stop and contact support.

### Demo / trial
The docs never use the word "demo" for keys. `GET .../account` returns `is_demo` ("belongs to a demo trading
server"), and the Account API can deposit to "a trial account that you own"
(https://www.exness-api.com/accounts/get-started). VERIFY-ON-PC: that API Management lets a key choose an Exness
demo/trial account (the Trading scope needs "an active Exness Trading account").

### What the adapter does
- Credentials: Windows Credential Manager entry `exness_api:<terminal account id>` holding
  `{"api_key": "...", "private_key": "..."}`, written only through the write-only `/secrets` route by the Settings
  form, read only in the account's worker process (`worker.build_adapter`). Never in settings.json, logs or the UI.
- Settings (non-secret, `AccountConfig`): `platform: "exness_api"`, `login` = Exness account number, `api_host` =
  Gateway, `api_environment` demo|live (default demo), `allow_live_trading`, `allowed_symbols`, `symbol_map`.
- Live needs all three: environment live, account kind live, allow_live_trading. Otherwise it refuses before any
  network call. After connecting, `is_demo` must match the environment or it refuses.
- One worker process per account (like MT5), with two reconnecting WebSocket threads (events, ticks). Reads
  are served from the stream state; when the events stream is down, from a REST snapshot at most once a second.
- Orders: `client_order_id` becomes the idempotency key (hashed if it has other characters). After the ACK it
  waits up to 8 s for the `transaction_event`, polling operation status as a backup. Rejections come back as
  `ok=false` with the Exness code. A request that timed out is first checked against a fresh snapshot; only if
  nothing matching is there is it resent, with the same key and the same payload (executed at most once by
  Exness). Still unknown: the engine marks the order `unknown` and blocks new orders until it is resolved; the
  adapter tags the position when its event or snapshot shows up (the engine reconciles by that tag).
- Mutations are never retried otherwise. Reads retry with backoff on network errors, 5xx and short 429s.
- Rate limits: local sliding-window counts per the limits endpoint (account-wide and per operation).
- Equity: balance + floating P/L computed per tick with the docs' formula; Exness's own equity when any price is
  missing. Swap is booked to balance by Exness; `swap_fee` deals are added to the position's closing deal.
- Symbols: exact names from the account; `XAUUSD` resolves to `XAUUSDm` when that is the only match. Use the
  symbol map (`XAUUSD=XAUUSDm`) so charts and positions share one name.
- Seconds charts come from S1 candles (1 day of history) plus live ticks; tick-count charts are approximate,
  because the API has no tick history.

### Verify on the PC (with a demo/trial key)
1. In Personal Area > API Management create a key: scope Trading **Full access** for the **demo/trial** account
   (or Read-only first, to test reads), an expiry date, **allowed IPs** = your PC's public IP. Copy the key id and
   the private key (shown once) and the **Gateway** hostname from DNS Hostnames.
2. In the terminal: Settings > Accounts > Connection "Exness Trader API": name, Type demo, account number,
   Gateway host, Environment demo, API key id, private key, symbol map. Save, restart the app.
3. Check: the account turns green; balance matches; symbols list; XAUUSD chart loads; ticks move.
4. Place 0.01 lot with SL on the demo; check the fill, SL on the chart, modify SL, partial close, close; check
   the journal row (net, R). Each step matches the Exness web terminal for the same account.
5. Things only the real API can show: the Gateway domain, the WebSocket subprotocol, the tick message shape,
   the sign of `commission` on deals, whether `swap_fee` deals carry `position_id`, the real rate limits.

## 2. Vantage (Vantage Markets)

Sources: https://www.vantagemarkets.com/trading-platform/ (platforms page and its FAQ),
https://www.vantagemarkets.com/trading-platform/tradingview/.

- Official platforms: Vantage App, Vantage Web Trading, MetaTrader 4, MetaTrader 5, plus TradingView (connect a
  Vantage account inside TradingView) and copy trading (App and Web only). The FAQ: "Vantage offers the Vantage
  App, Vantage Web Trading, MetaTrader 4 and MetaTrader 5." Demo accounts are on MT4 and MT5 (up to USD 100,000
  virtual funds).
- No retail trading API, no cTrader and no FIX for retail clients appear on Vantage's official pages (searched
  the site for API, FIX and cTrader on 2026-12-21). TradingView's broker link is TradingView's own feature, not an
  API a third-party app can call.
- Result: **Vantage works through the existing MT5 adapter** (one portable MT5 terminal per account). No new
  connector was built. If Vantage later publishes an API or offers cTrader, the cTrader Open API
  (https://help.ctrader.com/open-api/) would be the next step, behind the same `BrokerAdapter` interface.

### Set up a Vantage MT5 account in the terminal
1. Open a Vantage MT5 account (demo first) in the Vantage client portal. Note the login, the MT5 server name
   from Vantage's email or the portal, and the password.
2. As in README section 3: copy the MetaTrader 5 folder to e.g. `C:\MT5\vantage-demo-1`, start
   `terminal64.exe /portable` once, log in to the Vantage account, turn on Algo Trading (Ctrl+E), close it.
3. Settings > Accounts > Connection "MT5 terminal": broker Vantage, server, login, password (Credential
   Manager), terminal path, Type demo.
4. Symbol names: Vantage symbols can carry a suffix that depends on the account type. Copy the exact names from
   MT5 Market Watch (Ctrl+U shows all) and fill the symbol map, e.g. `XAUUSD=<name in Market Watch>`.
5. Server time: the adapter detects the MT5 server's UTC offset from live ticks; set the account's day reset
   hour to the time Vantage's trading day starts if daily-loss rules should follow the broker day.
