[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$metadata = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $metadata.version
$sourceCommit = (& git -C $root rev-parse HEAD)
if ($LASTEXITCODE -ne 0) { throw 'Unable to determine the source commit.' }
$sourceCommit = $sourceCommit.Trim()
$shortCommit = $sourceCommit.Substring(0, 12)
$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$packageName = "Qtools-$version-debug-$shortCommit-win-x64-$timestamp"
$buildCommand = 'npm run desktop:build -- --debug --no-bundle'
$utf8 = New-Object System.Text.UTF8Encoding($false)

& node (Join-Path $root 'scripts/versioning.mjs') check
if ($LASTEXITCODE -ne 0) { throw 'Release component versions are not synchronized.' }

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $output = Join-Path $root ".test-data/debug-packages/$packageName"
} else {
    $output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
}
if (Test-Path -LiteralPath $output) {
    throw "Output directory already exists; refusing to overwrite: $output"
}
if ((Get-Content -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version -ne $version) {
    throw 'Version mismatch between package.json and tauri.conf.json.'
}

Push-Location -LiteralPath $root
try {
    $sourceStatus = @(git status --porcelain --untracked-files=normal)
    if ($LASTEXITCODE -ne 0) { throw 'Unable to determine source status.' }
    $sourceDirty = $sourceStatus.Count -gt 0

    # Reserve a new output directory before building. A failed run leaves its
    # partial output for inspection and never replaces an existing package.
    New-Item -ItemType Directory -Path $output | Out-Null
    if (-not $SkipBuild) {
        npm run desktop:build -- --debug --no-bundle
        if ($LASTEXITCODE -ne 0) { throw 'Tauri debug build failed.' }
    }
} finally {
    Pop-Location
}

$targetDirectory = Join-Path $root 'src-tauri/target'
if ($env:CARGO_TARGET_DIR) {
    $targetDirectory = $env:CARGO_TARGET_DIR
    if (-not [IO.Path]::IsPathRooted($targetDirectory)) {
        $targetDirectory = Join-Path $root $targetDirectory
    }
}
$exe = Join-Path $targetDirectory 'debug/qtools.exe'
$resources = @(
    @{ source = $exe; target = 'qtools.exe' },
    @{ source = (Join-Path $root 'src-tauri/vendor/everything-sdk/Everything64.dll'); target = 'Everything64.dll' },
    @{ source = (Join-Path $root 'src-tauri/vendor/everything-sdk/LICENSE.txt'); target = 'EverythingSDK-LICENSE.txt' },
    @{ source = (Join-Path $root 'src-tauri/vendor/node/node.exe'); target = 'node/node.exe' },
    @{ source = (Join-Path $root 'src-tauri/vendor/node/LICENSE'); target = 'node/LICENSE' },
    @{ source = (Join-Path $root 'src-tauri/src/node_bootstrap.cjs'); target = 'node/node_bootstrap.cjs' }
)
$tooling = Join-Path $root 'src-tauri/vendor/qtools-plugin'
foreach ($resource in $resources) {
    if (-not (Test-Path -LiteralPath $resource.source -PathType Leaf)) {
        throw "Required debug package resource is missing: $($resource.source)"
    }
}
if (-not (Test-Path -LiteralPath (Join-Path $tooling 'bin/qtools-plugin.mjs') -PathType Leaf)) {
    throw 'Bundled plugin CLI is missing. Run npm run devtools:prepare before packaging with -SkipBuild.'
}

$portable = Join-Path $output $packageName
New-Item -ItemType Directory -Path $portable | Out-Null
foreach ($resource in $resources) {
    $destination = Join-Path $portable $resource.target
    $parent = Split-Path $destination -Parent
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent | Out-Null
    }
    Copy-Item -LiteralPath $resource.source -Destination $destination
}
New-Item -ItemType Directory -Path (Join-Path $portable 'resources') | Out-Null
Copy-Item -LiteralPath $tooling -Destination (Join-Path $portable 'resources/qtools-plugin') -Recurse
$windowExample = Join-Path $root 'plugins/window-drop-panel'
if (-not (Test-Path -LiteralPath (Join-Path $windowExample 'dist/index.html') -PathType Leaf)) {
    throw 'Window and file-drop example is missing its build. Run npm run plugin -- build plugins/window-drop-panel.'
}
$platformExample = Join-Path $root 'plugins/platform-api-lab'
$platformArchive = Join-Path $platformExample 'platform-api-lab.qplugin'
if (-not (Test-Path -LiteralPath $platformArchive -PathType Leaf)) {
    throw 'Plugin platform API test archive is missing. Build plugins/platform-api-lab before packaging.'
}
New-Item -ItemType Directory -Path (Join-Path $portable 'examples') | Out-Null
Copy-Item -LiteralPath $windowExample -Destination (Join-Path $portable 'examples/window-drop-panel') -Recurse
Copy-Item -LiteralPath $platformExample -Destination (Join-Path $portable 'examples/platform-api-lab') -Recurse
Copy-Item -LiteralPath (Join-Path $root 'plugins/desktop-clock') -Destination (Join-Path $portable 'examples/desktop-clock') -Recurse
[IO.File]::WriteAllText((Join-Path $portable '.qtools-portable'), "Qtools portable debug mode`n", $utf8)

$readme = @"
Qtools $version 插件开发与窗口调试测试版
打包时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')

此包用于测试正式插件与开发项目共存、插件窗口、原生文件拖放、开发者中心、源码刷新及框架热更新。
请完整解压到一个新的可写目录，保留 node、resources 和 .qtools-portable 等全部内容，然后双击 qtools.exe。
这是调试版测试包；本包不包含在线更新辅助程序，请下载新测试包后切换目录测试。

开发者中心使用步骤：
1. 打开 Qtools 的“设置 → 开发者”。
2. 点击“新建插件”选择静态 UI、React、Vue、Node 或混合模板，也可“导入项目”选择已有源码目录。
3. 点击“运行插件”，插件界面会在 Qtools 主搜索窗口内打开；项目会保留在列表中，重启后可以继续。
4. 静态项目保存源码后自动刷新。React/Vue 项目先在项目目录执行 npm install、npm run dev，再在宿主运行；保持开发服务终端打开，修改代码后热更新。
5. 点击项目卡片可展开或收起其下方的设置，选择命令、传入测试文本、修改开发入口、查看日志和打包。
6. 脚本和 AI agent 可通过插件 CLI 的 session status、run、logs、inspect、screenshot 等命令连接当前开发会话。
7. 运行界面右上角提供重载、调试和“独立窗口”。点击“独立窗口”或按 Ctrl+D 可在同一个宿主内迁移当前插件，焦点在插件输入框时也可使用。Node 模板没有 UI，通过项目日志查看后台运行。

正式版与开发版共存：
1. 导入源码时，宿主自动为开发项目派生稳定的开发运行 ID，无需修改 manifest.json 中的原 ID，也无需卸载正式插件。
2. 同一源码目录在重启、刷新后沿用开发 ID；同 ID 的不同源码目录分别使用独立开发 ID。卡片会显示源码 ID 和开发运行 ID，搜索命令带有 [开发] 标记。
3. SDK KV、宿主管理的 Node 数据目录和窗口状态按开发运行 ID 保存；发布打包仍使用源码中的原 ID。
4. 旧开发登记经来源校验后复制已有 KV、Node 数据和窗口状态，保留旧数据且不覆盖目标已有数据。身份绑定的凭据需要在新开发身份下重新配置。
5. Node 原生文件操作、自定义绝对路径、浏览器持久存储和外部业务资源请由项目自行隔离。

窗口与拖放示例：
1. 在“设置 → 开发者”导入本包 examples/window-drop-panel 目录并运行。
2. 插件先在主搜索窗口内打开。把真实文件或文件夹拖到聊天区；点击“读取首段”查看文件前 4 KiB。
3. 点击右上角“独立窗口”，查看示例的自绘标题栏、透明圆角、八向缩放和窗口控制。
4. 在独立窗内按 Ctrl+Alt+Shift+F12 恢复宿主标题栏，再点“使用自绘标题栏”切回。
5. 插件 manifest.json 的 window.frame 可选择 host 或 custom；省略配置默认使用宿主标题栏。
桌面时钟与托盘测试
1. 在资源管理器中拖动 examples/desktop-clock/desktop-clock.qplugin，移到右下角 Qtools 提示条内松手，在安装预览中确认安装。也可从“设置 → 插件管理”手动安装。启用后搜索“桌面时钟”。
2. 时钟直接在圆形独立窗口中打开。拖动表盘移动窗口，用滑块调整整窗不透明度，检查四角能否点击下方应用。
3. 点击“隐藏到托盘”，再点击时钟托盘图标或重新搜索。需要恢复窗口操作时，在 Qtools 托盘的“运行中的插件”中选择“恢复可操作窗口”。

插件平台 API 测试：
1. 在“设置 → 插件”导入 examples/platform-api-lab/platform-api-lab.qplugin，启用后搜索“platform-api-lab”并打开。
2. 分别点击“读取系统与存储摘要”“UI 写共享存储”“Node 读取共享存储”“发送后台事件”“消费 5 项后台流”和“查看宿主 API”，检查结果区返回值。
3. 如果实验室界面已打开，先按 Esc 返回主搜索框（后台会继续运行）。输入“:”进入命令模式，再输入“:qtlab upper hello world”；空格应作为参数输入，点击“HELLO WORLD”结果或选中后按 Enter 执行。再试“:qtlab reverse 你好 世界”和“:qtlab length Qtools”，确认空格参数；旧的“qtlab:upper:hello”语法仍可用。输入“:lab-action”和“:lab-background”分别验证无界面命令，检查系统通知。按 Esc 清空并退出命令模式，再按 Esc 可隐藏窗口。
4. 在“设置 → 插件 → 插件详情 → 概览 → 可用命令”为“API 实验室后台动作”录制快捷键，按下组合键后检查系统通知，再解除绑定。
5. examples/platform-api-lab 同时包含源码与 README；如要通过开发者中心运行源码测试，导入该目录并按 README 步骤操作。
平台 API 项目只写入该插件自己的 Qtools 数据，不访问外部网络。
主搜索框粘贴验收：复制一个 .txt、.json 或图片文件，聚焦主搜索框并按 Ctrl+V，确认 API 实验室成为匹配候选；执行后检查激活摘要中的文件名。也可从截图工具复制图片后粘贴，检查图片预览与插件候选。

静态源码保存、清单或后台变更后会重新激活当前命令和输入；开发插件时请考虑激活处理器的重复执行。框架 HMR 通常保留会话和编辑状态，窗口迁移由插件的 state.register 状态适配器保存与恢复编辑内容。

此包已携带 Node.js、插件 CLI 及其依赖，启动联调不需要全局安装插件 CLI。
项目自定义构建所需的依赖仍由项目自己的开发环境提供，本地开发服务由开发者自行启动和关闭。
便携宿主的数据位于当前目录的 data 中；各项目的开发数据单独保存，移除开发登记会保留源码与数据。

源码提交：$sourceCommit
源码包含未提交修改：$sourceDirty
复用已有调试可执行文件：$([bool]$SkipBuild)
完整 SHA256 和来源信息见压缩包旁的 build-info.json、SHA256SUMS.txt。
"@
[IO.File]::WriteAllText((Join-Path $portable '使用说明.txt'), $readme, $utf8)

$files = @(Get-ChildItem -LiteralPath $portable -File -Recurse -Force | Sort-Object FullName | ForEach-Object {
    [ordered]@{
        path = $_.FullName.Substring($portable.Length + 1).Replace('\', '/')
        bytes = $_.Length
        sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
})
$zipName = "$packageName.zip"
$zipPath = Join-Path $output $zipName
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($portable, $zipPath, [IO.Compression.CompressionLevel]::Optimal, $true)
$zip = Get-Item -LiteralPath $zipPath
$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$application = Get-Item -LiteralPath $exe
$info = [ordered]@{
    version = $version
    channel = 'debug'
    platform = 'Windows x64'
    builtAt = [DateTime]::UtcNow.ToString('o')
    sourceCommit = $sourceCommit
    sourceDirty = $sourceDirty
    source = [ordered]@{ commit = $sourceCommit; dirty = $sourceDirty }
    buildCommand = $buildCommand
    buildSkipped = [bool]$SkipBuild
    applicationModifiedAt = $application.LastWriteTimeUtc.ToString('o')
    applicationSha256 = (Get-FileHash -LiteralPath (Join-Path $portable 'qtools.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
    portableRoot = $portable
    packages = @([ordered]@{ name = $zipName; bytes = $zip.Length; sha256 = $zipHash })
    files = $files
}
$infoJson = $info | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText((Join-Path $output 'build-info.json'), $infoJson, $utf8)
$checksums = @("$zipHash  $zipName") + @($files | ForEach-Object { "$($_.sha256)  $packageName/$($_.path)" })
[IO.File]::WriteAllLines((Join-Path $output 'SHA256SUMS.txt'), [string[]]$checksums, $utf8)
Write-Output $infoJson
