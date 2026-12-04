# 验证与交付

## 插件自身验证

使用已定位的 CLI，下面的 `$pluginCli`、`$projectRoot`、`$outputRoot` 均为实际绝对路径。已有测试框架时保留其业务测试命令；模板使用 Node test runner。

```powershell
node "$pluginCli" test "$projectRoot"
if ($LASTEXITCODE -ne 0) { throw 'Plugin tests failed' }
node "$pluginCli" validate "$projectRoot" --host-version 0.2.0
if ($LASTEXITCODE -ne 0) { throw 'Plugin validation failed' }
node "$pluginCli" pack "$projectRoot" --out "$outputRoot/my-plugin.qplugin" --host-version 0.2.0
if ($LASTEXITCODE -ne 0) { throw 'Plugin packaging failed' }
node "$pluginCli" validate "$outputRoot/my-plugin.qplugin" --host-version 0.2.0
if ($LASTEXITCODE -ne 0) { throw 'Archive validation failed' }
Get-FileHash -LiteralPath "$outputRoot/my-plugin.qplugin" -Algorithm SHA256
```

至少验证实际业务输入输出及相关失败场景，例如 Unicode/无效文本、流式跨块字符、取消选择、授权拒绝后的界面、文件版本冲突或存储旧格式读取。测试可用 SDK mock，但记录它验证的是业务逻辑/消息处理，不能称为真实 Windows 能力验收。

需要确认新构建链或可重复打包时，从相同源码分别打包到两个输出文件并比较 SHA-256；修改源码后重新执行受影响的测试和最终包校验。不要因为编辑文档而重跑整个宿主平台套件。

## 浏览器预览的范围

`dev` 仅模拟 storage/UI，高权限返回 `E_UNSUPPORTED`。`dev --once` 只能验证预览可启动，不能证明浏览器按钮、宿主授权、联网、磁盘或独立窗口可用。可以通过预览检查布局和低权限业务，真实操作需安装到宿主。

## 真实宿主：按插件能力选择验证

在 Windows Qtools 0.2.0 或目标兼容版本中从设置 → 插件安装实际归档，再从搜索框选择命令。若已有桌面自动化可用，使用其实际可观察结果；不要编造调试端点、内部 API 或把旧平台验收报告作为新插件已通过的证据。

按实际功能验证：

- 命令可搜索、明确传入文本/文件处理正确，取消选择无副作用。
- 默认嵌入展示、按钮/SVG 点击命中、实际 light/dark、独立窗口与返回后的内容/业务状态。
- 所用权限的成功、拒绝、范围不符和撤销/到期；拒绝后不反复弹窗。
- 文件/网络/原生的适当大小、错误和中途取消；外部文件只用隔离测试夹具。
- 有持久数据的插件验证升级兼容；首次运行不执行文件写入、上传或本机进程。

缺少 Windows、WebView2、宿主程序或可用自动化时，完成可执行的源码/业务/CLI 验证并交付包，准确列出宿主未验证项与操作步骤。只有真实缺失的环境阻止进一步验证时才向用户索取它，不将模拟测试说成已验收。

需要隔离真实宿主数据时，在专用启动进程中设置绝对 `QTOOLS_DATA_DIR` / `QTOOLS_CACHE_DIR`，随后启动用户指定的 Qtools EXE。它们是宿主进程环境变量，不能放进插件代码。不要覆盖日常用户数据，不持久修改系统环境；停止自己启动的测试进程并恢复测试改变的剪贴板内容。

## 升级与数据

插件软件更新递增 `version`；同版不同包哈希会默认拒绝，开发重装须使用宿主明确提供的选择，不替用户改数据库或安装目录。包哈希变更后高权限重新授权。

`data.version` 是插件存储 JSON 格式；只有确实能读/迁移旧格式时才把它加入 `compatibleVersions`，并测试实际迁移。窗口快照的 `state.register.version` 是另一份合同。宿主可备份/重置插件独立存储，但不能备份或回滚插件修改的任意外部文件。

## 最终交付格式

给出：

- 可维护源码及 README，说明工具安装、测试、开发预览和打包命令。
- 已经过项目与归档校验的 `.qplugin` 位置、软件版本、SHA-256 与最低宿主版本。
- 按功能说明权限用途，区分选中文件引用与任意路径、文件读取与数据上传、可信原生与沙箱。
- 实际执行的命令及结果；真实宿主完成了哪些验证，哪些因环境未验证。

源码移交前，检查 npm scripts 不残留作者机器 CLI 绝对路径。此技能自带工具包可作为安装来源；在项目中安装两个包并使用 `qtools-plugin ...` scripts，或清楚记录目标环境需要重新定位 CLI。不要声称未发布的 npm 包或未经验证的发布者已可信。
