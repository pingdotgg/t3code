# Windows half of the desktop update-path gate. Each phase is one workflow step.
#   pwsh win.ps1 <phase>
# Env: WORK (with feed/ and from/), FROM_VERSION, TO_VERSION, FEED_PORT, CDP_PORT.
param([Parameter(Mandatory)][string]$Phase)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$work = $env:WORK
$feed = Join-Path $work 'feed'
$from = Join-Path $work 'from'
$out = Join-Path $work 'out'
$feedPort = if ($env:FEED_PORT) { $env:FEED_PORT } else { '8443' }
$cdpPort = if ($env:CDP_PORT) { $env:CDP_PORT } else { '9222' }
New-Item -ItemType Directory -Force $out | Out-Null
$report = Join-Path $out 'report.md'

function Say([string]$text) { Write-Host $text; Add-Content -Path $report -Value $text }
function Die([string]$text) { Say "FAIL: $text"; exit 1 }

function Get-UninstallEntry {
  $roots = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    foreach ($key in Get-ChildItem $root) {
      $entry = Get-ItemProperty $key.PSPath
      if ($entry.DisplayName -like 'The Hub*' -or $entry.Publisher -eq 'Truly Free, Inc.') {
        return [pscustomobject]@{ Key = $key.PSPath; Entry = $entry }
      }
    }
  }
  return $null
}

function Get-AppExe {
  $found = Get-UninstallEntry
  if (-not $found) { Die 'no uninstall entry for The Hub' }
  $icon = ($found.Entry.DisplayIcon -replace '"', '') -replace ',\d+$', ''
  if ($icon -and (Test-Path $icon)) { return Get-Item $icon }
  $dir = $found.Entry.InstallLocation -replace '"', ''
  $exe = Get-ChildItem $dir -Filter '*.exe' | Where-Object { $_.Name -notlike 'Uninstall*' } | Select-Object -First 1
  if (-not $exe) { Die "no app exe in $dir" }
  return $exe
}

function Get-AppProcesses([string]$dir) {
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) }
}

function Show-Signature([string]$path, [string]$label) {
  $sig = Get-AuthenticodeSignature -FilePath $path
  Say "${label}: Authenticode $($sig.Status); signer $($sig.SignerCertificate.Subject); timestamp $($sig.TimeStamperCertificate.Subject)"
  return $sig
}

# The runner ends processes a step starts when that step ends, so the feed is served from the
# step that drives the app.
function Start-Feed {
  $log = Join-Path $out 'feed-access.log'
  Start-Process -FilePath node -ArgumentList @("`"$(Join-Path $here 'serve-feed.mjs')`"", "`"$feed`"", $feedPort, "`"$(Join-Path $work 'certs/leaf.pem')`"", "`"$(Join-Path $work 'certs/leaf.key')`"", "`"$log`"") -RedirectStandardOutput (Join-Path $out 'feed-server.log') -RedirectStandardError (Join-Path $out 'feed-server.err.log') -WindowStyle Hidden
  $ok = $false
  foreach ($i in 1..20) {
    try { Invoke-WebRequest -UseBasicParsing "https://localhost:$feedPort/latest.yml" -TimeoutSec 5 | Out-Null; $ok = $true; break } catch { Start-Sleep 1 }
  }
  if (-not $ok) { Die "the feed at https://localhost:$feedPort/ is not reachable with system trust" }
}

# The whole screen, so the window's own controls show beside the app's content.
function Save-Screenshot {
  Start-Sleep 8
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $bitmap.Save((Join-Path $out 'screenshot-after-update.png'), [System.Drawing.Imaging.ImageFormat]::Png)
    Say "screenshot: screenshot-after-update.png ($($bounds.Width)x$($bounds.Height))"
  } catch {
    Say "WARN: screenshot failed: $_"
  }
  # A runner without an interactive desktop captures nothing, so also capture the page itself.
  Get-AppProcesses $env:APP_DIR | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep 5
  Start-Process -FilePath $env:APP_EXE -ArgumentList "--remote-debugging-port=$cdpPort" | Out-Null
  & node (Join-Path $here 'capture-page.mjs') $cdpPort (Join-Path $out 'screenshot-page.png') 2>&1 | ForEach-Object { Say "$_" }
  Say 'Windows draws the caption buttons over the page (titleBarOverlay); they are not in screenshot-page.png'
}

switch ($Phase) {
  # Gate 3 (Windows): the installer the feed serves is signed by Truly Free, Inc.
  'signatures' {
    $exes = Get-ChildItem $feed -Filter '*.exe'
    if (-not $exes) { Die 'the feed has no .exe' }
    foreach ($exe in $exes) {
      $sig = Show-Signature $exe.FullName $exe.Name
      if ($sig.Status -ne 'Valid') { Die "$($exe.Name) signature is $($sig.Status): $($sig.StatusMessage)" }
      if ($sig.SignerCertificate.Subject -notmatch 'Truly Free, Inc\.') { Die "$($exe.Name) is signed by $($sig.SignerCertificate.Subject)" }
      Say "$($exe.Name): ProductVersion $($exe.VersionInfo.ProductVersion), FileVersion $($exe.VersionInfo.FileVersion)"
    }
    Say 'PASS: feed installer signed by Truly Free, Inc.'
  }

  'install-from' {
    $installer = Join-Path $from "TheHub-$($env:FROM_VERSION)-x64.exe"
    Show-Signature $installer "from installer" | Out-Null
    $p = Start-Process -FilePath $installer -ArgumentList '/S' -PassThru
    if (-not $p.WaitForExit(300000)) { Die 'the from installer did not finish within 300s' }
    Say "from installer exit code $($p.ExitCode)"
    $exe = Get-AppExe
    $dir = $exe.DirectoryName
    # A silent install may start the app; the harness starts it itself with DevTools on.
    Get-AppProcesses $dir | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $entry = (Get-UninstallEntry).Entry
    Say "installed $($entry.DisplayName) $($entry.DisplayVersion) at $dir ($($exe.Name))"
    if ($entry.DisplayVersion -ne $env:FROM_VERSION) { Die "installed DisplayVersion $($entry.DisplayVersion) != $($env:FROM_VERSION)" }
    Add-Content -Path $env:GITHUB_ENV -Value "APP_EXE=$($exe.FullName)"
    Add-Content -Path $env:GITHUB_ENV -Value "APP_DIR=$dir"
  }

  'start-feed' {
    & bash (Join-Path $here 'make-certs.sh') (Join-Path $work 'certs')
    if ($LASTEXITCODE -ne 0) { Die 'cannot make certificates' }
    $ca = Import-Certificate -FilePath (Join-Path $work 'certs/ca.cer') -CertStoreLocation Cert:\LocalMachine\Root
    Say "trusted CI root $($ca.Thumbprint) in LocalMachine\Root"
    $policyDir = 'C:\Program Files\T3Code'
    New-Item -ItemType Directory -Force $policyDir | Out-Null
    $policy = '{"schemaVersion":1,"organization":"Update path CI","limits":{"updates":{"mode":"auto","feedUrl":"https://localhost:' + $feedPort + '/"}}}'
    [IO.File]::WriteAllText((Join-Path $policyDir 'policy.json'), $policy)
    Say "feed at https://localhost:$feedPort/ via managed policy $policyDir\policy.json"
  }

  'drive' {
    Start-Feed
    $env:FEED_PROBE_URL = "https://localhost:$feedPort/latest.yml"
    Start-Process -FilePath $env:APP_EXE -ArgumentList "--remote-debugging-port=$cdpPort" | Out-Null
    & node (Join-Path $here 'drive-update.mjs') $cdpPort $env:TO_VERSION (Join-Path $out 'updater-states.jsonl') 2>&1 | Tee-Object -FilePath (Join-Path $out 'drive.log')
    $code = $LASTEXITCODE
    Get-Content (Join-Path $out 'drive.log') | Add-Content -Path $report
    if ($code -ne 0) {
      Get-ChildItem "$env:USERPROFILE\.thehub", "$env:USERPROFILE\.trucode" -Recurse -Filter 'desktop.trace.ndjson' -ErrorAction SilentlyContinue |
        Select-String -Pattern 'updater' | Select-Object -Last 15 | ForEach-Object { Say $_.Line.Substring(0, [Math]::Min(1500, $_.Line.Length)) }
      Die 'driving the updater failed'
    }
  }

  'await-update' {
    $deadline = (Get-Date).AddSeconds(600)
    $version = $null
    while ((Get-Date) -lt $deadline) {
      $entry = (Get-UninstallEntry).Entry
      $version = $entry.DisplayVersion
      $fileVersion = (Get-Item $env:APP_EXE -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
      if ($version -eq $env:TO_VERSION -and $fileVersion -like "$($env:TO_VERSION)*") { break }
      Start-Sleep 5
    }
    if ($version -ne $env:TO_VERSION) { Die "after 600s the uninstall entry still says $version" }
    Say "uninstall DisplayVersion is now $version"
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline -and -not (Get-AppProcesses $env:APP_DIR)) { Start-Sleep 5 }
    if (Get-AppProcesses $env:APP_DIR) {
      Say 'the installer relaunched the app'
    } else {
      Say 'WARN: the installer did not relaunch the app within 180s; launching it'
      Start-Process -FilePath $env:APP_EXE | Out-Null
      Start-Sleep 20
      if (-not (Get-AppProcesses $env:APP_DIR)) { Die 'the updated app does not stay running' }
    }
  }

  'verify-after' {
    $exe = Get-Item $env:APP_EXE
    $entry = (Get-UninstallEntry).Entry
    Say "exe ProductVersion $($exe.VersionInfo.ProductVersion), FileVersion $($exe.VersionInfo.FileVersion); uninstall DisplayVersion $($entry.DisplayVersion)"
    if ($exe.VersionInfo.ProductVersion -notlike "$($env:TO_VERSION)*") { Die "exe ProductVersion $($exe.VersionInfo.ProductVersion) != $($env:TO_VERSION)" }
    if ($entry.DisplayVersion -ne $env:TO_VERSION) { Die "DisplayVersion $($entry.DisplayVersion) != $($env:TO_VERSION)" }
    $sig = Show-Signature $exe.FullName 'updated app exe'
    if ($sig.Status -ne 'Valid') { Say "WARN: the installed app exe is not Authenticode-valid ($($sig.Status))" }
    $helpers = Get-ChildItem $env:APP_DIR -Recurse -Filter 't3-desktop-control.exe' -ErrorAction SilentlyContinue
    if (-not $helpers) { Say 'NOTE: no t3-desktop-control.exe in the installed app' }
    foreach ($helper in $helpers) {
      $hs = Show-Signature $helper.FullName "Tandem helper $($helper.FullName.Substring($env:APP_DIR.Length))"
      if ($hs.Status -ne 'Valid') { Say 'WARN (Tandem risk, not an update blocker): t3-desktop-control.exe is not signed' }
    }
    Say 'running from the updated install:'
    $procs = Get-AppProcesses $env:APP_DIR
    $procs | ForEach-Object { Say "  pid $($_.ProcessId) $($_.ExecutablePath)" }
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline) {
      $ids = (Get-AppProcesses $env:APP_DIR).ProcessId
      $ports = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique
      if ($ports) {
        $text = & node (Join-Path $here 'server-version.mjs') $env:TO_VERSION @($ports | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
        $text | Set-Content (Join-Path $out 'server-version.txt')
        if ($code -eq 0) { $text | Add-Content $report; Say "PASS: the app's server reports $($env:TO_VERSION)"; Save-Screenshot; exit 0 }
      }
      Start-Sleep 10
    }
    Get-Content (Join-Path $out 'server-version.txt') -ErrorAction SilentlyContinue | Add-Content $report
    Die "no server owned by the updated app reported serverVersion $($env:TO_VERSION)"
  }

  'collect' {
    $dest = Join-Path $out 'app-logs'
    New-Item -ItemType Directory -Force $dest | Out-Null
    $roots = @("$env:USERPROFILE\.thehub", "$env:USERPROFILE\.trucode", "$env:APPDATA\thehub", "$env:APPDATA\The Hub", "$env:APPDATA\The Hub (Beta)", "$env:LOCALAPPDATA\thehub-updater", "$env:LOCALAPPDATA\the-hub-updater")
    foreach ($root in $roots) {
      if (-not (Test-Path $root)) { continue }
      Get-ChildItem $root -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Length -lt 50MB -and $_.Extension -in '.log', '.json', '.jsonl', '.ndjson', '.txt', '.yml' -and $_.FullName -notmatch 'leveldb|Storage' } |
        ForEach-Object {
          $target = Join-Path $dest ($_.FullName.Substring(3) -replace '[:]', '_')
          New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
          Copy-Item $_.FullName $target -ErrorAction SilentlyContinue
        }
    }
    Get-ChildItem $env:LOCALAPPDATA -Directory -Filter '*updater*' -ErrorAction SilentlyContinue | ForEach-Object { Say "updater cache dir: $($_.FullName)" }
  }

  default { Die "unknown phase $Phase" }
}
