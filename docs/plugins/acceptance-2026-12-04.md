# Qtools 插件平台 0.2.0 验收记录

日期：2026-12-04。对应 [54 项开发任务](../plugin-development-tasks.md) 与 [开发方案](../plugin-development-plan.md)。以实际执行结果为依据；测试过程中发现的失败保留在本机历史证据中，不作为通过证据。最终程序交付与安装验收结果在本文末尾登记。

## 环境与证据规则

Windows 11 专业版 x64（10.0.26300）、WebView2 148.0.3967.54、Node 24.13.0、npm 11.6.2、Rust/Cargo 1.100.1。以仓库候选源码进行验证，不依赖尚未执行的提交。

`test-artifacts/`、`.test-data/`、`releases/` 被 Git 忽略，分别存放本机日志/截图、隔离配置、交付副本；报告与测试脚本进入源码。复验命令见下文。测试实例设置绝对 `QTOOLS_DATA_DIR` / `QTOOLS_CACHE_DIR`，不复用日常实例。原生选择器只操作测试进程；剪贴板往返完成后恢复；安装测试不请求删除用户应用数据。

## 开发任务与验证对应

| 任务 | 实现位置 | 验收依据 |
| --- | --- | --- |
| A01–A03 | 协议、v1/v2 Schema、SDK 类型、Rust `plugin.rs` | 版本/未知字段/权限与上下文拒绝测试；CLI Schema 权限集一致性；v1 与 v2 真实宿主安装 |
| A04 | `plugins/base64/src/`、打包脚本与业务测试 | 业务测试直接导入源码；干净源码重新打包，不复制旧 dist |
| A05–A06 | `packages/plugin-sdk/` | MessagePort 握手、数字序号、Promise、超时/AbortSignal、dispose、流中提前退出和未完成写入清理测试；真实 SDK RPC |
| A07–A11 | `tools/qtools-plugin/` | 从空目录 init/build/test/validate/pack；确定性归档、损坏 ZIP/CRC/路径/缺失资源拒绝；实际失败退出码；回环 Host 限制与源码修改后的真实重建；实际 SDK/CLI npm 包在仓库外安装并生成可测试/预览/打包项目 |
| B01–B02、B05–B06、B08 | `plugin_host/mod.rs`、`plugin_platform.rs` | 未声明/越界/跨会话/包哈希、原子 once 并发、session、持久恢复、到期、篡改及未知记录拒绝；撤权停止现有流/任务；更新后旧授权为空 |
| B03–B04 | 宿主授权对话框与插件权限中心 | 默认窄范围/一次授权、拒绝、版本与完整包哈希、资源/有效期、原生信任确认；设置实际显示授权范围；前端撤销选中记录回归 |
| B07 | `PluginView.tsx`、Rust `PluginError` | 结构化错误保留，非结构化错误归 `E_INTERNAL`；无中文文本正则推断 |
| C01–C05 | `plugin_host/network.rs` | iframe 禁止 connect；origin/method/HTTP、独立私网/IP/CIDR/port、DNS 地址固定、重定向每跳复查；Cookie/危险头拒绝、跨 origin 密钥头剥离；真实回环 HTTP |
| C06 | `plugin_host/secrets.rs`、凭据设置 | Windows DPAPI 往返；宿主持有、不返回原文；包哈希和 HTTPS origin 绑定、无权凭据拒绝 |
| C07–C08 | SDK、网络 broker、授权页组合能力说明 | 实际分块下载/上传、卡住服务取消、16 MiB 背压上传撤权、下载流中撤权关闭连接并清理 spool；文件与网络组合风险文案回归 |
| D01、D10 | `plugin_platform.rs`、宿主选择器与剪贴板 | 原生文件/图片选择与取消；返回精确字节且只有明确选择后发上下文；宿主控制区过滤与只读身份；真实文本/PNG 剪贴板往返 |
| D02–D05 | `plugin_host/files.rs` | 独立 read/write/delete/watch 范围；真实 C:/D: 跨盘读写与 Windows ACL 拒绝；UNC 连接前独立授权及可移动卷策略；最终路径、硬链接、junction/reparse、ADS/device/保留名/尾点/相对路径拒绝 |
| D06–D09 | 文件传输、删除与 watcher | 冲突版本/原子提交、移动两端校验；实际回收站往返与确认后的递归永久删除；流偏移/上限、撤权提交拒绝、临时文件与会话清理；watch 变化、撤权及闲置清理 |
| E01–E02 | `PluginView.tsx`、宿主生命周期 | 真实主题变化、明确上下文、隐藏窗口终止活动网络并阻止新调用、恢复保留 session 授权；事件/销毁与状态桥回归 |
| E03–E04 | SDK、`plugin-state-bridge.js`、会话转移 | 复杂状态实际 detach/attach，保留会话身份；版本/大小/JSON 校验、snapshot/restore 失败与超时保留源窗口；旧所有权/请求序列失效 |
| E05–E06 | `plugin_host/process.rs`、宿主确认 | 宿主实际 SHA-256/argv/cwd/输入和当前用户权限确认；真实 cmd.exe 参数数组执行；内容变化、取消、超时/输出上限及 Job 清理测试 |
| E07–E08 | 运行时诊断桥、权限中心诊断页 | console/error/Promise 分类元数据、限流与有界存储；界面展示、JSON 导出，排除私密正文；任务查询/取消 |
| F01–F03 | `plugin_install.rs`、SQLite 数据策略与安装页 | 同版同内容/异内容拒绝、显式开发重装/降级；独立数据格式兼容、备份重置及恢复；登记/重置事务失败回滚；提交前后中断恢复、恶意日志路径拒绝；索引失败通过「已安装」通知报告真实状态 |
| F04–F05 | 6 个插件示例、开发指南/SDK/CLI 文档 | 从源码打包；覆盖存储、自定义状态、联网、文件、上传和原生工具；明确 mock/真实能力边界、API/授权/错误/调试/升级流程 |
| F06–F09 | 测试脚本、发布构建与交付清单 | 下列自动化、真实桌面、安装与哈希证据 |

## 自动化与干净源码

已通过：

```powershell
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --manifest-path src-tauri/Cargo.toml --lib
node scripts/verify-clean-source.cjs
npm run desktop:build
```

- Rust：78 passed、0 failed、0 ignored。日志：`test-artifacts/release-20261204/rust-tests.log`。
- 最终干净源码证据：`test-artifacts/clean-source-1796372935803/`。从 233 个候选 Git 文件建立无 node_modules/dist/target 的独立副本，保存每个文件 SHA-256，然后执行 `npm ci`、前端测试（9 文件 / 150 passed）、SDK/CLI（22 passed）、5 个 v2 示例打包及生产前端构建，全部 exit 0。之后仅回填验收文档与交付清单，未修改程序源码。
- SDK/CLI 实际 npm 包验收：`test-artifacts/tooling-package-1796372919922/result.json`，在系统临时目录独立安装，生成模板、npm test/validate/dev --once/pack 全部 exit 0。
- `plugins/base64/package.ps1` 另从源码构建 v1 包；CLI 测试同时覆盖 6 个示例在没有旧 dist 时打包。
- 这是无依赖与产物的源码副本验证。Rust 验证使用本机 Cargo 依赖缓存/target，不宣称清空 Cargo 缓存后的离线全量编译。

## 真实桌面与发布验收

调试版完整 v2 验收：`test-artifacts/plugin-platform-1796371522797/result.json`，14 项通过、0 跳过，包含原生文件选择/取消、C:/D: 文件、HTTP/暂停、剪贴板、原生执行、状态迁移、权限/诊断和实际重装/备份重置/降级恢复。

正式程序在关闭 Vite 后以 `http://tauri.localhost/` 的生产资源运行，验收通过：

| 对象 | 证据 | 结果 |
| --- | --- | --- |
| 分发 EXE，v2 全平台 | `test-artifacts/plugin-platform-1796372331403/result.json` | 14 项 passed、0 skipped；包含真正保存的诊断 JSON `downloads/dev.qtools.native-verification-diagnostics.json`，解析并验证无私密正文 |
| 分发 EXE，v1 Base64 回归 | `test-artifacts/plugin-desktop-1796372389848/result.json` | v1 能力集、嵌入默认、编码/解码/清空按钮中心与四象限、SVG 命中、独立窗口最小化/最大化/还原/返回/关闭及表单状态保留通过 |
| 最终 NSIS 静默安装 | `test-artifacts/release-20261204/install-result.json` | `/S /NS /D=<隔离目录>` exit 0，版本 0.2.0、EXE 与卸载登记正确 |
| 安装后生产启动 | `test-artifacts/release-20261204/installed-startup/result.json` | 生产资源挂载搜索框，Rust bootstrap 返回 0.2.0，SQLite 使用指定隔离数据目录 |
| 安装后 EXE，v2 全平台 | `test-artifacts/plugin-platform-1796372467317/result.json` | 14 项 passed、0 skipped，包含诊断文件真实导出、重装/数据重置/降级/备份恢复 |
| 卸载与测试清理 | `test-artifacts/release-20261204/uninstall-result.json` | exit 0，EXE 与卸载登记删除；未请求 DELETEAPPDATA。NSIS 留下的安装位置偏好经核对确属测试路径后清理 |

可复验：

```powershell
$env:QTOOLS_TEST_PRODUCTION = '1'
$env:QTOOLS_TEST_EXE = (Resolve-Path releases/0.2.0/Qtools.exe).Path
node scripts/verify-plugin-desktop.cjs
node scripts/verify-plugin-platform-desktop.cjs
node scripts/verify-installed-desktop.cjs <安装后的qtools.exe> <独立证据目录>
node scripts/verify-plugin-tooling-package.cjs
```

交付文件：

| 文件（相对仓库） | 字节 | SHA-256 |
| --- | ---: | --- |
| `releases/0.2.0/Qtools.exe` | 16864768 | `594d5774fd067a8dbd478b2959b096f5a5d8089c761f1d3e93c2c124f8846bba` |
| `releases/0.2.0/Qtools_0.2.0_x64-setup.exe` | 4688003 | `8555abce22993c4a6c3c896a1ed7079e3e2df6a71eaa916a73a60248f89f13fd` |

另交付 `releases/0.2.0/developer-tools/` 下的 SDK 与 CLI `.tgz`，以及 `examples/` 下的 6 个 `.qplugin`。开发工具包与全部文件的最终哈希见 `releases/0.2.0/delivery-manifest.json`；源码、构建和验收来源一并登记。文件未进行 Authenticode 代码签名。运行环境需要 WebView2，NSIS 使用 Tauri 的运行时处理流程。

安装后 EXE SHA-256 为 `e57207b0780994ce60a9a0e76a76e1aecad9c6f0910b546873799deae42b945f`。与单文件分发版的差异已逐字节核对，只来自 Tauri 将 `__TAURI_BUNDLE_TYPE_VAR_UNK` 改为 `__TAURI_BUNDLE_TYPE_VAR_NSS` 的 3 个标记字节；归一化后与分发 EXE 完全一致。证据：`test-artifacts/release-20261204/bundle-marker.json`。

## 验收中修复的问题

1. 不再依据中文错误文本推断错误码，保留后端稳定结构化错误。
2. 所选文件的宿主控制区检查涵盖数据与缓存根；保留只读文件身份直到读取结束。
3. 快速退出原生进程仍会在管道读取线程结束后复查输出上限。
4. 数据格式兼容成为显式清单合同；不兼容更新必须备份并经用户确认重置，SQLite 登记/重置共同回滚。
5. 永久递归删除逐项使用检查过的句柄，并在处理子项时复查授权。
6. Vite 排除临时配置/测试证据/发布和 Rust target，解决开发服务器监视句柄锁住插件目录、阻止真实更新的问题。
7. 授权页显示宿主提供的插件 ID、版本及完整包哈希，原生程序另展示实际 EXE 哈希。
8. CLI 模板改为解析显式 SDK 依赖，解决仅在仓库目录结构下才能生成模板的问题；真实 npm 压缩包在仓库外验收通过。

## 验证边界

- 在上述 Windows x64/WebView2 环境验收；未进行其他 Windows 版本、ARM64、实际 SMB 服务器及物理可移动设备的互操作测试。UNC 的独立授权/连接前拒绝与可移动卷范围策略有自动化测试，不能把它们称为真实硬件/共享服务器兼容验证。
- 高级文件范围仍遵守 Windows ACL、文件锁和宿主控制区排除；不自动提权。
- 原生模式具有当前用户权限；超时、argv、cwd 和 Job 清理不构成系统沙箱，不能撤销程序已经完成的外部影响。
- 外部文件不属于插件独立存储备份；已发送网络数据及已完成的文件操作无法撤回。自定义数据迁移的业务正确性由插件开发者测试。
- 本轮范围为本地插件平台，未包含插件市场、发布者签名认证、市场自动更新与云账号服务。
