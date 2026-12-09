param([int]$Port = 5432)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$pgRoot = Join-Path $root ".tools\pgsql"
$dataDir = Join-Path $root ".data\pgdata"
$logFile = Join-Path $dataDir "server.log"
$pgCtl = Join-Path $pgRoot "bin\pg_ctl.exe"

if (-not (Test-Path $pgCtl)) {
  throw "PostgreSQL is not installed in this project yet. Run scripts/setup-db.ps1 (or see docs/CONSOLIDATION_PLAN.md)."
}

& $pgCtl -D $dataDir status *> $null
if ($LASTEXITCODE -eq 0) {
  Write-Host "PostgreSQL is already running."
  exit 0
}

& $pgCtl -D $dataDir -l $logFile -o "-p $Port" -w start
Start-Sleep -Seconds 2
Write-Host "PostgreSQL started on localhost:$Port."
