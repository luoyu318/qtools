$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression

$pluginRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$distRoot = Join-Path $pluginRoot 'dist'
$packagePath = Join-Path $pluginRoot 'base64.qplugin'

if (-not (Test-Path -LiteralPath (Join-Path $pluginRoot 'manifest.json') -PathType Leaf)) {
    throw 'manifest.json is missing.'
}
if (-not (Test-Path -LiteralPath $distRoot -PathType Container)) {
    throw 'dist folder is missing.'
}

$packageStream = [System.IO.File]::Open($packagePath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::ReadWrite)
$archive = [System.IO.Compression.ZipArchive]::new($packageStream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
$fixedTimestamp = [DateTimeOffset]::new(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)

try {
    $files = @((Join-Path $pluginRoot 'manifest.json'), (Join-Path $pluginRoot 'README.md'))
    $files += Get-ChildItem -LiteralPath $distRoot -File -Recurse | ForEach-Object { $_.FullName }

    foreach ($filePath in $files) {
        $fullPath = [System.IO.Path]::GetFullPath($filePath)
        if ($fullPath.StartsWith([System.IO.Path]::GetFullPath($distRoot), [StringComparison]::OrdinalIgnoreCase)) {
            $relative = $fullPath.Substring([System.IO.Path]::GetFullPath($distRoot).Length).TrimStart('\', '/')
            $entryName = 'dist/' + $relative.Replace('\', '/')
        } else {
            $entryName = [System.IO.Path]::GetFileName($fullPath)
        }

        $entry = $archive.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = $fixedTimestamp
        $input = [System.IO.File]::OpenRead($fullPath)
        $output = $entry.Open()
        try { $input.CopyTo($output) }
        finally { $output.Dispose(); $input.Dispose() }
    }
} finally {
    $archive.Dispose()
}

$hash = (Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Output "Created $packagePath"
Write-Output "SHA-256 $hash"
