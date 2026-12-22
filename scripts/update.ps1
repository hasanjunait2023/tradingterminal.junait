# Update the Trading Terminal to a newer commit, with a backup first and a rollback on failure.
# Usage (PowerShell, in the repo folder):
#   powershell -ExecutionPolicy Bypass -File scripts\update.ps1 [-Ref origin/main] [-Force] [-Restore] [-SkipTests] [-NoDeps] [-DataDir PATH]
#
#   1. refuses on local code changes (commit or stash them first)
#   2. refuses while positions or pending orders are open (last known state), unless -Force:
#      the update stops the app and every engine-managed rule (trailing, break-even, OCO, guard)
#   3. closes the app and stops the engine, waits for it to let go of the data folder
#   4. backup: python -m tt_engine.backup now --reason pre-update
#   5. git fetch, then fast-forward the branch (or check out the ref when detached); the previous
#      commit is recorded in <data_dir>\runtime\update-last.json
#   6. reinstalls engine and desktop packages, rebuilds the desktop app
#   7. checks: engine and desktop tests (skipped with -SkipTests), an engine import smoke check;
#      doctor runs last and its FAIL lines are shown but do not roll back (they are PC setup)
#   8. any failure in 5-7 puts the code back on the previous commit and its packages; the database
#      backup is restored only with -Restore (otherwise the restore command is printed)
# Exit codes: 0 updated, 1 failed and rolled back, 2 bad use or dirty tree, 3 refused (exposure),
#             4 engine did not stop, 5 rollback itself failed (read the message).
param(
  [string]$Ref = 'origin/main',
  [switch]$Force,
  [switch]$Restore,
  [switch]$SkipTests,
  [switch]$NoDeps,
  [string]$DataDir = ''
)
$ErrorActionPreference = 'Continue'   # native tools report through $LASTEXITCODE
$root = Split-Path -Parent $PSScriptRoot
function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Fail($t) { Write-Host "FAIL: $t" -ForegroundColor Red }
# a ref is a branch, tag or commit name: never something git could read as an option
if ($Ref -notmatch '^[A-Za-z0-9._/][A-Za-z0-9._/-]*$' -or $Ref.Contains('..')) {
  Fail "bad -Ref '$Ref': a branch, tag or commit name (letters, digits, . _ / -)"; exit 2
}

$py = if ($env:TT_PYTHON) { $env:TT_PYTHON } elseif (Test-Path "$root\engine\.venv\Scripts\python.exe") { "$root\engine\.venv\Scripts\python.exe" } else { 'python' }
$dd = @()
if ($DataDir) {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $DataDir = (Resolve-Path $DataDir).Path
  $dd = @('--data-dir', $DataDir)
}
function TT([string[]]$a) {
  Push-Location "$root\engine"
  try { $out = & $py -m @a 2>&1 | ForEach-Object { "$_" }; $code = $LASTEXITCODE } finally { Pop-Location }
  return @{ out = ($out -join "`n"); code = $code }
}
function LastJson([string]$text) {
  # the JSON line a tt_engine command printed (ignores any warning lines around it)
  $line = ($text -split "`n" | Where-Object { $_.TrimStart().StartsWith('{') } | Select-Object -Last 1)
  if (-not $line) { return $null }
  try { return $line | ConvertFrom-Json } catch { return $null }
}

Set-Location $root
& git rev-parse --git-dir *> $null
if ($LASTEXITCODE) { Fail "$root is not a git checkout"; exit 2 }

Step 'Check the working tree'
$dirty = & git status --porcelain --untracked-files=no
if ($dirty) { Fail 'local changes to tracked files; commit or stash them first (git status shows them)'; exit 2 }
$prev = (& git rev-parse HEAD).Trim()
$branch = (& git symbolic-ref --quiet --short HEAD 2>$null)
if ($LASTEXITCODE) { $branch = '' } else { $branch = "$branch".Trim() }
Write-Host ("now at {0}{1}" -f $prev.Substring(0, 12), $(if ($branch) { " on $branch" } else { '' }))

Step 'Open positions and the engine'
$pfArgs = @('tt_engine.updater') + $dd + @('preflight')
if ($Force) { $pfArgs += '--force' }
$pf = TT $pfArgs
Write-Host $pf.out
if ($pf.code -eq 3) { Fail 'refused: positions or orders are open (see reason above); -Force overrides'; exit 3 }
if ($pf.code -ne 0) { Fail 'preflight failed'; exit 2 }
$pfj = LastJson $pf.out
if (-not $pfj) { Fail 'preflight printed no result'; exit 2 }
if ($pfj.running) {
  # close the app windows first (the app stops its engine), then the engine itself if it stays
  $apps = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and ($_.Path -like "$root\desktop\*" -or $_.ProcessName -like 'Trading Terminal*') }
  foreach ($p in $apps) { Write-Host "closing $($p.ProcessName) ($($p.Id))"; [void]$p.CloseMainWindow() }
  $w = TT (@('tt_engine.updater') + $dd + @('wait-stopped', '--timeout', '20'))
  if ($w.code -ne 0) {
    $ids = @()
    if ($pfj.pid) { $ids += [int]$pfj.pid }
    $ids += Get-CimInstance Win32_Process -Filter "Name like 'python%'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -match 'tt_engine' -and $_.CommandLine -notmatch 'tt_engine\.updater' } |
      ForEach-Object { [int]$_.ProcessId }
    foreach ($id in ($ids | Select-Object -Unique)) {
      if (Get-Process -Id $id -ErrorAction SilentlyContinue) { Write-Host "stopping the engine ($id)"; Stop-Process -Id $id -ErrorAction SilentlyContinue }
    }
    $w = TT (@('tt_engine.updater') + $dd + @('wait-stopped', '--timeout', '40'))
    if ($w.code -ne 0) { Fail 'the engine did not stop; close the app and run again'; exit 4 }
  }
}

Step 'Backup before the update'
$bk = TT (@('tt_engine.backup') + $dd + @('now', '--reason', 'pre-update'))
Write-Host $bk.out
if ($bk.code -ne 0) { Fail 'backup failed: nothing was changed'; exit 1 }
$bkName = ''
$bkj = LastJson $bk.out
if ($bkj) { $bkName = $bkj.name }

function Install-Deps {
  Push-Location "$root\engine"
  try { & $py -m pip install -q -r requirements-dev.txt -c constraints.txt | Out-Host; if ($LASTEXITCODE) { return $false } } finally { Pop-Location }
  Push-Location "$root\desktop"
  try {
    & npm ci --no-audit --no-fund --silent | Out-Host; if ($LASTEXITCODE) { return $false }
    & npm run build --silent | Out-Host; if ($LASTEXITCODE) { return $false }
  } finally { Pop-Location }
  return $true
}

function Rollback {
  Step ("Rolling back to {0}" -f $prev.Substring(0, 12))
  if ($branch) { & git reset --keep $prev } else { & git checkout --quiet --detach $prev }
  if ($LASTEXITCODE) { Fail "could not put the code back; run: git checkout $prev"; exit 5 }
  if (-not $NoDeps) { if (-not (Install-Deps)) { Fail 'packages of the previous version did not reinstall; run scripts\setup.ps1' } }
  if ($Restore -and $bkName) {
    $r = TT (@('tt_engine.backup') + $dd + @('restore', $bkName, '--confirm', 'RESTORE'))
    Write-Host $r.out
    if ($r.code -ne 0) { Fail "restore of $bkName failed"; exit 5 }
    Write-Host "database restored from $bkName"
  } elseif ($bkName) {
    Write-Host "The database was not touched. To restore the pre-update copy: python -m tt_engine.backup restore $bkName --confirm RESTORE"
  }
  Write-Host 'Rolled back. Nothing else changed.'
  exit 1
}

Step "Fetch and move to $Ref"
$remote = $Ref.Split('/')[0]
if ($remote -ne $Ref -and ((& git remote) -contains $remote)) {
  & git fetch --prune $remote
  if ($LASTEXITCODE) { Fail 'git fetch failed (offline?); nothing was changed'; exit 1 }
}
$target = (& git rev-parse --verify --quiet "$Ref^{commit}")
if ($LASTEXITCODE -or -not $target) { Fail "unknown ref $Ref"; exit 2 }
$target = "$target".Trim()
[void](TT (@('tt_engine.updater') + $dd + @('record', '--prev', $prev, '--target', $Ref, '--backup', $bkName)))
if ($target -eq $prev) { Write-Host "already at $Ref" }
if ($branch) {
  & git merge --ff-only --quiet $target
  if ($LASTEXITCODE) { Fail "$branch has commits that $Ref lacks; cannot fast-forward"; Rollback }
} else {
  & git checkout --quiet --detach $target
  if ($LASTEXITCODE) { Rollback }
}
Write-Host ("moved {0} -> {1}" -f $prev.Substring(0, 12), (& git rev-parse --short=12 HEAD))

if (-not $NoDeps) {
  Step 'Packages and desktop build'
  if (-not (Install-Deps)) { Fail 'package install or build failed'; Rollback }
}

Step 'Checks'
if ($env:TT_UPDATE_VERIFY) {
  & cmd /c $env:TT_UPDATE_VERIFY
  if ($LASTEXITCODE) { Fail 'checks failed'; Rollback }
} else {
  if (-not $SkipTests) {
    Push-Location "$root\engine"; & $py -m pytest -q -x -p no:cacheprovider; $c = $LASTEXITCODE; Pop-Location
    if ($c) { Fail 'engine tests failed'; Rollback }
    Push-Location "$root\desktop"; & npm test --silent; $c = $LASTEXITCODE; Pop-Location
    if ($c) { Fail 'desktop unit tests failed'; Rollback }
  }
  Push-Location "$root\engine"; & $py -c 'import tt_engine.server, tt_engine.journal_routes'; $c = $LASTEXITCODE; Pop-Location
  if ($c) { Fail 'the engine does not import'; Rollback }
  $doc = TT (@('tt_engine.doctor') + $dd)
  Write-Host $doc.out
  if ($doc.code -ne 0) { Write-Host 'WARN: doctor reported a FAIL above; fix it before trading' -ForegroundColor Yellow }
}

Step 'Updated'
Write-Host ("now at {0}. Pre-update backup: {1}. Start the app with scripts\start.ps1" -f (& git rev-parse --short=12 HEAD), $(if ($bkName) { $bkName } else { 'none' })) -ForegroundColor Green
exit 0
