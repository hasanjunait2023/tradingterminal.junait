# Alerts catalog (Boss order 2026-12-24: alert everywhere possible)

Research basis: TradingView (price / technical indicator+strategy+drawing / multi-condition /
watchlist; crossing, channel enter-exit, moving %; trigger once/per-bar/per-minute; expiry),
ATAS/Bookmap (orderflow absorption, DOM wall, HVN), MT5/cTrader (spread, position, news, session).
Alerts only notify, never execute. New alerts start **paused (OFF)**; Boss resumes to enable.
Sound stays as set in app menu (off by default).

| Where | Alert | Entry point |
|---|---|---|
| Price | cross above/below, >, < | right-click chart, Alerts > Price |
| Drawing | trendline/hline/ray cross; touch within tolerance | select drawing, right-click chart (opens Drawing), Alerts > Drawing |
| Channel/rectangle levels | enter / exit / inside / outside | Alerts > Channel |
| Indicator | RSI/EMA/SMA/ATR + multi-condition AND/OR (2-3+ indicators, session) | Alerts > Conditions / RSI / EMA cross |
| Move | % move up/down/either over N bars | Alerts > % move |
| Volume | spike vs average | Alerts > Volume spike |
| Session | in-session condition; session open/close edge (Sydney/Tokyo/London/New York) | Conditions row / Session open-close |
| Time | UTC HH:MM | Alerts > Time |
| Signals | Seating GO for symbol | Alerts > Event |
| News | high-impact within N minutes | Alerts > Event |
| Position | near SL / near TP within % | Alerts > Event |
| Spread | at/above N pips (context feed) | Alerts > Event |
| Orderflow | absorption / HVN / DOM wall / delta / CVD at/above (context feed) | Alerts > Event |
| Advanced | full condition JSON | Alerts > Advanced JSON |

Honest limits: spread/orderflow event alerts evaluate when the engine context supplies those
metrics (no context = never fires, never guessed); position proximity uses open-price distance
still to travel; watchlist-wide single alert = create per symbol (queue candidate).
