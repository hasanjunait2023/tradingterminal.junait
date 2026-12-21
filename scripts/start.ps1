# Start the Trading Terminal (the desktop app starts the engine itself).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path "$root\engine\.venv\Scripts\python.exe")) { Write-Host 'Run scripts\setup.ps1 first.' -ForegroundColor Red; exit 1 }
if (-not (Test-Path "$root\desktop\dist\index.html")) { Set-Location "$root\desktop"; & npm run build }
Set-Location "$root\desktop"
& npm start
