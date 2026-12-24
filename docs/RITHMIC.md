# Rithmic: CME futures order flow (read-only)

Forex and gold CFDs (Exness, prop-firm MT5) have no central order book, so a real footprint, DOM and
heatmap need exchange data. For gold that means CME gold futures: **GC** (100 oz) or **MGC** (micro, 10 oz),
whose order flow moves with XAUUSD. Rithmic is a futures data/order gateway; this app uses it for
**market data only** and never sends an order through it.

## What you need
1. A Rithmic login. Either a prop firm's Rithmic account (their welcome mail lists user, password,
   "system" name and gateway) or a Rithmic trial/paper login.
2. CME real-time data on that login. Prop-firm Rithmic accounts normally include it. This app pays for nothing.
3. An **app name** that Rithmic accepts. Rithmic gives third-party apps access to its production
   gateways only after a short **conformance test** (you connect once with your app name and leave it
   running while Rithmic checks it). Until then only the test gateway works:
   `rituz00100.rithmic.com:443` with system `Rithmic Test`. Ask Rithmic's API support (through your
   prop firm or rithmic.com) for conformance for "R|Protocol, market data only", and use the app name you
   register there.
4. The open-source library `async_rithmic` (MIT licence) in the engine's Python:
   `engine\.venv\Scripts\pip install async_rithmic` (ask Junait first, see the runbook).

## Set it up in the app
⚙ Settings > Rithmic: tick Enabled, then User, System, Gateway URL, App name, App version, and type the
password (it goes to Windows Credential Manager under `rithmic:password`, never into settings.json).
Save, then in the Order flow workspace pick **Rithmic: CME futures**, type `MGC` (front month is picked
automatically) or a contract like `MGCG7`, optionally with the exchange: `MGCG7.COMEX`.

## First run (agent checks)
```powershell
cd engine
.venv\Scripts\python -m tt_engine.verify orderflow --source rithmic --symbol MGC --seconds 120
```
PASS needs status live, trades > 0 and no crossed book. The engine log (`%LOCALAPPDATA%\TradingTerminal\engine.log`)
prints "rithmic first tick fields: [...]" once. If PASS fails with trades = 0 while the status is live, compare
those field names with `parse_trade` / `parse_book` in `engine/tt_engine/orderflow/rithmic.py`, add the missing
name to the `_g(...)` lists, add a case to `tests/test_orderflow.py::test_rithmic_parsing`, run pytest, re-run the check.

## Same indicators on every feed (Boss order 2026-12-24)
The order-flow engine is feed-agnostic by construction: every source (Binance spot/futures,
Bybit, OKX, Rithmic, replay, simulator) normalizes its prints into the same `Trade`
(time, price, qty, aggressor-buy) and book levels, and one shared path
(`FootprintAggregator` + `Book` + `analytics`) computes footprint/cluster, delta/CVD,
volume profile/POC/HVN, DOM, heatmap, imbalances, absorption hints and walls.
So when the Rithmic feed is connected, the ATAS-style indicators work exactly as they do
on Binance — only the data changes (real CME trades/book instead of crypto), never the
calculation. Proven by `test_feed_agnostic_binance_vs_rithmic_identical`: identical prints
through the Binance and Rithmic parsers give byte-identical footprint/CVD/profile/
analytics/book output.

Row size: with step = auto, a Rithmic stream rows at the exchange tick (GC/MGC 0.10,
ES/NQ 0.25, CL 0.01, SI 0.005, …) like ATAS one-row-per-tick, instead of the generic
price/1000 step. Type a number in the Order flow row-size box to override.

MT5 note: an MT5 FX/gold CFD feed carries quote ticks, not exchange trades or a central
book, so there is no honest MT5 aggressor/DOM to feed this engine — MT5 symbols follow
their mapped venue instead (XAUUSD → Rithmic GC, BTCUSD → Binance, see the Mapping table),
labelled proxy. If a real trade/book source is ever added, it plugs into the same
`Trade`/`Book` contract and inherits every indicator unchanged.

## Limits
- Live data only for now: the footprint starts when the stream starts (Rithmic history needs its history plant).
- Rithmic allows a login in a limited number of places at once; if R|Trader or another platform uses the same
  login, one of them may be disconnected.
