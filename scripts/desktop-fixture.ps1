param(
    [Parameter(Mandatory = $true)][string]$FixtureDirectory,
    [switch]$SendShortcut
)

$ErrorActionPreference = 'Stop'
if ($SendShortcut) {
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class QtoolsTestInput {
    [DllImport("user32.dll")]
    public static extern void keybd_event(byte key, byte scan, uint flags, System.UIntPtr extra);
}
'@
    [QtoolsTestInput]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
    [QtoolsTestInput]::keybd_event(0x20, 0, 0, [UIntPtr]::Zero)
    [QtoolsTestInput]::keybd_event(0x20, 0, 2, [UIntPtr]::Zero)
    [QtoolsTestInput]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
    exit
}

$fixtureRoot = [IO.Path]::GetFullPath($FixtureDirectory)
$workspaceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $workspaceRoot '.test-data')) + [IO.Path]::DirectorySeparatorChar
if (-not $fixtureRoot.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Fixture directory must be inside the workspace .test-data folder.'
}
New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
$scriptPath = Join-Path $fixtureRoot 'launch-target.ps1'
Set-Content -LiteralPath $scriptPath -Encoding UTF8 -Value @'
$marker = Join-Path $PSScriptRoot 'launch-result.txt'
[IO.File]::WriteAllText($marker, [Environment]::CurrentDirectory)
'@
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut((Join-Path $fixtureRoot 'Qtools launch test.lnk'))
$shortcut.TargetPath = (Join-Path $PSHOME 'powershell.exe')
$shortcut.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
$shortcut.WorkingDirectory = $fixtureRoot
$shortcut.WindowStyle = 7
$shortcut.Save()
