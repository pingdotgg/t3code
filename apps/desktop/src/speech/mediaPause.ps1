# Pauses every playing media session, then resumes those once stdin closes. The desktop process
# holds stdin while the microphone is open, so media also resumes if T3 Code crashes.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$asTask = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (-not $task.Wait(2000)) { throw 'timeout' }
  $task.Result
}
$paused = @()
foreach ($session in @((Await ($managerType::RequestAsync()) $managerType).GetSessions())) {
  try {
    if ([string]$session.GetPlaybackInfo().PlaybackStatus -ne 'Playing') { continue }
    $refused = $false
    # No answer in time may still mean paused, so only a refusal keeps the session off the list.
    try { $refused = -not (Await ($session.TryPauseAsync()) ([bool])) } catch {}
    if (-not $refused) { $paused += $session }
  } catch {}
}
$settledBy = [DateTime]::UtcNow.AddSeconds(2)
$null = [Console]::In.ReadLine()
foreach ($session in $paused) {
  try {
    # Spotify reports Paused about 0.6 s late, so a short dictation can end before it does.
    while ([string]$session.GetPlaybackInfo().PlaybackStatus -eq 'Playing' -and [DateTime]::UtcNow -lt $settledBy) { Start-Sleep -Milliseconds 50 }
    # A session the user started meanwhile is left alone.
    if ([string]$session.GetPlaybackInfo().PlaybackStatus -eq 'Paused') { $null = Await ($session.TryPlayAsync()) ([bool]) }
  } catch {}
}
