$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$nodeDir = "C:\Users\chuks.omedo\AppData\Local\Programs\nodejs-studyflow"
$env:Path = "$nodeDir;$env:Path"

function Test-Frontend {
  $listener = Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue
  return [bool]$listener
}

Set-Location $root

if (Test-Frontend) {
  Write-Host "StudyFlow is already running. Opening http://localhost:5173 ..."
  Start-Process "http://localhost:5173"
  exit 0
}

Write-Host "Starting StudyFlow (PostgreSQL + backend + frontend)..."
Start-Process -FilePath "cmd.exe" -ArgumentList "/k", "npm run dev" -WorkingDirectory $root

for ($i = 0; $i -lt 90; $i++) {
  if (Test-Frontend) {
    Write-Host "StudyFlow is ready at http://localhost:5173"
    Start-Process "http://localhost:5173"
    exit 0
  }
  Start-Sleep -Seconds 2
}

Write-Host "StudyFlow did not become ready in time. Check the 'npm run dev' window for errors."
