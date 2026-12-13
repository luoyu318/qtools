param([Parameter(Mandatory=$true)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root
if ((git status --porcelain)) { throw 'Commit release source before packaging.' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
if ($version -match '-') { throw 'Stable release packaging requires a stable SemVer; use the debug package flow for candidates.' }
& node (Join-Path $root 'scripts/versioning.mjs') check
if ($LASTEXITCODE -ne 0) { throw 'Release component versions are not synchronized.' }
if ([string]::IsNullOrWhiteSpace($env:QTOOLS_UPDATER_PUBLIC_KEY)) { throw 'Set QTOOLS_UPDATER_PUBLIC_KEY before building; unsigned update clients are disabled.' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'Output directory already exists; refusing to overwrite.' }
New-Item -ItemType Directory -Path $output | Out-Null
$env:QTOOLS_UPDATER_PUBLIC_KEY = $env:QTOOLS_UPDATER_PUBLIC_KEY.Trim()
Push-Location $root
try {
    npm run desktop:build
    if ($LASTEXITCODE -ne 0) { throw 'Tauri release build failed.' }
    cargo build --manifest-path src-tauri/Cargo.toml --release --bin qtools-update
    if ($LASTEXITCODE -ne 0) { throw 'Portable update helper build failed.' }
} finally {
    Pop-Location
}
$exe = Join-Path $root 'src-tauri/target/release/qtools.exe'
$helper = Join-Path $root 'src-tauri/target/release/qtools-update.exe'
if ((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion -notlike "$version*") { throw 'Executable version mismatch.' }
if (!(Test-Path -LiteralPath $helper -PathType Leaf)) { throw 'Portable update helper executable is missing.' }
$portableName = "Qtools-$version-portable-win-x64.zip"
$installerName = "Qtools_${version}_x64-setup.exe"
$portable = Join-Path $output "portable/Qtools-$version-win-x64"
New-Item -ItemType Directory -Path (Join-Path $portable 'node') -Force | Out-Null
Copy-Item -LiteralPath $exe -Destination (Join-Path $portable 'qtools.exe')
Copy-Item -LiteralPath $helper -Destination (Join-Path $portable 'qtools-update.exe')
Copy-Item -LiteralPath 'src-tauri/vendor/everything-sdk/Everything64.dll' -Destination $portable
Copy-Item -LiteralPath 'src-tauri/vendor/everything-sdk/LICENSE.txt' -Destination (Join-Path $portable 'EverythingSDK-LICENSE.txt')
Copy-Item -LiteralPath 'src-tauri/vendor/node/node.exe','src-tauri/vendor/node/LICENSE','src-tauri/src/node_bootstrap.cjs' -Destination (Join-Path $portable 'node')
New-Item -ItemType Directory -Path (Join-Path $portable 'resources') -Force | Out-Null
Copy-Item -LiteralPath 'src-tauri/vendor/qtools-plugin' -Destination (Join-Path $portable 'resources/qtools-plugin') -Recurse
[IO.File]::WriteAllText((Join-Path $portable '.qtools-portable'), "Qtools portable mode`n")
Copy-Item -LiteralPath "src-tauri/target/release/bundle/nsis/$installerName" -Destination $output
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory((Split-Path $portable -Parent), (Join-Path $output $portableName), [IO.Compression.CompressionLevel]::Optimal, $false)
$files = @($installerName, $portableName) | ForEach-Object {
    $file = Get-Item -LiteralPath (Join-Path $output $_)
    @{name=$file.Name; bytes=$file.Length; sha256=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()}
}
$info = @{version=$version; platform='Windows x64'; sourceCommit=(git rev-parse HEAD); builtAt=[DateTime]::UtcNow.ToString('o'); packages=@($files); portableRoot=$portable; applicationSha256=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()}
$info | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $output 'build-info.json') -Encoding UTF8
$info | ConvertTo-Json -Depth 8
