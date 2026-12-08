<#
.SYNOPSIS
Build and compare two unchanged versions of the native Everything search code.
.DESCRIPTION
Capture a baseline before editing search code:
  ./scripts/benchmark-search.ps1 -CaptureBaseline -BaselineDirectory "$env:TEMP/qtools-baseline"
After the normal Cargo build has produced dependency rlibs:
  ./scripts/benchmark-search.ps1 -BaselineDirectory "$env:TEMP/qtools-baseline" -BuildOnly
  ./scripts/benchmark-search.ps1 -BaselineDirectory "$env:TEMP/qtools-baseline" -OutputDirectory <previous-output> -SkipBuild

All generated Rust crates, binaries and JSON are written outside the repository by
default. No Qtools application or user database is opened. The benchmark queries
the already-running Everything client. Ordered result identities are hashed;
result paths and filenames are not written to the report. Fixed public test
queries may contain paths. Do not run multiple SDK benchmarks at the same time.
Native timings include Everything SDK IPC and exclude frontend and Tauri IPC.

The same dependency rlibs and rustc options are used for both source versions.
Reused dependencies may be debug builds; this is a paired source experiment,
not a substitute for a packaged-application benchmark.

Use a new, empty OutputDirectory for each build. The build manifest records the
driver, frozen harness, compiler arguments, dependency inventory and executable
SHA-256 hashes. SkipBuild verifies both executable hashes before any run. Old
manifests without those hashes require a new build in a new OutputDirectory;
existing evidence is never upgraded or overwritten. Each run creates a fresh
runs/<timestamp-id>/ directory, so repeated runs preserve previous reports.
Requires Windows x64, PowerShell 7+, rg and the Rust toolchain used for the cached
dependencies. Run SDK tests and desktop search acceptance separately.
#>
[CmdletBinding()]
param(
    [string]$BaselineDirectory,
    [string]$OutputDirectory,
    [ValidateSet('All', 'Single', 'Burst', 'Smoke')][string]$Mode = 'All',
    [ValidateRange(1, 1000)][int]$Repetitions = 15,
    [ValidateRange(1, 20)][int]$Trials = 3,
    [ValidateRange(2, 1000)][int]$BurstInputs = 13,
    [ValidateRange(1, 10000)][int]$IntervalMs = 120,
    [switch]$CaptureBaseline,
    [switch]$BuildOnly,
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$sourceRoot = Join-Path $projectRoot 'src-tauri/src'
if (-not $BaselineDirectory) { throw '-BaselineDirectory is required; capture it before editing the search implementation.' }
$BaselineDirectory = [IO.Path]::GetFullPath($BaselineDirectory)

if ($CaptureBaseline) {
    if (Test-Path -LiteralPath (Join-Path $BaselineDirectory 'everything.rs')) {
        throw 'The baseline already exists. Choose a new directory to preserve the frozen source.'
    }
    New-Item -ItemType Directory -Path $BaselineDirectory -Force | Out-Null
    foreach ($name in @('model.rs', 'everything.rs')) {
        Copy-Item -LiteralPath (Join-Path $sourceRoot $name) -Destination (Join-Path $BaselineDirectory $name)
    }
    $nestedModules = Join-Path $sourceRoot 'everything'
    if (Test-Path -LiteralPath $nestedModules) {
        Copy-Item -LiteralPath $nestedModules -Destination (Join-Path $BaselineDirectory 'everything') -Recurse
    }
    Write-Output "Captured native baseline in $BaselineDirectory"
    return
}
foreach ($name in @('model.rs', 'everything.rs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $BaselineDirectory $name))) { throw "Baseline is missing $name" }
}
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path ([IO.Path]::GetTempPath()) ("qtools-search-benchmark-" + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
}
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if (-not $SkipBuild -and (Test-Path -LiteralPath $OutputDirectory)) {
    if (@(Get-ChildItem -LiteralPath $OutputDirectory -Force).Count) {
        throw 'The build output directory is not empty. Choose a new -OutputDirectory to preserve existing binaries, source snapshots and reports.'
    }
}
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null

function Write-Utf8([string]$Path, [string]$Text) {
    # CreateNew also protects evidence if another invocation races this one.
    $stream = [IO.FileStream]::new($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally {
        $stream.Dispose()
    }
}
function File-Record([string]$Path) {
    $file = Get-Item -LiteralPath $Path
    return [ordered]@{ path = $file.FullName; bytes = $file.Length; sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
}
function Assert-BuildExecutables($Manifest) {
    if ($Manifest.schema -ne 2) {
        throw 'This manifest predates executable hash verification. Preserve this output as historical evidence and build again with a new -OutputDirectory.'
    }
    foreach ($version in @('baseline', 'current')) {
        $artifact = $Manifest.executables.$version
        if (-not $artifact -or $artifact.sha256 -notmatch '^[0-9a-fA-F]{64}$') {
            throw "The manifest is missing the $version executable SHA-256. Preserve this output and build again with a new -OutputDirectory."
        }
        $binaryPath = Join-Path $OutputDirectory "$version.exe"
        if (-not (Test-Path -LiteralPath $binaryPath -PathType Leaf)) {
            throw "Missing frozen executable: $binaryPath. Build again with a new -OutputDirectory."
        }
        if ((Get-FileHash -LiteralPath $binaryPath -Algorithm SHA256).Hash -ne $artifact.sha256) {
            throw "The $version executable does not match its manifest SHA-256. No benchmark was run. Preserve this output and build again with a new -OutputDirectory."
        }
    }
}
function Source-Hash([string]$Root) {
    $hashes = [ordered]@{}
    foreach ($name in @('model.rs', 'everything.rs')) {
        $hashes[$name] = (Get-FileHash -LiteralPath (Join-Path $Root $name) -Algorithm SHA256).Hash
    }
    $nestedModules = Join-Path $Root 'everything'
    if (Test-Path -LiteralPath $nestedModules) {
        foreach ($file in (Get-ChildItem -LiteralPath $nestedModules -Recurse -File -Filter '*.rs' | Sort-Object FullName)) {
            $name = [IO.Path]::GetRelativePath($Root, $file.FullName).Replace('\', '/')
            $hashes[$name] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
        }
    }
    return $hashes
}
function Resource-Totals($Resources) {
    $total = [ordered]@{ harnessCpuSeconds = 0.0; samplerCpuSeconds = $Resources.sampler_cpu_seconds; harnessCpuWithoutSamplerSeconds = 0.0; everythingCpuSeconds = 0.0; combinedCpuWithoutSamplerSeconds = 0.0; harnessPeakPrivateBytes = 0L; harnessIdlePrivateBytes = 0L; harnessIdleThreads = 0L; harnessIdleHandles = 0L; harnessIdleUserObjects = 0L; everythingSumOfProcessPeakPrivateBytes = 0L; everythingSumOfIdlePrivateBytes = 0L }
    foreach ($process in $Resources.processes.PSObject.Properties) {
        $value = $process.Value
        if ($process.Name -eq 'harness') {
            $total.harnessCpuSeconds = $value.cpu_delta_seconds
            $total.harnessCpuWithoutSamplerSeconds = $value.cpu_without_sampler_seconds
            $total.harnessPeakPrivateBytes = $value.sampled_peak.private_bytes
            $total.harnessIdlePrivateBytes = $value.after_sampler_stop.private_bytes
            $total.harnessIdleThreads = $value.after_sampler_stop.threads
            $total.harnessIdleHandles = $value.after_sampler_stop.handles
            $total.harnessIdleUserObjects = $value.after_sampler_stop.user_objects
        } else {
            $total.everythingCpuSeconds += $value.cpu_delta_seconds
            $total.everythingSumOfProcessPeakPrivateBytes += $value.sampled_peak.private_bytes
            $total.everythingSumOfIdlePrivateBytes += $value.after_sampler_stop.private_bytes
        }
    }
    $total.combinedCpuWithoutSamplerSeconds = $total.harnessCpuWithoutSamplerSeconds + $total.everythingCpuSeconds
    return $total
}

if (-not $SkipBuild) {
    $buildRoot = Join-Path $projectRoot 'src-tauri/target/debug'
    $allFiles = @(& rg --files --hidden $buildRoot -g '*.rlib' -g '*.dll' -g 'sqlite3.lib')
    if ($LASTEXITCODE -ne 0 -or $allFiles.Count -eq 0) { throw 'Build the project normally first; no cached Rust dependency libraries were found.' }
    $dependencyPaths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in $allFiles) { [void]$dependencyPaths.Add([IO.Path]::GetDirectoryName($file)) }
    $externs = @{}
    foreach ($crate in @('serde', 'serde_json', 'sha2')) {
        $library = $allFiles | Where-Object { [IO.Path]::GetFileName($_) -like "lib$crate-*.rlib" } |
            ForEach-Object { Get-Item -LiteralPath $_ } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $library) { throw "Missing built dependency $crate" }
        $externs[$crate] = $library.FullName
    }
    # Record every library exposed through -L, including transitive rlibs. Some
    # candidates may be unused; direct --extern selections are recorded below.
    $dependencyLibraries = @($allFiles | Sort-Object -Unique | ForEach-Object { File-Record $_ })
    $directExterns = [ordered]@{}
    foreach ($crate in ($externs.Keys | Sort-Object)) { $directExterns[$crate] = File-Record $externs[$crate] }
    $compilerPath = (Get-Command rustc -CommandType Application | Select-Object -First 1).Source
    $compilerVersion = (& $compilerPath --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'rustc --version failed.' }
    $driverSnapshot = Join-Path $OutputDirectory 'benchmark-search-driver.ps1'
    $harnessSnapshot = Join-Path $OutputDirectory 'benchmark-search-native.rs'
    Copy-Item -LiteralPath $PSCommandPath -Destination $driverSnapshot
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'benchmark-search-native.rs') -Destination $harnessSnapshot
    $buildCommands = [ordered]@{}
    $executables = [ordered]@{}
    $oldManifest = [Environment]::GetEnvironmentVariable('CARGO_MANIFEST_DIR', 'Process')
    try {
        $env:CARGO_MANIFEST_DIR = Join-Path $projectRoot 'src-tauri'
        foreach ($version in @('baseline', 'current')) {
            $selectedRoot = if ($version -eq 'baseline') { $BaselineDirectory } else { $sourceRoot }
            # A normal module tree preserves Rust's nested module resolution;
            # #[path] on everything.rs changes where its children are resolved.
            $snapshotRoot = Join-Path $OutputDirectory "$version-source"
            New-Item -ItemType Directory -Path $snapshotRoot -Force | Out-Null
            foreach ($name in @('model.rs', 'everything.rs')) {
                Copy-Item -LiteralPath (Join-Path $selectedRoot $name) -Destination (Join-Path $snapshotRoot $name) -Force
            }
            $nestedModules = Join-Path $selectedRoot 'everything'
            if (Test-Path -LiteralPath $nestedModules) {
                $nestedTarget = Join-Path $snapshotRoot 'everything'
                New-Item -ItemType Directory -Path $nestedTarget -Force | Out-Null
                Get-ChildItem -LiteralPath $nestedModules | Copy-Item -Destination $nestedTarget -Recurse -Force
            }
            $lines = @(
                '#![allow(dead_code, unused_imports, unused_must_use)]',
                'mod model;',
                'mod everything;'
            )
            if ($version -eq 'current') {
                $dispatchPath = Join-Path $sourceRoot 'search_dispatch.rs'
                if (-not (Test-Path -LiteralPath $dispatchPath)) { throw 'Current source is missing search_dispatch.rs.' }
                Copy-Item -LiteralPath $dispatchPath -Destination (Join-Path $snapshotRoot 'search_dispatch.rs') -Force
                $lines += 'mod search_dispatch;'
            }
            $lines += '#[path = "' + $harnessSnapshot.Replace('\', '/') + '"] mod benchmark;'
            $lines += 'fn main() { benchmark::main(); }'
            $cratePath = Join-Path $snapshotRoot 'main.rs'
            $binaryPath = Join-Path $OutputDirectory "$version.exe"
            Write-Utf8 $cratePath ($lines -join "`n")
            $arguments = @($cratePath, '--crate-name', "search_benchmark_$version", '--edition=2021', '-C', 'opt-level=3', '-A', 'warnings', '-o', $binaryPath)
            if ($version -eq 'current') { $arguments += @('--cfg', 'optimized_search') }
            foreach ($crate in ($externs.Keys | Sort-Object)) { $arguments += @('--extern', "$crate=$($externs[$crate])") }
            foreach ($directory in ($dependencyPaths | Sort-Object)) { $arguments += @('-L', "dependency=$directory") }
            $responsePath = Join-Path $OutputDirectory "$version.rsp"
            # rustc response files take one literal argument per line; shell
            # quotes would become part of the argument, including option names.
            Write-Utf8 $responsePath ($arguments -join "`n")
            $buildCommands[$version] = [ordered]@{ executable = $compilerPath; responseFile = (File-Record $responsePath); arguments = @($arguments); cargoManifestDir = $env:CARGO_MANIFEST_DIR }
            & $compilerPath "@$responsePath"
            if ($LASTEXITCODE -ne 0) { throw "rustc failed for $version" }
            $executables[$version] = File-Record $binaryPath
        }
    } finally {
        [Environment]::SetEnvironmentVariable('CARGO_MANIFEST_DIR', $oldManifest, 'Process')
    }
    $manifest = [ordered]@{
        schema = 2
        builtAt = [DateTimeOffset]::Now.ToString('o')
        rustc = $compilerVersion
        compiler = (File-Record $compilerPath)
        optimization = 'opt-level=3; same existing dependency rlibs for both versions'
        baseline = (Source-Hash (Join-Path $OutputDirectory 'baseline-source'))
        current = (Source-Hash (Join-Path $OutputDirectory 'current-source'))
        dispatcher = (Get-FileHash -LiteralPath (Join-Path $OutputDirectory 'current-source/search_dispatch.rs') -Algorithm SHA256).Hash
        harness = (File-Record $harnessSnapshot)
        driver = (File-Record $driverSnapshot)
        directExterns = $directExterns
        dependencyLibraries = $dependencyLibraries
        dependencyInventoryNote = 'All rlibs and linker libraries exposed through dependency search paths; includes unused candidates. Direct --extern selections are separate.'
        commands = $buildCommands
        executables = $executables
        sdk = (Get-FileHash -LiteralPath (Join-Path $projectRoot 'src-tauri/vendor/everything-sdk/Everything64.dll') -Algorithm SHA256).Hash
    }
    Write-Utf8 (Join-Path $OutputDirectory 'manifest.json') ($manifest | ConvertTo-Json -Depth 12)
}
$manifestPath = Join-Path $OutputDirectory 'manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw 'No build manifest exists in this output directory. Build again with a new -OutputDirectory before using -SkipBuild.'
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
Assert-BuildExecutables $manifest
if ($BuildOnly) { Write-Output "Verified native benchmark in $OutputDirectory; no SDK queries executed."; return }

$sdkPath = Join-Path $projectRoot 'src-tauri/vendor/everything-sdk/Everything64.dll'
if ((Get-FileHash -LiteralPath $sdkPath -Algorithm SHA256).Hash -ne $manifest.sdk) {
    throw 'The Everything SDK has changed since this build. No benchmark was run. Build again with a new -OutputDirectory.'
}
$runId = [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$runDirectory = Join-Path $OutputDirectory "runs/$runId"
New-Item -ItemType Directory -Path $runDirectory -ErrorAction Stop | Out-Null
$runManifest = [ordered]@{ schema = 2; startedAt = [DateTimeOffset]::Now.ToString('o'); buildManifest = (File-Record $manifestPath); driver = (File-Record $PSCommandPath); mode = $Mode; repetitions = $Repetitions; trials = $Trials; burstInputs = $BurstInputs; intervalMs = $IntervalMs }
Write-Utf8 (Join-Path $runDirectory 'run.json') ($runManifest | ConvertTo-Json -Depth 8)

$previousSdkDirectory = [Environment]::GetEnvironmentVariable('QTOOLS_BENCH_SDK_DIR', 'Process')
$runs = [Collections.Generic.List[object]]::new()
$comparisons = [Collections.Generic.List[object]]::new()
$runCompleted = $false
try {
    $env:QTOOLS_BENCH_SDK_DIR = Join-Path $projectRoot 'src-tauri/vendor/everything-sdk'
    $modes = switch ($Mode) { 'All' { @('single', 'burst') } default { @($Mode.ToLowerInvariant()) } }
    foreach ($trial in 0..($Trials - 1)) {
        foreach ($workload in $modes) {
            $pair = @{}
            $order = if ($trial % 2 -eq 0) { @('baseline', 'current') } else { @('current', 'baseline') }
            foreach ($version in $order) {
                $binaryPath = Join-Path $OutputDirectory "$version.exe"
                $arguments = @(switch ($workload) { 'single' { @('single', $Repetitions) } 'burst' { @('burst', $BurstInputs, $IntervalMs) } default { @('smoke') } })
                $jsonText = & $binaryPath @arguments | Out-String
                if ($LASTEXITCODE -ne 0) { throw "$version $workload exited with $LASTEXITCODE" }
                $report = $jsonText | ConvertFrom-Json
                $pair[$version] = $report.result
                $runs.Add([ordered]@{ trial = $trial; version = $version; resourceTotals = (Resource-Totals $report.result.resources); report = $report })
                Write-Utf8 (Join-Path $runDirectory "$trial-$workload-$version.json") $jsonText
                Write-Output "Completed trial $trial $workload $version"
            }
            if ($workload -eq 'single') {
                for ($i = 0; $i -lt $pair.baseline.cases.Count; $i++) {
                    $before = $pair.baseline.cases[$i]; $after = $pair.current.cases[$i]
                    $expected = @($before.ordered_identity_sha256 | Sort-Object -Unique)
                    $actual = @($after.ordered_identity_sha256 | Sort-Object -Unique)
                    $same = $expected.Count -eq 1 -and $actual.Count -eq 1 -and $expected[0] -eq $actual[0]
                    $ready = @($before.statuses | Where-Object { $_ -ne 'ready' }).Count -eq 0 -and @($after.statuses | Where-Object { $_ -ne 'ready' }).Count -eq 0
                    $comparisons.Add([ordered]@{ trial = $trial; mode = 'single'; query = $before.query; sameOrderedIdentity = $same; bothReady = $ready; beforeP50ms = $before.timing.p50_ms; afterP50ms = $after.timing.p50_ms; p50speedup = $before.timing.p50_ms / $after.timing.p50_ms; beforeP95ms = $before.timing.p95_ms; afterP95ms = $after.timing.p95_ms })
                }
            } elseif ($workload -eq 'burst') {
                $comparisons.Add([ordered]@{ trial = $trial; mode = 'burst'; sameOrderedIdentity = $pair.baseline.latest_ordered_identity_sha256 -eq $pair.current.latest_ordered_identity_sha256; bothReady = $pair.baseline.latest_status -eq 'ready' -and $pair.current.latest_status -eq 'ready'; beforeLatestMs = $pair.baseline.latest_latency_ms; afterLatestMs = $pair.current.latest_latency_ms; speedup = $pair.baseline.latest_latency_ms / $pair.current.latest_latency_ms })
            }
        }
    }
    $runCompleted = $true
} finally {
    [Environment]::SetEnvironmentVariable('QTOOLS_BENCH_SDK_DIR', $previousSdkDirectory, 'Process')
    $summary = [ordered]@{ schema = 2; completed = $runCompleted; finishedAt = [DateTimeOffset]::Now.ToString('o'); runManifest = 'run.json'; note = 'Native SDK and product coordinator only; includes Everything SDK IPC, excludes frontend, Tauri IPC, application database and Qtools UI. Baseline burst is a FIFO model, not the old Tauri worker pool or its mutex acquisition order. Ordered execution identities are SHA-256 hashes; result paths are not reported, while fixed public queries may contain paths. Resource peaks are sampled; sampler overhead is reported separately.'; comparisons = @($comparisons.ToArray()); runs = @($runs.ToArray()) }
    Write-Utf8 (Join-Path $runDirectory 'results.json') ($summary | ConvertTo-Json -Depth 30)
}
$comparisons | Format-Table -AutoSize
Write-Output "Reports: $runDirectory"
if (@($comparisons | Where-Object { -not $_.sameOrderedIdentity -or -not $_.bothReady }).Count) {
    throw "Result identity or readiness differs. Inspect $runDirectory/results.json before interpreting any speedup."
}
