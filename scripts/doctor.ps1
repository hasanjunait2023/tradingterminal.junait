# Health check: python, packages, credential store, MT5 terminals, AI providers. Prints no secrets.
$root = Split-Path -Parent $PSScriptRoot
Set-Location "$root\engine"
& .venv\Scripts\python.exe -m tt_engine.doctor @args
exit $LASTEXITCODE
