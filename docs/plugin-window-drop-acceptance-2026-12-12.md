# 插件窗口与文件拖放一期验收记录 · 2026-12-12

本期功能开发、自动化测试和最终 Windows 解压包的 8 项宿主验收已通过，可以交付用户测试。最终包的真实鼠标拖放、标题栏拖动和边缘缩放尚待补验，不将本轮标记为完整原生交互验收通过。

版本为宿主 **0.4.2**、SDK **0.5.0**、CLI **0.6.0**。本轮保留全部工作区修改，没有提交。按用户最新要求不关机，不设置关机倒计时。

## 已完成行为

| 需求 | 实现与边界 |
| --- | --- |
| 可选标题栏 | 有 UI 的 manifest v2/v3 可选 `window.frame: host\|custom`，省略时使用宿主标题栏；嵌入主窗时保留宿主导航与右上角操作。 |
| 插件自绘独立窗 | 支持窗口尺寸及约束、可缩放和最大化、透明背景、阴影及居中或记忆位置。示例提供自绘标题栏、八向缩放边缘和窗口按钮。 |
| 窗口 SDK | `qtools.window` 提供查询、拖动、缩放、最小化、最大化、还原、关闭、尺寸、位置、标题和置顶；状态可订阅。变更仅操作当前 UI 会话所属独立窗，嵌入模式返回 `E_UNSUPPORTED`，Node SDK 无窗口对象。 |
| 恢复入口 | `Ctrl+Alt+Shift+F12` 恢复宿主标题栏，正常页面可点击“使用自绘标题栏”切回，同一 iframe 不重载。启动失败会恢复至少 520×380 的宿主控件，错误页可关闭窗口，不提供切回自绘入口。 |
| 原生文件拖放 | `qtools.ui.onFileDragDrop` 提供 enter、over、leave、drop；坐标为插件 iframe 视口 CSS 像素，仅实际 drop 交付校验后的路径和元信息。最多 64 项，目录不递归，不自动读取或上传。 |
| 会话与提示清理 | 原生记录绑定窗口、owner 和 session，短时有效且只消费一次；页面隐藏、会话暂停、宿主模态遮罩、几何变化、刷新、迁移和销毁清理提示并丢弃迟到结果。 |
| 开发者与 Agent | 源码仍由开发者中心在主搜索窗口运行，右上角迁移至独立窗。手册、SDK 类型、Schema、分发 skill 与本机技能已同步。 |

窗口状态的 `width/height` 为原生客户区逻辑尺寸，包含宿主标题栏和内边距；`x/y` 为外窗原点，按当前屏幕 `scaleFactor` 换算。跨不同 DPI 显示器后需重新查询。透明圆角仅改变视觉，原生命中仍为矩形。本期没有整窗 opacity、原生形状裁剪、鼠标穿透、屏幕矩形映射或原生提示窗。

## 自动化与最终宿主验证

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| 前端全量 `npm test -- --reporter=dot` | **400 通过，0 失败，21 文件** | [前端日志](../test-artifacts/plugin-window-drop-final-frontend.log) |
| Rust `cargo test --manifest-path src-tauri/Cargo.toml --lib` | **237 通过，0 失败，5 忽略** | [Rust 日志](../test-artifacts/plugin-window-drop-final-rust.log) |
| SDK / CLI / Node bootstrap `npm run plugin:test` | **87 通过，0 失败** | [SDK 与工具测试](../test-artifacts/plugin-window-drop-final-sdk-cli.log) |
| TypeScript、Vite 与 Tauri 构建 | 通过 | [最终构建日志](../test-artifacts/plugin-window-drop-final-build.log) |
| 最终 ZIP 全新解压 | **89 个文件长度、SHA-256 和清单完全一致**；包内 Node + CLI 校验示例通过 | [解压校验](../test-build/plugin-window-drop-0.4.2-20261212-final/archive-verification.json) |
| 最终解压包真实宿主验证 | **8 通过，5 条原生相关检查或子检查显式跳过** | [结构化结果](../test-artifacts/plugin-window-drop-delivery-sdk-20261212/result.json) |
| Skill、类型与工具包审计 | 校验通过；仓库与本机 14 个文件逐项 SHA-256 相同 | [技能审计](../test-artifacts/plugin-window-drop-final-skill-audit.json) |
| Skill 独立分发使用 | 只使用技能附带包完成 UI / 混合 / Node 模板的安装、构建、校验、打包、导出与可重现归档 | [独立分发日志](../test-artifacts/plugin-window-drop-final-skill-test.log) |
| 最终文本与版本检查 | `git diff --check`、宿主 / Cargo / SDK / CLI 版本一致性、源码及包内命名检查通过 | [差异检查](../test-artifacts/plugin-window-drop-final-diff-check.log) |

Rust 的 5 个忽略项为依赖真实 Everything 索引、独占桌面资源或公网 Gitee 的既有环境测试。构建有既有 unused import / dead code 警告，没有编译错误。

最终宿主验证于北京时间 **2026-12-12 18:05:15 至 18:05:34** 执行，使用下文 ZIP 全新解压后的 `qtools.exe`、独立数据目录、源码副本及 WebView profile；测试进程 PID 35024 已清理。实际显示缩放为 **125%**。

8 项覆盖：新宿主导入默认及自绘项目；嵌入窗口拒绝全部窗口变更；省略配置时迁移到宿主标题栏独立窗；自绘迁移保留会话与状态；快捷键恢复及切回自绘且 iframe 不重载；置顶、最大化、还原、尺寸约束、位置及原生标题回查；最小化、还原及关闭仅操作所属窗口；128×96 配置的小窗经真实源码监听重载和 SDK 启动超时后恢复可操作的宿主错误页，关闭后主搜索窗与设置仍正常。

截图：

- [自绘独立窗](../test-artifacts/plugin-window-drop-delivery-sdk-20261212/08-custom-detached.png)
- [恢复宿主标题栏](../test-artifacts/plugin-window-drop-delivery-sdk-20261212/11-recovered-host-frame.png)
- [小窗启动失败后恢复 520×380 宿主控件](../test-artifacts/plugin-window-drop-delivery-sdk-20261212/20-tiny-startup-failure-recovered.png)

验收中发现并修复了独立窗口源码重载误进入主窗的问题。事件订阅原先监听所有目标，现在绑定当前 `WebviewWindow`，继续接收全局广播及原生窗口 / WebView 事件；App 与 Launcher 再校验开发视图归属。卸载后的事件、重载队列及迟到结果也有清理。相关回归已纳入上述 400 项测试；最终小窗步骤确认主窗保持搜索页。

## 原生输入覆盖与待补验收

早一轮构建在 **16:48:58 至 16:49:20** 完成 **10 项真实桌面验收**，包含 3 次 Windows WinForms OLE 文件拖放，分别覆盖默认宿主独立窗、嵌入主窗、自绘独立窗。实际拖入中文文件、空文件、目录和 300 MiB + 17 字节文件；只交付 metadata，点击后才请求读取前 4096 字节（最多 4 KiB）并关闭流。坐标与聊天区 DOM 比较、提示展示与清理、迁移及窗口控制均有记录。证据为 [早一轮原生结果](../test-artifacts/plugin-window-drop-dev-20261212/result.json)。

早一轮结果不属于最终可执行文件。随后对 **17:16** 包做原生输入验收时，系统 `SetCursorPos` 返回 false，鼠标未到达测试拖拽源；夹具检查鼠标所属进程后安全停止。用户确认当时正在玩游戏，与游戏占用鼠标的现象相符。[中止结果与桌面证据](../test-artifacts/plugin-window-drop-package-20261212/result.json) 保留，未将其记作产品拖放通过或伪造成功输入。**18:00 最终交付包没有执行真实鼠标输入，使用下述显式跳过模式。**

为继续验证无需真实鼠标的功能，脚本增加显式 `--skip-native-input`。该模式没有合成或注入私有拖放事件，结果写入 `nativeInputSkipped: true`，5 条跳过记录分别对应默认宿主原生拖放子项、嵌入批量拖放、拖入文件显式读取、自绘独立窗拖放、系统鼠标拖动与边缘缩放。默认脚本仍执行全部 **12 项**。

待鼠标释放后，对最终包执行：

```powershell
$verification = Get-Content test-build/plugin-window-drop-0.4.2-20261212-final/archive-verification.json -Raw -Encoding UTF8 | ConvertFrom-Json
node scripts/verify-plugin-window-drop-desktop.cjs --executable $verification.executable --output test-artifacts/plugin-window-drop-delivery-native-20261212
```

还需补充真实多屏、混合 DPI、100% / 150% / 200% 显示缩放、拖出内容区及 Esc 取消的设备验收。坐标数学单测覆盖 1、1.25、1.5、2 倍，不能代替这些设备测试。八向边缘路由已有测试，最终物理手势脚本覆盖标题栏及东、南边缘，其余方向仍需手动验收。

## 交付包与使用

以此处 **18:00** 新包为交付，早一轮 17:16 包仅保留调试证据。

- [Windows x64 调试便携 ZIP](../test-build/plugin-window-drop-0.4.2-20261212-final/Qtools-0.4.2-debug-win-x64-20261212-180029-251.zip)
- [可执行文件（同目录资源须完整保留）](../test-build/plugin-window-drop-0.4.2-20261212-final/Qtools-0.4.2-debug-win-x64-20261212-180029-251/qtools.exe)
- [构建信息与文件清单](../test-build/plugin-window-drop-0.4.2-20261212-final/build-info.json)
- [SHA256SUMS.txt](../test-build/plugin-window-drop-0.4.2-20261212-final/SHA256SUMS.txt)
- [汇总记录](../test-build/plugin-window-drop-0.4.2-20261212-final/acceptance-summary.json)

ZIP 大小 **44,673,247 字节**，SHA-256：

```text
a75080762f966afc83707e6fd4e27b87971808b0f05cdc5343d513c903906c87
```

EXE SHA-256：

```text
a1ca5b7de6d5f696f5fe238aa0b51f6339a7b13a4e7b3b5eb603cbfdc2d74b40
```

构建命令为 `npm run desktop:build -- --debug --no-bundle`，之后打包脚本使用 `-SkipBuild` 复用刚生成的 EXE；不是跳过本轮编译。源码基线为 `cf0e5008c1f30fe613199286a68d5609c501139d` 加当前未提交修改；Vite 产物为 `index-CX9quVsa.js`。

完整解压到新的可写目录，双击 `qtools.exe`。进入“设置 → 开发者”，导入包内 `examples/window-drop-panel` 并点击运行；先在主搜索窗查看插件，再点击右上角“独立窗口”查看自绘面板。修改示例 `manifest.json` 的 `window.frame` 为 `host` 可对比默认宿主标题栏。按 `Ctrl+Alt+Shift+F12` 恢复宿主标题栏。

开发说明见 [SDK 开发手册](plugins/developer-guide.md)，Agent 技能见 [qtools-plugin-dev](../skills/qtools-plugin-dev/SKILL.md)。本机 `C:\Users\34454\.agents\skills\qtools-plugin-dev` 已同步并通过 validator，分发工具只使用技能附带的包即可创建 UI、混合和 Node 插件。

测试使用独立项目、用户数据和 WebView 目录；原安装实例 `D:\Software\Qtools\Qtools.exe`（PID 29908）保持运行。此包不含在线更新辅助程序；Gitee 已签名线上更新清单的端到端发布仍未验收，不能据本轮结果声称已经上线。
