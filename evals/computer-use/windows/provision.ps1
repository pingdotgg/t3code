# Readies the bench's Windows VM, over SSH as the desktop user: Node for the runner, Git for
# Windows (Claude Code's shell), Claude Code, a T3 Code release's t3, and a scheduled task that
# runs a job in the user's desktop session, where computer use works. Rerun after changing any.
param([Parameter(Mandatory)][string]$T3Zip)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = 'C:\bench'
$null = New-Item -ItemType Directory -Force $root

if (-not (Test-Path "$root\node\node.exe")) {
  # Windows PowerShell passes a JSON array down a pipeline as one object, so unroll it first.
  $releases = Invoke-RestMethod https://nodejs.org/dist/index.json
  $version = ($releases | Where-Object { $_.version -like 'v24.*' } | Select-Object -First 1).version
  Invoke-WebRequest "https://nodejs.org/dist/$version/node-$version-win-x64.zip" -OutFile "$env:TEMP\node.zip"
  Expand-Archive "$env:TEMP\node.zip" "$env:TEMP\node" -Force
  Move-Item "$env:TEMP\node\node-$version-win-x64" "$root\node"
}
if (-not (Test-Path 'C:\Program Files\Git\bin\bash.exe')) {
  $asset = (Invoke-RestMethod https://api.github.com/repos/git-for-windows/git/releases/latest).assets |
    Where-Object name -match '^Git-[0-9.]+-64-bit\.exe$' | Select-Object -First 1
  Invoke-WebRequest $asset.browser_download_url -OutFile "$env:TEMP\git.exe"
  Start-Process "$env:TEMP\git.exe" -ArgumentList '/VERYSILENT', '/NORESTART' -Wait
}
if (-not (Test-Path "$HOME\.local\bin\claude.exe")) {
  Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
}

Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "$root\t3"
Expand-Archive $T3Zip "$root\t3" -Force
$t3 = Get-ChildItem "$root\t3" -Recurse -Filter t3.exe | Select-Object -First 1
if ($null -eq $t3) { throw "No t3.exe in $T3Zip" }
Set-Content "$root\t3-path.txt" $t3.FullName

$path = [Environment]::GetEnvironmentVariable('Path', 'User')
foreach ($dir in "$root\node", "$HOME\.local\bin") {
  if ($path -notlike "*$dir*") { $path = "$dir;$path" }
}
[Environment]::SetEnvironmentVariable('Path', $path, 'User')

# job.ps1 runs in the desktop session; an SSH session is in a service session with no desktop.
Set-Content "$root\exec.ps1" @'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\bench\job.ps1 *> C:\bench\job.log
Add-Content C:\bench\job.log "job exited $LASTEXITCODE"
'@
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask cub-exec -Force -Principal $principal `
  -Action (New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\bench\exec.ps1') | Out-Null
# The user's own window, which every task starts with in front.
Register-ScheduledTask cub-terminal -Force -Principal $principal `
  -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) `
  -Action (New-ScheduledTaskAction -Execute conhost.exe -Argument "powershell.exe -NoExit -Command `"`$host.UI.RawUI.WindowTitle = 'User''s terminal'`"") | Out-Null
Start-ScheduledTask cub-terminal
& "$root\node\node.exe" --version
& $t3.FullName --version
