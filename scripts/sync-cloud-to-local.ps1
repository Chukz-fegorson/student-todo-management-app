# StudyFlow - Sync the LIVE (Neon) database into the LOCAL Postgres.
#
# This makes your local Postgres a periodic copy of the live database, so you
# can inspect live activity with your normal local tools.
#
# Usage:
#   .\scripts\sync-cloud-to-local.ps1              # full sync
#   .\scripts\sync-cloud-to-local.ps1 -DryRun      # show row counts only
#   .\scripts\sync-cloud-to-local.ps1 -Register    # install a Windows Task
#                                                  # (every hour) to run it
#   .\scripts\sync-cloud-to-local.ps1 -Unregister  # remove the scheduled task
#
# It reads server\.env.production.local (cloud URL, from `vercel env pull`)
# and server\.env (local URL). Re-pull the cloud URL if credentials rotate:
#   cd server; vercel env pull .env.production.local --environment production

param(
  [switch]$DryRun,
  [switch]$Register,
  [switch]$Unregister,
  [string]$Interval = "Hourly"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = "C:\Users\chuks.omedo\AppData\Local\Programs\nodejs-studyflow\node.exe" }

# node writes progress/warnings to stderr; keep them out of PowerShell's error
# stream so -ErrorActionPreference Stop does not abort on a benign warning.
$env:NODE_NO_WARNINGS = "1"

$script = Join-Path $root "scripts\sync-cloud-to-local.cjs"
$taskName = "StudyFlow Sync Live DB -> Local"

if ($Unregister) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed scheduled task '$taskName'."
  exit 0
}

if ($Register) {
  $action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`"" -WorkingDirectory $root
  switch ($Interval) {
    "Hourly"  { $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Hours 1) }
    "Daily"   { $trigger = New-ScheduledTaskTrigger -Daily -At 3am }
    default   { $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Hours 1) }
  }
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopOnIdleEnd
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive
  try {
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force -ErrorAction Stop | Out-Null
    Write-Host "Registered scheduled task '$taskName' ($Interval). Manage it in Task Scheduler."
  } catch {
    Write-Error "Failed to register scheduled task: $($_.Exception.Message)"
    exit 1
  }
  exit 0
}

if ($DryRun) {
  & $node $script --dry-run
} else {
  & $node $script
}
