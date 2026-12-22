"""Build stamp + stale-build detection (audit F5/A-5): the installed app must say
exactly which commit it is running, and warn when that is not the repo HEAD."""
from __future__ import annotations

import json
import subprocess

from tt_engine import build_info, doctor

COMMIT = "a" * 40
OTHER = "b" * 40


def _stamp(tmp_path, commit=COMMIT):
    engine_dir = tmp_path / "engine"
    engine_dir.mkdir(parents=True, exist_ok=True)
    (engine_dir / "build-info.json").write_text(json.dumps({
        "version": "0.1.0", "commit": commit, "branch": "pc-fixes",
        "dirty": False, "built_at": "2026-12-22T18:00:00+06:00",
    }), encoding="utf-8")
    return engine_dir


def test_stamp_file_is_read_and_short_commit_derived(tmp_path):
    info = build_info.public_build_info(engine_dir=_stamp(tmp_path), env={})
    assert info["commit"] == COMMIT
    assert info["commit_short"] == COMMIT[:12]
    assert info["built_at"] == "2026-12-22T18:00:00+06:00"
    assert info["source"] == "build-info.json"
    # repo HEAD unknown (installed copy, no repo): staleness is unknown, never guessed
    assert info["repo_head"] is None
    assert info["stale"] is None


def test_stale_when_repo_head_differs_and_fresh_when_it_matches(tmp_path):
    engine_dir = _stamp(tmp_path)
    stale = build_info.public_build_info(engine_dir=engine_dir, env={"TT_REPO_HEAD": OTHER})
    assert stale["stale"] is True
    assert stale["repo_head_short"] == OTHER[:12]
    fresh = build_info.public_build_info(engine_dir=engine_dir, env={"TT_REPO_HEAD": COMMIT})
    assert fresh["stale"] is False


def test_no_stamp_and_no_git_is_unknown_not_invented(tmp_path):
    info = build_info.public_build_info(engine_dir=tmp_path / "engine", env={})
    assert info["commit"] is None
    assert info["stale"] is None
    assert info["source"] == "unknown"


def test_dev_checkout_falls_back_to_git_head(tmp_path):
    repo = tmp_path / "repo"
    engine_dir = repo / "engine"
    engine_dir.mkdir(parents=True)
    (repo / "f.txt").write_text("x", encoding="utf-8")
    git = ["git", "-C", str(repo), "-c", "user.email=t@t", "-c", "user.name=t"]
    subprocess.run([*git, "init", "-q"], check=True)
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "one"], check=True)
    head = subprocess.run([*git, "rev-parse", "HEAD"], check=True,
                          capture_output=True, text=True).stdout.strip()
    info = build_info.public_build_info(engine_dir=engine_dir, env={})
    assert info["commit"] == head
    assert info["source"] == "dev-checkout"
    assert info["stale"] is False  # running the checkout itself


def test_repo_dir_ancestry_says_older_not_just_different(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    git = ["git", "-C", str(repo), "-c", "user.email=t@t", "-c", "user.name=t"]
    subprocess.run([*git, "init", "-q"], check=True)
    (repo / "f.txt").write_text("1", encoding="utf-8")
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "one"], check=True)
    old = subprocess.run([*git, "rev-parse", "HEAD"], check=True,
                         capture_output=True, text=True).stdout.strip()
    (repo / "f.txt").write_text("2", encoding="utf-8")
    subprocess.run([*git, "commit", "-qam", "two"], check=True)
    engine_dir = _stamp(tmp_path / "installed", commit=old)
    info = build_info.public_build_info(engine_dir=engine_dir, env={"TT_REPO_DIR": str(repo)})
    assert info["stale"] is True
    assert info["relation"] == "older"


def test_doctor_warns_on_stale_build_and_ok_on_fresh(tmp_path, monkeypatch):
    engine_dir = _stamp(tmp_path)
    monkeypatch.setenv("TT_BUILD_INFO_FILE", str(engine_dir / "build-info.json"))
    monkeypatch.setenv("TT_REPO_HEAD", OTHER)
    check = doctor._build()
    assert check.status == "WARN"
    assert COMMIT[:12] in check.detail
    monkeypatch.setenv("TT_REPO_HEAD", COMMIT)
    assert doctor._build().status == "OK"


def test_health_reports_build(monkeypatch):
    from fastapi.testclient import TestClient

    from tests.test_server_ai import TOKEN, engine
    from tt_engine import server

    monkeypatch.setattr(server, "public_build_info",
                        lambda: {"commit": COMMIT, "commit_short": COMMIT[:12], "stale": False})
    app = server.create_app(engine(), TOKEN, start_engine=False)
    with TestClient(app) as c:
        body = c.get("/health").json()
    assert body["ok"] is True
    assert body["build"]["commit_short"] == COMMIT[:12]
