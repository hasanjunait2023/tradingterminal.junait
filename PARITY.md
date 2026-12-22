# TradingView parity checklist

As of 2026-12-21 (updated after the phase 2 build; reference and survey sections added 2026-12-21 evening; trade management, brokers, AI and operations sections added 2026-12-21 night; trade side, research, order flow, AI, journal and operations rows updated and a Journal section added 2026-12-22; counts recomputed from the rows). Sources: TradingView Help Center "Built-in Indicators" folder and the TradingView
charting-library indicator and drawing lists (fetched 2026-12-21); Vela 0.11.4 source (native indicators, drawing tools, price styles).
Status: ✅ present (Vela built-in, works now) · 🟡 partial · 🔧 to build (free, planned) · ❌ not possible free (reason given).

Crypto on-chain metrics are grouped as one row each; TradingView lists about 70 of them separately.

The last two sections go beyond TradingView: features copied from the reference terminals Junait pointed to
(Pravex chart, Exness Web Terminal, his own TradingView chart) and the ideas taken from `docs/OPEN_SOURCE_SURVEY.md`.
The night sections and the Journal section also go beyond TradingView: what happens after the order is sent, account
protection, broker connections, the AI assistant, operations and the journal. Their 🔧 rows come from `docs/PRODUCT_GAP_RESEARCH.md` and
`docs/AI_RESEARCH.md`.

## Summary

| Area | Items | ✅ | 🟡 | 🔧 | ❌ |
| --- | --- | --- | --- | --- | --- |
| Technical indicators | 152 | 145 | 5 | 0 | 2 |
| Crypto derivatives and on-chain data | 5 | 3 | 1 | 0 | 1 |
| Chart types | 21 | 21 | 0 | 0 | 0 |
| Drawing tools | 84 | 84 | 0 | 0 | 0 |
| Platform features | 34 | 28 | 3 | 0 | 3 |
| Reference terminals (Pravex, Exness Web Terminal, Junait's TradingView chart) | 28 | 28 | 0 | 0 | 0 |
| Open-source survey ideas | 18 | 18 | 0 | 0 | 0 |
| Trade management and account protection | 21 | 21 | 0 | 0 | 0 |
| Brokers | 3 | 2 | 1 | 0 | 0 |
| AI assistant | 25 | 25 | 0 | 0 | 0 |
| Operations and reliability | 10 | 7 | 3 | 0 | 0 |
| Journal | 5 | 5 | 0 | 0 | 0 |
| **Total** | 406 | 387 | 13 | 0 | 6 |

TradingView parity alone (first five areas): 296 items, 281 ✅, 9 🟡, 6 ❌.

Vela also has indicators TradingView lists under other names or not at all: chaikin-volatility, gator-oscillator, intraday-intensity, schaff-trend-cycle, ttm-squeeze, volume-flow-indicator, elder-ray.

## Technical indicators

| Item | Status | How / why |
| --- | --- | --- |
| 52 Week High/Low | ✅ present | 52-week-high-low |
| Accelerator Oscillator | ✅ present | accelerator-oscillator |
| Accumulation/Distribution | ✅ present | accumulation-distribution |
| Accumulative Swing Index | ✅ present | accumulative-swing-index |
| Advance/Decline Line | ✅ present | advance-decline (needs breadth data; stocks only) |
| Advance/Decline Ratio | 🟡 partial | tt.advance-decline over a basket of your symbols (no exchange breadth on FX/crypto) |
| Advance/Decline Ratio (Bars) | 🟡 partial | same, bars mode |
| Arnaud Legoux Moving Average | ✅ present | moving-average: ALMA |
| Aroon | ✅ present | aroon |
| Aroon Oscillator | ✅ present | tt.aroon-oscillator |
| Auto Fib Extension | ✅ present | tt.auto-fib-extension |
| Auto Fib Retracement | ✅ present | tt.auto-fib-retracement |
| Auto Key Levels | ✅ present | tt.auto-key-levels |
| Auto Pitchfork | ✅ present | tt.auto-pitchfork |
| Auto Trendlines | ✅ present | tt.auto-trendlines |
| Average Daily Range (ADR) | ✅ present | tt.adr |
| Average Directional Index | ✅ present | average-directional-index |
| Average Price | ✅ present | tt.average-price |
| Average True Range | ✅ present | average-true-range |
| Awesome Oscillator | ✅ present | awesome-oscillator |
| Balance of Power | ✅ present | balance-of-power |
| BBTrend | ✅ present | tt.bbtrend |
| Bollinger Bands | ✅ present | bollinger-bands |
| Bollinger Bands %B | ✅ present | percent-b |
| Bollinger BandWidth | ✅ present | bandwidth |
| Bollinger Bars | ✅ present | tt.bollinger-bars |
| Bull Bear Power | ✅ present | elder-ray |
| Chaikin Money Flow | ✅ present | chaikin-money-flow |
| Chaikin Oscillator | ✅ present | chaikin-oscillator |
| Chaikin Volatility | ✅ present | chaikin-volatility |
| Chande Kroll Stop | ✅ present | chande-kroll-stop |
| Chande Momentum Oscillator | ✅ present | chande-momentum-oscillator |
| Chandelier Exit | ✅ present | chandelier-exit |
| Chop Zone | ✅ present | chop-zone |
| Choppiness Index | ✅ present | choppiness-index |
| Commodity Channel Index | ✅ present | commodity-channel-index |
| Connors RSI | ✅ present | connors-rsi |
| Coppock Curve | ✅ present | coppock-curve |
| Correlation Coefficient | ✅ present | correlation-coefficient |
| Correlation - Log | ✅ present | correlation-log |
| Cumulative Volume Delta | ✅ present | order-flow panel (real trades: crypto, CME via Rithmic) + tt.cvd tick-rule estimate on CFDs |
| Cumulative Volume Index | 🟡 partial | tt.cumulative-volume-index over a basket (no exchange breadth) |
| Detrended Price Oscillator | ✅ present | detrended-price-oscillator |
| Directional Movement (DMI) | ✅ present | average-directional-index (DI+/DI-) |
| Donchian Channels | ✅ present | donchian-channels |
| Double EMA | ✅ present | moving-average: DEMA |
| Ease of Movement | ✅ present | ease-of-movement |
| Elder's Force Index | ✅ present | force-index |
| EMA Cross | ✅ present | moving-average: EMA Cross |
| Envelopes | ✅ present | ma-envelope |
| Fisher Transform | ✅ present | fisher-transform |
| Guppy Multiple Moving Average | ✅ present | guppy-multiple-moving-average |
| Historical Volatility | ✅ present | historical-volatility |
| Hull Moving Average | ✅ present | moving-average: HMA |
| Ichimoku Cloud | ✅ present | ichimoku-cloud |
| Kaufman's Adaptive MA (KAMA) | ✅ present | moving-average: KAMA |
| Keltner Channels | ✅ present | keltner-channels |
| Klinger Oscillator | ✅ present | klinger-oscillator |
| Know Sure Thing | ✅ present | know-sure-thing |
| Least Squares Moving Average | ✅ present | lsma |
| Linear Regression Curve/Channel | 🟡 partial | regression drawing + linear-regression-slope; curve as native |
| Linear Regression Slope | ✅ present | linear-regression-slope |
| MA Cross | ✅ present | moving-average cross mode |
| MA with EMA Cross | ✅ present | tt.ma-ema-cross |
| MovingAvg2Line Cross | ✅ present | tt.ma-2line-cross |
| Mass Index | ✅ present | mass-index |
| McGinley Dynamic | ✅ present | moving-average: McGinley |
| Median Price | ✅ present | tt.median-price |
| Momentum | ✅ present | momentum |
| Money Flow Index | ✅ present | money-flow-index |
| Moon Phases | ✅ present | tt.moon-phases |
| Moving Average (SMA) | ✅ present | moving-average: SMA |
| Moving Average Channel | ✅ present | moving-average-channel |
| MACD | ✅ present | macd |
| Moving Average Exponential | ✅ present | moving-average: EMA |
| Moving Average Weighted | ✅ present | moving-average: WMA |
| Moving Average Triple | ✅ present | moving-average: TEMA |
| Moving Average Adaptive | ✅ present | moving-average: KAMA/VIDYA |
| Moving Average Hamming | ✅ present | moving-average: Hamming |
| Moving Average Multiple / Ribbon | ✅ present | tt.ma-ribbon |
| Majority Rule | ✅ present | majority-rule |
| Multi-Time Period Charts | ✅ present | tt.multi-time-period |
| Negative Volume Index | ✅ present | negative-volume-index |
| Net Volume | ✅ present | net-volume |
| On Balance Volume | ✅ present | on-balance-volume |
| Parabolic SAR | ✅ present | parabolic-sar |
| Percentage Price Oscillator | ✅ present | ppo |
| Percentage Volume Oscillator | ✅ present | pvo |
| Performance | ✅ present | tt.performance |
| Pivot Points High Low | ✅ present | williams-fractal / zigzag; labels as native |
| Pivot Points Standard | ✅ present | pivot-points; Technicals panel also lists Classic, Fibonacci, Camarilla, Woodie, DM |
| Positive Volume Index | ✅ present | positive-volume-index |
| Price Channel | ✅ present | donchian-channels |
| Price Momentum Oscillator | ✅ present | tt.pmo |
| Price Oscillator | ✅ present | ppo / volume-oscillator |
| Price Volume Trend | ✅ present | price-volume-trend |
| Pring's Special K | ✅ present | tt.prings-special-k |
| Rank Correlation Index | ✅ present | rank-correlation-index |
| RCI Ribbon | ✅ present | tt.rci-ribbon |
| Rate Of Change | ✅ present | rate-of-change |
| Ratio / Spread / Compare | ✅ present | compare (symbol); ratio & spread as synthetic symbols in provider |
| Relative Strength Index | ✅ present | rsi |
| Relative Vigor Index | ✅ present | relative-vigor-index |
| Relative Volatility Index | ✅ present | relative-volatility-index |
| Relative Volume at Time | ✅ present | tt.rvol-at-time |
| RSI Divergence | ✅ present | tt.rsi-divergence |
| Seasonality | ✅ present | tt.seasonality |
| Session Volume Profile | ✅ present | tt.session-volume-profile |
| Simple Moving Average | ✅ present | moving-average: SMA |
| SMI Ergodic Indicator/Oscillator | ✅ present | smi-ergodic |
| Smoothed Moving Average | ✅ present | rma |
| Standard Deviation | ✅ present | standard-deviation |
| Standard Error | ✅ present | standard-error |
| Standard Error Bands | ✅ present | standard-error-bands |
| Stochastic | ✅ present | stochastic |
| Stochastic Momentum Index | ✅ present | tt.smi |
| Stochastic RSI | ✅ present | stochastic-rsi |
| SuperTrend | ✅ present | supertrend |
| Technical Ratings | ✅ present | tt.technical-ratings + screener column + Technicals panel (gauges, ratings per timeframe) |
| Time Weighted Average Price | ✅ present | tt.twap |
| Trading Sessions | ✅ present | tt.trading-sessions |
| Trend Strength Index | ✅ present | trend-strength-index |
| Triple EMA | ✅ present | moving-average: TEMA |
| TRIX | ✅ present | trix |
| True Strength Index | ✅ present | true-strength-index |
| Typical Price | ✅ present | tt.typical-price |
| Ulcer Index | ✅ present | ulcer-index |
| Ultimate Oscillator | ✅ present | ultimate-oscillator |
| Up/Down Volume | ✅ present | tt.up-down-volume (tick rule) + order-flow panel (real aggressor side) |
| Visible Average Price | ✅ present | tt.visible-average-price |
| Volatility Close-to-Close | ✅ present | volatility-close-to-close |
| Volatility Zero Trend Close-to-Close | ✅ present | volatility-zero-trend |
| Volatility O-H-L-C | ✅ present | volatility-ohlc |
| Volatility Index | ✅ present | volatility-index |
| Volatility Stop | ✅ present | tt.volatility-stop |
| Volume | ✅ present | volume |
| Volume Delta | ✅ present | tt.volume-delta + footprint delta row |
| Volume Oscillator | ✅ present | volume-oscillator |
| Volume Profile Fixed Range | ✅ present | fixedrangevp drawing |
| Volume Profile Visible Range | ✅ present | vpvr |
| VWAP | ✅ present | vwap |
| VWAP Auto Anchored | ✅ present | tt.vwap-auto-anchored |
| VWMA | ✅ present | moving-average: VWMA |
| Vortex Indicator | ✅ present | vortex-indicator |
| Williams %R | ✅ present | williams-percent-r |
| Williams Alligator | ✅ present | williams-alligator |
| Williams Fractal | ✅ present | williams-fractal |
| Woodies CCI | ✅ present | tt.woodies-cci |
| Zig Zag | ✅ present | zigzag |
| Rob Booker indicators (6) | 🟡 partial | open-source Pine: paste into the Pine Editor (PineTS); not bundled, they are the authors' scripts |
| Analyst price forecast / Price target | ❌ not possible free | TradingView/FactSet data, stocks only |
| Dividend Yield | ❌ not possible free | fundamental data feed; stocks only |

## Crypto derivatives and on-chain data

| Item | Status | How / why |
| --- | --- | --- |
| Open Interest / Funding / Long-Short ratio / Liquidations (crypto) | ✅ present | Crypto derivatives panel (Binance USD-M public data) + liquidations on the order-flow heatmap |
| Mark price / Index price / Premium / Basis | ✅ present | Crypto derivatives panel |
| 24h volume | ✅ present | Crypto derivatives panel |
| On-chain metrics (~70: addresses, UTXO, gas, hash rate, SOPR, realized cap, supply in profit...) | 🟡 partial | basic chain stats free (mempool.space, Etherscan free tier); SOPR, realized cap, supply ratios need paid data (Glassnode etc.) |
| Spot crypto ETF flows/balances | ❌ not possible free | TradingView/vendor data; no reliable free source |

## Chart types

| Item | Status | How / why |
| --- | --- | --- |
| Bars | ✅ present |  |
| Candles | ✅ present |  |
| Hollow candles | ✅ present | tt.hollow price style |
| Volume candles | ✅ present | tt.volume-candles |
| Line | ✅ present |  |
| Line with markers | ✅ present |  |
| Step line | ✅ present |  |
| Area | ✅ present |  |
| HLC area | ✅ present | tt.hlc-area |
| Baseline | ✅ present |  |
| Columns | ✅ present |  |
| High-low | ✅ present | tt.high-low |
| Heikin Ashi | ✅ present |  |
| Renko | ✅ present | tt.renko |
| Line break | ✅ present | tt.line-break |
| Kagi | ✅ present | tt.kagi |
| Point & figure | ✅ present | tt.pnf |
| Range bars | ✅ present | tt.range |
| Volume footprint | ✅ present | Order flow panel > Footprint (bid x ask, imbalances, POC, delta) |
| Time Price Opportunity (TPO) | ✅ present | Order flow panel > TPO (POC, value area, initial balance) |
| Session volume profile chart | ✅ present | tt.session-volume-profile on any chart |

## Drawing tools

| Item | Status | How / why |
| --- | --- | --- |
| Trendline | ✅ present | trendline |
| Arrow | ✅ present | arrow |
| Ray | ✅ present | ray |
| Info line | ✅ present | infoline |
| Extended line | ✅ present | extendedline |
| Trend angle | ✅ present | trendangle |
| Horizontal line | ✅ present | hline |
| Horizontal ray | ✅ present | hray |
| Vertical line | ✅ present | vline |
| Crossline | ✅ present | crossline |
| Parallel channel | ✅ present | parallelchannel |
| Regression trend | ✅ present | regressionchannel |
| Flat top/bottom | ✅ present | flattopbottom |
| Disjoint channel | ✅ present | disjointchannel |
| Anchored VWAP | ✅ present | anchoredvwap |
| Fib retracement | ✅ present | fibretracement |
| Trend-based fib extension | ✅ present | fibextensiontrend |
| Pitchfork | ✅ present | pitchfork |
| Schiff pitchfork | ✅ present | schiffpitchfork |
| Modified Schiff pitchfork | ✅ present | modifiedschiffpitchfork |
| Inside pitchfork | ✅ present | insidepitchfork |
| Fib channel | ✅ present | fibchannel |
| Fib time zone | ✅ present | fibtimezones |
| Gann box | ✅ present | gannbox |
| Gann square fixed | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Gann square | ✅ present | gannsquare |
| Gann fan | ✅ present | gannfan |
| Fib speed resistance fan | ✅ present | fibspeedfan |
| Trend-based fib time | ✅ present | trendfibtime |
| Fib circles | ✅ present | fibcircles |
| Pitchfan | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Fib spiral | ✅ present | fibspiral |
| Fib speed resistance arcs | ✅ present | fibarcs |
| Fib wedge | ✅ present | fibwedge |
| Brush | ✅ present | freehand |
| Highlighter | ✅ present | highlighter |
| Rectangle | ✅ present | box |
| Circle | ✅ present | circle |
| Ellipse | ✅ present | ellipse |
| Path | ✅ present | path |
| Curve | ✅ present | curve |
| Polyline | ✅ present | polyline |
| Triangle | ✅ present | triangle |
| Rotated rectangle | ✅ present | rotatedrect |
| Arc | ✅ present | arc |
| Double curve | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Text | ✅ present | text |
| Note | ✅ present | note |
| Anchored note | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Signpost | ✅ present | signpost |
| Callout | ✅ present | callout |
| Comment | ✅ present | comment |
| Price label | ✅ present | pricelabel |
| Price note | ✅ present | pricenote |
| Arrow marker | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Arrow mark left | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Arrow mark right | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Arrow mark up | ✅ present | arrowmarkup |
| Arrow mark down | ✅ present | arrowmarkdown |
| Flag mark | ✅ present | flagmark |
| XABCD pattern | ✅ present | xabcd |
| Cypher pattern | ✅ present | cypher |
| ABCD pattern | ✅ present | abcd |
| Triangle pattern | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Three drives pattern | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Head and shoulders | ✅ present | headshoulders |
| Elliott impulse wave (12345) | ✅ present | elliottimpulse |
| Elliott triangle wave (ABCDE) | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Elliott triple combo wave (WXYXZ) | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Elliott correction wave (ABC) | ✅ present | elliottcorrection |
| Elliott double combo wave (WXY) | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Cyclic lines | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Time cycles | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Sine line | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Long position | ✅ present | position |
| Short position | ✅ present | position |
| Position forecast | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Date range | ✅ present | datepricerange |
| Price range | ✅ present | datepricerange |
| Date and price range | ✅ present | datepricerange |
| Bars pattern | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Ghost feed | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Sector | ✅ present | defineDrawing plugin (src/plugins/drawings) |
| Fixed range volume profile | ✅ present | fixedrangevp |

## Platform features

| Item | Status | How / why |
| --- | --- | --- |
| Timeframes: seconds (1s-30s) | ✅ present | 5S, 15S... from MT5 tick history (engine aggregation) |
| Timeframes: minutes/hours/D/W/M, custom | ✅ present | Vela + MT5 provider |
| Tick charts / range-based intervals | ✅ present | 100T tick charts; range bars as a chart type |
| Multi-chart layouts (up to 16) | ✅ present | Vela workspace grid |
| Symbol/interval/crosshair/time/drawing sync | ✅ present | Vela sync groups |
| Watchlists with columns | ✅ present | Watchlist: bid/ask/spread, Day %, ATR %, Rating |
| Symbol search | ✅ present | Vela + provider listSymbols |
| Compare / overlay symbols | ✅ present | compare |
| Bar replay | ✅ present | Vela replay |
| Data window / object tree | ✅ present | Vela |
| Chart & indicator templates | ✅ present | Vela presets |
| Indicator on indicator | ✅ present | tt.indicator-on-indicator (MA/BB/stdev/linreg on RSI, CCI, ATR, OBV...); any chain in Pine |
| Pine Editor | ✅ present | CodeMirror editor + PineTS worker, Ctrl+Enter runs on the chart |
| Pine Script indicators (open-source scripts) | 🟡 partial | PineTS v5/v6; v6 experimental, some built-ins missing |
| Invite-only / protected scripts | ❌ not possible free | source is hidden by TradingView |
| Strategy Tester (list of trades, metrics, equity) | ✅ present | Strategy tester panel: Pine strategies and engine rule backtests |
| Deep backtesting / bar magnifier | ✅ present | engine backtester with a 1-minute bar magnifier |
| Built-in strategies (TV's Pine strategy library) | 🟡 partial | 26 bundled strategy templates (8 originals + 18 classic: trend, breakout, reversal, candle), 28 Pine templates with the 2 indicators; any other open-source Pine strategy can be pasted |
| Alerts: price, indicator, drawing, multi-condition | ✅ present | engine alert service + Alerts panel |
| Alert delivery: app, sound, Telegram, webhook | ✅ present | toast + sound, Telegram bot, https webhook |
| Screener (forex/crypto) | ✅ present | Screener panel over your MT5 symbols |
| Heatmaps (crypto/forex) | ✅ present | currency strength + pair heatmap |
| Economic calendar | ✅ present | ForexFactory weekly feed; feeds the news lock |
| News feed | 🟡 partial | free RSS only; no real-time pro wire |
| Trading panel: order ticket, positions, orders, history | ✅ present | this app (engine + UI) |
| Trade from chart (drag SL/TP lines) | ✅ present | drag SL/TP lines; engine re-checks risk |
| DOM / depth of market | ✅ present | Order flow panel DOM ladder (crypto, CME via Rithmic) |
| Paper trading | ✅ present | simulator account |
| Multi-account / prop accounts | ✅ present | engine (MT5 per-account workers) |
| Hotkeys / keyboard-first | ✅ present | Vela keymap + app hotkeys; armed trading hotkeys (order ticket > Hotkeys tab) |
| Snapshot / image export | ✅ present | Vela screenshot |
| Multi-monitor windows | ✅ present | Electron windows |
| Ideas / social / streams | ❌ not possible free | TradingView community, not applicable |
| Fundamentals / financials (stocks) | ❌ not possible free | paid data; out of scope (FX/commodity/crypto trader) |

## Reference terminals (Pravex, Exness Web Terminal, Junait's TradingView chart)

Studied in Junait's Chrome on 2026-12-21 (look only). Our own code; nothing copied from those sites.

| Item | Status | How / why |
| --- | --- | --- |
| Pravex: Technicals workspace (Technicals, chart, calculator side by side) | ✅ present | top bar > Technicals, Alt+5 |
| Pravex: summary, oscillator and moving-average gauges | ✅ present | Technicals panel; engine `technicals.py` (11 oscillators, 15 MAs, broker bars) |
| Pravex: timeframe tabs and ratings across timeframes | ✅ present | Technicals panel, `GET /technicals/mtf` |
| Pravex: rating history | ✅ present | Technicals panel |
| Pravex: oscillator and MA tables with action | ✅ present | Technicals panel |
| Pravex: pivots (Classic, Fibonacci, Camarilla, Woodie, DM) | ✅ present | Technicals panel, from the previous day |
| Pravex: risk calculator (long/short, risk % or money, ATR and % SL presets, up to 4 targets, leverage, commission, stop-out level) | ✅ present | Calculator panel; engine `planner.py`, `POST /plan` |
| Pravex: draw the plan on the chart, copy it, send it to the order form | ✅ present | Calculator panel; the order form still needs Buy/Sell pressed |
| Exness: Regular form / One-click modes in the order form | ✅ present | OrderTicket.tsx |
| Exness: size by risk % or fixed lots | ✅ present | OrderTicket.tsx |
| Exness: SL/TP in price, pips, money, % equity or R | ✅ present | money and % equity only with fixed lots; R for TP only; engine `POST /level_price` |
| Exness: +/- steppers and spread in pips | ✅ present | OrderTicket.tsx |
| Exness: margin and pip value preview | ✅ present | from `POST /plan` |
| Exness: one-click Buy/Sell strip on the chart | ✅ present | OneClick.tsx: per-account switch, lots, SL/TP pips; live accounts need an extra switch; engine risk checks still apply |
| Exness: positions Open / Pending / Closed tabs | ✅ present | Positions.tsx |
| Exness: Close all split button (profitable, losing, buys, sells, this symbol, cancel pendings) | ✅ present | `POST /accounts/{id}/close_all` with a filter |
| Exness: inline SL/TP edit, break-even, partial close, pips column | ✅ present | Positions.tsx |
| Exness: status bar (equity, free margin, balance, margin, margin level, leverage, total P/L) | ✅ present | AppChrome.tsx; also loss-streak pause and symbol cooldown notices, Vela credit link |
| Exness: notification centre with filters | ✅ present | bell: All, Fills, Closed, Risk, Alerts |
| Exness: light/dark theme and sounds | ✅ present | app menu ☰, Alt+T |
| Exness: keyboard shortcuts sheet | ✅ present | Ctrl+/ |
| Export/import workspace | ✅ present | app menu; keys that look like secrets are left out |
| TradingView chart: EMA stack | ✅ present | tt.ema-stack |
| TradingView chart: EMA 9/15 cross with 200 filter | ✅ present | tt.ema-cross |
| TradingView chart: UT Bot style ATR trail | ✅ present | tt.ut-bot |
| TradingView chart: MTF EMA200 trend panel with ADX, score, signal | ✅ present | tt.mtf-ema-panel |
| TradingView chart: MTF EMA alignment | ✅ present | tt.mtf-alignment |
| TradingView chart: FX strength ranking from 28 pairs | ✅ present | tt.fx-strength-panel |

## Open-source survey ideas (docs/OPEN_SOURCE_SURVEY.md)

Ideas re-implemented in our own code. No GPL/AGPL code copied.

| Item | Status | How / why |
| --- | --- | --- |
| Pause after N losing trades in a row (freqtrade StoplossGuard idea) | ✅ present | `risk.py`, `max_losses_in_row` + `pause_minutes`; off by default |
| Same-symbol cooldown after a loss (freqtrade CooldownPeriod idea) | ✅ present | `risk.py`, `symbol_cooldown_minutes`; off by default |
| Backtest slippage and swap with triple-swap day (LEAN reality models idea) | ✅ present | `backtest.py`: `slippage`, `swap_long`, `swap_short`, `triple_swap_weekday` |
| Parameter sweep heatmap (vectorbt idea) | ✅ present | `optimize.py`, up to 2 params, 400 runs, `POST /backtest/optimize` |
| Walk-forward | ✅ present | `optimize.py`: folds, in-sample %, efficiency |
| Monte Carlo (Jesse idea) | ✅ present | `montecarlo.py`: bootstrap or shuffle, R compounding, percentiles, chance of hitting the DD limit and of reaching a prop target first |
| MT5 History statement import (HTML UTF-16 or CSV) | ✅ present | `statement.py`, `POST /journal/import`, separate source `import:<label>` |
| P&L calendar | ✅ present | `GET /journal/calendar`; Journal > Calendar tab |
| Breakdown by setup, symbol, weekday, hour, side, plan | ✅ present | `GET /journal/breakdown`; Journal > Breakdown tab |
| Playbooks with a rule checklist per trade | ✅ present | `/journal/playbooks`, checklist saved per trade; Journal > Playbooks tab |
| Look-ahead and repaint checker | ✅ present | `repaint.py` (rule strategies: full history vs growing prefixes, repaint vs future data, warm-up check), `POST /backtest/repaint`; Pine: script on N truncated bar copies in its own PineTS worker (`lib/pineRepaint.ts`); Strategy tester buttons |
| Local market-data store (M1 bars and ticks per broker) | ✅ present | `datastore.py`: `marketdata.db` (SQLite WAL), paged backfill, coverage, gaps/spikes report, retention, live quote recorder, used by backtests when it covers the range; Data manager panel |
| Variable spread and real-tick fills in backtests | ✅ present | `realism.py`: spread per bar from stored quotes or an hour profile; stop/target tick by tick; costs in the result |
| Paper forward test on live bars | ✅ present | `forward.py`: shadow or simulator-paper, persisted, compare with the backtest of the same period; Strategy tester > Forward tests |
| Prop-firm cost ledger (fees, resets, payouts) | ✅ present | `prop_presets.Ledger`, /prop/ledger (PC-only writes), ROI per account and currency; Prop firm panel |
| Order-flow recorder, Binance backfill and tick replay | ✅ present | `orderflow/recorder.py` (SQLite per session: compressed trade chunks, book snapshot every 15 s + deltas every 500 ms, size cap per session, total cap, retention; resumes after a restart), `backfill.py` (Binance aggTrades by range, fromId paging, paced, 429 aware), `replay.py` (same pipeline, 0.25x-60x, pause, step, seek rebuilds footprint/book/heatmap); Order flow > Record / Replay… / Backfill… |
| Footprint analytics (stacked imbalances, naked POC, liquidity walls, trade sounds) | ✅ present | `orderflow/analytics.py`: stacked imbalances (ratio, rows) until traded through, naked POCs per bar and per day, unfinished auctions, walls (x median, held N s from heatmap history), absorption hints (labelled as hints); `GET /orderflow/analytics`; Order flow > Analytics menu, sounds for big prints off by default |
| Multi-venue heatmap and spot-vs-perp CVD | ✅ present | `orderflow/venues.py`: Binance spot + USD-M, Bybit spot + linear, OKX spot + swap (public WebSockets, OKX contracts converted to coins), common price grid, CVD per venue; Multi-venue panel with venue switches, hover breakdown, spot vs perp CVD; Bybit/OKX also selectable as single sources. Bybit/OKX parsing is tested offline, not yet against the live feeds |

## Trade management and account protection (2026-12-21 night)

| Item | Status | How / why |
| --- | --- | --- |
| Auto break-even (trigger in R or pips, offset past entry) | ✅ present | `trade_manager.py`, Manage modal in Positions |
| Trailing stop by pips (start in R or pips, minimum step) | ✅ present | `trade_manager.py` |
| Trailing stop by ATR | ✅ present | `trade_manager.py` (ATR period, multiple, timeframe) |
| Trailing stop by swing high/low | ✅ present | `trade_manager.py` (N closed bars, buffer pips) |
| Partial take-profit ladder (up to 5 levels by price or R, SL to BE after TP1) | ✅ present | `trade_manager.py`; a partial is recorded before it is sent, so a restart never repeats it |
| OCO pair of pending orders | ✅ present | `POST /orders/oco`; one leaves the book, the other is cancelled |
| Default management rules per account for new positions | ✅ present | `/manage/defaults/{account}` |
| Tighten-only, broker SL always kept, restart-safe, back-off on rejections | ✅ present | `trade_manager.py`, rules in SQLite |
| Manage button and modal on each position | ✅ present | `ManagePosition.tsx` in Positions; browser test `ui_manage.mjs` |
| Live prop-firm equity guard (firm reset time zone, warn, flatten and lock at the buffer, bounded retries) | ✅ present | `risk.live_guard`; `live_guard` on by default for prop accounts |
| Own daily-loss flatten guard | ✅ present | same guard when `close_positions_on_daily_limit` is on (off by default) |
| Guard bar (equity against every live limit) | ✅ present | UI; browser test `ui_manage.mjs` |
| Away alerts to Telegram and the app (margin, drawdown, lock, disconnect, no SL, guard, manager) | ✅ present | `/settings/notify`, ⚙ Settings > Notifications |
| Exposure and correlation guard, max trades per day | ✅ present | `exposure.py` in `risk.check_order`: net risk per currency, per asset class, correlated groups (built-in + own), trades per day / per symbol; caps off by default, tighten-only vs ceiling; /exposure/{account} |
| Prop-firm presets and rule tracker (consistency, min days, max lots, weekend holding) | ✅ present | `prop_presets.py`: FTMO, FundedNext, The5ers, FundingPips, E8 from their own pages (checked_on 2026-12-22, unstated fields None); tracker /prop/{account}/tracker; max lots per order enforced |
| Trade copier (master to followers) | ✅ present | `copier.py`: off by default, via Engine.place and each follower's risk rules, idempotent ids, restart-safe links, proportional partials, tighten-only stops unless the master widened; /copier (PC-only config) |
| Armed hotkeys and click-to-place orders on the chart | ✅ present | `TradeHotkeys.tsx` + `hotkeyRules.ts`: buy, sell, flatten, BE, cancel pendings, reverse; unbound until set, armed per account per window (session only), LIVE/PROP typed word; `ClickPlace.tsx`: limit/stop at the clicked price (⊕ Place order or Alt+click) with the engine's risk preview and a confirm. Dragging a pending order's entry line moves it (row below) |
| Named bracket templates (NinjaTrader ATM-style) | ✅ present | `brackets.py` + `Brackets.tsx`: SL in pips or an ATR multiple (required), up to 5 targets in pips or R adding up to 100%, break-even, trailing; global or per account; picked on the order ticket, the one-click settings and the hotkeys (default None); the order is still sized by risk % (lots on one-click / hotkeys) and checked by `risk.check_order`; the template is copied into the order's link before the send, and the trade manager attaches its rules on fill (partials with stable idempotency keys, tighten-only stops); CRUD PC only. Tests `test_brackets.py`, `bracketRules.test.ts`, `ui_brackets.mjs` |
| Drag a pending order's entry line to move it | ✅ present | `pending_move.py`, `chartBridge.ts`, `PendingMove.tsx`: the drop opens a confirm with the engine's preview (always; LIVE / PROP also the real-money tick), Escape puts the line back; the engine re-runs the full new-order risk check at the new price (risk %, open risk, daily/DD room, news locks, exposure, per-day caps) and refuses a limit or stop that would fill or trigger at once; SL / TP move with it by default (or stay). Simulator, MT5 (`TRADE_ACTION_MODIFY` with `price`, own time type and expiry kept) and the Exness Trader API (`PATCH` order `price`) support it; other brokers keep the line locked. Stop-limit orders are not moved. PC check: Exness demo |
| Orders with an unknown result resolved by hand | ✅ present | `order_resolve.py`: `GET /orders/unknown`, `POST /orders/{account}/{cid}/resolve` (PC only; "not executed" refused while the engine sees the order's tag); `UnknownOrders.tsx` banner |
| News lock and pre-news flatten for own accounts | ✅ present | `news_lock.py` + `RiskProfile.news_lock_*` (off by default): no new orders on a symbol whose own currencies (broker suffixes like EURUSDm ignored) or every symbol have high (or medium+high) news in [event − before, event + after); tightening modifies and closes always work; one alert per event; optional flatten N min before the release (cancels pendings, closes positions with idempotency keys, risk event + notification, recorded per event in the risk state so a restart never repeats it, bounded retries). Calendar down: fails open with a warning in the risk check, account view and top bar, once-a-day notice. Ceiling: off/shorter/narrower counts as looser |

## Brokers (2026-12-21 night)

| Item | Status | How / why |
| --- | --- | --- |
| Exness, prop firms and Vantage through MT5 (one portable terminal per account) | ✅ present | `brokers/mt5.py`; Vantage has no retail API (`docs/BROKER_APIS.md`) |
| Exness Trader API (signed REST + WebSocket, demo default, live behind three switches) | 🟡 partial | `brokers/exness_api.py`, tested against a fake server; a real demo/trial key check is still VERIFY-ON-PC |
| Simulator paper account | ✅ present | `brokers/sim.py` |

## AI assistant (2026-12-21 night)

| Item | Status | How / why |
| --- | --- | --- |
| Knowledge base (FTS5 BM25, optional Ollama embeddings, 6 seeded docs, import) | ✅ present | `ai/knowledge.py`, `/ai/knowledge` |
| Skills (8, versioned, edit, revert, reset) | ✅ present | `ai/skills/*.md`, `/ai/skills` |
| Long-term memory (only from his own words, secrets refused, pin/edit/delete) | ✅ present | `ai/memory.py`, `/ai/memory` |
| Analysis track record with Brier score | ✅ present | `save_analysis`, `analysis_track_record`, `/ai/analyses` |
| Custom instructions with a default and an analysis provider | ✅ present | `/ai/instructions` |
| Prompt assembly with untrusted text in DATA blocks | ✅ present | `ai/prompt.py` |
| Numeric grounding check, one revise round, unverified numbers marked | ✅ present | `ai/grounding.py` |
| Tools `get_news`, `market_clock`, `get_risk_rules`, `walk_forward`, `monte_carlo` | ✅ present | `ai/tools.py` |
| Analysis cards | ✅ present | chat card from `save_analysis` |
| Capability rule with Confirm cards for alerts, notes and memory | ✅ present | `ai/pending.py`, `/ai/pending` |
| Cost per answer and a daily budget cap | ✅ present | `ai/agent.py` |
| Provider fallback chain ending at Ollama | ✅ present | `ai/agent.py`, `/ai/routing` |
| MT5 safety box (MT5's own AI trading off) | ✅ present | `/ai/mt5-safety`, AI settings; doctor check |
| Deep analysis (bull, bear, risk, judge; read-only tools; cost estimate first) | ✅ present | `ai/deep.py`, `/ai/deep` |
| Evals (offline and live cases, history) | ✅ present | `ai/evals.py`, `/ai/evals` |
| AI settings screen | ✅ present | `AISettings.tsx`; browser test `ui_ai_settings.mjs` |
| Morning brief on a schedule | ✅ present | `ai/brief.py`: time, weekdays, watchlist, provider (PC-only settings), read-only tools, budget-checked, history, bell and Telegram; runs inside the engine process |
| Prompt caching (Anthropic `cache_control`) | ✅ present | tools, stable system prefix and newest message cached; cached tokens priced at the cache rate (`cache_read`/`cache_write` in `ai_calls`) |
| Context compaction of long chats | ✅ present | `ai/compaction.py`: older turns become a summary DATA block, exact tool values copied by code; grounding still reads the original tool results |
| Quarantined news reader (no-tools call, fixed fields only) | ✅ present | `ai/newsreader.py`: closed-list fields only; headline text goes to his screen, never to the model |
| Per-figure source marks and a hash-chained audit log | ✅ present | `ai/audit.py`: `prev_hash`/`row_hash`, head in kv, `GET /ai/audit/verify` and a Verify button |
| Proposal-to-trade linkage and shadow tracking of rejected proposals | ✅ present | `ai/outcomes.py`: accepted proposals linked to the journal trade, rejected/expired ones scored from bars; hit rate and filter edge by model |
| Bangla, Banglish and English search | ✅ present | `ai/translit.py` glossary and suffix stemming, FTS5 trigram index |
| Per-route models and a sqlite-vec vector index | ✅ present | `ai/model_routes.py`: chat, deep analysis, news reader, compaction, morning brief and evals each pick a provider and optionally another model of it (with its own prices), "same as chat" by default (news: the free rule parser); a provider that is missing or has no key falls back to the chat model (news reader: the rule parser) with a note in the answer's cost line; spend and an optional daily cap per route; AI settings > Instructions > Model routing (PC only). `ai/knowledge.py`: optional `sqlite-vec` vec0 index (cosine) for knowledge embeddings, same hits and order as the scan (exact re-scoring), rebuilt on a model/dimension change, rows deleted with their document; falls back to the scan when the extension can't load, with the reason shown in AI settings > Knowledge |
| AI journal tool reads the weekly reviews | ✅ present | `query_journal` mode `weeks` (the list) and `weekly_review` (one ISO week, PC time zone): numbers as fields, notes in a DATA block, his typed tags neutralised; read only; eval cases `off-weekly-review` and `live-weekly-review`; journal-review skill v2 |

## Operations and reliability (2026-12-21 night)

| Item | Status | How / why |
| --- | --- | --- |
| Nightly backups (14 kept, integrity check), restore with RESTORE typed, CLI | ✅ present | `backup.py`, ⚙ Settings > Backups |
| Engine log rotation and one engine per data folder | ✅ present | `__main__.py` (10 MB, 5 parts), `engine.lock` |
| Start-up reconciliation report and no-SL alarm | ✅ present | `reliability.py`, `GET /reliability/startup_report` |
| Keep Windows awake while positions are open | ✅ present | `keepawake.py` |
| Electron single instance, crash reload, hang dialog, window state | ✅ present | `electron/main.cjs` |
| doctor check for MT5's internal MCP server and AI trading | ✅ present | `doctor.py` |
| CI on Windows and Linux | 🟡 partial | `.github/workflows/ci.yml` written; not run on GitHub yet; branch protection is his setting |
| Update script with backup and rollback | 🟡 partial | `scripts/update.ps1`, `update.sh`, `tt_engine/updater.py`; the .sh is tested on temp git repos, the .ps1 not yet run on Windows |
| Chart performance bench (10k/100k bars) | 🟡 partial | `tests-ui/bench_chart.mjs`; to run on his GPU; 8-hour soak, startup and tick-to-paint open |
| BitLocker check in doctor | ✅ present | `doctor.bitlocker_check`: read-only `Get-BitLockerVolume` JSON, `manage-bde -status` fallback, on the data folder's drive; WARN only when Windows says it is not encrypted (or protection is suspended), INFO when it can't tell (no admin, localized output, tools missing), SKIP off Windows; not yet run on his PC |

## Journal (2026-12-22)

| Item | Status | How / why |
| --- | --- | --- |
| Chart screenshots at entry and exit (and by hand) | ✅ present | `journal_media.py` (files under `<data folder>/journal_media`, 4 MB each, 1 GB cap, retention), `lib/journalShots.ts` |
| Tilt meter (behaviour only, informs, never blocks) | ✅ present | `tilt.py`; Trades tab card and status bar |
| Missed-trade log with the outcome from bars | ✅ present | `missed.py`; Journal > Missed |
| Exit efficiency and own-trade replay on the chart | ✅ present | `journal_review.py`, `lib/journalReplay.ts` |
| Weekly auto review (plain arithmetic, per ISO week) | ✅ present | `journal_review.py`, `GET /journal/reviews`; Journal > Weekly review |

## What is left
- 🟡 Breadth indicators (A/D ratio, CVI) use a basket of your own symbols: FX and crypto have no exchange breadth.
- 🟡 Rob Booker scripts and other TradingView library strategies: paste their open-source Pine into the Pine Editor.
- 🟡 Pine v6: PineTS covers most built-ins; a script using a missing one shows the error in the editor.
- 🟡 On-chain metrics and news: only free sources (basic chain stats, RSS).
- ❌ Paid or closed data (analyst forecasts, dividends, ETF flows, invite-only scripts, TradingView social).
- ✅ Survey ideas: all built (the look-ahead checker and prop cost ledger landed 2026-12-22).
- 🟡 Exness Trader API, CI, update script (.ps1) and chart bench: built, not yet run against the real API, on GitHub or on his PC.
- ✅ Trade side: news lock and pre-news flatten for own accounts (2026-12-22). Named bracket templates and dragging a pending order's entry line (2026-12-22 round, PC check on Exness demo).
- ✅ AI: per-route models, sqlite-vec index, `query_journal` reading the weekly reviews (2026-12-22).
- 🟡 Operations: BitLocker check in doctor built (2026-12-22, to run on his PC); 8-hour soak open.
- Order flow (recorder, backfill, replay, analytics, Bybit/OKX) is built but not yet checked against the live feeds (blocked in the build sandbox).
