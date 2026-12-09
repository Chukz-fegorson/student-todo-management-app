param([string]$BaseUrl = "http://localhost:4000")

$ErrorActionPreference = "Stop"
$stamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$password = "StudyFlow!2026"
$schoolEmail = "smoke.school.$stamp@studyflow.local"
$studentEmail = "smoke.student.$stamp@studyflow.local"

function Invoke-Api {
  param(
    [string]$Method,
    [string]$Path,
    [object]$Body,
    [string]$Token
  )
  $headers = @{}
  if ($Token) { $headers["Authorization"] = "Bearer $Token" }
  $params = @{
    Method = $Method
    Uri = "$BaseUrl$Path"
    Headers = $headers
    ContentType = "application/json"
  }
  if ($null -ne $Body) { $params["Body"] = ($Body | ConvertTo-Json -Depth 8) }
  return Invoke-RestMethod @params
}

Write-Host "1. Health check"
$health = Invoke-Api -Method GET -Path "/health"
Write-Host "   OK: $($health | ConvertTo-Json -Compress)"

Write-Host "2. Register school"
$school = Invoke-Api -Method POST -Path "/auth/register" -Body @{
  name = "Smoke Test College"
  email = $schoolEmail
  password = $password
  role = "school"
  schoolName = "Smoke Test College"
  stateName = "Lagos"
  lgaName = "Ikeja"
  signupKey = "school-test-2026"
}
$schoolToken = $school.token
$schoolId = $school.user.schoolId

Write-Host "3. Register student"
$student = Invoke-Api -Method POST -Path "/auth/register" -Body @{
  name = "Smoke Test Student"
  email = $studentEmail
  password = $password
  role = "student"
  schoolId = $schoolId
  grade = "SS2"
}
$studentToken = $student.token

Write-Host "4. Student submits a task"
$task = Invoke-Api -Method POST -Path "/tasks" -Token $studentToken -Body @{
  title = "Smoke test assignment"
  description = "Created by scripts/smoke-test.ps1"
  category = "Assignment"
  priority = "High"
  status = "Submitted"
  progress = 100
  learningSummary = "Verified that auth, tasks, database writes and API mapping work end to end."
}
Write-Host "   Task: $($task.id) [$($task.status)]"

Write-Host "5. School grades the task"
$graded = Invoke-Api -Method POST -Path "/tasks/$($task.id)/grade" -Token $schoolToken -Body @{
  grade = "A"
  feedback = "Smoke test passed."
}

Write-Host "6. School analytics"
$overview = Invoke-Api -Method GET -Path "/analytics/overview" -Token $schoolToken
$scorecard = Invoke-Api -Method GET -Path "/analytics/scorecard" -Token $schoolToken
$intelligence = Invoke-Api -Method GET -Path "/analytics/intelligence" -Token $schoolToken
Write-Host "   Students: $($overview.studentsCount), tasks: $($overview.tasksCount)"
Write-Host "   Intelligence trends: $($intelligence.trends.Count), alerts: $($intelligence.alerts.Count), queue: $($intelligence.interventionQueue.Count)"

Write-Host "7. Directory and notifications"
$schools = Invoke-Api -Method GET -Path "/directory/schools" -Token $studentToken
$notifications = Invoke-Api -Method GET -Path "/notifications" -Token $studentToken
Write-Host "   Directory schools: $($schools.Count), notifications: $($notifications.Count)"

Write-Host ""
Write-Host "SMOKE TEST PASSED"
Write-Host "School:  $schoolEmail"
Write-Host "Student: $studentEmail"
Write-Host "Task:    $($graded.id) graded $($graded.grade)"
