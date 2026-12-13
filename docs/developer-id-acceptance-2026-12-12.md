# 开发身份与正式版共存验收记录

日期：2026-12-12，时区：Asia/Shanghai。对象：Qtools 0.4.2 当前开发源码及本轮 Windows x64 调试便携包。

本轮实施与约定验收已完成：前端、SDK/CLI、Rust 自动化测试和技能验证通过；开发者中心桌面回归 16 项通过。新便携包已全新解压并核对 89 个文件，使用解压后的可执行文件完成后台及同 ID 共存 29 项、React/Vue 开发服务 9 项、窗口 8 项检查，退出码均为 0。窗口另有 5 项物理拖放或鼠标手势检查明确跳过，具体范围见下文。

## 交付合同

- 磁盘 `manifest.json` 保持源码原 ID；宿主只在内存派生开发清单。运行 ID 通常为 `<源码ID>.dev.<稳定24位项目key>`，超长 ID 缩短前缀并加入源码摘要。`pack` 使用源码原 ID。
- 正式插件、同 ID 源码及不同源码目录的开发实例，分别使用自己的宿主管理 SDK KV、Node 数据目录及窗口状态。停止、刷新和移除开发项目应仅处理该开发运行 ID；移除登记保留源码与数据。
- 多个开发登记、数据与独立窗口可以共存；同一宿主的 CLI 联调通道关联当前联调项目。切换时先在开发者中心运行目标项目，再通过该目录的 `--project` 重新读取状态并操作。此次没有扩展为多个项目同时各自持有 CLI 通道。
- 旧开发登记只有在来源 hash 与源码目录匹配时才复制宿主管理数据；保留源数据及目标已有内容。凭据保留在原身份下，新开发身份需要重新配置凭据。
- `pluginId` 表示运行身份，`sourcePluginId` 表示原清单身份；开发项目另有 `projectId` 与 `development`。新增字段兼容旧宿主时按可选值处理，不拆分运行 ID 后缀推测源码 ID。
- 隔离范围不覆盖 Node 原生 `fs`、自定绝对路径、浏览器持久存储、外部数据库或远程账号。本期没有正式数据快照入口，也不自动将开发数据同步回正式版。

## 自动化与技能验证

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| `npm test -- --reporter=dot` | 21 个文件、401 项通过 | [前端日志](../test-artifacts/developer-id-frontend.log) |
| `npm run plugin:test` | 89 项通过，0 失败 | [SDK/CLI 日志](../test-artifacts/developer-id-sdk-cli.log) |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 247 项通过，0 失败，5 项忽略 | [Rust 日志](../test-artifacts/developer-id-rust.log) |
| `npm run plugin:skill:sync` | 通过，生成引用、工具包与分发内容已同步 | [同步日志](../test-artifacts/developer-id-skill-sync.log) |
| `npm run plugin:skill:check` | 通过，版本、链接、生成引用及工具包内容一致 | [检查日志](../test-artifacts/developer-id-skill-check.log) |
| `python C:/Users/34454/.codex/skills/.system/skill-creator/scripts/quick_validate.py skills/qtools-plugin-dev` | 输出 `Skill is valid!` | 本轮主流程执行结果 |
| `npm run plugin:skill:test` | 分发技能独立完成 UI/hybrid/node 构建、校验、依赖与导出检查、预览、可复现归档 | [独立使用日志](../test-artifacts/developer-id-skill-standalone.log)；证据目录 `C:/Users/34454/AppData/Local/Temp/qtools-skill-use-24E8jG` |
| 本机技能安装副本 | 14 个文件与仓库分发内容 hash 一致 | [安装同步记录](../test-artifacts/developer-id-skill-install.json) |
| `npm run desktop:build -- --debug --no-bundle` | 成功生成 `src-tauri/target/debug/qtools.exe` | [桌面构建日志](../test-artifacts/developer-id-desktop-build.log) |

Rust 回归覆盖稳定开发身份、长 ID 截短与合法性、源码清单保持、旧登记反序列化、旧 Node 文件复制与失败重试，以及正式记录保护、迁移仅执行一次、目标数据优先、事务回滚、生成 ID 冲突拒绝和新导入不认领旧数据。旧窗口状态、历史与数据备份的复制以及长 ID 截短由 Rust 单测覆盖，未在桌面脚本种子验证。SDK/CLI 回归覆盖身份元数据与按项目路径发现的合同。这些结果不等于已使用用户现存资料完成原地升级，旧版宿主的实机兼容也不在本轮证据内。

## 桌面验证

### 开发者中心

`node scripts/verify-developer-center.cjs` 完成 16 项检查。实际运行 `src-tauri/target/debug/qtools.exe`，开始时间为 2026-12-12 19:59:57，完成时间为 20:00:34。

证据：[结果 JSON](../.test-data/developer-center-1797076797221-35692/artifacts/result.json)、[截图与日志目录](../.test-data/developer-center-1797076797221-35692/artifacts)、[执行日志](../test-artifacts/developer-id-center-desktop.log)。

覆盖设置中的创建与导入、项目卡片下方独立折叠设置、宿主主页面运行、项目切换、真实 JSON 处理、源码热刷新、无效清单恢复、CLI 状态/检查/操作/截图、调试工具、项目日志、打包、重新打开设置、完整重启后登记恢复、搜索启动、独立窗口迁移及其刷新和关闭清理。运行与打包检查使用派生后的开发 ID，发行归档仍校验为源码原 ID；原源码字节保持。

该结果来自本轮构建目录中的可执行文件，其 SHA-256 与最终解压包中的 EXE 一致。后台、框架开发服务与窗口专项直接运行最终解压包中的可执行文件，证据分别列出。

### 最终解压包窗口

`scripts/verify-plugin-window-drop-desktop.cjs` 使用最终全新解压的 `qtools.exe`，启用 `--skip-native-input`。进程退出码为 0，8 项通过、5 项跳过。开始时间为 2026-12-12 20:06:59，完成时间为 20:07:18。

证据：[结果 JSON](../.test-data/plugin-window-drop-1797077219306-34852/artifacts/result.json)、[截图与日志目录](../.test-data/plugin-window-drop-1797077219306-34852/artifacts)、[执行日志](../test-artifacts/developer-id-window-desktop.log)。

通过项覆盖默认宿主标题栏、自绘窗口源码导入、嵌入模式拒绝独立窗口修改、迁移保留会话与注册状态、恢复快捷键切回宿主标题栏并返回自绘、置顶/最大化/恢复/受约束尺寸、最小化/关闭隔离，以及极小窗口源码启动失败后的宿主控件恢复。

五个跳过项对应：默认窗口真实原生拖放、嵌入视图拖放的 CSS 坐标及元数据、明确点击后读取拖入文件、自绘窗口原生拖放，以及系统鼠标拖动标题栏和边缘缩放。此次没有注入替代拖放事件，不宣称完成物理拖放或鼠标手势复验；跨屏及混合 DPI 也未覆盖。

### 最终解压包后台与同 ID 共存

`node scripts/verify-developer-backends.cjs` 使用最终全新解压的 `qtools.exe` 完成 29 项检查，退出码为 0。开始时间为 2026-12-12 20:16:01，完成时间为 20:16:40。

证据：[结果 JSON](../.test-data/developer-backends-1797077761138-30320/artifacts/result.json)、[截图与日志目录](../.test-data/developer-backends-1797077761138-30320/artifacts)、[最终包执行日志](../test-artifacts/developer-id-backend-final-package.log)。

检查覆盖 hybrid/Node 源码启动、真实后台调用和流式导出、保存后后台及视图重启、开发登记的包管理边界、移除重导入后数据保持，并包含以下共存及迁移证据：

- 正式包保留源码原 ID，与两个同 ID 源码目录 A/B 同时运行。A/B 得到各自稳定的开发运行 ID、Node 进程、SDK KV 与数据目录；源码清单保持，开发打包的归档 ID 和文件名使用原 ID。
- 正式版与 A/B 的独立窗口各自保有尺寸和位置；A/B 在宿主重启、重新导入后恢复原开发身份、数据及各自窗口尺寸和位置。
- CLI 依次通过 A/B 的 `--project` 连接当前联调项目，另一项目目录没有可发现的 descriptor；UI capabilities 同时验证运行 ID、源码 ID、项目 ID 与开发标记。此检查验证单个当前联调通道随项目切换。
- 保存 B 的源码只刷新 B 的会话和后台进程；正式版与 A 的会话、进程、KV、文件内容及窗口尺寸位置保持。停止、移除开发登记后，正式插件安装、会话、后台和数据仍在。
- 旧登记迁移覆盖来源匹配、目标已有内容、正式来源 hash 冲突；源数据保留，目标已有值优先，正式数据不被借用。失效旧登记不能停止、移除或读取正式插件日志，再次重启不会复活已经在开发身份下删除的 key。迁移失败回滚与重试由本轮 Rust 单元测试验证。

桌面迁移场景使用专用测试数据验证 SDK KV 与 Node 文件；旧窗口状态、命令历史及备份未在桌面脚本中预置种子，长 ID 截短与迁移失败回滚重试也按 Rust 单元覆盖记录。桌面窗口持久化结果针对新的开发运行 ID。各次验收使用独立测试资料目录，原便携包 89 个文件未写入用户数据；既有 `D:/Software/Qtools` 实例（PID 23244）保持运行。

首次后台专项因验收脚本在正式插件会话就绪前请求分离窗口而失败，返回“插件会话尚未就绪”。修正启动顺序后以上述最终解压包完成重跑；首次失败事实仍保留在[原执行日志](../test-artifacts/developer-id-backend-desktop.log)及 `.test-data/developer-backends-1797076611822-20772/artifacts`，不以重跑结果覆盖。

### 最终解压包 React/Vue 开发服务

`node scripts/verify-developer-services.cjs` 使用最终全新解压的 `qtools.exe` 完成 9 项检查，退出码为 0。开始时间为 2026-12-12 20:10:53，完成时间为 20:11:12。

证据：[结果 JSON](../.test-data/developer-services-1797077453185-35048/artifacts/result.json)、[截图与日志目录](../.test-data/developer-services-1797077453185-35048/artifacts)、[执行日志](../test-artifacts/developer-id-services-desktop.log)。

检查覆盖普通宿主打开开发者中心、React/Vue 各自实际启动 Vite 服务并通过设置导入、真实 SDK 存储写入宿主数据库、HMR 更新界面并保持编辑状态，以及热更新后 SDK 存储继续连接。

## 便携包

| 字段 | 值 |
| --- | --- |
| 文件名 | `Qtools-0.4.2-debug-win-x64-20261212-200239-100.zip` |
| 包目录 | `test-build/portable-dev-id-20261212-200237-578` |
| ZIP 大小 | 44,693,019 字节 |
| ZIP SHA-256 | `25d28930b03089c2fafe0fa7cdc7d86b0bdbde96fb7c5dee8b77b021540895f6` |
| EXE SHA-256 | `dd4ac09367c1a28ceb04d47389e26c2862fde3a275216532e157d2fe27523ad2` |
| 全新解压核对 | 89 个文件一致；EXE 版本 0.4.2；随包 Node 实际输出 `v24.13.0` |
| 全新解压根目录 | `test-build/portable-dev-id-20261212-200237-578/fresh-extraction-20261212-200419-096/Qtools-0.4.2-debug-win-x64-20261212-200239-100` |

证据：[打包摘要](../test-artifacts/developer-id-package-summary.json)、[解压验证](../test-artifacts/developer-id-package-verification.json)、[打包清单](../test-artifacts/developer-id-package.log)、[SHA256SUMS](../test-build/portable-dev-id-20261212-200237-578/SHA256SUMS.txt)。

实施和验收逐项状态维护在[开发身份任务](developer-id-tasks.md)。本轮约定的开发身份共存实施与验收完成，最终调试便携包已具备测试交付证据；物理拖放、系统鼠标手势、跨屏及混合 DPI 仍按上述范围记录为未复验。
