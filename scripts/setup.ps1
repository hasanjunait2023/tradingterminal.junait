# One-time setup of the Trading Terminal on Windows. Safe to run again.
# Usage (PowerShell, in the repo folder):  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# It installs nothing system-wide: it makes engine\.venv, installs pinned Python and npm packages
# inside the repo, runs the tests and builds the desktop app.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Fail($t) { Write-Host "FAIL: $t" -ForegroundColor Red; exit 1 }

Step 'Check tools'
$py = $null
try { $v = & py -3.12 -c "import sys,struct;print(sys.version.split()[0], struct.calcsize('P')*8)" 2>$null; if ($LASTEXITCODE -eq 0) { $py = 'py -3.12' } } catch {}
if (-not $py) { Fail 'Python 3.12 64-bit not found (py -3.12). Install it from python.org, tick "Add python.exe to PATH".' }
Write-Host "Python: $v"
if ($v -notmatch ' 64$') { Fail 'Python must be 64-bit (MetaTrader5 needs it).' }
$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) { Fail 'Node.js not found. Install Node.js 22 LTS from nodejs.org.' }
$nv = (& node --version); Write-Host "Node: $nv"
if ([int]($nv.TrimStart('v').Split('.')[0]) -lt 20) { Fail 'Node.js 20+ needed (22 LTS recommended).' }

Step 'Engine: virtual environment and packages'
Set-Location "$root\engine"
if (-not (Test-Path '.venv\Scripts\python.exe')) { & py -3.12 -m venv .venv; if ($LASTEXITCODE) { Fail 'venv failed' } }
& .venv\Scripts\python.exe -m pip install --upgrade pip --quiet
& .venv\Scripts\python.exe -m pip install -r requirements-dev.txt -c constraints.txt --quiet
if ($LASTEXITCODE) { Fail 'pip install failed' }

Step 'Engine: tests'
& .venv\Scripts\python.exe -m pytest -q
if ($LASTEXITCODE) { Fail 'engine tests failed (see output above)' }

Step 'Desktop: packages and build'
Set-Location "$root\desktop"
# Pin the registry: the lockfile's tarballs live on npmjs; a PC-wide npm mirror
# config (e.g. npmmirror) rewrites the hosts and can 404 on a missing tarball.
& npm ci --no-audit --no-fund --registry=https://registry.npmjs.org/
if ($LASTEXITCODE) { Fail 'npm ci failed' }
& npm run test --silent
if ($LASTEXITCODE) { Fail 'desktop unit tests failed' }
& npm run build
if ($LASTEXITCODE) { Fail 'desktop build failed' }

Step 'Health check'
Set-Location "$root\engine"
& .venv\Scripts\python.exe -m tt_engine.doctor
Write-Host "`nSetup finished. Start the app with: powershell -File scripts\start.ps1" -ForegroundColor Green
