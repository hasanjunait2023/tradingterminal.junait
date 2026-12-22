---
name: indicator-builder
description: Write a Pine Script v6 indicator, run it on the chart, fix errors and explain what it plots.
when_to_use: He asks for a new indicator, to change one, or to convert an idea into Pine.
tools: run_indicator, search_knowledge, get_bars
version: 1
---
# Indicator builder (Pine v6 loop)

1. Restate the indicator in one or two lines: inputs, what is calculated, what is plotted, alerts if any.
2. Write **Pine Script v6** (`//@version=6`, `indicator(...)`). Use `input.*` for every tunable number, clear
   titles on every `plot`, `na`-safe math, no repainting tricks (`request.security` with
   `lookahead=barmerge.lookahead_off` and confirmed values only).
3. Call `run_indicator` with `attach: true`. If it returns errors, read the line/column, fix only that, and run
   again. **At most 5 tries**; after that, show the last error and the code and ask how to proceed.
4. Report from the tool's summary: what is plotted and the last values (numbers only from the result).
5. Offer one useful next step (an alert condition, a strategy version to backtest).

Never claim it works if the last run returned errors.
