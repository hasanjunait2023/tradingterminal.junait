# Packaging: installed build with bundled engine (audit F5/A-5)

The installed app is self-contained. It does **not** read the repo folder or the
repo's `engine/.venv` at run time (the old portable exe baked the repo path into
`resources/engine-path.txt` — move/rename/clean the repo and it broke or silently
ran stale code).

## Build + install (on the PC)

```powershell
cd desktop
npm ci            # once, or when dependencies change
npm run dist      # UI build -> bundle engine -> NSIS installer + win-unpacked
```

Outputs in `desktop/release/`:

- `Trading Terminal <version>-<commit>.exe` — NSIS installer (per-user, desktop
  + Start Menu shortcut "Trading Terminal"). Install it, point the shortcut at
  the installed exe, and the repo folder can be moved/renamed afterwards.
- `win-unpacked/` — the same app unpacked; run `Trading Terminal.exe` from a
  copied folder (no Temp extraction, unlike portable).
- `npm run dist:portable` — single portable exe fallback (same bundle inside;
  still extracts ~0.5 GB to Temp on every launch, so it is not the daily driver).

Requirements to build: Node 22, git, Python 3.12 (`py -3.12`, used only to run
pip/zipfile at build time), and network for the embeddable Python zip +
wheels (first build; `--python-zip <path>` for an offline copy).

## What is inside

`desktop/scripts/bundle-engine.mjs` stages `desktop/build/engine-bundle/`,
which electron-builder copies to `resources/` (`extraResources` in
`desktop/package.json`):

```
resources/
  build-info.json                 git stamp (see below)
  README-BUNDLE.txt
  engine/
    tt_engine/                    engine source (+ ai/skills/*.md)
    requirements.txt
    build-info.json               same stamp, where the engine reads it
    .venv/Scripts/python.exe      embeddable CPython 3.12.8 (python.org) + DLLs
    .venv/Scripts/python312._pth  sys.path: stdlib zip, site-packages, engine/
    .venv/Lib/site-packages/      wheels from engine/requirements.txt (incl. MetaTrader5)
  desktop/dist/                   UI copy for the remote gateway's static files
```

`engine/.venv` is **not a venv** — it is the embeddable runtime placed where
`electron/main.cjs` already looks for `python.exe`, so no launcher change was
needed. It references nothing on the build machine. When the supervisor work
next touches `main.cjs`, it may rename this to `engine/python/`; until then the
name is load-bearing, do not "clean it up".

The engine's data (settings, journal DB, logs) still lives in the per-user app
data folder, never in the install folder, so reinstalling/upgrading the app
does not touch accounts or history. Secrets stay in Windows Credential Manager.

## Version stamp + stale-build warning

Every build is stamped from git at bundle time:

- app version: `<package.json version>-<commit short>` (e.g. `0.1.0-c366ebab5655`),
  passed to electron-builder as `extraMetadata.version`;
- `build-info.json`: version, full commit, branch, `dirty` (uncommitted tracked
  changes at build time), `built_at`, bundled Python version.

The running engine reports it at `GET /health` (`build` field; in a dev
checkout with no stamp it reports the checkout's HEAD), doctor prints a `build`
check, and the app status bar shows `build v0.1.0 <commit> · <date>` (plus
`dirty` when applicable).

Staleness is only claimed when the repo HEAD is known — never guessed:

- `TT_REPO_DIR=<checkout>` in the app/engine environment: HEAD + ancestry, so
  the warning says older / newer / diverged;
- `TT_REPO_HEAD=<commit>`: plain equality (for scripts);
- neither: the label shows the build commit with no stale claim.

When stale, the status bar shows `⚠ stale` (hover for detail) and doctor
WARNs with the rebuild command. `npm run dist -- --strict-clean` refuses to
build from a dirty tree.

## Verify an install

1. Rename the repo folder (or copy `win-unpacked` elsewhere), launch the
   installed app: it must start and connect with no repo present.
2. Status bar shows the expected commit; compare with `git rev-parse --short=12 HEAD`.
3. Doctor against the bundled engine (prints the `build` check; add
   `TT_REPO_DIR` for the stale check):

   ```powershell
   $env:TT_REPO_DIR = "C:\path\to\repo"
   & "$env:LOCALAPPDATA\Programs\Trading Terminal\resources\engine\.venv\Scripts\python.exe" -m tt_engine.doctor
   ```

## Notes / limits

- Unsigned installer: Windows SmartScreen will warn on first run (personal
  build; a signing certificate costs money — accepted in the audit).
- Embeddable Python is pinned (`3.12.8`, override `TT_EMBED_PYTHON_VERSION`);
  set `TT_EMBED_PYTHON_SHA256` to checksum-verify the zip, otherwise the build
  warns that it is unverified. Bump the pin deliberately and re-verify MT5.
- Staging also works on Linux/macOS (win_amd64 wheels are cross-fetched), but
  the installer itself must be built on Windows; only the PC build is the
  acceptance proof (repo renamed away, first tick < 30 s cold).
- No auto-update: rebuild + reinstall is the update path; the stamp makes it
  visible which build is actually trading.
