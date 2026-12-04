$ErrorActionPreference = 'Stop'
$pluginRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$cliPath = [System.IO.Path]::GetFullPath((Join-Path $pluginRoot '../../tools/qtools-plugin/bin/qtools-plugin.mjs'))
& node $cliPath pack $pluginRoot --out (Join-Path $pluginRoot 'base64.qplugin')
if ($LASTEXITCODE -ne 0) { throw 'Plugin validation or packaging failed.' }
