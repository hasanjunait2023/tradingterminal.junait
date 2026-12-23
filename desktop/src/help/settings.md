# Settings and risk

> সংক্ষেপে: ⚙ থেকে অ্যাকাউন্ট, রিস্ক নিয়ম, নোটিফিকেশন, ব্যাকআপ। সীমা ১% প্রতি ট্রেড, ৫% দৈনিক, ২০% সর্বোচ্চ ড্রডাউন; অ্যাপ শুধু আরো কড়া করতে পারে। MT5-এর নিজের AI ট্রেডিং ও MCP সার্ভার বন্ধ রাখুন।

⚙ in the top bar.

## Accounts
Add an MT5 account (name, demo/live/prop, server, login, password, the portable terminal64.exe path, a symbol map for
suffixes such as `XAUUSD=XAUUSDm`) or the Exness Trader API. Saving connects it at once; Edit, Reconnect, Disable and
Remove work while the app runs and ask first if something is open. Start with an Exness **demo** account. Passwords and
keys go to Windows Credential Manager.

## Risk rules
Ceilings: 1% per trade, 5% daily, 20% maximum drawdown (`risk_ceiling` in settings.json). The app can only tighten an
account: lower the limits, pause after N losses in a row, block a symbol for some minutes after a loss, the exposure
guard, and the news lock. Nothing can go looser than the ceiling.

## Notifications
In the app and on Telegram: margin level, drawdown and daily-loss warnings, locks, the broker connection down and back,
a position without a stop loss, guard actions and trade-manager failures, each once per cooldown. Telegram needs the
bot token (typed once by you) and your chat id. The setup checklist has a **Send test** button.

## Backups
The journal database and settings.json are copied and checked every night; the newest are kept. Back up now and
Restore (with a typed confirm) are PC-only.

## Window
Closing the window keeps the engine and every protection running in the tray. Quit lists what is open and asks first.

## MT5's own AI Assistant
In every MT5 terminal: Tools > Options > MCP: untick "Enable internal server"; AI Assistant: no trading. Its tools can
trade around this terminal's risk engine. Then run `python -m tt_engine.doctor --ack-mt5-ai`.

## Disk encryption and updates
The journal database is plain SQLite, so keep the drive encrypted (BitLocker, or Device Encryption on Windows Home).
Update with `scripts\update.ps1`: it backs up first and refuses while positions or orders are open.

See also: [Order form](help:order), [AI settings](help:ai).
