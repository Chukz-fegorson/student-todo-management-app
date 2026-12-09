$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$pgRoot = Join-Path $root ".tools\pgsql"
$dataDir = Join-Path $root ".data\pgdata"
$pgCtl = Join-Path $pgRoot "bin\pg_ctl.exe"

if (-not (Test-Path $pgCtl)) {
  throw "PostgreSQL is not installed in this project."
}

& $pgCtl -D $dataDir status *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host "PostgreSQL is not running."
  exit 0
}

& $pgCtl -D $dataDir -m fast stop
Write-Host "PostgreSQL stopped."
