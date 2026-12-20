param(
  [int]$ProcessId = 0,
  [switch]$Main
)
# Activate the plugin's compact or main window via real Win32 focus change.
# Titles are built from Unicode code points to stay ASCII-safe under GBK.
# U+5B9A U+65F6 U+63D0 U+9192 = main title; U+6D6E U+7A97 = compact title.
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WinActivate {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
'@
if ($Main) {
  $title = [string][char]0x5B9A + [char]0x65F6 + [char]0x63D0 + [char]0x9192
} else {
  $title = [string][char]0x6D6E + [char]0x7A97
}
$script:hwnd = [IntPtr]::Zero
$callback = [WinActivate+EnumProc]{
  param($handle, $lParam)
  if ([WinActivate]::IsWindowVisible($handle)) {
    $builder = New-Object System.Text.StringBuilder 256
    [WinActivate]::GetWindowTextW($handle, $builder, 256) | Out-Null
    $ownerPid = 0
    [WinActivate]::GetWindowThreadProcessId($handle, [ref]$ownerPid) | Out-Null
    if ($ownerPid -eq $ProcessId -and $builder.ToString() -eq $title) {
      $script:hwnd = $handle
      return $false
    }
  }
  return $true
}
[WinActivate]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
if ($script:hwnd -eq [IntPtr]::Zero) { throw ("window not found: pid=" + $ProcessId) }
[WinActivate]::SetForegroundWindow($script:hwnd) | Out-Null
Start-Sleep -Milliseconds 200
if ($Main) { Write-Output "activated: main" } else { Write-Output "activated: compact" }
