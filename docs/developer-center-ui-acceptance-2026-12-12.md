**开发者中心交互调整验收记录 · 2026-12-12**

本轮四项需求已完成，使用新生成的 Windows x64 调试便携包完成 38 项真实桌面验收。验收于北京时间 2026-12-12 14:07 至 14:10 执行，运行的是从 ZIP 解压至仓库外含空格目录的程序，并使用包内 Node、CLI 和 SDK。

| 用户要求 | 完成后的行为 | 验收证据 |
| --- | --- | --- |
| 点击运行插件，在宿主页面打开 | 开发者中心与搜索命令均在主搜索窗口打开插件；设置窗口继续显示项目列表 | 开发者中心第 3、6、14 项 |
| 在右上角原位置提供独立窗口 | 开发插件右上角提供重载、调试与独立窗口按钮；迁移后继续使用同一宿主，Agent 跟随实际视图；通过状态接口迁移输入 | 开发者中心第 15、16 项 |
| 信息面板紧跟对应项目，支持折叠 | 每个项目的设置直接放在自身卡片下方；各自展开、收起，折叠保留表单草稿；重开设置时默认折叠 | 开发者中心第 5、12 项 |
| 移除隔离实例运行入口 | 删除设置中的运行入口与对应宿主启动命令；CLI 只连接已有开发会话，无会话时提示回开发者中心运行 | 前端、CLI 与 Rust 回归；工具分发审计 |
| 同步手册与 Agent 技能 | SDK 开发指南、CLI 与模板说明、仓库技能、工具压缩包和本机安装技能同步当前流程 | 技能检查、独立分发验收与文件哈希核对 |

本轮还修复了窗口迁移、源码重载和关闭之间的会话竞态：旧界面的迟到返回不能清掉新插件；独立窗口重载继续在原窗口显示；关闭后清理对应会话，过期重载请求不能替换当前会话。关闭独立窗口后，再点项目卡片的运行按钮会回到主搜索窗口。

| 验证 | 结果 | 覆盖范围 |
| --- | --- | --- |
| 前端全量 `npm test` | 354 通过，0 失败，20 个文件 | 项目卡片独立折叠、主窗运行、独立窗口入口、跨会话迟到事件等回归 |
| Rust `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 225 通过，0 失败，5 忽略 | 开发会话、主窗与独立窗口归属、关闭与重载、命令校验；忽略项为原有环境相关测试 |
| SDK / CLI `npm run plugin:test` | 83 通过，0 失败 | 模板、源码会话、既有会话连接、过时选项拒绝、打包与截图合同 |
| TypeScript 与桌面构建 | 通过 | `npx tsc -b`；`npm run desktop:build -- --debug --no-bundle` |
| 技能与应用工具资源 | 通过 | `plugin:skill:sync`、`devtools:prepare`、`plugin:skill:check`、`plugin:skill:test` |
| 开发者中心真实桌面验收 | 16 / 16 通过 | 表单新建与导入、项目独立折叠、主窗运行、JSON 格式化、源码刷新、坏清单恢复、日志、调试、打包、重启恢复、搜索、独立窗口迁移与重载 |
| React / Vue 真实开发服务 | 9 / 9 通过 | 真实 Vite HMR 保留输入、文档、会话和 generation；HMR 前后核对宿主 SQLite 存储 |
| Node / 混合后台 | 13 / 13 通过 | 直接运行源码、真实 Node PID、8 MiB / 1 MiB 流式导出、保存重启、日志、旧会话拒绝、移除再导入保留数据 |
| ZIP 解压完整性 | 78 / 78 文件一致 | 在仓库外目录逐文件核对大小与 SHA-256 |
| 文本检查 | 通过 | 命名限制、`git diff --check` |

最终交付目录为 [`test-build/developer-center-ui-20261212-1410`](../test-build/developer-center-ui-20261212-1410/)。这是本轮新包，与此前交付通过文件名时间区分。

- [Windows x64 调试便携 ZIP](../test-build/developer-center-ui-20261212-1410/Qtools-0.4.1-debug-win-x64-20261212-140645-544.zip)
- [构建来源及逐文件哈希](../test-build/developer-center-ui-20261212-1410/build-info.json)
- [SHA256SUMS.txt](../test-build/developer-center-ui-20261212-1410/SHA256SUMS.txt)
- [仓库外解压校验](../test-build/developer-center-ui-20261212-1410/portable-extraction.json)
- [机器可读验收汇总](../test-build/developer-center-ui-20261212-1410/acceptance-summary.json)

ZIP 大小为 46,127,740 字节，SHA-256 为 `9359fa0dfcddea81a05e7e66eb37e78a5d43e56a32c3839eaf7782b8463e6859`。可执行文件 SHA-256 为 `8da0fc0b734ff4564d34eed398e4a021f5e48a948be547980ad0be0b403deb1c`。宿主版本为 0.4.1，CLI 为 0.5.0，SDK 为 0.4.0。构建基于提交 `cf0e5008c1f30fe613199286a68d5609c501139d` 及工作区修改，未提交的工作区内容已保留。

真实桌面验收的结构化结果、日志与截图保存在以下目录：

- [开发者中心 16 项结果](../.test-data/developer-center-1797055651023-31888/artifacts/result.json)
- [每个项目下方的折叠详情](../.test-data/developer-center-1797055651023-31888/artifacts/02-project-card-details.png)
- [主搜索窗口中的插件和右上角操作](../.test-data/developer-center-1797055651023-31888/artifacts/10-search-source-command.png)
- [独立窗口迁移后保留输入](../.test-data/developer-center-1797055651023-31888/artifacts/11-independent-window-input.png)
- [React / Vue 9 项结果](../.test-data/developer-services-1797055766070-35936/artifacts/result.json)
- [React 热更新后保留输入](../.test-data/developer-services-1797055766070-35936/artifacts/react-02-hmr-input-preserved.png)
- [Vue 热更新后保留输入](../.test-data/developer-services-1797055766070-35936/artifacts/vue-02-hmr-input-preserved.png)
- [Node / 混合后台 13 项结果](../.test-data/developer-backends-1797055783785-35968/artifacts/result.json)

SDK 开发手册为 [插件开发指南](plugins/developer-guide.md)，仓库 Agent 技能为 [qtools-plugin-dev/SKILL.md](../skills/qtools-plugin-dev/SKILL.md)。本机安装副本 `C:\Users\34454\.agents\skills\qtools-plugin-dev` 已同步，14 个文件与仓库副本 SHA-256 一致。分发工具的独立验收目录为 `C:\Users\34454\AppData\Local\Temp\qtools-skill-use-FRLcos`，仅使用技能自带工具完成 UI、混合、Node 模板的构建、校验、打包、哈希和预览。

最终只读审计再次通过 `plugin:skill:check`，证据目录为 `C:\Users\34454\AppData\Local\Temp\qtools-skill-check-KyUaDe`。直接读取最终 ZIP 中 CLI 的 8 个文件和 SDK 的 8 个文件，16 个文件的原始字节 SHA-256 均与当前源码一致。命名限制检查覆盖源码文本、归档路径与文本，以及全部 78 个归档条目的 124,763,728 个解压字节，ASCII 与 UTF-16 字符串检查均为零命中。

使用时完整解压 ZIP，再双击其中的 `qtools.exe`。进入「设置 → 开发者」，新建或导入源码项目，点击「运行插件」即可在主搜索窗口查看实际界面。点击项目卡片展开自身设置；插件右上角可重载、调试或迁移至独立窗口。React / Vue 项目需先安装项目依赖并保持开发服务运行，Node 与混合项目需安装自身生产依赖。Agent 在插件运行后使用 `qtools-plugin session status --project . --json` 连接当前会话。

这是调试便携包，本轮验收范围为开发者中心交互调整，未进行干净 Windows 系统安装或在线更新发布验收。测试使用独立数据与源码副本，原 JSON 插件源码哈希保持一致；测试进程已清理，原安装实例 `D:\Software\Qtools\Qtools.exe`（PID 29908）保持运行。

按照用户最新要求，本轮完成后不关机，未设置关机倒计时。
