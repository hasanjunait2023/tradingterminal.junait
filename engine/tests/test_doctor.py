"""Tests for tt_engine.doctor."""
from __future__ import annotations

import io

from tt_engine import doctor


def test_doctor_main_handles_cp1252_stdout(monkeypatch, tmp_path):
    buf = io.BytesIO()
    wrapper = io.TextIOWrapper(buf, encoding="cp1252", errors="strict")
    monkeypatch.setattr("sys.stdout", wrapper)
    monkeypatch.setattr(
        doctor,
        "run",
        lambda: [doctor.Check("ai:openai", "WARN", "no key stored", "Junait pastes the key in \u2699 > AI keys")],
    )
    rc = doctor.main(["--data-dir", str(tmp_path)])
    wrapper.flush()
    out = buf.getvalue().decode("utf-8", errors="replace")
    assert rc == 0
    assert "ai:openai" in out


def test_doctor_json_handles_cp1252_stdout(monkeypatch, tmp_path):
    buf = io.BytesIO()
    wrapper = io.TextIOWrapper(buf, encoding="cp1252", errors="strict")
    monkeypatch.setattr("sys.stdout", wrapper)
    monkeypatch.setattr(
        doctor,
        "run",
        lambda: [doctor.Check("ai:openai", "WARN", "no key stored", "Junait pastes the key in \u2699 > AI keys")],
    )
    rc = doctor.main(["--json", "--data-dir", str(tmp_path)])
    wrapper.flush()
    out = buf.getvalue().decode("utf-8", errors="replace")
    assert rc == 0
    assert '"name": "ai:openai"' in out
