#!/usr/bin/env bash
# Update the Trading Terminal to a newer commit, with a backup first and a rollback on failure.
# Usage: scripts/update.sh [--ref origin/main] [--force] [--restore] [--skip-tests] [--no-deps] [--data-dir DIR]
#
#   1. refuses on local code changes (commit or stash them first)
#   2. refuses while positions or pending orders are open (last known state), unless --force:
#      the update stops the app and every engine-managed rule (trailing, break-even, OCO, guard)
#   3. stops the engine if it runs, waits for it to let go of the data folder
#   4. backup: python -m tt_engine.backup now --reason pre-update
#   5. git fetch, then fast-forward the branch (or check out the ref when detached); the previous
#      commit is recorded in <data_dir>/runtime/update-last.json
#   6. reinstalls engine and desktop packages, rebuilds the desktop app
#   7. checks: engine and desktop tests (skipped with --skip-tests), an engine import smoke check;
#      doctor runs last and its FAIL lines are shown but do not roll back (they are PC setup)
#   8. any failure in 5-7 puts the code back on the previous commit and its packages; the database
#      backup is restored only with --restore (otherwise the restore command is printed)
# Exit codes: 0 updated, 1 failed and rolled back, 2 bad use or dirty tree, 3 refused (exposure),
#             4 engine did not stop, 5 rollback itself failed (read the message).
# Environment (tests and unusual setups): TT_PYTHON, TT_UPDATE_VERIFY (a command run instead of step 7).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REF="origin/main"; FORCE=0; RESTORE=0; SKIP_TESTS=0; NO_DEPS=0; DATA_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="${2:?--ref needs a value}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --restore) RESTORE=1; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --no-deps) NO_DEPS=1; shift ;;
    --data-dir) DATA_DIR="${2:?--data-dir needs a value}"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

case "$REF" in
  -*|*..*|*[!A-Za-z0-9._/-]*) echo "bad --ref '$REF': a branch, tag or commit name (letters, digits, . _ / -)" >&2; exit 2 ;;
esac

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; }

if [ -n "${TT_PYTHON:-}" ]; then PY="$TT_PYTHON"
elif [ -x "$ROOT/engine/.venv/bin/python" ]; then PY="$ROOT/engine/.venv/bin/python"
else PY="python3"; fi
DD=(); if [ -n "$DATA_DIR" ]; then mkdir -p "$DATA_DIR" && DATA_DIR="$(cd "$DATA_DIR" && pwd)" && DD=(--data-dir "$DATA_DIR"); fi
tt() { (cd "$ROOT/engine" && "$PY" -m "$@"); }

cd "$ROOT" || exit 2
git rev-parse --git-dir >/dev/null 2>&1 || { fail "$ROOT is not a git checkout"; exit 2; }

step "Check the working tree"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  fail "local changes to tracked files; commit or stash them first (git status shows them)"; exit 2
fi
PREV="$(git rev-parse HEAD)"
BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"
echo "now at ${PREV:0:12}${BRANCH:+ on $BRANCH}"

step "Open positions and the engine"
PF_ARGS=(); [ "$FORCE" = 1 ] && PF_ARGS=(--force)
PF="$(tt tt_engine.updater "${DD[@]}" preflight "${PF_ARGS[@]}")"; rc=$?
echo "$PF"
if [ $rc -eq 3 ]; then fail "refused: positions or orders are open (see reason above); --force overrides"; exit 3; fi
[ $rc -ne 0 ] && { fail "preflight failed"; exit 2; }
if printf '%s' "$PF" | grep -q '"running": true'; then
  PID="$(printf '%s' "$PF" | sed -n 's/.*"pid": \([0-9][0-9]*\).*/\1/p')"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    echo "stopping the engine (pid $PID)"; kill -TERM "$PID" 2>/dev/null || true
  else
    echo "the engine runs but its pid is unknown: close the app now"
  fi
  tt tt_engine.updater "${DD[@]}" wait-stopped --timeout 60 >/dev/null || { fail "the engine did not stop; close the app and run again"; exit 4; }
fi

step "Backup before the update"
BK="$(tt tt_engine.backup "${DD[@]}" now --reason pre-update)" || { fail "backup failed: nothing was changed"; echo "$BK"; exit 1; }
echo "$BK"
BK_NAME="$(printf '%s' "$BK" | sed -n 's/.*"name": "\([^"]*\)".*/\1/p')"

rollback() {
  step "Rolling back to ${PREV:0:12}"
  if [ -n "$BRANCH" ]; then git reset --keep "$PREV"; else git checkout --quiet --detach "$PREV"; fi || {
    fail "could not put the code back; run: git checkout $PREV"; exit 5; }
  [ "$NO_DEPS" = 1 ] || deps || fail "packages of the previous version did not reinstall; run scripts/setup.ps1"
  if [ "$RESTORE" = 1 ] && [ -n "$BK_NAME" ]; then
    tt tt_engine.backup "${DD[@]}" restore "$BK_NAME" --confirm RESTORE || { fail "restore of $BK_NAME failed"; exit 5; }
    echo "database restored from $BK_NAME"
  elif [ -n "$BK_NAME" ]; then
    echo "The database was not touched. To restore the pre-update copy: python -m tt_engine.backup restore $BK_NAME --confirm RESTORE"
  fi
  echo "Rolled back. Nothing else changed."
  exit 1
}

deps() {
  (cd "$ROOT/engine" && "$PY" -m pip install -q -r requirements-dev.txt -c constraints.txt) || return 1
  (cd "$ROOT/desktop" && npm ci --no-audit --no-fund --silent && npm run build --silent) || return 1
}

step "Fetch and move to $REF"
REMOTE="${REF%%/*}"
if [ "$REMOTE" != "$REF" ] && git remote | grep -qx "$REMOTE"; then
  git fetch --prune "$REMOTE" || { fail "git fetch failed (offline?); nothing was changed"; exit 1; }
fi
TARGET="$(git rev-parse --verify --quiet "$REF^{commit}")" || { fail "unknown ref $REF"; exit 2; }
tt tt_engine.updater "${DD[@]}" record --prev "$PREV" --target "$REF" --backup "$BK_NAME" >/dev/null || true
if [ "$TARGET" = "$PREV" ]; then echo "already at $REF (${TARGET:0:12})"; fi
if [ -n "$BRANCH" ]; then
  git merge --ff-only --quiet "$TARGET" || { fail "$BRANCH has commits that $REF lacks; cannot fast-forward"; rollback; }
else
  git checkout --quiet --detach "$TARGET" || rollback
fi
echo "moved ${PREV:0:12} -> $(git rev-parse --short=12 HEAD)"

if [ "$NO_DEPS" = 0 ]; then
  step "Packages and desktop build"
  deps || { fail "package install or build failed"; rollback; }
fi

step "Checks"
if [ -n "${TT_UPDATE_VERIFY:-}" ]; then
  (cd "$ROOT" && sh -c "$TT_UPDATE_VERIFY") || { fail "checks failed"; rollback; }
else
  if [ "$SKIP_TESTS" = 0 ]; then
    (cd "$ROOT/engine" && "$PY" -m pytest -q -x -p no:cacheprovider) || { fail "engine tests failed"; rollback; }
    (cd "$ROOT/desktop" && npm test --silent) || { fail "desktop unit tests failed"; rollback; }
  fi
  (cd "$ROOT/engine" && "$PY" -c "import tt_engine.server, tt_engine.journal_routes") || { fail "the engine does not import"; rollback; }
  # doctor reports this PC's setup (MT5, keyring, ports): a FAIL there is shown, not rolled back
  tt tt_engine.doctor "${DD[@]}" || echo "WARN: doctor reported a FAIL above; fix it before trading"
fi

step "Updated"
echo "now at $(git rev-parse --short=12 HEAD). Pre-update backup: ${BK_NAME:-none}. Start the app again."
exit 0
