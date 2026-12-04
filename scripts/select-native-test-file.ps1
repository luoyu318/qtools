param(
  [Parameter(Mandatory = $true)][int]$ApplicationProcessId,
  [string]$FilePath,
  [switch]$Cancel
)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class QtoolsNativePickerTest {
  public delegate bool EnumProc(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wparam, string text);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
  public static IntPtr Dialog(int process) {
    IntPtr result=IntPtr.Zero;
    EnumWindows((w,p)=>{ uint pid; GetWindowThreadProcessId(w,out pid); var name=new StringBuilder(256); GetClassName(w,name,256); if(pid==process && name.ToString()=="#32770"){result=w;return false;}return true;},IntPtr.Zero);
    return result;
  }
  public static IntPtr Control(IntPtr parent,int id,string className) {
    IntPtr result=IntPtr.Zero;
    EnumChildWindows(parent,(w,p)=>{var name=new StringBuilder(256); GetClassName(w,name,256);if(GetDlgCtrlID(w)==id && name.ToString()==className){result=w;return false;}return true;},IntPtr.Zero);
    return result;
  }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds(15)
$dialog = [IntPtr]::Zero
while ($dialog -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $deadline) {
  $dialog = [QtoolsNativePickerTest]::Dialog($ApplicationProcessId)
  if ($dialog -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 100 }
}
if ($dialog -eq [IntPtr]::Zero) { throw 'No native file dialog belonging to the test application appeared.' }
if (!$Cancel) {
  if (!(Test-Path -LiteralPath $FilePath -PathType Leaf)) { throw 'The fixture must be an existing file.' }
  $inputControl = [QtoolsNativePickerTest]::Control($dialog, 1148, 'Edit')
  if ($inputControl -eq [IntPtr]::Zero) { throw 'Native file-name field is missing.' }
  [void][QtoolsNativePickerTest]::SendMessage($inputControl, 0x000C, [IntPtr]::Zero, [System.IO.Path]::GetFullPath($FilePath))
}
$command = if ($Cancel) { 2 } else { 1 }
if (![QtoolsNativePickerTest]::PostMessage($dialog, 0x0111, [IntPtr]$command, [IntPtr]::Zero)) { throw 'Native dialog action failed.' }
[Console]::WriteLine('Native file dialog action completed.')
