# TradingView parity checklist

As of 2026-12-21 (updated after the phase 2 build; reference and survey sections added 2026-12-21 evening; trade management, brokers, AI and operations sections added 2026-12-21 night). Sources: TradingView Help Center "Built-in Indicators" folder and the TradingView
charting-library indicator and drawing lists (fetched 2026-12-21); Vela 0.11.4 source (native indicators, drawing tools, price styles).
Status: ✅ present (Vela built-in, works now) · 🟡 partial · 🔧 to build (free, planned) · ❌ not possible free (reason given).

Crypto on-chain metrics are grouped as one row each; TradingView lists about 70 of them separately.

The last two sections go beyond TradingView: features copied from the reference terminals Junait pointed to
(Pravex chart, Exness Web Terminal, his own TradingView chart) and the ideas taken from `docs/OPEN_SOURCE_SURVEY.md`.
The four night sections also go beyond TradingView: what happens after the order is sent, account protection,
broker connections, the AI assistant and operations. Their 🔧 rows come from `docs/PRODUCT_GAP_RESEARCH.md` and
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
| Open-source survey ideas | 15 | 10 | 0 | 5 | 0 |
| Trade management and account protection | 17 | 13 | 0 | 4 | 0 |
| Brokers | 3 | 2 | 1 | 0 | 0 |
| AI assistant | 22 | 16 | 1 | 5 | 0 |
| Operations and reliability | 8 | 6 | 1 | 1 | 0 |
| **Total** | 389 | 356 | 12 | 15 | 6 |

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
| Hotkeys / keyboard-first | ✅ present | Vela keymap + app hotkeys |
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
| Look-ahead and repaint checker | 🔧 to build | survey idea 2 |
| Prop-firm cost ledger (fees, resets, payouts) | 🔧 to build | survey idea 6 |
| Order-flow recorder, Binance backfill and tick replay | 🔧 to build | survey idea 8 |
| Footprint analytics (stacked imbalances, naked POC, liquidity walls, trade sounds) | 🔧 to build | survey idea 9 |
| Multi-venue heatmap and spot-vs-perp CVD | 🔧 to build | survey idea 10 |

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
| Exposure and correlation guard, max trades per day | 🔧 to build | gap list P1 #9 |
| Prop-firm presets and rule tracker (consistency, min days, max lots, weekend holding) | 🔧 to build | gap list P1 #10 (firm reset time zone already done) |
| Trade copier (master to followers) | 🔧 to build | gap list P1 #11 |
| Armed hotkeys and click-to-place orders on the chart | 🔧 to build | gap list P1 #13 |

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
| Morning brief | 🟡 partial | a skill he can ask for; no scheduled run yet |
| Prompt caching (Anthropic `cache_control`) | 🔧 to build | AI_RESEARCH build list #9 |
| Context compaction of long chats | 🔧 to build | AI_RESEARCH build list #10 |
| Quarantined news reader (no-tools call, fixed fields only) | 🔧 to build | AI_RESEARCH build list #3 |
| Per-figure source marks and a hash-chained audit log | 🔧 to build | AI_RESEARCH build list #15 |
| Proposal-to-trade linkage and shadow tracking of rejected proposals | 🔧 to build | AI_RESEARCH build list #12 |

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
| Update script with backup and rollback | 🔧 to build | gap list P1 #17 (`backup now --reason pre-update` exists) |

## What is left
- 🟡 Breadth indicators (A/D ratio, CVI) use a basket of your own symbols: FX and crypto have no exchange breadth.
- 🟡 Rob Booker scripts and other TradingView library strategies: paste their open-source Pine into the Pine Editor.
- 🟡 Pine v6: PineTS covers most built-ins; a script using a missing one shows the error in the editor.
- 🟡 On-chain metrics and news: only free sources (basic chain stats, RSS).
- ❌ Paid or closed data (analyst forecasts, dividends, ETF flows, invite-only scripts, TradingView social).
- 🔧 Survey ideas not built yet: look-ahead checker, prop cost ledger, order-flow recorder and replay, footprint analytics, multi-venue heatmap.
- 🟡 Exness Trader API and CI: built, not yet run against the real API or on GitHub.
- 🔧 Trade side: exposure guard, prop presets and rule tracker, trade copier, armed hotkeys, update script.
- 🔧 AI: prompt caching, context compaction, quarantined news reader, source marks and hash-chained audit log, proposal-to-trade tracking; morning brief on a schedule.
