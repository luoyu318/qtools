**开发者中心验收记录 · 2026-12-12**

开发者中心已完成开发、自动测试和 Windows 真实桌面验收。最终便携包已解压至仓库外的含空格目录，使用包内可执行文件、Node、CLI 与 SDK 完成全部 35 项桌面验收。验收使用独立数据目录、源码副本和单独创建的进程；原 JSON 插件源码哈希保持一致，测试期间原有生产宿主继续运行。

本次交付支持持久项目列表、新建和导入源码、在当前宿主显示插件界面、搜索开发命令、静态源码自动刷新、本地 React/Vue 开发服务热更新、Node 后台保存后重启，以及调试、项目日志、打包和 AI agent 会话接口。移除开发登记保留源码、存储和已导出文件；正式插件管理不会覆盖开发登记。每个开发插件同一时刻保留一个可见开发界面，跨窗口切换会结束旧界面，并拒绝旧会话的延迟刷新请求。

| 验证 | 结果 | 说明 |
| --- | --- | --- |
| 前端全量 `npm test` | 346 通过，0 失败 | 包含开发者中心、插件界面、双投递顺序、跨会话事件与控制台桥接回归 |
| Rust `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 217 通过，0 失败，5 忽略 | 忽略项依赖真实 Everything 索引、独占桌面资源或 Gitee 公网 |
| CLI / SDK `npm run plugin:test` | 82 通过，0 失败 | 模板、生产依赖打包、源码会话、独立会话客户端与截图合同 |
| TypeScript 与桌面构建 | 通过 | `npx tsc -b`；`npm run desktop:build -- --debug --no-bundle` |
| 工具资源同步与独立分发验收 | 通过 | `plugin:skill:sync`、`devtools:prepare`、`plugin:skill:check`、`plugin:skill:test` |
| 最终便携包：开发者中心 | 13 / 13 通过 | 表单新建与导入、真实 JSON 格式化、源码刷新、坏清单恢复、独立 CLI、调试和日志、打包、重启恢复、搜索与跨窗口切换 |
| 最终便携包：React / Vue | 9 / 9 通过 | 真实 Vite 服务；热更新保留输入、文档和会话；热更新前后均写入宿主 SQLite 并核对内容 |
| 最终便携包：Node / 混合后台 | 13 / 13 通过 | 无发布产物运行源码；真实 Node PID 与源码路径；8 MiB / 1 MiB 导出；保存重启；移除再导入保留数据 |
| ZIP 解压与文件完整性 | 78 / 78 文件一致 | 逐文件核对大小与 SHA-256，含包内 CLI、SDK、Node 和依赖 |

最终交付目录为 [`test-build/developer-center-20261212`](../test-build/developer-center-20261212/)。

- [Windows x64 调试便携 ZIP](../test-build/developer-center-20261212/Qtools-0.4.1-debug-win-x64-20261212-021341-486.zip)
- [构建来源及逐文件哈希](../test-build/developer-center-20261212/build-info.json)
- [SHA256SUMS.txt](../test-build/developer-center-20261212/SHA256SUMS.txt)
- [仓库外解压校验记录](../test-build/developer-center-20261212/portable-extraction.json)
- [机器可读验收汇总](../test-build/developer-center-20261212/acceptance-summary.json)

ZIP 大小为 46,120,566 字节，SHA-256 为 `cbb28e78004eaf933d326c09d5f111d7d1a4011dcdb3b288c9c9d6263808aec2`。可执行文件 SHA-256 为 `8968edea99f89546491e177ffe6804213c1d4b892fd9530ef10b5dc53ee334eb`。宿主版本仍为 0.4.1，包名含本次生成时间；该包为开发者中心调试测试版。来源提交为 `cf0e5008c1f30fe613199286a68d5609c501139d`，包含工作区未提交修改。

验收证据保存在以下独立目录，包含结构化结果、宿主日志、截图和测试源码：

- [开发者中心 13 项结果](../.test-data/developer-center-1797012880953-31148/artifacts/result.json)
- [React / Vue 9 项结果](../.test-data/developer-services-1797012953509-32172/artifacts/result.json)
- [Node / 混合后台 13 项结果](../.test-data/developer-backends-1797012998659-39360/artifacts/result.json)
- [实际 JSON 插件界面](../.test-data/developer-center-1797012880953-31148/artifacts/03-json-formatted.png)
- [持久开发项目列表](../.test-data/developer-center-1797012880953-31148/artifacts/08-project-list.png)
- [React 热更新后保留输入](../.test-data/developer-services-1797012953509-32172/artifacts/react-02-hmr-input-preserved.png)
- [Vue 热更新后保留输入](../.test-data/developer-services-1797012953509-32172/artifacts/vue-02-hmr-input-preserved.png)

工具分发的独立验收目录为 `C:\Users\34454\AppData\Local\Temp\qtools-skill-use-OqP9xe`。应用分发副本、CLI 压缩包与源码中的 `templates.mjs`、`host-dev.mjs` 已逐字节核对一致。

测试方法可复用仓库中的 `scripts/verify-developer-center.cjs`、`scripts/verify-developer-services.cjs` 和 `scripts/verify-developer-backends.cjs`。设置 `QTOOLS_TEST_EXE` 后，脚本使用解压包中的工具与资源。测试中发现并修复了同一开发插件跨窗口会话互相覆盖、事件与响应双投递导致重复清理、React 热更新重复应用旧激活导致输入清空的问题，并补充了相应回归。验收脚本还修正了字符串异常正文和可选空入口的判断，最终所有断言均已执行通过。

使用时完整解压 ZIP，双击 `qtools.exe`，进入“设置 → 开发者”，新建静态页面或导入包含 `manifest.json` 的源码目录，点击“运行插件”即可看到实际界面。React / Vue 项目需先安装自身依赖并启动开发服务；Node 与混合项目需安装自身生产依赖。保存源码后可直接在宿主观察变化，发布时通过“打包”生成 `.qplugin`。

本包的验证范围为开发者中心。调试包不含在线更新辅助程序；Gitee 在线更新仍需真实签名公钥、仓库外私钥及访问令牌配置后另行完成签名发布验收。原生文件选择器等既有独立专项未在本轮重复执行。命名限制已对全部新增和修改的文本以及随包工具资源检查，结果通过。

全部开发、测试、验收与记录保存完成后，已按用户授权于 2026-12-12 02:20:43 +08:00 执行 shutdown.exe /s /t 300，Windows 返回成功；预计关机时间为 2026-12-12 02:25:43 +08:00。需要取消时执行 shutdown /a。
