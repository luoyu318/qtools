param(
  [Parameter(Mandatory = $true)][int]$ApplicationProcessId,
  [string]$FilePath,
  [string]$PathsEncoded,
  [switch]$Directory,
  [switch]$Cancel,
  [switch]$WaitOnly,
  [ValidateRange(0, 60)][int]$TimeoutSeconds = 15
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type @'
using System;
using System.Collections.Generic;
using System.Text;
using System.Runtime.InteropServices;
public static class QtoolsNativePickerTest {
  public delegate bool EnumProc(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wparam, string text);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
  public static IntPtr Dialog(int process) {
    IntPtr result=IntPtr.Zero;
    EnumWindows((w,p)=>{ uint pid; GetWindowThreadProcessId(w,out pid); var name=new StringBuilder(256); GetClassName(w,name,256); if(pid==process && name.ToString()=="#32770" && IsWindowVisible(w)){result=w;return false;}return true;},IntPtr.Zero);
    return result;
  }
  public static IntPtr Control(IntPtr parent,int id,string className) {
    IntPtr result=IntPtr.Zero;
    EnumChildWindows(parent,(w,p)=>{var name=new StringBuilder(256); GetClassName(w,name,256);if(GetDlgCtrlID(w)==id && name.ToString()==className){result=w;return false;}return true;},IntPtr.Zero);
    return result;
  }
  public static string Text(IntPtr window) {
    var text=new StringBuilder(4096); GetWindowText(window,text,text.Capacity); return text.ToString();
  }
  public static string Class(IntPtr window) {
    var name=new StringBuilder(256); GetClassName(window,name,name.Capacity); return name.ToString();
  }
  public static IntPtr NameInput(IntPtr parent,bool directory) {
    var standard=Control(parent,1148,"Edit");
    if(standard!=IntPtr.Zero)return standard;
    if(!directory)return IntPtr.Zero;
    var edits=new List<IntPtr>();
    EnumChildWindows(parent,(w,p)=>{if(Class(w)=="Edit" && IsWindowVisible(w))edits.Add(w);return true;},IntPtr.Zero);
    foreach(var edit in edits) {
      var id=GetDlgCtrlID(edit); var container=GetParent(edit); var containerId=GetDlgCtrlID(container);
      if(id==1152 || ((Class(container)=="ComboBox" || Class(container)=="ComboBoxEx32") && (containerId==1148 || containerId==1152)))return edit;
    }
    return edits.Count==1?edits[0]:IntPtr.Zero;
  }
  public static string Describe(IntPtr parent) {
    var controls=new StringBuilder();
    EnumChildWindows(parent,(w,p)=>{controls.AppendLine("handle="+w.ToInt64()+" class="+Class(w)+" id="+GetDlgCtrlID(w)+" visible="+IsWindowVisible(w)+" parent="+GetParent(w).ToInt64()+" text="+Text(w).Replace("\r"," ").Replace("\n"," "));return true;},IntPtr.Zero);
    return controls.ToString();
  }
  public static bool Owned(IntPtr window,int process) {
    uint pid; return IsWindow(window) && GetWindowThreadProcessId(window,out pid)!=0 && pid==process;
  }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
$dialog = [IntPtr]::Zero
do {
  $dialog = [QtoolsNativePickerTest]::Dialog($ApplicationProcessId)
  if ($dialog -ne [IntPtr]::Zero -or [DateTime]::UtcNow -ge $deadline) { break }
  Start-Sleep -Milliseconds 100
} while ($true)
if ($WaitOnly) {
  [Console]::WriteLine((@{ present = $dialog -ne [IntPtr]::Zero; processId = $ApplicationProcessId; dialog = $dialog.ToInt64(); title = [QtoolsNativePickerTest]::Text($dialog); controls = $(if ($dialog -ne [IntPtr]::Zero) { [QtoolsNativePickerTest]::Describe($dialog) } else { '' }) } | ConvertTo-Json -Compress))
  exit 0
}
if ($dialog -eq [IntPtr]::Zero) { throw 'No native file dialog belonging to the test application appeared.' }
if (!$Cancel) {
  if ($FilePath -and $PathsEncoded) { throw 'Specify FilePath or PathsEncoded, not both.' }
  $selectedPaths = if ($PathsEncoded) {
    @([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PathsEncoded)) | ConvertFrom-Json)
  } else { @($FilePath) }
  if ($selectedPaths.Count -lt 1 -or $selectedPaths.Count -gt 64) { throw 'Specify between one and 64 fixture paths.' }
  if ($Directory -and $selectedPaths.Count -ne 1) { throw 'This helper supports selecting one directory at a time.' }
  $fullPaths = @($selectedPaths | ForEach-Object {
    if ($_ -isnot [string] -or [string]::IsNullOrWhiteSpace($_)) { throw 'Fixture paths must be non-empty strings.' }
    $pathType = if ($Directory) { 'Container' } else { 'Leaf' }
    if (!(Test-Path -LiteralPath $_ -PathType $pathType)) { throw "The fixture must be an existing $pathType path." }
    [System.IO.Path]::GetFullPath($_)
  })
  $inputDeadline = [DateTime]::UtcNow.AddSeconds(3)
  do {
    $inputControl = [QtoolsNativePickerTest]::NameInput($dialog, [bool]$Directory)
    if ($inputControl -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $inputDeadline)
  if ($inputControl -eq [IntPtr]::Zero) { throw ('Native file-name field is missing. Child controls:' + [Environment]::NewLine + [QtoolsNativePickerTest]::Describe($dialog)) }
  $inputText = if ($fullPaths.Count -eq 1) { $fullPaths[0] } else { ($fullPaths | ForEach-Object { '"' + $_ + '"' }) -join ' ' }
  [void][QtoolsNativePickerTest]::SendMessage($inputControl, 0x000C, [IntPtr]::Zero, $inputText)
}
$command = if ($Cancel) { 2 } else { 1 }
if (![QtoolsNativePickerTest]::PostMessage($dialog, 0x0111, [IntPtr]$command, [IntPtr]::Zero)) { throw 'Native dialog action failed.' }
# A folder typed into the name field can navigate on the first OK. Shell
# navigation may still be busy when a second OK arrives, so retry the actual
# Select Folder button until it closes. Every handle remains scoped to the
# caller's PID, and the caller verifies the exact path returned by the SDK.
$closeDeadline = [DateTime]::UtcNow.AddSeconds(10)
$nextConfirmation = [DateTime]::UtcNow.AddMilliseconds(1500)
while ([QtoolsNativePickerTest]::Owned($dialog, $ApplicationProcessId) -and [DateTime]::UtcNow -lt $closeDeadline) {
  if ($Directory -and !$Cancel -and [DateTime]::UtcNow -ge $nextConfirmation) {
    $confirmButton = [QtoolsNativePickerTest]::Control($dialog, 1, 'Button')
    if ($confirmButton -ne [IntPtr]::Zero -and [QtoolsNativePickerTest]::Owned($confirmButton, $ApplicationProcessId)) {
      if (![QtoolsNativePickerTest]::PostMessage($confirmButton, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Native directory confirmation failed.' }
    } else {
      if (![QtoolsNativePickerTest]::PostMessage($dialog, 0x0111, [IntPtr]1, [IntPtr]::Zero)) { throw 'Native directory confirmation failed.' }
    }
    $nextConfirmation = [DateTime]::UtcNow.AddMilliseconds(1500)
  }
  Start-Sleep -Milliseconds 100
}
if ([QtoolsNativePickerTest]::Owned($dialog, $ApplicationProcessId)) {
  $field = [QtoolsNativePickerTest]::NameInput($dialog, [bool]$Directory)
  throw ('Native picker stayed open. Title: ' + [QtoolsNativePickerTest]::Text($dialog) + '; name field: ' + [QtoolsNativePickerTest]::Text($field) + [Environment]::NewLine + [QtoolsNativePickerTest]::Describe($dialog))
}
[Console]::WriteLine((@{ completed = $true; cancelled = [bool]$Cancel; directory = [bool]$Directory; processId = $ApplicationProcessId } | ConvertTo-Json -Compress))
