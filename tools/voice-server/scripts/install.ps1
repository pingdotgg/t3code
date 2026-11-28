# Installs the voice server for the current Windows user and starts it at every logon.
# Update: rerun without parameters; config, vocabulary and queued jobs are kept. The restart waits
# while someone is recording (-Now skips that). The paths are needed only for the first install.
param(
  [string] $WhisperDirectory = "",
  [string] $Model = "",
  [string] $Ffmpeg = "",
  [string] $VadModel = "",
  # The CLI the desktop app installs; a global npm t3 can be older and lack `thread send --mode`.
  [string] $T3Command = (Join-Path $env:USERPROFILE ".t3\bin\t3.cmd"),
  [int] $Port = 4791,
  [switch] $Now
)
$ErrorActionPreference = "Stop"

$taskName = "T3VoiceServer"
$home_ = Join-Path $env:USERPROFILE ".t3-voice"
$app = Join-Path $home_ "app"
$configPath = Join-Path $home_ "config.json"
New-Item -ItemType Directory -Force $app | Out-Null

if (-not (Test-Path $configPath) -and (-not $WhisperDirectory -or -not $Model -or -not $Ffmpeg)) {
  throw "First install: pass -WhisperDirectory, -Model and -Ffmpeg."
}

# A recording in progress streams into live\; restarting would cut its preview.
$live = Join-Path $home_ "live"
$waited = 0
while (-not $Now -and (Test-Path $live) -and (Get-ChildItem $live -Force | Select-Object -First 1)) {
  if ($waited -ge 900) { throw "Someone is still recording; rerun later or pass -Now." }
  if ($waited -eq 0) { Write-Output "Waiting for a recording in progress to end." }
  Start-Sleep -Seconds 5
  $waited += 5
}

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $taskName
}
# Stopping the task ends only its console host (conhost --headless detaches), so the service
# itself goes by its port, and its whisper-server child by name.
$installedPort = if (Test-Path $configPath) { (Get-Content -Raw $configPath | ConvertFrom-Json).port } else { $Port }
Get-NetTCPConnection -LocalPort $installedPort -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Copy-Item -Recurse -Force (Join-Path $PSScriptRoot "..\src") $app
Copy-Item -Force (Join-Path $PSScriptRoot "..\package.json") $app

if (-not (Test-Path $configPath)) {
  $config = [ordered]@{
    port        = $Port
    whisperCli  = Join-Path $WhisperDirectory "whisper-cli.exe"
    whisperCwd  = $WhisperDirectory
    whisperArgs = @("-bs", "5")
    model       = $Model
    vadModel    = $VadModel
    ffmpeg      = $Ffmpeg
    t3Command   = $T3Command
    engines     = @("cloud", "local")
  }
  # .NET writes without the BOM that Set-Content adds, which JSON.parse rejects.
  [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json))
}

$vocabularyPath = Join-Path $home_ "vocabulary.json"
if (-not (Test-Path $vocabularyPath)) {
  Copy-Item (Join-Path $PSScriptRoot "..\vocabulary.example.json") $vocabularyPath
}

$node = (Get-Command node).Source
$log = Join-Path $home_ "service.log"
$launcher = Join-Path $home_ "run.cmd"
# A launcher file, because conhost mangles a quoted command line.
[IO.File]::WriteAllText($launcher, "@`"$node`" `"$app\src\main.ts`" >> `"$log`" 2>&1`r`n")
$action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless `"$launcher`"" -WorkingDirectory $app
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# The default task priority 7 also lowers I/O and memory priority, and whisper inherits it:
# its model is then the first thing evicted when RAM runs short.
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -Priority 4
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline -and -not (Get-NetTCPConnection -LocalPort $installedPort -State Listen -ErrorAction SilentlyContinue)) {
  Start-Sleep -Milliseconds 500
}
if (-not (Get-NetTCPConnection -LocalPort $installedPort -State Listen -ErrorAction SilentlyContinue)) {
  throw "The service did not start; see $log."
}
Write-Output "Running. Phones connected to T3 Code on this computer use it on their own."
