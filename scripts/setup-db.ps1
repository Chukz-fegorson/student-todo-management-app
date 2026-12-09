param(
  [int]$Port = 5432,
  [string]$DbName = "studyflow",
  [string]$DbUser = "studyflow",
  [string]$DbPassword = "password"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$pgRoot = Join-Path $root ".tools\pgsql"
$dataDir = Join-Path $root ".data\pgdata"
$logFile = Join-Path $dataDir "server.log"
$pgCtl = Join-Path $pgRoot "bin\pg_ctl.exe"
$initDb = Join-Path $pgRoot "bin\initdb.exe"

if (-not (Test-Path $pgCtl)) {
  throw "PostgreSQL binaries not found at $pgRoot. See docs/CONSOLIDATION_PLAN.md for the portable install step."
}

if (-not (Test-Path $dataDir)) {
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
  $pwFile = Join-Path $env:TEMP "studyflow-pg-password.txt"
  Set-Content -Path $pwFile -Value $DbPassword -NoNewline
  try {
    & $initDb -D $dataDir -U $DbUser -A scram-sha-256 --pwfile $pwFile --encoding=UTF8 --locale=C
  } finally {
    Remove-Item $pwFile -Force -ErrorAction SilentlyContinue
  }
}

$status = & $pgCtl -D $dataDir status 2>$null
if ($LASTEXITCODE -ne 0) {
  & $pgCtl -D $dataDir -l $logFile -o "-p $Port" -w start
  Start-Sleep -Seconds 2
}

$env:PGPASSWORD = $DbPassword
$dbExists = & (Join-Path $pgRoot "bin\psql.exe") -w -h localhost -p $Port -U $DbUser -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$DbName'"
if ($dbExists -notmatch "1") {
  & (Join-Path $pgRoot "bin\createdb.exe") -w -h localhost -p $Port -U $DbUser $DbName
}
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue

Write-Host "PostgreSQL is running on localhost:$Port (database: $DbName, user: $DbUser)."
