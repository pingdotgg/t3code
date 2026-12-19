$ErrorActionPreference = 'Stop'

$launcher = Join-Path ([Environment]::GetFolderPath('Startup')) 'T3 Extension Host.vbs'
$taskName = 'T3 Extension Host Watchdog'
$srcDir = (Resolve-Path (Join-Path $PSScriptRoot '..\src')).Path

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Host "Removed scheduled task '$taskName'"
}

if (Test-Path $launcher) {
  Remove-Item $launcher
  Write-Host "Removed $launcher"
}

function Get-HostProcesses {
  @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($srcDir) })
}

# Ask the running host to stop through its lock pipe, so extensions deactivate and their terminals close.
$running = Get-HostProcesses
if ($running.Count) {
  try {
    $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', 't3-extension-host', [System.IO.Pipes.PipeDirection]::InOut)
    $pipe.Connect(2000)
    $writer = New-Object System.IO.StreamWriter($pipe)
    $writer.AutoFlush = $true
    $writer.WriteLine('stop')
    $pipe.Dispose()
    Write-Host 'Asked T3 Extension Host to stop'
  } catch {
    Write-Host "Could not reach T3 Extension Host ($($_.Exception.Message)); stopping it directly"
  }
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-HostProcesses).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
}

# Anything still running is stopped with its whole process tree, including extension subprocesses.
foreach ($process in Get-HostProcesses) {
  cmd /c "taskkill /PID $($process.ProcessId) /T /F >nul 2>&1"
  Write-Host "Stopped process $($process.ProcessId) and its subprocesses"
}
if ($running.Count) { Write-Host 'T3 Extension Host stopped' }
