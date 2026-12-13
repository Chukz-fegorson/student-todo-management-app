# StudyFlow — Connect to the LIVE cloud database from this machine
#
# Usage:
#   .\scripts\db-cloud.ps1                     # open interactive psql on the live DB
#   .\scripts\db-cloud.ps1 -c "SELECT ...;"    # run a single query
#   .\scripts\db-cloud.ps1 -Dump               # dump the live DB to a .sql file
#
# The live connection string is read from server\.env.production.local
# (created by `vercel env pull`). Re-pull it if the credentials rotate:
#   cd server; vercel env pull .env.production.local --environment production

param(
  [string]$c,
  [switch]$Dump,
  [string]$Out = "studyflow-cloud-dump.sql"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root "server\.env.production.local"
$psql = Join-Path $root ".tools\pgsql\bin\psql.exe"
$pgdump = Join-Path $root ".tools\pgsql\bin\pg_dump.exe"

if (-not (Test-Path $envFile)) {
  throw "Missing $envFile. Run: cd server; vercel env pull .env.production.local --environment production"
}

$url = ((Get-Content $envFile | Where-Object { $_ -match "^DATABASE_URL=" }) -split '=', 2)[1].Trim('"', ' ', "`r", "`n")
if (-not $url) { throw "DATABASE_URL not found in $envFile" }

if ($Dump) {
  Write-Host "Dumping live database to $Out ..."
  & $pgdump $url --no-owner --no-acl -f $Out
  Write-Host "Done: $Out"
  exit $LASTEXITCODE
}

if ($c) {
  & $psql $url -c $c
} else {
  Write-Host "Opening interactive psql on the LIVE cloud database. Type \q to exit." -ForegroundColor Cyan
  & $psql $url
}
