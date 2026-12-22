# Interface design: tokens and rules

The terminal is a tool you look at for hours, so the chrome stays quiet and the numbers carry the colour.
Screens before and after the clean-up pass: `docs/screens/before/` and `docs/screens/after/`.
The working token/component system and its audit live in `docs/DESIGN-SYSTEM.md` (2026-12-23); where the two differ, that file wins.

## Direction
- Product: a personal trading terminal for charts, orders, risk, journal and AI on one Windows PC.
- Character: calm, exact, dense.
- World: a trading desk at night: dark graphite screens, figures in columns, a red line that means real money.
- Moments: the chart, the order form quotes and the P/L figures. Nothing else is coloured.
- Signature: the thin account frame on the order form (none for demo, amber for prop, red for real money).

## Tokens (`desktop/src/styles.css`, top of the file)
Every colour in the CSS comes from these. Light theme is the same names under `:root[data-theme="light"]`.

| Token | Dark | Light | Use |
| --- | --- | --- | --- |
| `--bg` | #0f1012 | #f1f2f4 | chrome: top bar, status bar, tab strips, gaps |
| `--panel` | #151619 | #ffffff | panels; matches the Vela chart canvas |
| `--raised` | #1c1d21 | #f5f6f8 | inputs, buttons, cards, menus |
| `--hover` | #25272c | #eceef1 | hover, selected row, pressed toggle |
| `--line` / `--line-soft` / `--line-strong` | #27292e / #1d1f23 / #3a3d44 | #e1e3e8 / #eff0f3 / #c4c8d0 | hairlines, row separators, hovered borders |
| `--text` / `--text-2` / `--muted` | #e3e5e9 / #a7abb3 / #7f838c | #14161b / #4a4f5a / #6a6f7a | the three text roles |
| `--accent` / `--accent-text` | #2f6feb / #6e9fff | #2962ff / #1f53db | primary action, Buy, selection; as fill / as text |
| `--good` / `--bad` | #16a58c / #f23645 | #067d69 / #d9283a | profit and loss, up and down, errors |
| `--sell-fill` | #d93040 | #d9283a | Sell button fill (white text at 4.5:1) |
| `--warn` | #e2a03a | #a86400 | warnings, prop-firm accounts, replay |
| `--r-sm` `--r` `--r-lg` `--r-xl` | 4 6 8 10 px | | tags, controls, cards, dialogs |

Dockview's own themes (`dockview-theme-abyss`, `dockview-theme-light`) are overridden with the same tokens, so panel
tabs, gaps and the chart share one surface.

## Rules
- Spacing on a 4px grid. Controls about 26px tall (32px in the top bar), table rows 4px 8px padding, panel padding 8 to 12.
- One accent. It marks the primary button, Buy, the active panel tab (2px line) and the selection. Never decoration.
- Red and green only for profit, loss, direction and errors. Buy is the accent, Sell is red, as in Exness and TradingView.
- Borders over shadows. Shadows only on things that float: menus, dialogs, toasts.
- Numbers use tabular figures everywhere and one format (`10,000.00`).
- Weights 400 to 600, sentence case, no uppercase tracked labels, no italic for emphasis.
- Icons: line icons from one set (`desktop/src/panels/Icon.tsx`, Lucide paths), 16px, stroke 1.6, colour of the text.
  No emoji in the interface. Media glyphs (play, pause) and close crosses stay as text.
- Motion: colour and background changes of 120ms on hover, a 0.98 press, one easing curve. Nothing loops except
  the recording dot, which is live.
- Base controls (`button`, `input`, `select`, `textarea`) sit at zero specificity (`:where`), so any panel rule wins.
- Canvases (order flow, multi-venue, Pine editor, equity curves) use the same graphite values written as literals.

## Credits
The clean-up followed the unslop method by Damir Sokolovsky ([@heydamir](https://x.com/heydamir),
github.com/heydamir/unslop), licensed CC BY 4.0: audit the signs, set a direction from the product, then fix spacing,
colour, icons, copy, type, layout, details and motion in that order. Icon paths are from Lucide (ISC licence).
