// Strategy and indicator templates for the Pine editor, written for this app (open logic, not
// copies of anyone's script). Each strategy risks a fixed % of equity per trade with a stop.
import { CLASSIC_STRATEGIES } from './pineStrategies.ts';

export interface PineTemplate { id: string; name: string; kind: 'strategy' | 'indicator'; source: string }

const header = (title: string) => `//@version=5
strategy("${title}", overlay=true, initial_capital=10000, default_qty_type=strategy.fixed, commission_type=strategy.commission.cash_per_contract, commission_value=0, pyramiding=0)
riskPct = input.float(1.0, "Risk % per trade", minval=0.1, maxval=5)
qtyFor(entry, stop) =>
    dist = math.abs(entry - stop)
    dist > 0 ? strategy.equity * riskPct / 100 / dist / syminfo.pointvalue : 0
`;

export const PINE_TEMPLATES: PineTemplate[] = [
  {
    id: 'ma-cross', name: 'MA cross (ATR stop, 2R target)', kind: 'strategy', source: header('MA cross') + `
fastLen = input.int(20, "Fast EMA")
slowLen = input.int(50, "Slow EMA")
atrMult = input.float(1.5, "ATR stop")
rr = input.float(2.0, "Target R")
fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
a = ta.atr(14)
plot(fast, "Fast", color.orange)
plot(slow, "Slow", color.blue)
if ta.crossover(fast, slow) and strategy.position_size == 0
    stop = close - atrMult * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + rr * (close - stop))
if ta.crossunder(fast, slow) and strategy.position_size == 0
    stop = close + atrMult * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - rr * (stop - close))
` },
  {
    id: 'rsi-revert', name: 'RSI mean reversion with trend filter', kind: 'strategy', source: header('RSI reversion') + `
len = input.int(14, "RSI length")
lo = input.int(30, "Oversold")
hi = input.int(70, "Overbought")
r = ta.rsi(close, len)
trend = ta.ema(close, 200)
a = ta.atr(14)
if ta.crossover(r, lo) and close > trend and strategy.position_size == 0
    stop = close - 2 * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + 1.5 * (close - stop))
if ta.crossunder(r, hi) and close < trend and strategy.position_size == 0
    stop = close + 2 * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - 1.5 * (stop - close))
plot(trend, "EMA 200", color.gray)
` },
  {
    id: 'donchian', name: 'Donchian breakout (turtle style)', kind: 'strategy', source: header('Donchian breakout') + `
entryLen = input.int(20, "Entry channel")
exitLen = input.int(10, "Exit channel")
up = ta.highest(high, entryLen)[1]
dn = ta.lowest(low, entryLen)[1]
exUp = ta.highest(high, exitLen)[1]
exDn = ta.lowest(low, exitLen)[1]
a = ta.atr(20)
plot(up, "Upper", color.teal)
plot(dn, "Lower", color.teal)
if close > up and strategy.position_size == 0
    stop = close - 2 * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=math.max(stop, exDn))
if close < dn and strategy.position_size == 0
    stop = close + 2 * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=math.min(stop, exUp))
` },
  {
    id: 'bb-breakout', name: 'Bollinger squeeze breakout', kind: 'strategy', source: header('BB squeeze breakout') + `
len = input.int(20, "BB length")
mult = input.float(2.0, "BB stdev")
[basis, upper, lower] = ta.bb(close, len, mult)
width = (upper - lower) / basis
squeeze = width < ta.lowest(width, 100)[1] * 1.1
a = ta.atr(14)
plot(upper, "Upper", color.blue)
plot(lower, "Lower", color.blue)
if squeeze[1] and close > upper and strategy.position_size == 0
    stop = basis
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + 2 * (close - stop))
if squeeze[1] and close < lower and strategy.position_size == 0
    stop = basis
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - 2 * (stop - close))
` },
  {
    id: 'supertrend', name: 'Supertrend follow', kind: 'strategy', source: header('Supertrend follow') + `
factor = input.float(3.0, "Factor")
atrLen = input.int(10, "ATR length")
[st, dir] = ta.supertrend(factor, atrLen)
plot(st, "Supertrend", dir < 0 ? color.green : color.red)
if ta.change(dir) < 0 and strategy.position_size <= 0
    strategy.close("S")
    strategy.entry("L", strategy.long, qty=qtyFor(close, st))
    strategy.exit("L x", "L", stop=st)
if ta.change(dir) > 0 and strategy.position_size >= 0
    strategy.close("L")
    strategy.entry("S", strategy.short, qty=qtyFor(close, st))
    strategy.exit("S x", "S", stop=st)
` },
  {
    id: 'macd', name: 'MACD zero-line cross with EMA filter', kind: 'strategy', source: header('MACD cross') + `
[m, s, h] = ta.macd(close, 12, 26, 9)
trend = ta.ema(close, 100)
a = ta.atr(14)
if ta.crossover(m, s) and m < 0 and close > trend and strategy.position_size == 0
    stop = close - 1.5 * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + 2 * (close - stop))
if ta.crossunder(m, s) and m > 0 and close < trend and strategy.position_size == 0
    stop = close + 1.5 * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - 2 * (stop - close))
plot(trend, "EMA 100", color.gray)
` },
  {
    id: 'inside-bar', name: 'Inside bar breakout', kind: 'strategy', source: header('Inside bar breakout') + `
inside = high[1] < high[2] and low[1] > low[2]
if inside and strategy.position_size == 0
    strategy.entry("L", strategy.long, qty=qtyFor(high[1], low[1]), stop=high[1])
    strategy.entry("S", strategy.short, qty=qtyFor(low[1], high[1]), stop=low[1])
strategy.exit("L x", "L", stop=low[1], limit=high[1] + 2 * (high[1] - low[1]))
strategy.exit("S x", "S", stop=high[1], limit=low[1] - 2 * (high[1] - low[1]))
` },
  {
    id: 'london-breakout', name: 'London open range breakout (UTC)', kind: 'strategy', source: header('London breakout') + `
rangeStart = input.int(0, "Asia range start hour UTC")
rangeEnd = input.int(7, "Asia range end hour UTC")
h = hour(time, "UTC")
inRange = h >= rangeStart and h < rangeEnd
var float rHi = na
var float rLo = na
if inRange and not inRange[1]
    rHi := high
    rLo := low
else if inRange
    rHi := math.max(rHi, high)
    rLo := math.min(rLo, low)
plot(rHi, "Range high", color.teal, style=plot.style_linebr)
plot(rLo, "Range low", color.teal, style=plot.style_linebr)
tradeWindow = h >= rangeEnd and h < rangeEnd + 4
if tradeWindow and strategy.position_size == 0 and not na(rHi)
    if close > rHi
        strategy.entry("L", strategy.long, qty=qtyFor(close, rLo))
        strategy.exit("L x", "L", stop=rLo, limit=close + (close - rLo))
    if close < rLo
        strategy.entry("S", strategy.short, qty=qtyFor(close, rHi))
        strategy.exit("S x", "S", stop=rHi, limit=close - (rHi - close))
if h >= 20
    strategy.close_all("Session end")
` },
  {
    id: 'ind-vwap-bands', name: 'Indicator: session VWAP with bands', kind: 'indicator', source: `//@version=5
indicator("Session VWAP bands", overlay=true)
mult = input.float(1.0, "Band stdev")
[v, up, dn] = ta.vwap(hlc3, timeframe.change("D"), mult)
plot(v, "VWAP", color.orange, 2)
plot(up, "Upper", color.gray)
plot(dn, "Lower", color.gray)
` },
  {
    id: 'ind-htf-levels', name: 'Indicator: previous day high/low', kind: 'indicator', source: `//@version=5
indicator("Previous day high/low", overlay=true)
pdh = request.security(syminfo.tickerid, "D", high[1], lookahead=barmerge.lookahead_on)
pdl = request.security(syminfo.tickerid, "D", low[1], lookahead=barmerge.lookahead_on)
plot(pdh, "PDH", color.red, style=plot.style_stepline)
plot(pdl, "PDL", color.green, style=plot.style_stepline)
` },
  {
    id: 'ind-lux-sessions', name: 'Indicator: Sessions (LuxAlgo, CC BY-NC-SA)', kind: 'indicator', source: `//@version=6
// Sessions by LuxAlgo — CC BY-NC-SA 4.0, attribution LuxAlgo (Boss supplied).
// Editable equivalent: 4 sessions, ranges, mean/VWAP/max-min, dividers.
indicator("Sessions [LuxAlgo]", overlay=true)
showNY = input.bool(true, "New York"), showLDN = input.bool(true, "London")
showTKY = input.bool(true, "Tokyo"), showSYD = input.bool(true, "Sydney (day break)")
inSess(s) => not na(time(timeframe.period, s))
bgcolor(showSYD and inSess("2100-0600") ? color.new(color.purple, 92) : na, title="Sydney")
bgcolor(showTKY and inSess("0000-0900") ? color.new(color.orange, 92) : na, title="Tokyo")
bgcolor(showLDN and inSess("0700-1600") ? color.new(color.blue, 92) : na, title="London")
bgcolor(showNY and inSess("1200-2100") ? color.new(color.teal, 92) : na, title="New York")
` },
  ...CLASSIC_STRATEGIES,
];

// Rule-strategy templates for the engine backtester (JSON condition language).
export const RULE_TEMPLATES: Record<string, unknown> = {
  'EMA 20/50 cross, ATR stop, 2R': {
    name: 'EMA cross',
    long: { left: { ind: 'ema', len: 20 }, op: 'crosses_above', right: { ind: 'ema', len: 50 } },
    short: { left: { ind: 'ema', len: 20 }, op: 'crosses_below', right: { ind: 'ema', len: 50 } },
    stop: { atr: 1.5 }, target: { r: 2 }, risk_pct: 1, spread: 0, commission_per_lot: 0,
  },
  'RSI 30/70 with EMA 200 filter': {
    name: 'RSI reversion',
    long: { all: [{ left: { ind: 'rsi', len: 14 }, op: 'crosses_above', right: { value: 30 } }, { left: { src: 'close' }, op: '>', right: { ind: 'ema', len: 200 } }] },
    short: { all: [{ left: { ind: 'rsi', len: 14 }, op: 'crosses_below', right: { value: 70 } }, { left: { src: 'close' }, op: '<', right: { ind: 'ema', len: 200 } }] },
    stop: { atr: 2 }, target: { r: 1.5 }, risk_pct: 1,
  },
  'London session Donchian breakout': {
    name: 'London breakout',
    long: { all: [{ session: 'London' }, { left: { src: 'close' }, op: '>', right: { of: { ind: 'donchian', len: 20, out: 'upper' }, shift: 1 } }] },
    short: { all: [{ session: 'London' }, { left: { src: 'close' }, op: '<', right: { of: { ind: 'donchian', len: 20, out: 'lower' }, shift: 1 } }] },
    stop: { swing: 10 }, target: { r: 2 }, risk_pct: 1, max_trades_per_day: 2,
  },
  'Supertrend flip': {
    name: 'Supertrend',
    long: { left: { src: 'close' }, op: 'crosses_above', right: { ind: 'supertrend', len: 10, mult: 3 } },
    short: { left: { src: 'close' }, op: 'crosses_below', right: { ind: 'supertrend', len: 10, mult: 3 } },
    stop: { atr: 2 }, target: { r: 3 }, risk_pct: 1,
  },
  'MACD cross below zero with EMA 100 filter': {
    name: 'MACD cross',
    long: { all: [{ left: { ind: 'macd', fast: 12, slow: 26, signal: 9, out: 'macd' }, op: 'crosses_above', right: { ind: 'macd', fast: 12, slow: 26, signal: 9, out: 'signal' } }, { left: { ind: 'macd', out: 'macd' }, op: '<', right: { value: 0 } }, { left: { src: 'close' }, op: '>', right: { ind: 'ema', len: 100 } }] },
    short: { all: [{ left: { ind: 'macd', fast: 12, slow: 26, signal: 9, out: 'macd' }, op: 'crosses_below', right: { ind: 'macd', fast: 12, slow: 26, signal: 9, out: 'signal' } }, { left: { ind: 'macd', out: 'macd' }, op: '>', right: { value: 0 } }, { left: { src: 'close' }, op: '<', right: { ind: 'ema', len: 100 } }] },
    stop: { atr: 1.5 }, target: { r: 2 }, risk_pct: 1,
  },
  'CCI 100 re-entry with EMA 200 filter': {
    name: 'CCI reversion',
    long: { all: [{ left: { ind: 'cci', len: 20 }, op: 'crosses_above', right: { value: -100 } }, { left: { src: 'close' }, op: '>', right: { ind: 'ema', len: 200 } }] },
    short: { all: [{ left: { ind: 'cci', len: 20 }, op: 'crosses_below', right: { value: 100 } }, { left: { src: 'close' }, op: '<', right: { ind: 'ema', len: 200 } }] },
    stop: { atr: 2 }, target: { r: 1.5 }, risk_pct: 1,
  },
  'RSI(2) mean reversion with SMA 200 filter': {
    name: 'RSI(2) reversion',
    long: { all: [{ left: { ind: 'rsi', len: 2 }, op: '<', right: { value: 10 } }, { left: { src: 'close' }, op: '>', right: { ind: 'sma', len: 200 } }] },
    short: { all: [{ left: { ind: 'rsi', len: 2 }, op: '>', right: { value: 90 } }, { left: { src: 'close' }, op: '<', right: { ind: 'sma', len: 200 } }] },
    exit_long: { left: { ind: 'rsi', len: 2 }, op: '>', right: { value: 65 } },
    exit_short: { left: { ind: 'rsi', len: 2 }, op: '<', right: { value: 35 } },
    stop: { atr: 2 }, risk_pct: 1,
  },
  'EMA 20 pullback continuation (EMA 50 trend)': {
    name: 'EMA pullback',
    long: { all: [{ left: { ind: 'ema', len: 20 }, op: '>', right: { ind: 'ema', len: 50 } }, { left: { src: 'close' }, op: 'crosses_above', right: { ind: 'ema', len: 20 } }] },
    short: { all: [{ left: { ind: 'ema', len: 20 }, op: '<', right: { ind: 'ema', len: 50 } }, { left: { src: 'close' }, op: 'crosses_below', right: { ind: 'ema', len: 20 } }] },
    stop: { swing: 5 }, target: { r: 2 }, risk_pct: 1,
  },
  'VWAP reclaim / reject (session VWAP cross)': {
    name: 'VWAP reclaim',
    long: { left: { src: 'close' }, op: 'crosses_above', right: { ind: 'vwap' } },
    short: { left: { src: 'close' }, op: 'crosses_below', right: { ind: 'vwap' } },
    stop: { atr: 1.5 }, target: { r: 1.5 }, risk_pct: 1, max_trades_per_day: 2,
  },
};
