"""Tests for the A-8/A-4 quality gates: case-collision check, pinned deps, tool config.

These guard the gates themselves: if someone removes an upper bound, drops a pin,
or breaks the collision detector, a test fails instead of CI silently losing the gate.
"""
from __future__ import annotations

import importlib.util
import re
import tomllib
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
ENGINE = REPO / "engine"


def _load_collision_module():
    spec = importlib.util.spec_from_file_location(
        "check_case_collisions", REPO / "scripts" / "check_case_collisions.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# --- case-collision detector -------------------------------------------------

def test_detects_the_two_historical_windows_breaks():
    find = _load_collision_module().find_collisions
    assert find(["desktop/src/panels/AIProviders.tsx", "desktop/src/lib/aiProviders.ts"]) == []
    # Same directory is the dangerous shape (extensionless import ambiguity):
    assert find(["desktop/src/panels/AIProviders.tsx", "desktop/src/panels/aiProviders.ts"])
    assert find(["desktop/src/panels/NewsLockRules.tsx", "desktop/src/panels/newsLockRules.ts"])


def test_detects_full_path_case_collision_any_extension():
    find = _load_collision_module().find_collisions
    assert find(["docs/Readme.md", "docs/README.md"])
    assert find(["engine/tt_engine/Risk.py", "engine/tt_engine/risk.py"])


def test_allows_legitimate_same_stem_pairs():
    find = _load_collision_module().find_collisions
    assert find(["desktop/src/panels/Journal.tsx", "desktop/src/panels/journal.css"]) == []
    assert find(["scripts/update.ps1", "scripts/update.sh"]) == []
    assert find(["desktop/src/lib/tradeRules.ts", "desktop/test/tradeRules.test.ts"]) == []
    assert find(["a/Foo.tsx", "b/foo.ts"]) == []  # different directories


def test_repository_itself_is_collision_free():
    module = _load_collision_module()
    try:
        paths = module.tracked_paths(REPO)
    except Exception:
        pytest.skip("git ls-files unavailable in this environment")
    assert module.find_collisions(paths) == []


# --- dependency pinning --------------------------------------------------------

def _requirement_lines(path: Path) -> list[str]:
    lines = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if line and not line.startswith("-r"):
            lines.append(line)
    return lines


def _normalise(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


@pytest.mark.parametrize("filename", ["requirements.txt", "requirements-dev.txt"])
def test_every_direct_dependency_has_an_upper_bound(filename):
    for line in _requirement_lines(ENGINE / filename):
        spec = line.split(";", 1)[0]
        assert "<" in spec, f"{filename}: {line!r} has no upper bound (A-8)"


def test_constraints_pin_every_direct_dependency_exactly():
    constraints = {}
    for line in _requirement_lines(ENGINE / "constraints.txt"):
        match = re.match(r"^([A-Za-z0-9_.-]+)(==|>=)([^;\s]+)", line)
        assert match, f"constraints.txt: unparsable line {line!r}"
        constraints[_normalise(match.group(1))] = match.group(2)
    for filename in ["requirements.txt", "requirements-dev.txt"]:
        for line in _requirement_lines(ENGINE / filename):
            name = _normalise(re.split(r"[<>=!~\[;\s]", line, maxsplit=1)[0])
            assert name in constraints, f"{name} missing from constraints.txt"
            # MetaTrader5 is Windows-only and keeps a bounded range until a Windows resolve.
            if name != "metatrader5":
                assert constraints[name] == "==", f"{name} is not exact-pinned in constraints.txt"


# --- tool config + CI wiring ---------------------------------------------------

def test_pyproject_declares_ruff_mypy_coverage_gates():
    config = tomllib.loads((ENGINE / "pyproject.toml").read_text(encoding="utf-8"))
    assert "E9" in config["tool"]["ruff"]["lint"]["select"]
    assert "F821" in config["tool"]["ruff"]["lint"]["select"]
    assert config["tool"]["mypy"]["python_version"] == "3.12"
    assert config["tool"]["coverage"]["run"]["source"] == ["tt_engine"]


def test_ci_runs_the_gates_and_installs_with_constraints():
    ci = (REPO / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    assert "check_case_collisions.py" in ci
    assert "ruff check" in ci
    assert "mypy" in ci
    assert "--cov=tt_engine" in ci
    assert "-c constraints.txt" in ci
