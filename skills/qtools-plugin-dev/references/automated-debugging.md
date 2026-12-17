# Agent 自动化调试插件

用 Qtools 桌面端运行源码，Agent 通过 CLI 连接同一个项目。下面的 PowerShell 示例针对 0.8.3 静态 UI 模板，依次执行命令、检查控件、填写文本、点击保存、截图并读取日志。开发者中心负责启动和监听源码，执行一次 `session` 命令只连接已有会话。

## 1. 准备独立示例

在「设置 → 开发者」新建静态 UI 项目，插件 ID 填 `dev.example.debug-demo`，点击「运行插件」。这个示例会写入开发实例的存储键 `text`，请用新项目。调试已有插件时先做只读检查，按真实命令、控件和副作用调整示例。

在插件根目录打开 PowerShell。把第一行改成包含 `qtools.exe` 的实际目录。下面各段在同一终端执行。使用桌面包内置的 Node 和 CLI，无需全局安装。

```powershell
$qtoolsDir = 'D:\Apps\Qtools'
$node = Join-Path $qtoolsDir 'node/node.exe'
$cli = Join-Path $qtoolsDir 'resources/qtools-plugin/bin/qtools-plugin.mjs'
$project = (Resolve-Path -LiteralPath '.').Path
$evidence = Join-Path $env:TEMP ('qtools-debug-' + [guid]::NewGuid())
function Invoke-QtoolsDebug {
    $output = & $node $cli session @args --project $project --json
    if ($LASTEXITCODE -ne 0) { throw "Qtools CLI 执行失败，检查上方诊断信息" }
    $output | ConvertFrom-Json
}
$state = Invoke-QtoolsDebug status
$state | Select-Object sourcePluginId, pluginId, generation, viewReady, runtimeReady, lastError
$state.manifest.contributes.commands | Select-Object id, title
```

`--project` 需要插件目录的绝对路径。若使用[技能附带的工具包](tooling-and-manifest.md#只持有此技能)，安装后可把 `$node` 和 `$cli` 分别设为 `'node'` 和 `$pluginCli`。排查错误时保留标准错误和退出码，不要把诊断文本混入 JSON。不要输出或提交会话凭据。

## 2. 运行命令并检查控件

```powershell
function Start-QtoolsDemo {
    $state = Invoke-QtoolsDebug status
    if ($state.sourcePluginId -ne 'dev.example.debug-demo') { throw '请切换到示例项目' }
    $ready = Invoke-QtoolsDebug run main --text 'initial' --generation $state.generation
    if (!$ready.viewReady -or !$ready.activeView.viewId) { throw '界面尚未就绪' }
    $controls = (Invoke-QtoolsDebug inspect).elements
    foreach ($target in '#editor', '#save') {
        if (!($controls | Where-Object { $_.target -eq $target -and !$_.disabled })) {
            throw "找不到可用控件 $target，请重新检查界面"
        }
    }
    $ready
}
$ready = Start-QtoolsDemo
(Invoke-QtoolsDebug inspect).elements | Format-Table target, tag, name, disabled
```

`main` 是清单中的命令 ID。每次运行都可能改变 `generation`，后续操作要使用运行后返回的值。`inspect` 只列出有限的可交互元素。选择它返回的 `target`，不要假设任意插件都有这两个控件。

## 3. 操作并检查结果

```powershell
function Test-QtoolsDemoSave($ready, $label) {
    $generation = $ready.generation
    foreach ($step in 'fill', 'click', 'screenshot') {
        $current = Invoke-QtoolsDebug status
        if (!$current.viewReady -or $current.generation -ne $generation -or
            $current.activeView.viewId -ne $ready.activeView.viewId) {
            throw '界面已变化，请重新检查项目和控件，先确认上一步是否已执行'
        }
        switch ($step) {
            'fill' {
                Invoke-QtoolsDebug action --generation $generation --target '#editor' --fill --text 'demo-42'
            }
            'click' {
                Invoke-QtoolsDebug action --generation $generation --target '#save' --click
            }
            'screenshot' {
                $file = Join-Path $evidence "$label.png"
                $shot = Invoke-QtoolsDebug screenshot --generation $generation --out $file
                if ($shot.bytes -le 0 -or !(Test-Path -LiteralPath $file)) { throw '未生成截图' }
                Write-Host "PNG $($shot.path) ($($shot.bytes) bytes)"
            }
        }
    }
}
Test-QtoolsDemoSave $ready 'before' | Format-Table action, target, characters
(Invoke-QtoolsDebug logs --limit 50).items | Where-Object generation -eq $ready.generation | Format-Table level, message
```

打开输出路径中的 `before.png`，确认文本框显示 `demo-42`，状态显示 `Saved in this plugin namespace`。点击返回成功仅表示操作已发出。异步保存若尚未完成，稍后仅重新截图，避免重复点击。验证持久化还要通过插件的读取逻辑检查保存值。

## 4. 修改源码再验证

练习时在示例项目的 `src/plugin.js` 中将保存成功提示改为 `Saved successfully`，保存文件。等宿主刷新后再跑一遍。真实修复时先对照截图和日志定位问题，保持输入和操作顺序一致，只修改相关代码。

```powershell
$after = Start-QtoolsDemo
Test-QtoolsDemoSave $after 'after' | Format-Table action, target, characters
(Invoke-QtoolsDebug logs --limit 50).items | Where-Object generation -eq $after.generation | Format-Table level, message
```

对照两张截图，确认提示已变化、输入仍在。记录项目、命令、预期、实际结果和失败步骤。只保留脱敏后的必要证据。练习结束后恢复示例提示。如果希望关闭本次调试，确认当前项目后执行 `Invoke-QtoolsDebug stop`。

## 排查与其他项目

| 场景 | 操作 |
| --- | --- |
| 找不到会话或项目不匹配 | 回到开发者中心运行目标项目，核对绝对路径和 `sourcePluginId`。同一宿主的 CLI 跟随当前联调项目。 |
| 等待就绪或启动失败 | 检查 `lastError` 和日志。UI 等 `viewReady`，Node 等 `runtimeReady`，混合项目两者都检查。`project.loaded` 只表示项目已挂载。纯 Node 跳过界面操作与截图，用日志和实际业务输出验证。 |
| 需要连续观察 | 另开终端，使用相同路径变量运行 `& $node $cli session logs --project $project --follow`，按 Ctrl+C 结束跟踪。可用 `--cursor` 传入上次日志的 `nextCursor`。 |
| 热更新或独立窗口切换 | 重新调用 `status` 和 `inspect`。CLI 自动读取当前 `viewId`。静态源码重载可能重新激活命令，确认副作用后再决定是否重跑。React/Vue 要保持开发服务运行，HMR 可能保留原会话。 |
| 需要手动重载 | 对可安全重复执行的项目调用 `Invoke-QtoolsDebug reload`，再检查状态。过期操作失败后不要盲目重放提交、发送或删除。 |
| 需要键盘事件 | 例如 `Invoke-QtoolsDebug action --target '#editor' --key --text Enter --generation $ready.generation`。每次只选 `--key`、`--fill`、`--click` 中的一种。原生拖放、系统热键等另做[桌面验证](verification.md)。 |
