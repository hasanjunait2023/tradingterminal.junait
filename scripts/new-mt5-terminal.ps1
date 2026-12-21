# Make a portable MT5 terminal for one account: copies an installed MetaTrader 5 folder.
# Usage: powershell -File scripts\new-mt5-terminal.ps1 -Source "C:\Program Files\MetaTrader 5" -Name exness-demo-1
# Then start it once with /portable, log in, press Ctrl+E (Algo Trading on) and close it.
param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Name, [string]$Base = 'C:\MT5')
$ErrorActionPreference = 'Stop'
if ($Name -notmatch '^[A-Za-z0-9_.-]{1,40}$') { throw 'Name: letters, digits, - _ . only' }
if (-not (Test-Path (Join-Path $Source 'terminal64.exe'))) { throw "terminal64.exe not found in $Source" }
$dest = Join-Path $Base $Name
if (Test-Path $dest) { throw "$dest already exists; pick another name" }
New-Item -ItemType Directory -Force -Path $Base | Out-Null
# copy program files only, not the source terminal's own accounts, logs or history
robocopy $Source $dest /E /XD Config logs Bases MQL5\Logs Tester /NFL /NDL /NJH /NJS | Out-Null
if (-not (Test-Path (Join-Path $dest 'terminal64.exe'))) { throw 'copy failed' }
Write-Host "Made $dest"
Write-Host "Next: & '$dest\terminal64.exe' /portable   (log in, Ctrl+E, close)"
Write-Host "In the app: Settings > Add MT5 account > terminal path = $dest\terminal64.exe"
