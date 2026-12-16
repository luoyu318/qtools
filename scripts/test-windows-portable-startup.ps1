[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$PackageZip,
    [string]$ExistingDataDirectory
)

$ErrorActionPreference = 'Stop'
$testRoot = Join-Path (Split-Path -Parent $PSScriptRoot) '.test-data'
$testDirectory = Join-Path $testRoot ('portable-startup-' + [guid]::NewGuid().ToString('N'))
$evidencePath = Join-Path $testDirectory 'startup-evidence.json'
$savedEnvironment = @{}
$failure = $null
$evidence = [ordered]@{
    startedAt = (Get-Date).ToString('o')
    packageZip = $null
    sha256 = $null
    existingDataDirectory = $ExistingDataDirectory
    directory = $testDirectory
    executable = $null
    baselineProcesses = @()
    protectedProcessesUnchanged = $false
    runs = @()
    success = $false
    error = $null
}

function Get-QtoolsProcesses {
    @(
        Get-Process -Name qtools -ErrorAction SilentlyContinue |
            ForEach-Object {
                [pscustomobject]@{
                    id = $_.Id
                    path = $_.Path
                    startedAt = $_.StartTime.ToUniversalTime().ToString('o')
                }
            }
    )
}

function Assert-BaselineProcessesUnchanged {
    foreach ($baseline in $evidence.baselineProcesses) {
        $process = Get-Process -Id $baseline.id -ErrorAction SilentlyContinue
        if (
            !$process -or
            $process.Path -ne $baseline.path -or
            $process.StartTime.ToUniversalTime().ToString('o') -ne $baseline.startedAt
        ) {
            throw "Existing Qtools process changed: $($baseline.id)"
        }
    }
    $evidence.protectedProcessesUnchanged = $true
}

function Copy-ProfileTree([string]$source, [string]$destination) {
    $sourceItem = Get-Item -LiteralPath $source -Force
    if ($sourceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Profile link is unsupported: $source"
    }
    if (Test-Path -LiteralPath $destination) {
        throw "Refusing to overwrite $destination"
    }

    $null = New-Item -ItemType Directory -Path $destination
    foreach ($child in Get-ChildItem -LiteralPath $source -Force) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Profile link is unsupported: $($child.FullName)"
        }
        $target = Join-Path $destination $child.Name
        if ($child.PSIsContainer) {
            Copy-ProfileTree $child.FullName $target
        } else {
            Copy-Item -LiteralPath $child.FullName -Destination $target
        }
    }
}

function Invoke-Startup([string]$name, [string]$executable, [string]$workingDirectory) {
    $run = [ordered]@{
        name = $name
        processId = $null
        stdout = Join-Path $testDirectory "$name.stdout.log"
        stderr = Join-Path $testDirectory "$name.stderr.log"
        frontendReady = $false
        webviewProfileExists = $false
        stopped = $false
        exitCode = $null
        elapsedSeconds = $null
    }
    $evidence.runs += $run
    $process = $null
    $watch = [Diagnostics.Stopwatch]::StartNew()

    try {
        $process = Start-Process `
            -FilePath $executable `
            -WorkingDirectory $workingDirectory `
            -ArgumentList '--background' `
            -WindowStyle Hidden `
            -RedirectStandardOutput $run.stdout `
            -RedirectStandardError $run.stderr `
            -PassThru
        $run.processId = $process.Id
        $webviewProfile = Join-Path $workingDirectory 'data/webview/EBWebView'

        while ($watch.Elapsed.TotalSeconds -lt 30) {
            $process.Refresh()
            if ($process.HasExited) {
                $run.exitCode = $process.ExitCode
                throw "$name exited before frontend ready; see $($run.stderr)"
            }

            if (Test-Path -LiteralPath $run.stderr) {
                $log = Get-Content -LiteralPath $run.stderr -Raw
                $run.frontendReady = $null -ne $log -and $log.Contains('Qtools startup: frontend ready')
            }
            $run.webviewProfileExists = Test-Path -LiteralPath $webviewProfile -PathType Container
            if ($run.frontendReady -and $run.webviewProfileExists) {
                return
            }
            Start-Sleep -Seconds 1
        }

        throw "$name timed out waiting for frontend ready"
    } finally {
        if ($process) {
            $process.Refresh()
            if (!$process.HasExited) {
                Stop-Process -Id $process.Id
            }
            if (!$process.WaitForExit(10000)) {
                throw "Test PID $($process.Id) did not exit"
            }
            $run.stopped = $true
            $run.exitCode = $process.ExitCode
            $process.Dispose()
        }
        $run.elapsedSeconds = [math]::Round($watch.Elapsed.TotalSeconds, 2)
    }
}

try {
    $null = New-Item -ItemType Directory -Path $testDirectory
    $zipPath = (Resolve-Path -LiteralPath $PackageZip).ProviderPath
    if ([IO.Path]::GetExtension($zipPath) -ine '.zip') {
        throw 'PackageZip must be a ZIP'
    }
    $evidence.packageZip = $zipPath
    $evidence.sha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $evidence.baselineProcesses = @(Get-QtoolsProcesses)

    $extractionDirectory = Join-Path $testDirectory 'package'
    $null = New-Item -ItemType Directory -Path $extractionDirectory
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
        $prefix = [IO.Path]::GetFullPath($extractionDirectory) + [IO.Path]::DirectorySeparatorChar
        foreach ($entry in $archive.Entries) {
            $target = [IO.Path]::GetFullPath((Join-Path $extractionDirectory $entry.FullName))
            if (!$target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $entry.FullName.Contains(':')) {
                throw "Unsafe ZIP entry $($entry.FullName)"
            }
        }
    } finally {
        $archive.Dispose()
    }

    [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractionDirectory)
    $executables = @(Get-ChildItem $extractionDirectory -Recurse -File -Filter qtools.exe)
    if ($executables.Count -ne 1) {
        throw "Expected one qtools.exe; found $($executables.Count)"
    }
    $executable = $executables[0].FullName
    $packageDirectory = $executables[0].DirectoryName
    $evidence.executable = $executable
    if (!(Test-Path -LiteralPath (Join-Path $packageDirectory '.qtools-portable'))) {
        throw 'Missing .qtools-portable marker'
    }

    if ($ExistingDataDirectory) {
        $sourceDirectory = (Resolve-Path -LiteralPath $ExistingDataDirectory).ProviderPath
        if (!(Test-Path -LiteralPath $sourceDirectory -PathType Container)) {
            throw 'ExistingDataDirectory must be a directory'
        }
        Copy-ProfileTree $sourceDirectory (Join-Path $packageDirectory 'data')
    }

    foreach ($name in @(
        'QTOOLS_DATA_DIR',
        'QTOOLS_TEST_DATA_DIR',
        'QTOOLS_CACHE_DIR',
        'QTOOLS_UPDATE_TRANSACTION',
        'QTOOLS_UPDATE_VERSION'
    )) {
        $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    }

    Invoke-Startup 'first-start' $executable $packageDirectory
    Assert-BaselineProcessesUnchanged
    Invoke-Startup 'same-path-restart' $executable $packageDirectory
    Assert-BaselineProcessesUnchanged
    $evidence.success = $true
} catch {
    $failure = $_
    $evidence.error = $_.Exception.Message
} finally {
    foreach ($name in $savedEnvironment.Keys) {
        if ($null -eq $savedEnvironment[$name]) {
            Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
        } else {
            [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
        }
    }
    if (Test-Path -LiteralPath $testDirectory) {
        try {
            Assert-BaselineProcessesUnchanged
        } catch {
            $evidence.success = $false
            $evidence.protectedProcessesUnchanged = $false
            if (!$failure) {
                $failure = $_
                $evidence.error = $_.Exception.Message
            }
        }
        $evidence.finishedAt = (Get-Date).ToString('o')
        $evidence | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $evidencePath -Encoding UTF8
        Write-Output "Startup evidence: $evidencePath"
    }
}

if ($failure) {
    throw $failure
}
