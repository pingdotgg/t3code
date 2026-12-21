# Prints the foreground window's app (its process name), then every app that comes to the front.
# A UWP app's window belongs to ApplicationFrameHost, so its hosted child names the app instead.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc f, IntPtr p);
  public static uint Pid(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
  public static uint HostedPid(IntPtr h) {
    uint frame = Pid(h), hosted = frame;
    EnumChildWindows(h, (c, p) => { uint q = Pid(c); if (q != frame) { hosted = q; return false; } return true; }, IntPtr.Zero);
    return hosted;
  }
}
"@
$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
$last = ""
while ($true) {
  # Nothing closes this when the runner goes away, so stop with the process that started it.
  if (-not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { exit }
  $h = [Fg]::GetForegroundWindow()
  if ($h -ne [IntPtr]::Zero) {
    $name = (Get-Process -Id ([Fg]::Pid($h)) -ErrorAction SilentlyContinue).ProcessName
    if ($name -eq "ApplicationFrameHost") {
      $name = (Get-Process -Id ([Fg]::HostedPid($h)) -ErrorAction SilentlyContinue).ProcessName
    }
    if ($name -and $name -ne $last) { $last = $name; [Console]::Out.WriteLine($name); [Console]::Out.Flush() }
  }
  Start-Sleep -Milliseconds 100
}
