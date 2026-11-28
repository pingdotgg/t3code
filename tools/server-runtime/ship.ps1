# Switches this Windows host's T3 background service (a scheduled task) to a fork build, once no
# agent is working. Windows counterpart of ship.sh; see README.md.
#
#   powershell -File ship.ps1 -Archive <t3-<version>-win32-x64.zip> [-Now] [-NotifyThread <id>] [-Commit <sha>]
#
# It copies itself to ~/.t3/fork-switch and re-runs there as a one-off scheduled task, because
# ending the service's task ends the agent shells it started. Log: ~/.t3/fork-switch/ship.log.
param(
  [Parameter(Mandatory = $true)] [string] $Archive,
  [string] $NotifyThread = "",
  [string] $Commit = "",
  [switch] $Now,
  [switch] $Detached,
  [int] $QuietChecks = 4,
  [int] $CheckSeconds = 30,
  [int] $MaxWaitHours = 8
)
$ErrorActionPreference = "Stop"

$T3Home = if ($env:T3CODE_HOME) { $env:T3CODE_HOME } else { Join-Path $env:USERPROFILE ".t3" }
$Versions = Join-Path $T3Home "runtime\versions"
$UserData = Join-Path $T3Home "userdata"
$Db = Join-Path $UserData "statev2.sqlite"
$RuntimeFile = Join-Path $UserData "server-runtime.json"
$Work = Join-Path $T3Home "fork-switch"
$Log = Join-Path $Work "ship.log"
New-Item -ItemType Directory -Force $Work | Out-Null

function Log([string] $Text) {
  Add-Content -Path $Log -Value "$(Get-Date -Format s) $Text" -Encoding utf8
}

# --- 1. Leave the service's process tree -------------------------------------------------------
if (-not $Detached) {
  $Archive = (Resolve-Path $Archive).Path
  $self = Join-Path $Work "ship.ps1"
  if ($PSCommandPath -ne $self) { Copy-Item $PSCommandPath $self -Force }
  $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$self`" -Archive `"$Archive`" -Detached"
  if ($Now) { $arguments += " -Now" }
  if ($NotifyThread) { $arguments += " -NotifyThread $NotifyThread" }
  if ($Commit) { $arguments += " -Commit $Commit" }
  $action = New-ScheduledTaskAction -Execute powershell.exe -Argument $arguments
  Register-ScheduledTask -TaskName T3ForkShip -Force -Action $action | Out-Null
  Start-ScheduledTask -TaskName T3ForkShip
  Write-Output "started scheduled task T3ForkShip; log: $Log"
  exit 0
}

trap { Log "FAILED: $($_.Exception.Message)"; exit 1 }
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$Backup = Join-Path $Work "backup-$Stamp"
Log "start archive=$Archive now=$Now notify=$NotifyThread"

# --- 2. Unpack next to the installed runtimes --------------------------------------------------
$Stem = [IO.Path]::GetFileNameWithoutExtension($Archive)       # t3-<version>-win32-x64
$Version = $Stem -replace '^t3-', '' -replace '-win32-[a-z0-9]+$', ''
$Target = Join-Path $Versions $Version
$Sentinel = Join-Path $Target ".install-complete"
if (-not ((Test-Path $Sentinel) -and ((Get-Content $Sentinel -Raw).Trim() -eq $Version))) {
  $staging = Join-Path $Versions ".staging-$Version"
  if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
  New-Item -ItemType Directory -Force $staging | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xf $Archive -C $staging
  if ($LASTEXITCODE -ne 0) { throw "tar could not unpack $Archive" }
  $got = (& (Join-Path $staging "$Stem\t3.exe") --version 2>&1 | Select-Object -Last 1)
  if ("$got" -ne "t3 v$Version") { throw "unpacked t3 reports '$got', expected 't3 v$Version'" }
  [IO.File]::WriteAllText((Join-Path $staging "$Stem\.install-complete"), $Version)
  if (Test-Path $Target) { Remove-Item -Recurse -Force $Target }
  Move-Item (Join-Path $staging $Stem) $Target
  Remove-Item -Recurse -Force $staging
  Log "installed runtime $Target"
}
if ($Commit) {
  Set-Content -Path (Join-Path $Target "fork-build.json") -Encoding utf8 -Value "{`"version`":`"$Version`",`"commit`":`"$Commit`"}"
}
$New = Join-Path $Target "t3.exe"

# --- 3. Wait until no agent works and nobody records a voice message ---------------------------
$BusyScript = Join-Path $Work "busy-threads.mjs"
@'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2], { readOnly: true });
for (const row of db.prepare("select distinct thread_id from orchestration_v2_projection_runs where status in ('running','starting','queued','preparing','waiting')").all()) console.log(row.thread_id);
'@ | Set-Content -Path $BusyScript -Encoding utf8
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { $Node = "C:\fleet\tools\node\node.exe" }

function Get-BusyThreads {
  $out = & $Node --no-warnings $BusyScript $Db 2>$null
  if ($LASTEXITCODE -ne 0) { return @("unreadable") }
  @($out | Where-Object { $_ -match '^[0-9a-f-]{36}$' })
}
function Test-VoiceLive {
  $live = Join-Path $env:USERPROFILE ".t3-voice\live"
  (Test-Path $live) -and @(Get-ChildItem $live -Force -ErrorAction SilentlyContinue).Count -gt 0
}
function Read-Runtime { try { Get-Content $RuntimeFile -Raw | ConvertFrom-Json } catch { $null } }

if ($Now) { $QuietChecks = 1 }
$quiet = 0
$giveUp = (Get-Date).AddHours($MaxWaitHours)
while ($quiet -lt $QuietChecks) {
  if ((Get-Date) -gt $giveUp) { Log "gave up: never quiet for long enough"; exit 2 }
  $busy = if ($Now) { @() } else { @(Get-BusyThreads) }
  if ($busy.Count -eq 0 -and -not (Test-VoiceLive)) { $quiet++ } else { $quiet = 0 }
  if ($quiet -lt $QuietChecks) { Start-Sleep -Seconds $CheckSeconds }
}
$Interrupted = @(Get-BusyThreads | Where-Object { $_ -ne $NotifyThread -and $_ -ne "unreadable" })

# The service is the scheduled task whose action runs a launcher from versions\.
$Task = Get-ScheduledTask | Where-Object {
  ($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -match '__service-launcher' -and
  ($_.Actions | ForEach-Object { $_.Arguments }) -like "*$Versions*"
} | Select-Object -First 1
if (-not $Task) { throw "no T3 service task found" }
$OldExe = [regex]::Match(($Task.Actions | Select-Object -First 1).Arguments, '"([^"]+\\t3\.exe)"').Groups[1].Value
$OldDir = Split-Path $OldExe
$OldVersion = Split-Path $OldDir -Leaf
$old = Read-Runtime
Log "quiet; task $($Task.TaskName) runs $OldVersion (pid $($old.pid)); interrupting $($Interrupted.Count) threads"

# --- 4. Stop, back up the database and the old runtime -----------------------------------------
function Get-ServiceProcesses([string] $Dir) {
  @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$Dir\") })
}
function Stop-Service3([string] $Dir) {
  # Ending the task closes the launcher's console, which it takes as SIGTERM.
  & schtasks.exe /End /TN $Task.TaskName 2>&1 | Out-Null
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline -and (Get-ServiceProcesses $Dir).Count -gt 0) { Start-Sleep -Seconds 2 }
  foreach ($p in Get-ServiceProcesses $Dir) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}
Stop-Service3 $OldDir
New-Item -ItemType Directory -Force $Backup | Out-Null
foreach ($f in @("statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm", "server-owner.sqlite", "server-owner.sqlite-journal", "settings.json")) {
  $src = Join-Path $UserData $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $Backup $f) }
}
Copy-Item (Join-Path $T3Home "runtime\service-state.json") (Join-Path $Backup "service-state.json")
# The new server prunes runtimes it does not run; a copy outside versions\ survives.
$Rollback = Join-Path $Work "rollback\$OldVersion"
if ($OldVersion -ne $Version -and -not (Test-Path (Join-Path $Rollback "t3.exe"))) {
  New-Item -ItemType Directory -Force (Split-Path $Rollback) | Out-Null
  robocopy $OldDir $Rollback /E /NFL /NDL /NJH /NJS /NP | Out-Null
}
Set-Content -Path (Join-Path $Work "last-backup") -Value $Backup -Encoding utf8
Log "backup at $Backup, old runtime kept at $Rollback"

function Wait-Server([datetime] $Since) {
  $deadline = (Get-Date).AddMinutes(15)
  while ((Get-Date) -lt $deadline) {
    $rt = Read-Runtime
    if ($rt -and ([datetime]$rt.startedAt).ToUniversalTime() -gt $Since.ToUniversalTime()) {
      try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "$($rt.origin)/" | Out-Null; return $rt } catch {}
    }
    Start-Sleep -Seconds 5
  }
  return $null
}
function Send-Thread([string] $Exe, [string] $ThreadId, [string] $Message) {
  for ($i = 0; $i -lt 5; $i++) {
    $out = & $Exe thread send $ThreadId $Message 2>&1
    Log "thread send $ThreadId exit=$LASTEXITCODE $out"
    if ($LASTEXITCODE -eq 0) { return }
    Start-Sleep -Seconds 15
  }
}
function Resume-Interrupted([string] $Exe) {
  foreach ($t in $Interrupted) {
    Send-Thread $Exe $t "[T3 neu gestartet] Der T3-Server auf $env:COMPUTERNAME wurde fuer ein Update neu gestartet und hat deinen Turn unterbrochen. Mach dort weiter, wo du aufgehoert hast."
  }
}
function Send-Wake([string] $Exe, [string] $Message) { if ($NotifyThread) { Send-Thread $Exe $NotifyThread $Message } }

# --- 5. Repoint the service and start it -------------------------------------------------------
$since = Get-Date
& $New service install --allow-downgrade *>> $Log
$installed = $LASTEXITCODE -eq 0
$rt = if ($installed) { Wait-Server -Since $since } else { $null }
if ($rt -and $rt.serverVersion -eq $Version) {
  Log "new server pid=$($rt.pid) version=$($rt.serverVersion) origin=$($rt.origin)"
  Set-Content -Path (Join-Path $Work "done") -Value "$Stamp $Version $Commit" -Encoding utf8
  Resume-Interrupted $New
  Send-Wake $New "[Fork-Umstieg] $env:COMPUTERNAME laeuft auf dem Fork ($Version $Commit). Alte Version $OldVersion liegt in $Rollback. Log: $Log"
  Log "done"
  Unregister-ScheduledTask -TaskName T3ForkShip -Confirm:$false -ErrorAction SilentlyContinue
  exit 0
}

# --- 6. Roll back ------------------------------------------------------------------------------
Log "new server did not come up on $Version (install exit ok: $installed); rolling back to $OldVersion"
# The keeper (hosts job t3-fork-ship) never retries a version that rolled back here.
Set-Content -Path (Join-Path $Work "failed-$Version") -Value $Stamp -Encoding utf8
Stop-Service3 $Target
foreach ($f in @("statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm", "server-owner.sqlite", "server-owner.sqlite-journal")) {
  $dst = Join-Path $UserData $f
  Remove-Item $dst -Force -ErrorAction SilentlyContinue
  $saved = Join-Path $Backup $f
  if (Test-Path $saved) { Copy-Item $saved $dst -Force }
}
if (-not (Test-Path $OldExe)) { robocopy $Rollback $OldDir /E /NFL /NDL /NJH /NJS /NP | Out-Null }
$since = Get-Date
& $OldExe service install --allow-downgrade *>> $Log
$rt = Wait-Server -Since $since
Log "rollback server pid=$($rt.pid) version=$($rt.serverVersion)"
Resume-Interrupted $OldExe
Send-Wake $OldExe "[Fork-Umstieg] $env:COMPUTERNAME`: FEHLGESCHLAGEN, alte Version $OldVersion wiederhergestellt. Log: $Log"
exit 3
