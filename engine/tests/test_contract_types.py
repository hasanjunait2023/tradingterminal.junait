"""Audit A-2: the typed engine<->desktop contract cannot drift silently.

- The committed contract.generated.ts must match what the generator produces from the
  pydantic models today (renaming a Python field without regenerating fails here, and
  regenerating breaks the desktop typecheck at every stale call site).
- Core trading routes carry response_model, so FastAPI's OpenAPI describes them.
- /health reports contract_version for the desktop's connect-time check.
"""
import subprocess
import sys
from pathlib import Path

from fastapi.testclient import TestClient

from tests.test_engine import make_engine
from tt_engine.contract import CONTRACT_VERSION
from tt_engine.server import create_app

ROOT = Path(__file__).resolve().parents[2]
TOKEN = "contract-test-token"


def test_generated_ts_matches_models():
    r = subprocess.run([sys.executable, str(ROOT / "scripts" / "gen_contract_types.py"), "--check"],
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr + r.stdout


def test_core_routes_have_response_models_and_health_version():
    eng, _ = make_engine()
    app = create_app(eng, TOKEN, start_engine=False)
    spec = app.openapi()
    core = {
        ("/health", "get"), ("/accounts", "get"), ("/accounts/{account_id}/positions", "get"),
        ("/orders/preview", "post"), ("/orders", "post"), ("/orders/group", "post"),
        ("/positions/{account_id}/{ticket}/modify", "post"),
        ("/positions/{account_id}/{ticket}/close", "post"),
        ("/orders/{account_id}/{ticket}/cancel", "post"),
        ("/accounts/{account_id}/close_all", "post"), ("/accounts/{account_id}/kill", "post"),
        ("/symbols/{account_id}", "get"), ("/instrument/{account_id}/{symbol}", "get"),
        ("/level_price", "post"),
    }
    for path, method in core:
        schema = spec["paths"][path][method]["responses"]["200"]["content"]["application/json"]["schema"]
        assert schema, f"{method.upper()} {path} has no response schema"
    # the order path names its models, so a field rename is visible in the schema
    assert "RiskDecision" in str(spec["paths"]["/orders/preview"])
    assert "PlaceOrderResponse" in str(spec["paths"]["/orders"]["post"])
    with TestClient(app) as c:
        h = c.get("/health").json()
    assert h["ok"] is True and h["contract_version"] == CONTRACT_VERSION
