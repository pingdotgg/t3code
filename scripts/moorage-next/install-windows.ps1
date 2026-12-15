# Sets up the Moorage Next server on this Windows PC from its newest release, as a background
# service that then updates itself (MOORAGE.md, Releases). Run it again to repair the setup. Needs
# only Windows PowerShell 5.1 and Tailscale, and no administrator rights.
#
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1
#
# The first version of this script set up a server that could not update itself. That setup is moved
# over: its data and link stay, a backup is made first, and it comes back if the new one does not start.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repository = "herki18/moorage-next"
$port = 3790
$tailnetPort = 9450
$oldTask = "Moorage Next"
$root = Join-Path $env:LOCALAPPDATA "MoorageNext"
$t3Home = Join-Path $root "home"
$userdata = Join-Path $t3Home "userdata"
$versions = Join-Path $t3Home "runtime\versions"
$backup = Join-Path $root ("backup-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
$system32 = Join-Path $env:SystemRoot "System32"

function Fail([string] $message) {
  Write-Host "Moorage Next: $message" -ForegroundColor Red
  exit 1
}

# Only the server's own programs: projects and worktrees under the data folder run programs too.
function Get-OwnProcesses {
  $folders = @((Join-Path $root "releases"), $versions) | ForEach-Object { $_ + "\" }
  @(Get-Process -Name "t3", "t3-resource-monitor" -ErrorAction SilentlyContinue | Where-Object {
      $path = $_.Path
      $path -and ($folders | Where-Object { $path.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })
    })
}

function Wait-Stopped {
  # A server shuts down by itself once its console is closed.
  for ($i = 0; $i -lt 40 -and (Get-OwnProcesses).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
  Get-OwnProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}

function Test-Answers {
  for ($i = 0; $i -lt 45; $i++) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "http://127.0.0.1:$port/" | Out-Null
      return $true
    } catch { Start-Sleep -Seconds 2 }
  }
  return $false
}

if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64" -and $env:PROCESSOR_ARCHITEW6432 -ne "AMD64") {
  Fail "releases are only built for Windows x64."
}

Write-Host "Looking for the newest release..."
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$repository/releases?per_page=100" -Headers @{ "User-Agent" = "moorage-next-install" }
# GitHub does not list releases in version order (.9 above .24), so compare the numbers.
$tag = ($releases | Where-Object { -not $_.draft -and $_.tag_name -match '^v(\d+\.\d+\.\d+)-nightly\.(\d{8})\.(\d+)$' } |
  Sort-Object -Descending { [version]($_.tag_name -replace '^v([\d.]+)-.*$', '$1') }, { [int]($_.tag_name -replace '^.*\.(\d{8})\.\d+$', '$1') }, { [int]($_.tag_name -replace '^.*\.(\d+)$', '$1') } |
  Select-Object -First 1).tag_name
if (-not $tag) { Fail "found no release of $repository." }
$version = $tag.Substring(1)

# The layout the service launcher and its updates use: <home>\runtime\versions\<version>\t3.exe.
$runtime = Join-Path $versions $version
$marker = Join-Path $runtime ".install-complete"
if (-not ((Test-Path $marker) -and (Get-Content $marker -Raw).Trim() -eq $version)) {
  Write-Host "Downloading Moorage Next $version (about 200 MB)..."
  $staging = Join-Path $versions (".staging-" + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Force -Path (Join-Path $staging "t3") | Out-Null
  $name = "t3-$version-win32-x64.zip"
  $archive = Join-Path $staging $name
  $sums = Join-Path $staging "SHA256SUMS"
  foreach ($file in $sums, $archive) {
    $url = "https://github.com/$repository/releases/download/$tag/" + (Split-Path $file -Leaf)
    & (Join-Path $system32 "curl.exe") -fL --silent --show-error --retry 3 -o $file $url
    if ($LASTEXITCODE -ne 0) { Fail "could not download $url." }
  }
  $line = Get-Content $sums | Where-Object { $_.EndsWith(" $name") } | Select-Object -First 1
  if (-not $line) { Fail "$name is not in the release's checksums." }
  if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne ($line -split "\s+")[0]) { Fail "the download is damaged. Run this again." }
  # Windows' own tar; Expand-Archive takes minutes on this many files.
  & (Join-Path $system32 "tar.exe") -xf $archive -C (Join-Path $staging "t3") --strip-components=1
  if ($LASTEXITCODE -ne 0) { Fail "could not unpack the download." }
  & (Join-Path $staging "t3\t3.exe") --version | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "the server does not run on this PC (exit code $LASTEXITCODE)." }
  [IO.File]::WriteAllText((Join-Path $staging "t3\.install-complete"), $version)
  if (Test-Path $runtime) { Remove-Item $runtime -Recurse -Force }
  Move-Item (Join-Path $staging "t3") $runtime
  Remove-Item $staging -Recurse -Force
}
$t3 = Join-Path $runtime "t3.exe"

# The launcher reads these on every start, also after an update.
$serviceEnv = Join-Path $t3Home "service.env"
if (-not (Test-Path $serviceEnv)) {
  [IO.File]::WriteAllText($serviceEnv, "T3CODE_HOST=127.0.0.1`nT3CODE_PORT=$port`nDO_NOT_TRACK=1`n")
}

$fresh = -not (Test-Path $userdata)
$moving = [bool](Get-ScheduledTask -TaskName $oldTask -ErrorAction SilentlyContinue)
if ($moving) {
  Write-Host "Moving the existing setup; its backup is $backup."
  # Disabled first, or its repeating trigger starts the server again within a minute.
  Disable-ScheduledTask -TaskName $oldTask | Out-Null
  Stop-ScheduledTask -TaskName $oldTask
  Wait-Stopped
  New-Item -ItemType Directory -Path $backup | Out-Null
  if (-not $fresh) { Copy-Item $userdata (Join-Path $backup "userdata") -Recurse -Force }
}

function Restore-Old([string] $message) {
  if (-not $moving) { Fail $message }
  Write-Host "Moorage Next: $message Putting the old setup back." -ForegroundColor Red
  & $t3 service uninstall --base-dir $t3Home
  Wait-Stopped
  if (Test-Path (Join-Path $backup "userdata")) {
    Move-Item $userdata (Join-Path $backup "userdata-failed")
    Copy-Item (Join-Path $backup "userdata") $userdata -Recurse -Force
  }
  Enable-ScheduledTask -TaskName $oldTask | Out-Null
  Start-ScheduledTask -TaskName $oldTask
  if (Test-Answers) { Fail "the old setup runs again. Send the messages above." }
  Fail "the old setup does not answer either. Its data is in $backup."
}

# A T3CODE_* variable from this window would end up in the service.
Get-ChildItem env: | Where-Object { $_.Name -like "T3*" } | ForEach-Object { Remove-Item "env:$($_.Name)" }
$env:DO_NOT_TRACK = "1"
Write-Host "Starting Moorage Next $version..."
& $t3 service install --base-dir $t3Home
if ($LASTEXITCODE -ne 0) { Restore-Old "the service could not be set up." }
if (-not (Test-Answers)) { Restore-Old "the server did not answer on port $port." }
if ($moving) { Unregister-ScheduledTask -TaskName $oldTask -Confirm:$false }

if ($fresh) {
  $tailscale = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
  if (Test-Path $tailscale) { $env:Path = "$env:Path;$(Split-Path $tailscale)" }
  $env:T3CODE_HOME = $t3Home
  # Opens the PC's tailnet address and prints a link that works once, for an hour.
  & $t3 pair --tailscale --tailscale-serve-port $tailnetPort --ttl 1h --label "Main server on Linux"
  if ($LASTEXITCODE -ne 0) { Fail "the server runs, but it could not be reached over Tailscale; the message above says why." }
  Write-Host "Now open Moorage Next on the main server: Settings > Environments > Linked environments > Link,"
  Write-Host "and enter this PC's address and the code shown above."
}
Write-Host "Moorage Next $version runs on this PC, starts when you sign in, and updates itself." -ForegroundColor Green
