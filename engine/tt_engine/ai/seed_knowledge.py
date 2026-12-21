"""Built-in knowledge base documents, seeded on first run.

Each entry has a stable key and a version. Seeding is idempotent: a document Junait edited is never
overwritten, a document he deleted is never brought back, and an untouched one is refreshed when its
version here goes up. Numbers that depend on his live account (spreads, swaps, stop-out level) are
deliberately not hard-coded: the documents say where to check them.
"""
from __future__ import annotations

from typing import Any

SEED_DOCS: list[dict[str, Any]] = [
    {
        "key": "risk-rules", "version": 1, "kind": "rules", "pinned": True,
        "title": "Junait's risk rules (hard limits)",
        "tags": ["risk", "rules", "position-size", "drawdown"],
        "body": """# Risk rules

These are Junait's own rules. The engine enforces them on every order (manual, one-click and accepted AI
proposals); the AI must never suggest a way around them.

- **Risk per trade: 1% of equity** at most. Position size comes from the distance between entry and stop loss,
  so the money lost if the SL is hit is at most 1% of equity. Smaller is fine; larger is never allowed.
- **Daily loss limit: 5%** of the day's starting balance/equity. When the day's realised plus open loss reaches
  5%, the account is locked for new trades until the next trading day.
- **Maximum drawdown: 20%** from the equity peak. Reaching it locks the account.
- **Stop loss is required** on every trade. A proposal without an SL is refused.
- Total open risk across positions is capped by the engine (see the account's risk settings in the app).
- Optional protections that can be switched on per account: pause after N losing trades in a row and a cooldown
  on a symbol after a loss.

How the AI uses this:
1. Always size from the SL with the engine (`propose_trade` shows the size and whether the risk engine allows it).
2. Before proposing, check the room left today with `get_account_state`.
3. Never propose moving an SL further away to "give it room"; that raises the risk above the plan.
4. If a rule would block a trade, say so plainly and do not look for another route.
""",
    },
    {
        "key": "pip-convention", "version": 1, "kind": "rules", "pinned": False,
        "title": "Pips, points and pip value convention",
        "tags": ["pips", "points", "xauusd", "forex", "position-size"],
        "body": """# Pip convention used in this terminal

- Forex pairs quoted with **5 digits** (EURUSD 1.08452) or **3 digits** for JPY pairs (USDJPY 151.234):
  **1 pip = 10 points**. The last digit is a point (a "pipette").
- **XAUUSD (gold), 2 digits**: **$1.00 move = 10 pips**, so 1 pip = $0.10 = 10 points of $0.01.
- Other symbols (indices, oil, crypto) default to **1 pip = 1 point** unless the instrument says otherwise.
- Pip value and margin depend on the contract size and tick value of the broker's symbol: always take them from
  the engine (`/plan`, the order form, or `propose_trade`'s size), never from memory.

Examples (illustrative, check live values):
- EURUSD from 1.08450 to 1.08650 is 20 pips (200 points).
- XAUUSD from 2650.00 to 2655.00 is 50 pips.
""",
    },
    {
        "key": "exness-costs", "version": 1, "kind": "broker", "pinned": False,
        "title": "Exness trading costs and account notes",
        "tags": ["exness", "spread", "swap", "commission", "stop-out", "server-time"],
        "body": """# Exness: costs and account notes

Junait trades on **Exness Pro** (and Standard for some accounts). Points to remember:

- **Spread is the main cost** on Standard and Pro accounts (they have no separate commission). Raw Spread and
  Zero accounts charge a commission per lot instead of a wider spread. The live spread is in the quote
  (`get_quote`); it widens around rollover, news and on thin markets, especially on gold and crypto.
- **Swaps** (overnight financing) are charged or paid on positions held past the daily rollover. Exness offers
  swap-free status on many instruments for eligible accounts; whether it applies is shown per symbol in the
  account's contract specifications.
- **Triple swap on Wednesday** for most FX and metals (it covers the weekend); some instruments differ (check
  the symbol's specification).
- **Server time is UTC+0** on Exness (prop firm MT5 servers are often UTC+2/UTC+3; check each).
- **Stop-out and margin call levels vary by account type and equity**. The exact numbers must be checked in his
  own account (Personal Area or the MT5 terminal), not assumed.
- Leverage and margin requirements can change around news and weekends for some instruments.

The AI must not quote exact spreads, swaps, commissions or stop-out levels from this document: take live values
from the tools or tell Junait to check them in his account.
""",
    },
    {
        "key": "methodology", "version": 1, "kind": "methodology", "pinned": False,
        "title": "Analysis methodology (top-down)",
        "tags": ["methodology", "top-down", "bias", "liquidity", "sessions", "entry"],
        "body": """# How the assistant analyses a market

Like an experienced discretionary trader, top-down:

1. **Higher-timeframe bias** (D1/H4): market structure (higher highs/lows or lower), last break of structure
   (BOS) or change of character (CHoCH), position relative to EMA 200.
2. **Key levels and liquidity**: support/resistance zones, equal highs/lows (resting liquidity), swing highs and
   lows, fair value gaps, previous day/week highs and lows, volume profile POC/VAH/VAL where available.
3. **Session context and news risk**: Asia/London/New York ranges; high-impact news on the economic calendar
   (stand aside or reduce size close to it).
4. **Lower-timeframe trigger**: M15/M5 confirmation such as a break and retest, a liquidity sweep followed by a
   CHoCH, or an EMA 9/15 cross in the direction of the HTF bias.
5. **Plan**: entry, stop loss beyond the invalidation point, take profit at the next liquidity/level; R:R of at
   least 1.5-2. Size comes from the risk engine (1% max).
6. **Draw** the levels and the plan on the chart, then **propose** the trade if there is a valid setup.

If the timeframes disagree, say so and prefer no trade. Every number comes from a tool result.
""",
    },
    {
        "key": "prop-firm-rules", "version": 1, "kind": "prop", "pinned": False,
        "title": "Prop firm rule types (what to check per firm)",
        "tags": ["prop", "funded", "challenge", "daily-loss", "max-loss", "consistency", "news"],
        "body": """# Prop firm rules: the usual types

Every firm words these differently. Always read the firm's current rules page and the account's dashboard; the
engine's prop settings (daily/max loss, static or trailing, buffer) must match them.

- **Daily loss limit basis**: measured from the day's starting **balance**, starting **equity**, or the higher of
  the two; reset time is the firm's server midnight (often UTC+2/UTC+3), not Dhaka time. Open (floating) losses
  usually count.
- **Maximum loss**: **static** (fixed from the initial balance) or **trailing** (follows the equity or balance high,
  sometimes locking at the initial balance once in profit). Trailing on equity is the strictest.
- **Profit target** for each phase, minimum trading days, and sometimes a time limit.
- **News restrictions**: no opening/closing within a window (for example a few minutes) around high-impact news
  on funded accounts at some firms; some forbid holding through news.
- **Consistency rules**: no single day may make more than a set share of total profit, or lot sizes must stay
  within a range of the average.
- **Other common rules**: weekend holding, maximum lots or positions, no hedging across accounts, no copy trading
  between people, EA/HFT restrictions, inactivity limits.

The assistant keeps a buffer: stop well before the firm's limit (the engine's prop buffer), and never treats an
unknown rule as allowed.
""",
    },
    {
        "key": "tradingview-setup", "version": 1, "kind": "strategy", "pinned": False,
        "title": "Junait's TradingView chart setup and GS14 strategy",
        "tags": ["tradingview", "ema", "ut-bot", "sessions", "liquidity", "volume-profile", "gs14", "strategy"],
        "body": """# Chart setup (from his TradingView layout)

Indicators he keeps on the chart (this terminal has its own versions of them):
- **EMA 9, EMA 15 and EMA 200**. The 9/15 cross is the short-term momentum trigger; EMA 200 is the trend filter
  (longs above, shorts below).
- **MTF EMA 200 alignment**: price relative to EMA 200 on several timeframes (M5, M15, H1, H4); trade only when the
  higher timeframes agree.
- **UT Bot** style ATR trailing stop for trend direction and trailing exits.
- **Sessions**: Asia, London and New York boxes; London open and the NY overlap are the main windows.
- **Liquidity swings**: swing highs/lows marked as liquidity pools that price tends to sweep.
- **Volume profile**: POC, value area high/low of the session or visible range.

# GS14: volume profile breakout-retest strategy

1. Build the volume profile of the prior range/session; mark POC, VAH and VAL.
2. Wait for a **breakout** close outside the value area (above VAH for longs, below VAL for shorts) in the
   direction of the HTF bias (EMA 200 / MTF alignment).
3. Wait for the **retest** of the broken edge (VAH/VAL) with a rejection on the lower timeframe (wick, engulfing,
   or EMA 9/15 cross back in the trade direction).
4. **SL** beyond the retest swing (or back inside the value area past the POC if tighter structure is missing).
5. **TP** at the next liquidity pool or 2R, partial at 1R optional; trail with UT Bot.
6. Skip if high-impact news is close, if the breakout candle is unusually large (late entry), or if the HTF
   timeframes disagree.

Exact parameters (profile length, retest tolerance, ATR multiples) should come from his own notes or a backtest,
not be assumed.
""",
    },
]
