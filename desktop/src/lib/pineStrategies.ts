// Classic strategy library (trend, breakout, reversal, candles), written for this app from the
// textbook rules of each idea. Every one sizes by risk % with a stop, like the other templates.
import type { PineTemplate } from './pineLibrary.ts';

const header = (title: string) => `//@version=5
strategy("${title}", overlay=true, initial_capital=10000, default_qty_type=strategy.fixed, commission_type=strategy.commission.cash_per_contract, commission_value=0, pyramiding=0)
riskPct = input.float(1.0, "Risk % per trade", minval=0.1, maxval=5)
qtyFor(entry, stop) =>
    dist = math.abs(entry - stop)
    dist > 0 ? strategy.equity * riskPct / 100 / dist / syminfo.pointvalue : 0
a = ta.atr(14)
atrStop = input.float(2.0, "ATR stop")
goLong() =>
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
goShort() =>
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`;

const S = (id: string, group: string, name: string, body: string): PineTemplate => ({ id, name: `${group}: ${name}`, kind: 'strategy', source: header(name) + body });

export const CLASSIC_STRATEGIES: PineTemplate[] = [
  // ----- trend -----
  S('ma-price-cross', 'Trend', 'Price and moving average cross', `
len = input.int(50, "MA length")
confirm = input.int(1, "Bars to confirm", minval=1)
m = ta.sma(close, len)
plot(m, "MA", color.orange)
above = math.sum(close > m ? 1 : 0, confirm) == confirm
below = math.sum(close < m ? 1 : 0, confirm) == confirm
if above and not above[1]
    goLong()
if below and not below[1]
    goShort()
`),
  S('psar', 'Trend', 'Parabolic SAR flip', `
start = input.float(0.02, "Start")
inc = input.float(0.02, "Increment")
mx = input.float(0.2, "Max")
sar = ta.sar(start, inc, mx)
plot(sar, "SAR", color.purple, style=plot.style_circles)
if close > sar and close[1] <= sar[1]
    strategy.entry("L", strategy.long, qty=qtyFor(close, sar))
if close < sar and close[1] >= sar[1]
    strategy.entry("S", strategy.short, qty=qtyFor(close, sar))
`),
  S('momentum', 'Trend', 'Momentum breakout', `
len = input.int(12, "Momentum length")
mom0 = ta.mom(close, len)
mom1 = ta.mom(mom0, 1)
if mom0 > 0 and mom1 > 0
    strategy.entry("L", strategy.long, qty=qtyFor(high, high - atrStop * a), stop=high + syminfo.mintick)
else
    strategy.cancel("L")
if mom0 < 0 and mom1 < 0
    strategy.entry("S", strategy.short, qty=qtyFor(low, low + atrStop * a), stop=low - syminfo.mintick)
else
    strategy.cancel("S")
strategy.exit("L x", "L", stop=strategy.position_avg_price - atrStop * a)
strategy.exit("S x", "S", stop=strategy.position_avg_price + atrStop * a)
`),
  S('rating', 'Trend', 'Technical rating with ATR stop', `
v(m) => close > m ? 1 : -1
score = v(ta.ema(close, 10)) + v(ta.sma(close, 10)) + v(ta.ema(close, 20)) + v(ta.sma(close, 20)) + v(ta.ema(close, 30)) + v(ta.sma(close, 30)) + v(ta.ema(close, 50)) + v(ta.sma(close, 50)) + v(ta.ema(close, 100)) + v(ta.sma(close, 100)) + v(ta.ema(close, 200)) + v(ta.sma(close, 200))
r = ta.rsi(close, 14)
[mLine, sLine, _] = ta.macd(close, 12, 26, 9)
osc = (mLine > sLine ? 1 : -1) + (r < 30 and r > r[1] ? 1 : r > 70 and r < r[1] ? -1 : 0)
rating = (score / 12 + osc / 2) / 2
plotchar(rating, "Rating", "", location.top)
if rating > 0.5 and strategy.position_size <= 0
    goLong()
if rating < -0.5 and strategy.position_size >= 0
    goShort()
`),
  // ----- breakout -----
  S('price-channel', 'Breakout', 'Price channel', `
len = input.int(20, "Channel length")
hi = ta.highest(high, len)
lo = ta.lowest(low, len)
plot(hi, "Upper", color.teal)
plot(lo, "Lower", color.teal)
if strategy.position_size <= 0
    strategy.entry("L", strategy.long, qty=qtyFor(hi, lo), stop=hi + syminfo.mintick)
if strategy.position_size >= 0
    strategy.entry("S", strategy.short, qty=qtyFor(lo, hi), stop=lo - syminfo.mintick)
`),
  S('keltner', 'Breakout', 'Keltner channel breakout', `
len = input.int(20, "Length")
mult = input.float(2.0, "ATR multiple")
mid = ta.ema(close, len)
rng = ta.atr(len)
up = mid + mult * rng
dn = mid - mult * rng
plot(up, "Upper", color.blue)
plot(mid, "Basis", color.gray)
plot(dn, "Lower", color.blue)
if ta.crossover(close, up)
    goLong()
if ta.crossunder(close, dn)
    goShort()
`),
  S('volty', 'Breakout', 'Volatility expansion from the close', `
len = input.int(5, "ATR length")
mult = input.float(0.75, "Multiple")
d = ta.sma(ta.tr, len) * mult
if not na(d)
    strategy.entry("L", strategy.long, qty=qtyFor(close + d, close - d), stop=close + d)
    strategy.entry("S", strategy.short, qty=qtyFor(close - d, close + d), stop=close - d)
`),
  S('adx-breakout', 'Breakout', 'Quiet market range breakout (ADX)', `
box = input.int(20, "Range length")
adxMax = input.int(18, "ADX below")
[_, _, adx] = ta.dmi(14, 14)
hi = ta.highest(high, box)
lo = ta.lowest(low, box)
quiet = adx < adxMax
if quiet and close > hi[1] and strategy.position_size == 0
    strategy.entry("L", strategy.long, qty=qtyFor(close, lo))
    strategy.exit("L x", "L", stop=lo, limit=close + 2 * (close - lo))
if quiet and close < lo[1] and strategy.position_size == 0
    strategy.entry("S", strategy.short, qty=qtyFor(close, hi))
    strategy.exit("S x", "S", stop=hi, limit=close - 2 * (hi - close))
`),
  S('pivot-reversal', 'Breakout', 'Swing pivot breakout', `
left = input.int(4, "Left bars")
right = input.int(2, "Right bars")
ph = ta.pivothigh(high, left, right)
pl = ta.pivotlow(low, left, right)
var float lastHigh = na
var float lastLow = na
if not na(ph)
    lastHigh := ph
if not na(pl)
    lastLow := pl
if not na(lastHigh) and not na(lastLow)
    strategy.entry("L", strategy.long, qty=qtyFor(lastHigh, lastLow), stop=lastHigh + syminfo.mintick)
    strategy.entry("S", strategy.short, qty=qtyFor(lastLow, lastHigh), stop=lastLow - syminfo.mintick)
`),
  S('gap-follow', 'Breakout', 'Gap continuation', `
gapUp = open > high[1]
gapDn = open < low[1]
if gapUp and strategy.position_size == 0
    strategy.entry("L", strategy.long, qty=qtyFor(close, low[1]))
    strategy.exit("L x", "L", stop=low[1], limit=close + 2 * (close - low[1]))
if gapDn and strategy.position_size == 0
    strategy.entry("S", strategy.short, qty=qtyFor(close, high[1]))
    strategy.exit("S x", "S", stop=high[1], limit=close - 2 * (high[1] - close))
`),
  // ----- reversal -----
  S('stoch-slow', 'Reversal', 'Slow stochastic cross in extremes', `
k = ta.sma(ta.stoch(close, high, low, 14), 3)
d = ta.sma(k, 3)
if ta.crossover(k, d) and k < 20
    goLong()
if ta.crossunder(k, d) and k > 80
    goShort()
`),
  S('bb-revert', 'Reversal', 'Bollinger band re-entry', `
len = input.int(20, "Length")
mult = input.float(2.0, "StdDev")
side = input.string("Both", "Direction", options=["Both", "Long only", "Short only"])
[mid, up, dn] = ta.bb(close, len, mult)
plot(up, "Upper", color.blue)
plot(mid, "Basis", color.gray)
plot(dn, "Lower", color.blue)
if ta.crossover(close, dn) and side != "Short only" and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=mid)
if ta.crossunder(close, up) and side != "Long only" and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=mid)
`),
  S('pivot-extension', 'Reversal', 'Confirmed swing reversal', `
left = input.int(4, "Left bars")
right = input.int(2, "Right bars")
ph = ta.pivothigh(high, left, right)
pl = ta.pivotlow(low, left, right)
if not na(pl) and strategy.position_size == 0
    strategy.entry("L", strategy.long, qty=qtyFor(close, pl))
    strategy.exit("L x", "L", stop=pl, limit=close + 2 * (close - pl))
if not na(ph) and strategy.position_size == 0
    strategy.entry("S", strategy.short, qty=qtyFor(close, ph))
    strategy.exit("S x", "S", stop=ph, limit=close - 2 * (ph - close))
`),
  // ----- candles -----
  S('outside-bar', 'Candles', 'Outside bar direction', `
outside = high > high[1] and low < low[1]
if outside and close > open and strategy.position_size == 0
    strategy.entry("L", strategy.long, qty=qtyFor(close, low))
    strategy.exit("L x", "L", stop=low, limit=close + 2 * (close - low))
if outside and close < open and strategy.position_size == 0
    strategy.entry("S", strategy.short, qty=qtyFor(close, high))
    strategy.exit("S x", "S", stop=high, limit=close - 2 * (high - close))
`),
  S('bar-up-dn', 'Candles', 'Gap-and-go candle', `
up = close > open and open > close[1]
dn = close < open and open < close[1]
if up
    goLong()
if dn
    goShort()
`),
  S('consecutive', 'Candles', 'Consecutive closes', `
n = input.int(3, "Closes in a row")
ups = math.sum(close > close[1] ? 1 : 0, n)
dns = math.sum(close < close[1] ? 1 : 0, n)
if ups == n and strategy.position_size <= 0
    goLong()
if dns == n and strategy.position_size >= 0
    goShort()
`),
  // ----- the multi-timeframe EMA workflow -----
  S('mtf-ema-915', 'Trend', 'EMA 9/15 cross aligned with 1h and 15m EMA 200', `
htf1 = input.timeframe("60", "Higher timeframe 1")
htf2 = input.timeframe("15", "Higher timeframe 2")
rr = input.float(2.0, "Target R")
fast = ta.ema(close, 9)
slow = ta.ema(close, 15)
e200 = ta.ema(close, 200)
h1 = request.security(syminfo.tickerid, htf1, ta.ema(close, 200)[1], lookahead=barmerge.lookahead_on)
h2 = request.security(syminfo.tickerid, htf2, ta.ema(close, 200)[1], lookahead=barmerge.lookahead_on)
plot(fast, "EMA 9", color.yellow)
plot(slow, "EMA 15", color.orange)
plot(e200, "EMA 200", color.blue, 2)
bull = close > e200 and close > h1 and close > h2
bear = close < e200 and close < h1 and close < h2
if ta.crossover(fast, slow) and bull and strategy.position_size == 0
    stop = math.min(low, close - atrStop * a)
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + rr * (close - stop))
if ta.crossunder(fast, slow) and bear and strategy.position_size == 0
    stop = math.max(high, close + atrStop * a)
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - rr * (stop - close))
`),
  S('atr-trail', 'Trend', 'ATR trailing stop flip (UT Bot style)', `
key = input.float(1.0, "Key value")
per = input.int(10, "ATR period")
loss = key * ta.atr(per)
var float ts = na
prevTs = nz(ts[1], close - loss)
ts := close > prevTs and close[1] > prevTs ? math.max(prevTs, close - loss) : close < prevTs and close[1] < prevTs ? math.min(prevTs, close + loss) : close > prevTs ? close - loss : close + loss
plot(ts, "Trailing stop", close > ts ? color.green : color.red)
if ta.crossover(close, ts)
    strategy.entry("L", strategy.long, qty=qtyFor(close, ts))
if ta.crossunder(close, ts)
    strategy.entry("S", strategy.short, qty=qtyFor(close, ts))
`),
  // ----- more classics (2026-12-23): each with an explicit stop exit, no lookahead -----
  S('ichimoku-cloud', 'Trend', 'Ichimoku cloud breakout', `
tenkanLen = input.int(9, "Tenkan length")
kijunLen = input.int(26, "Kijun length")
senkouLen = input.int(52, "Senkou B length")
rr = input.float(2.0, "Target R")
mid(len) => (ta.highest(high, len) + ta.lowest(low, len)) / 2
tenkan = mid(tenkanLen)
kijun = mid(kijunLen)
senkouA = (tenkan + kijun) / 2
senkouB = mid(senkouLen)
// the cloud under the current bar was plotted from values 26 bars ago: no lookahead
cloudTop = math.max(senkouA[26], senkouB[26])
cloudBot = math.min(senkouA[26], senkouB[26])
plot(tenkan, "Tenkan", color.blue)
plot(kijun, "Kijun", color.red)
plot(senkouA, "Senkou A", color.green, offset=26)
plot(senkouB, "Senkou B", color.orange, offset=26)
var float longStop = na
var float shortStop = na
if ta.crossover(close, cloudTop) and tenkan > kijun and strategy.position_size == 0
    longStop := math.min(cloudBot, close - atrStop * a)
    strategy.entry("L", strategy.long, qty=qtyFor(close, longStop))
    strategy.exit("L x", "L", stop=longStop, limit=close + rr * (close - longStop))
if ta.crossunder(close, cloudBot) and tenkan < kijun and strategy.position_size == 0
    shortStop := math.max(cloudTop, close + atrStop * a)
    strategy.entry("S", strategy.short, qty=qtyFor(close, shortStop))
    strategy.exit("S x", "S", stop=shortStop, limit=close - rr * (shortStop - close))
`),
  S('ema-pullback', 'Trend', 'EMA pullback continuation', `
fastLen = input.int(20, "Fast EMA")
slowLen = input.int(50, "Slow EMA")
adxMin = input.int(20, "ADX at least")
rr = input.float(2.0, "Target R")
fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
[_, _, adx] = ta.dmi(14, 14)
plot(fast, "Fast EMA", color.orange)
plot(slow, "Slow EMA", color.blue)
trendUp = fast > slow and close > slow and adx >= adxMin
trendDn = fast < slow and close < slow and adx >= adxMin
// price dipped to the fast EMA inside the trend and closes back through it
if trendUp and ta.crossover(close, fast) and strategy.position_size == 0
    stop = math.min(ta.lowest(low, 5), close - a)
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + rr * (close - stop))
if trendDn and ta.crossunder(close, fast) and strategy.position_size == 0
    stop = math.max(ta.highest(high, 5), close + a)
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - rr * (stop - close))
`),
  S('opening-range', 'Breakout', 'Opening range breakout (UTC)', `
startHour = input.int(13, "Range start hour UTC")
rangeMins = input.int(30, "Range minutes", minval=5)
endHour = input.int(20, "Close all hour UTC")
mins = hour(time, "UTC") * 60 + minute(time, "UTC")
dayKey = dayofmonth(time, "UTC") + month(time, "UTC") * 32
var int lastDay = na
var float rHi = na
var float rLo = na
var bool traded = false
if dayKey != lastDay
    lastDay := dayKey
    rHi := na
    rLo := na
    traded := false
inRange = mins >= startHour * 60 and mins < startHour * 60 + rangeMins
if inRange
    rHi := na(rHi) ? high : math.max(rHi, high)
    rLo := na(rLo) ? low : math.min(rLo, low)
plot(rHi, "Range high", color.teal, style=plot.style_linebr)
plot(rLo, "Range low", color.teal, style=plot.style_linebr)
afterRange = mins >= startHour * 60 + rangeMins and mins < endHour * 60
if afterRange and not traded and strategy.position_size == 0 and not na(rHi) and close > rHi
    traded := true
    strategy.entry("L", strategy.long, qty=qtyFor(close, rLo))
    strategy.exit("L x", "L", stop=rLo, limit=close + (rHi - rLo))
if afterRange and not traded and strategy.position_size == 0 and not na(rLo) and close < rLo
    traded := true
    strategy.entry("S", strategy.short, qty=qtyFor(close, rHi))
    strategy.exit("S x", "S", stop=rHi, limit=close - (rHi - rLo))
if mins >= endHour * 60
    strategy.close_all("Session end")
`),
  S('obv-breakout', 'Breakout', 'Price breakout confirmed by OBV (tick volume on FX)', `
len = input.int(20, "Channel length")
rr = input.float(2.0, "Target R")
hi = ta.highest(high, len)[1]
lo = ta.lowest(low, len)[1]
obv = ta.obv
obvTrend = ta.ema(obv, len)
plot(hi, "Upper", color.teal)
plot(lo, "Lower", color.teal)
if close > hi and obv > obvTrend and obv > obv[1] and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + rr * (close - stop))
if close < lo and obv < obvTrend and obv < obv[1] and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - rr * (stop - close))
`),
  S('bb-keltner-squeeze', 'Breakout', 'Bollinger inside Keltner squeeze breakout', `
len = input.int(20, "Length")
bbMult = input.float(2.0, "BB StdDev")
kcMult = input.float(1.5, "Keltner ATR multiple")
rr = input.float(2.0, "Target R")
[mid, up, dn] = ta.bb(close, len, bbMult)
kMid = ta.ema(close, len)
kUp = kMid + kcMult * ta.atr(len)
kDn = kMid - kcMult * ta.atr(len)
squeeze = up < kUp and dn > kDn
fired = squeeze[1] and not squeeze
plot(up, "BB upper", color.blue)
plot(dn, "BB lower", color.blue)
plot(kMid, "Keltner mid", color.gray)
bgcolor(squeeze ? color.new(color.orange, 90) : na, title="Squeeze")
if fired and close > kMid and close > up[1] and strategy.position_size == 0
    stop = math.min(dn, close - atrStop * a)
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + rr * (close - stop))
if fired and close < kMid and close < dn[1] and strategy.position_size == 0
    stop = math.max(up, close + atrStop * a)
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - rr * (stop - close))
`),
  S('vwap-reversion', 'Reversal', 'Session VWAP band re-entry', `
mult = input.float(2.0, "Band stdev")
[v, up, dn] = ta.vwap(hlc3, timeframe.change("D"), mult)
plot(v, "VWAP", color.orange, 2)
plot(up, "Upper band", color.gray)
plot(dn, "Lower band", color.gray)
// stretched past the band, then closes back inside: fade toward VWAP
if not na(v) and ta.crossover(close, dn) and close < v and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=v)
if not na(v) and ta.crossunder(close, up) and close > v and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=v)
`),
  S('cci-reversion', 'Reversal', 'CCI extreme re-entry with trend filter', `
len = input.int(20, "CCI length")
level = input.int(100, "Extreme level")
useTrend = input.bool(true, "EMA 200 trend filter")
rr = input.float(1.5, "Target R")
c = ta.cci(close, len)
trend = ta.ema(close, 200)
plot(trend, "EMA 200", color.gray)
if ta.crossover(c, -level) and (not useTrend or close > trend) and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=close + rr * (close - stop))
if ta.crossunder(c, level) and (not useTrend or close < trend) and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=close - rr * (stop - close))
`),
  S('rsi2-reversion', 'Reversal', 'RSI(2) mean reversion with SMA 200 filter', `
len = input.int(2, "RSI length")
loLevel = input.int(10, "Buy below")
hiLevel = input.int(90, "Sell above")
exitLong = input.int(65, "Exit long above")
exitShort = input.int(35, "Exit short below")
r = ta.rsi(close, len)
trend = ta.sma(close, 200)
plot(trend, "SMA 200", color.gray)
if r < loLevel and close > trend and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if r > hiLevel and close < trend and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
if strategy.position_size > 0 and r > exitLong
    strategy.close("L", "RSI recovered")
if strategy.position_size < 0 and r < exitShort
    strategy.close("S", "RSI recovered")
`),
  // ----- classic oscillator / trend families (textbook rules, own code) -----
  S('chaikin-oscillator', 'Trend', 'Chaikin oscillator zero cross', `
fast = input.int(3, "Fast EMA")
slow = input.int(10, "Slow EMA")
useTrend = input.bool(true, "EMA 200 trend filter")
ad = ta.accdist
co = ta.ema(ad, fast) - ta.ema(ad, slow)
trend = ta.ema(close, 200)
plot(trend, "EMA 200", color.gray)
if ta.crossover(co, 0) and (not useTrend or close > trend) and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if ta.crossunder(co, 0) and (not useTrend or close < trend) and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`),
  S('elder-impulse', 'Trend', 'Elder impulse turn (EMA slope + MACD histogram)', `
emaLen = input.int(13, "EMA length")
e = ta.ema(close, emaLen)
[_, _, hist] = ta.macd(close, 12, 26, 9)
plot(e, "EMA", color.orange)
green = e > e[1] and hist > hist[1]
red = e < e[1] and hist < hist[1]
if green and not green[1] and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if red and not red[1] and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
if strategy.position_size > 0 and not green
    strategy.close("L", "Impulse no longer green")
if strategy.position_size < 0 and not red
    strategy.close("S", "Impulse no longer red")
`),
  S('envelopes', 'Reversal', 'Envelopes band re-entry', `
len = input.int(20, "MA length")
pct = input.float(2.5, "Envelope %", minval=0.1, step=0.1)
basis = ta.sma(close, len)
up = basis * (1 + pct / 100)
dn = basis * (1 - pct / 100)
plot(basis, "Basis", color.gray)
plot(up, "Upper envelope", color.teal)
plot(dn, "Lower envelope", color.teal)
if ta.crossover(close, dn) and close < basis and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop, limit=basis)
if ta.crossunder(close, up) and close > basis and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop, limit=basis)
`),
  S('hull-cross', 'Trend', 'Hull moving average cross', `
fastLen = input.int(9, "Fast HMA")
slowLen = input.int(21, "Slow HMA")
fast = ta.hma(close, fastLen)
slow = ta.hma(close, slowLen)
plot(fast, "Fast HMA", color.blue)
plot(slow, "Slow HMA", color.orange)
if ta.crossover(fast, slow) and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if ta.crossunder(fast, slow) and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`),
  S('williams-r', 'Reversal', 'Williams %R extreme re-entry', `
len = input.int(14, "Length")
loLevel = input.int(-80, "Buy crossing up")
hiLevel = input.int(-20, "Sell crossing down")
useTrend = input.bool(true, "EMA 200 trend filter")
w = ta.wpr(len)
trend = ta.ema(close, 200)
plot(trend, "EMA 200", color.gray)
if ta.crossover(w, loLevel) and (not useTrend or close > trend) and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if ta.crossunder(w, hiLevel) and (not useTrend or close < trend) and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`),
  S('stoch-rsi', 'Reversal', 'Stochastic RSI cross in extremes', `
rsiLen = input.int(14, "RSI length")
stochLen = input.int(14, "Stochastic length")
smoothK = input.int(3, "K smoothing")
smoothD = input.int(3, "D smoothing")
r = ta.rsi(close, rsiLen)
k = ta.sma(ta.stoch(r, r, r, stochLen), smoothK)
d = ta.sma(k, smoothD)
if ta.crossover(k, d) and k < 20 and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if ta.crossunder(k, d) and k > 80 and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`),
  S('aroon-cross', 'Trend', 'Aroon up/down cross', `
len = input.int(25, "Length")
aroonUp = 100 * (len + ta.highestbars(high, len)) / len
aroonDn = 100 * (len + ta.lowestbars(low, len)) / len
if ta.crossover(aroonUp, aroonDn) and aroonUp > 50 and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if ta.crossunder(aroonUp, aroonDn) and aroonDn > 50 and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`),
  S('adx-di-cross', 'Trend', 'ADX directional cross with strength filter', `
len = input.int(14, "DI length")
adxLen = input.int(14, "ADX smoothing")
adxMin = input.int(20, "ADX above")
[diPlus, diMinus, adx] = ta.dmi(len, adxLen)
if ta.crossover(diPlus, diMinus) and adx > adxMin and strategy.position_size == 0
    stop = close - atrStop * a
    strategy.entry("L", strategy.long, qty=qtyFor(close, stop))
    strategy.exit("L x", "L", stop=stop)
if ta.crossunder(diPlus, diMinus) and adx > adxMin and strategy.position_size == 0
    stop = close + atrStop * a
    strategy.entry("S", strategy.short, qty=qtyFor(close, stop))
    strategy.exit("S x", "S", stop=stop)
`),
];
