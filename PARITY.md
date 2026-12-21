# TradingView parity checklist

As of 2026-12-21 (updated after the phase 2 build). Sources: TradingView Help Center "Built-in Indicators" folder and the TradingView
charting-library indicator and drawing lists (fetched 2026-12-21); Vela 0.11.4 source (native indicators, drawing tools, price styles).
Status: ✅ present (Vela built-in, works now) · 🟡 partial · 🔧 to build (free, planned) · ❌ not possible free (reason given).

Crypto on-chain metrics are grouped as one row each; TradingView lists about 70 of them separately.

## Summary

| Area | Items | ✅ | 🟡 | 🔧 | ❌ |
| --- | --- | --- | --- | --- | --- |
| Technical indicators | 152 | 145 | 5 | 0 | 2 |
| Crypto derivatives and on-chain data | 5 | 3 | 1 | 0 | 1 |
| Chart types | 21 | 21 | 0 | 0 | 0 |
| Drawing tools | 84 | 84 | 0 | 0 | 0 |
| Platform features | 34 | 28 | 3 | 0 | 3 |
| **Total** | 296 | 281 | 9 | 0 | 6 |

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
| Pivot Points Standard | ✅ present | pivot-points |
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
| Technical Ratings | ✅ present | tt.technical-ratings + screener column |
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
| Built-in strategies (TV's Pine strategy library) | 🟡 partial | 8 bundled strategy templates; any other open-source Pine strategy can be pasted |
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

## What is left
- 🟡 Breadth indicators (A/D ratio, CVI) use a basket of your own symbols: FX and crypto have no exchange breadth.
- 🟡 Rob Booker scripts and other TradingView library strategies: paste their open-source Pine into the Pine Editor.
- 🟡 Pine v6: PineTS covers most built-ins; a script using a missing one shows the error in the editor.
- 🟡 On-chain metrics and news: only free sources (basic chain stats, RSS).
- ❌ Paid or closed data (analyst forecasts, dividends, ETF flows, invite-only scripts, TradingView social).
