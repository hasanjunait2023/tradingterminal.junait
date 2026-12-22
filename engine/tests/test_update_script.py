"""scripts/update.sh on throw-away git repos: fast-forward with a backup, rollback on a failed check,
refusal on a dirty tree or open positions, and stopping a running engine first."""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

APP = Path(__file__).resolve().parents[2]
ENGINE = APP / "engine"
SCRIPT = APP / "scripts" / "update.sh"

pytestmark = pytest.mark.skipif(not shutil.which("bash") or not shutil.which("git") or os.name == "nt",
                                reason="needs bash and git (the PowerShell script covers Windows)")


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@x", "PYTHONPATH": str(ENGINE), "TT_PYTHON": sys.executable}


def commit(cwd, name, text, msg):
    (cwd / name).write_text(text)
    subprocess.run(["git", "add", "-A"], cwd=cwd, check=True, env=ENV)
    subprocess.run(["git", "commit", "-qm", msg], cwd=cwd, check=True, env=ENV)
    return git(cwd, "rev-parse", "HEAD")


@pytest.fixture()
def repos(tmp_path):
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    work = tmp_path / "work"
    subprocess.run(["git", "clone", "-q", str(origin), str(work)], check=True, env=ENV, capture_output=True)
    subprocess.run(["git", "checkout", "-qb", "main"], cwd=work, check=True)
    (work / "scripts").mkdir()
    (work / "engine").mkdir()
    (work / "desktop").mkdir()
    shutil.copy(SCRIPT, work / "scripts" / "update.sh")
    (work / "engine" / ".keep").write_text("")
    (work / "desktop" / ".keep").write_text("")
    a = commit(work, "VERSION", "A", "A")
    subprocess.run(["git", "push", "-q", "-u", "origin", "main"], cwd=work, check=True, env=ENV, capture_output=True)
    # a second clone publishes B
    other = tmp_path / "other"
    subprocess.run(["git", "clone", "-q", str(origin), str(other)], check=True, env=ENV, capture_output=True)
    b = commit(other, "VERSION", "B", "B")
    subprocess.run(["git", "push", "-q"], cwd=other, check=True, env=ENV, capture_output=True)
    data = tmp_path / "data"
    data.mkdir()
    from tt_engine.db import Store

    Store(data / "terminal.db").kv_set("marker", "before")
    return {"work": work, "other": other, "a": a, "b": b, "data": data}


def run(r, *args, verify="true", extra_env=None):
    env = {**ENV, "TT_UPDATE_VERIFY": verify, **(extra_env or {})}
    return subprocess.run(["bash", str(r["work"] / "scripts" / "update.sh"), "--no-deps", "--data-dir", str(r["data"]), *args],
                          cwd=r["work"], env=env, capture_output=True, text=True, timeout=120)


def test_fast_forward_with_backup(repos):
    p = run(repos)
    assert p.returncode == 0, p.stdout + p.stderr
    assert git(repos["work"], "rev-parse", "HEAD") == repos["b"]
    last = json.loads((repos["data"] / "runtime" / "update-last.json").read_text())
    assert last["prev"] == repos["a"] and last["target"] == "origin/main" and last["backup"]
    from tt_engine import backup

    got = {b["name"]: b for b in backup.list_backups(backup.backups_root(repos["data"]))}
    assert last["backup"] in got and json.dumps(got[last["backup"]]).count("pre-update")
    assert git(repos["work"], "symbolic-ref", "--short", "HEAD") == "main"  # still on the branch


def test_failed_check_rolls_back_code_and_restores_only_when_asked(repos):
    commit(repos["other"], "BREAK", "x", "C breaks the checks")
    subprocess.run(["git", "push", "-q"], cwd=repos["other"], check=True, env=ENV, capture_output=True)
    p = run(repos, verify="test ! -f BREAK")
    assert p.returncode == 1, p.stdout + p.stderr
    assert git(repos["work"], "rev-parse", "HEAD") == repos["a"]
    assert "Rolled back" in p.stdout and "--confirm RESTORE" in p.stdout and "database restored" not in p.stdout
    # with --restore the pre-update copy goes back in place
    from tt_engine.db import Store

    mutate = repos["data"].parent / "mutate.py"
    mutate.write_text("import sqlite3, sys\n"
                      "c = sqlite3.connect(sys.argv[1])\n"
                      "c.execute(\"UPDATE kv SET value='\\\"after\\\"' WHERE key='marker'\")\n"
                      "c.commit()\n"
                      "sys.exit(1)\n")
    p = run(repos, "--restore", verify=f"{sys.executable} {mutate} {repos['data'] / 'terminal.db'}")
    assert p.returncode == 1, p.stdout + p.stderr
    assert "database restored from" in p.stdout
    assert Store(repos["data"] / "terminal.db").kv_get("marker") == "before"
    assert git(repos["work"], "rev-parse", "HEAD") == repos["a"]


def test_refuses_dirty_tree_and_open_positions(repos):
    (repos["work"] / "VERSION").write_text("local edit")
    p = run(repos)
    assert p.returncode == 2 and "local changes" in p.stderr
    git(repos["work"], "checkout", "--", "VERSION")
    from tt_engine import updater

    updater.write_exposure(repos["data"], {"x": {"name": "Exness", "positions": 1, "pendings": 0}}, pid=1)
    p = run(repos)
    assert p.returncode == 3 and "--force" in p.stdout + p.stderr
    assert git(repos["work"], "rev-parse", "HEAD") == repos["a"]
    p = run(repos, "--force")
    assert p.returncode == 0, p.stdout + p.stderr


def test_stops_a_running_engine_first(repos):
    holder = subprocess.Popen([sys.executable, "-c", (
        "import sys,time; sys.path.insert(0, sys.argv[1]);"
        "from tt_engine.backup import DataDirLock; from tt_engine import updater;"
        "l=DataDirLock(sys.argv[2]); assert l.acquire(5);"
        "updater.write_exposure(sys.argv[2], {'a': {'name': 'A', 'positions': 0, 'pendings': 0}});"
        "print('ready', flush=True); time.sleep(120)"), str(ENGINE), str(repos["data"])], stdout=subprocess.PIPE, text=True)
    try:
        assert holder.stdout.readline().strip() == "ready"
        p = run(repos)
        assert p.returncode == 0, p.stdout + p.stderr
        assert "stopping the engine" in p.stdout
        assert holder.wait(timeout=10) != 0  # terminated
    finally:
        if holder.poll() is None:
            holder.kill()


def test_unknown_ref(repos):
    p = run(repos, "--ref", "origin/nope")
    assert p.returncode == 2 and "unknown ref" in p.stderr
    assert git(repos["work"], "rev-parse", "HEAD") == repos["a"]
