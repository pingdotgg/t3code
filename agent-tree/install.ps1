# Installs the build update.ps1 made. Undo with: install.ps1 -Restore
param([switch]$Restore, [switch]$Wait, [string]$App = "$env:LOCALAPPDATA\Programs\t3code")
$ErrorActionPreference = 'Stop'
$live = Join-Path $App 'resources\server.asar'
$backup = "$live.original"
function Test-Running {
  [bool](Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($App + '\', 'OrdinalIgnoreCase') })
}
if ($Wait -and (Test-Running)) {
  Write-Host 'Ready to install. Quit T3 Code fully to continue...'
  while (Test-Running) { Start-Sleep 2 }
}
if (Test-Running) { throw 'T3 Code is still running. Quit it fully, then run this again.' }
$patched = [bool](Select-String -LiteralPath $live -Pattern 'data-agent-tree' -SimpleMatch -Quiet)
if ($Restore) {
  if (-not $patched) { throw 'The installed T3 Code is not patched; nothing to restore.' }
  Move-Item $backup $live -Force
  Write-Host 'Original T3 Code restored.'
  return
}
$official = if ($patched) { $backup } else { $live }
$expected = (Get-Content (Join-Path $PSScriptRoot 'built-from.sha256') -Raw).Trim()
if ((Get-FileHash $official).Hash -ne $expected) {
  throw 'This build was made for another T3 Code version. Run update.ps1. Nothing changed.'
}
$staged = "$live.new"
Copy-Item (Join-Path $PSScriptRoot 'server.asar') $staged -Force
if (-not $patched) { Move-Item $live $backup -Force }
try { Move-Item $staged $live -Force } catch { if (-not (Test-Path $live)) { Move-Item $backup $live }; throw }
Write-Host 'Agent tree installed. Start T3 Code.'
