# AGENTS.md: engine/ rules (for any agent; the root AGENTS.md rules apply too)
- Python 3.12+, pydantic v2 models in `tt_engine/models.py`; brokers implement `brokers/base.py`.
- Each MT5 account runs in its own process (`brokers/worker.py`): the MetaTrader5 package binds one
  terminal per process. Never import MetaTrader5 in the engine process.
- MT5 times are server time; convert with the adapter's offset. Bars are open-time epoch ms UTC.
- Risk engine is pure (no I/O). Add a test in `tests/test_risk.py` for every new rule.
- SQLite via `db.Store`; broker deals are the source of truth, trades are derived and rebuildable.
- The API binds 127.0.0.1 and checks the token on every route and the WebSocket.
## Gotchas
- `Store.execute` takes a dict for named params and a sequence for `?` params.
- Sim broker deals use the sim clock; tests must keep it near real time for deal-sync windows.
