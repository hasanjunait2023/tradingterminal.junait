# TradingView parity checklist

As of 2026-12-21. Sources: TradingView Help Center "Built-in Indicators" folder and the TradingView
charting-library indicator and drawing lists (fetched 2026-12-21); Vela 0.11.4 source (native indicators, drawing tools, price styles).
Status: ✅ present (Vela built-in, works now) · 🟡 partial · 🔧 to build (free, planned) · ❌ not possible free (reason given).

Crypto on-chain metrics are grouped as one row each; TradingView lists about 70 of them separately.

## Summary

| Area | Items | ✅ | 🟡 | 🔧 | ❌ |
| --- | --- | --- | --- | --- | --- |
| Technical indicators | 152 | 109 | 1 | 40 | 2 |
| Crypto derivatives and on-chain data | 5 | 0 | 1 | 3 | 1 |
| Chart types | 21 | 9 | 0 | 12 | 0 |
| Drawing tools | 84 | 65 | 0 | 19 | 0 |
| Platform features | 34 | 14 | 2 | 15 | 3 |
| **Total** | 296 | 197 | 4 | 89 | 6 |

Vela also has indicators TradingView lists under other names or not at all: chaikin-volatility, gator-oscillator, intraday-intensity, schaff-trend-cycle, ttm-squeeze, volume-flow-indicator, elder-ray.

## Technical indicators

| Item | Status | How / why |
| --- | --- | --- |
| 52 Week High/Low | ✅ present | 52-week-high-low |
| Accelerator Oscillator | ✅ present | accelerator-oscillator |
| Accumulation/Distribution | ✅ present | accumulation-distribution |
| Accumulative Swing Index | ✅ present | accumulative-swing-index |
| Advance/Decline Line | ✅ present | advance-decline (needs breadth data; stocks only) |
| Advance/Decline Ratio | 🔧 to build | needs exchange breadth data; not meaningful on FX/crypto CFDs |
| Advance/Decline Ratio (Bars) | 🔧 to build | same as above |
| Arnaud Legoux Moving Average | ✅ present | moving-average: ALMA |
| Aroon | ✅ present | aroon |
| Aroon Oscillator | 🔧 to build | native, from Aroon |
| Auto Fib Extension | 🔧 to build | plugin: auto from swings |
| Auto Fib Retracement | 🔧 to build | plugin: auto from swings |
| Auto Key Levels | 🔧 to build | engine analysis.sr_levels -> chart layer |
| Auto Pitchfork | 🔧 to build | plugin from pivots |
| Auto Trendlines | 🔧 to build | plugin from pivots |
| Average Daily Range (ADR) | 🔧 to build | native |
| Average Directional Index | ✅ present | average-directional-index |
| Average Price | 🔧 to build | native (OHLC4) |
| Average True Range | ✅ present | average-true-range |
| Awesome Oscillator | ✅ present | awesome-oscillator |
| Balance of Power | ✅ present | balance-of-power |
| BBTrend | 🔧 to build | native |
| Bollinger Bands | ✅ present | bollinger-bands |
| Bollinger Bands %B | ✅ present | percent-b |
| Bollinger BandWidth | ✅ present | bandwidth |
| Bollinger Bars | 🔧 to build | chart-type plugin |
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
| Cumulative Volume Delta | 🔧 to build | order-flow module (real trades: crypto/futures); tick-rule estimate on CFDs |
| Cumulative Volume Index | 🔧 to build | needs breadth data |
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
| MA with EMA Cross | 🔧 to build | native preset |
| MovingAvg2Line Cross | 🔧 to build | native preset |
| Mass Index | ✅ present | mass-index |
| McGinley Dynamic | ✅ present | moving-average: McGinley |
| Median Price | 🔧 to build | native (HL2) |
| Momentum | ✅ present | momentum |
| Money Flow Index | ✅ present | money-flow-index |
| Moon Phases | 🔧 to build | native, astronomical calc |
| Moving Average (SMA) | ✅ present | moving-average: SMA |
| Moving Average Channel | ✅ present | moving-average-channel |
| MACD | ✅ present | macd |
| Moving Average Exponential | ✅ present | moving-average: EMA |
| Moving Average Weighted | ✅ present | moving-average: WMA |
| Moving Average Triple | ✅ present | moving-average: TEMA |
| Moving Average Adaptive | ✅ present | moving-average: KAMA/VIDYA |
| Moving Average Hamming | ✅ present | moving-average: Hamming |
| Moving Average Multiple / Ribbon | 🔧 to build | native ribbon |
| Majority Rule | ✅ present | majority-rule |
| Multi-Time Period Charts | 🔧 to build | native HTF candles overlay |
| Negative Volume Index | ✅ present | negative-volume-index |
| Net Volume | ✅ present | net-volume |
| On Balance Volume | ✅ present | on-balance-volume |
| Parabolic SAR | ✅ present | parabolic-sar |
| Percentage Price Oscillator | ✅ present | ppo |
| Percentage Volume Oscillator | ✅ present | pvo |
| Performance | 🔧 to build | native % change table |
| Pivot Points High Low | ✅ present | williams-fractal / zigzag; labels as native |
| Pivot Points Standard | ✅ present | pivot-points |
| Positive Volume Index | ✅ present | positive-volume-index |
| Price Channel | ✅ present | donchian-channels |
| Price Momentum Oscillator | 🔧 to build | native |
| Price Oscillator | ✅ present | ppo / volume-oscillator |
| Price Volume Trend | ✅ present | price-volume-trend |
| Pring's Special K | 🔧 to build | native |
| Rank Correlation Index | ✅ present | rank-correlation-index |
| RCI Ribbon | 🔧 to build | native from RCI |
| Rate Of Change | ✅ present | rate-of-change |
| Ratio / Spread / Compare | ✅ present | compare (symbol); ratio & spread as synthetic symbols in provider |
| Relative Strength Index | ✅ present | rsi |
| Relative Vigor Index | ✅ present | relative-vigor-index |
| Relative Volatility Index | ✅ present | relative-volatility-index |
| Relative Volume at Time | 🔧 to build | native |
| RSI Divergence | 🔧 to build | native from RSI + pivots |
| Seasonality | 🔧 to build | engine calc on D bars |
| Session Volume Profile | 🔧 to build | plugin (VPVR engine exists) |
| Simple Moving Average | ✅ present | moving-average: SMA |
| SMI Ergodic Indicator/Oscillator | ✅ present | smi-ergodic |
| Smoothed Moving Average | ✅ present | rma |
| Standard Deviation | ✅ present | standard-deviation |
| Standard Error | ✅ present | standard-error |
| Standard Error Bands | ✅ present | standard-error-bands |
| Stochastic | ✅ present | stochastic |
| Stochastic Momentum Index | 🔧 to build | native |
| Stochastic RSI | ✅ present | stochastic-rsi |
| SuperTrend | ✅ present | supertrend |
| Technical Ratings | 🔧 to build | native: MA + oscillator votes |
| Time Weighted Average Price | 🔧 to build | native |
| Trading Sessions | 🔧 to build | plugin session boxes (Asia/London/NY) |
| Trend Strength Index | ✅ present | trend-strength-index |
| Triple EMA | ✅ present | moving-average: TEMA |
| TRIX | ✅ present | trix |
| True Strength Index | ✅ present | true-strength-index |
| Typical Price | 🔧 to build | native (HLC3) |
| Ulcer Index | ✅ present | ulcer-index |
| Ultimate Oscillator | ✅ present | ultimate-oscillator |
| Up/Down Volume | 🔧 to build | order-flow module |
| Visible Average Price | 🔧 to build | native |
| Volatility Close-to-Close | ✅ present | volatility-close-to-close |
| Volatility Zero Trend Close-to-Close | ✅ present | volatility-zero-trend |
| Volatility O-H-L-C | ✅ present | volatility-ohlc |
| Volatility Index | ✅ present | volatility-index |
| Volatility Stop | 🔧 to build | native |
| Volume | ✅ present | volume |
| Volume Delta | 🔧 to build | order-flow module |
| Volume Oscillator | ✅ present | volume-oscillator |
| Volume Profile Fixed Range | ✅ present | fixedrangevp drawing |
| Volume Profile Visible Range | ✅ present | vpvr |
| VWAP | ✅ present | vwap |
| VWAP Auto Anchored | 🔧 to build | native |
| VWMA | ✅ present | moving-average: VWMA |
| Vortex Indicator | ✅ present | vortex-indicator |
| Williams %R | ✅ present | williams-percent-r |
| Williams Alligator | ✅ present | williams-alligator |
| Williams Fractal | ✅ present | williams-fractal |
| Woodies CCI | 🔧 to build | native from CCI |
| Zig Zag | ✅ present | zigzag |
| Rob Booker indicators (6) | 🔧 to build | open-source Pine on TradingView: run through PineTS |
| Analyst price forecast / Price target | ❌ not possible free | TradingView/FactSet data, stocks only |
| Dividend Yield | ❌ not possible free | fundamental data feed; stocks only |

## Crypto derivatives and on-chain data

| Item | Status | How / why |
| --- | --- | --- |
| Open Interest / Funding / Long-Short ratio / Liquidations (crypto) | 🔧 to build | free public APIs of Binance, Bybit, OKX |
| Mark price / Index price / Premium / Basis | 🔧 to build | exchange public APIs |
| 24h volume | 🔧 to build | exchange public APIs |
| On-chain metrics (~70: addresses, UTXO, gas, hash rate, SOPR, realized cap, supply in profit...) | 🟡 partial | basic chain stats free (mempool.space, Etherscan free tier); SOPR, realized cap, supply ratios need paid data (Glassnode etc.) |
| Spot crypto ETF flows/balances | ❌ not possible free | TradingView/vendor data; no reliable free source |

## Chart types

| Item | Status | How / why |
| --- | --- | --- |
| Bars | ✅ present |  |
| Candles | ✅ present |  |
| Hollow candles | 🔧 to build | price-style plugin |
| Volume candles | 🔧 to build | plugin |
| Line | ✅ present |  |
| Line with markers | ✅ present |  |
| Step line | ✅ present |  |
| Area | ✅ present |  |
| HLC area | 🔧 to build | plugin |
| Baseline | ✅ present |  |
| Columns | ✅ present |  |
| High-low | 🔧 to build | plugin |
| Heikin Ashi | ✅ present |  |
| Renko | 🔧 to build | plugin (barTransform) |
| Line break | 🔧 to build | plugin |
| Kagi | 🔧 to build | plugin |
| Point & figure | 🔧 to build | plugin |
| Range bars | 🔧 to build | plugin |
| Volume footprint | 🔧 to build | order-flow module |
| Time Price Opportunity (TPO) | 🔧 to build | order-flow module |
| Session volume profile chart | 🔧 to build | plugin |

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
| Gann square fixed | 🔧 to build | defineDrawing plugin |
| Gann square | ✅ present | gannsquare |
| Gann fan | ✅ present | gannfan |
| Fib speed resistance fan | ✅ present | fibspeedfan |
| Trend-based fib time | ✅ present | trendfibtime |
| Fib circles | ✅ present | fibcircles |
| Pitchfan | 🔧 to build | defineDrawing plugin |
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
| Double curve | 🔧 to build | defineDrawing plugin |
| Text | ✅ present | text |
| Note | ✅ present | note |
| Anchored note | 🔧 to build | defineDrawing plugin |
| Signpost | ✅ present | signpost |
| Callout | ✅ present | callout |
| Comment | ✅ present | comment |
| Price label | ✅ present | pricelabel |
| Price note | ✅ present | pricenote |
| Arrow marker | 🔧 to build | defineDrawing plugin |
| Arrow mark left | 🔧 to build | defineDrawing plugin |
| Arrow mark right | 🔧 to build | defineDrawing plugin |
| Arrow mark up | ✅ present | arrowmarkup |
| Arrow mark down | ✅ present | arrowmarkdown |
| Flag mark | ✅ present | flagmark |
| XABCD pattern | ✅ present | xabcd |
| Cypher pattern | ✅ present | cypher |
| ABCD pattern | ✅ present | abcd |
| Triangle pattern | 🔧 to build | defineDrawing plugin |
| Three drives pattern | 🔧 to build | defineDrawing plugin |
| Head and shoulders | ✅ present | headshoulders |
| Elliott impulse wave (12345) | ✅ present | elliottimpulse |
| Elliott triangle wave (ABCDE) | 🔧 to build | defineDrawing plugin |
| Elliott triple combo wave (WXYXZ) | 🔧 to build | defineDrawing plugin |
| Elliott correction wave (ABC) | ✅ present | elliottcorrection |
| Elliott double combo wave (WXY) | 🔧 to build | defineDrawing plugin |
| Cyclic lines | 🔧 to build | defineDrawing plugin |
| Time cycles | 🔧 to build | defineDrawing plugin |
| Sine line | 🔧 to build | defineDrawing plugin |
| Long position | ✅ present | position |
| Short position | ✅ present | position |
| Position forecast | 🔧 to build | defineDrawing plugin |
| Date range | ✅ present | datepricerange |
| Price range | ✅ present | datepricerange |
| Date and price range | ✅ present | datepricerange |
| Bars pattern | 🔧 to build | defineDrawing plugin |
| Ghost feed | 🔧 to build | defineDrawing plugin |
| Sector | 🔧 to build | defineDrawing plugin |
| Fixed range volume profile | ✅ present | fixedrangevp |

## Platform features

| Item | Status | How / why |
| --- | --- | --- |
| Timeframes: seconds (1s-30s) | 🔧 to build | needs tick aggregation from MT5 ticks; provider |
| Timeframes: minutes/hours/D/W/M, custom | ✅ present | Vela + MT5 provider |
| Tick charts / range-based intervals | 🔧 to build | provider aggregation |
| Multi-chart layouts (up to 16) | ✅ present | Vela workspace grid |
| Symbol/interval/crosshair/time/drawing sync | ✅ present | Vela sync groups |
| Watchlists with columns | 🔧 to build | panel |
| Symbol search | ✅ present | Vela + provider listSymbols |
| Compare / overlay symbols | ✅ present | compare |
| Bar replay | ✅ present | Vela replay |
| Data window / object tree | ✅ present | Vela |
| Chart & indicator templates | ✅ present | Vela presets |
| Indicator on indicator | 🔧 to build | Vela source inputs; check |
| Pine Editor | 🔧 to build | Monaco editor + PineTS |
| Pine Script indicators (open-source scripts) | 🟡 partial | PineTS v5/v6; v6 experimental, some built-ins missing |
| Invite-only / protected scripts | ❌ not possible free | source is hidden by TradingView |
| Strategy Tester (list of trades, metrics, equity) | 🔧 to build | Pine strategies via PineTS + engine backtester |
| Deep backtesting / bar magnifier | 🔧 to build | engine backtester on M1/tick |
| Built-in strategies (TV's Pine strategy library) | 🔧 to build | open-source Pine: run through PineTS |
| Alerts: price, indicator, drawing, multi-condition | 🔧 to build | engine alert service |
| Alert delivery: app, sound, Telegram, webhook | 🔧 to build | free |
| Screener (forex/crypto) | 🔧 to build | engine scan over MT5 symbols |
| Heatmaps (crypto/forex) | 🔧 to build | panel |
| Economic calendar | 🔧 to build | free sources (ForexFactory weekly feed) |
| News feed | 🟡 partial | free RSS only; no real-time pro wire |
| Trading panel: order ticket, positions, orders, history | ✅ present | this app (engine + UI) |
| Trade from chart (drag SL/TP lines) | 🔧 to build | Vela marks/drawings + engine modify |
| DOM / depth of market | 🔧 to build | order-flow module (real DOM only on futures/crypto) |
| Paper trading | ✅ present | simulator account |
| Multi-account / prop accounts | ✅ present | engine (MT5 per-account workers) |
| Hotkeys / keyboard-first | ✅ present | Vela keymap + app hotkeys |
| Snapshot / image export | ✅ present | Vela screenshot |
| Multi-monitor windows | ✅ present | Electron windows |
| Ideas / social / streams | ❌ not possible free | TradingView community, not applicable |
| Fundamentals / financials (stocks) | ❌ not possible free | paid data; out of scope (FX/commodity/crypto trader) |

## Build order
1. Phase 1 (now): chart types and indicators marked ✅ work through Vela + the MT5 provider.
2. Phase 2: 🔧 native indicators and price-style plugins (pure TypeScript, each with a reference-value test).
3. Phase 3: drawing plugins, alerts, watchlist, screener, Pine editor + strategy tester.
4. Phase 4: order-flow module (footprint, DOM, CVD, TPO) and crypto derivatives data.
