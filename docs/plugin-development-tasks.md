# 插件平台开发任务清单

目标版本：Qtools 0.2.0。建立/验收日期：2026-12-04。完整边界见 [开发方案](plugin-development-plan.md)。`[x]` 表示实现且有对应验证证据；只提交代码、只写接口或只通过旧测试不勾选。逐项实现位置与证据见 [验收报告](plugins/acceptance-2026-12-04.md)。

## A. 协议与开发工具

- [x] A01 保存完整方案、任务清单与当前/拟实现能力分界。
- [x] A02 保留 manifest v1 / wire v1；实现 manifest v2 / wire v2 和未知版本拒绝。
- [x] A03 Schema、公开类型、协议示例与宿主校验规则一致。
- [x] A04 修复 Base64 源码追踪，测试直接导入源码；全新检出可构建包。
- [x] A05 SDK 通道、数字序号、Promise、超时、取消、清理与能力发现。
- [x] A06 SDK 授权、网络、文件、剪贴板、UI、可信原生与状态类型。
- [x] A07 CLI init 模板生成后无需手改内部文件即可测试/打包。
- [x] A08 CLI validate：语义版本、路径、声明、入口、资源体积与冲突。
- [x] A09 CLI pack：确定性 ZIP、内容清单与 SHA-256。
- [x] A10 CLI dev：明确开启、本机回环服务、开发预览及重建。
- [x] A11 CLI test：实际运行插件测试并传播失败状态。

## B. 授权与宿主集成

- [x] B01 Rust 权限声明与运行时资源范围校验，不信任插件身份参数。
- [x] B02 once/session/persistent、到期、版本与包内容哈希绑定。
- [x] B03 宿主授权对话框展示身份、用途、资源与有效期，默认拒绝。
- [x] B04 权限中心列出范围、时限、任务、单项撤销与清理。
- [x] B05 权限存储、启动恢复、篡改/未知记录拒绝与并发一致性。
- [x] B06 每次调用、每个输出块与提交前复查；撤权取消任务。
- [x] B07 结构化稳定错误码，去掉中文文本正则推断。
- [x] B08 新增/扩大权限、包更新与同 publisher 文本不能自动继承高权限。

## C. 网络与凭据

- [x] C01 Rust HTTP(S) broker；iframe 继续禁止直接联网。
- [x] C02 origin/method/port 限定与明确所有公网授权。
- [x] C03 本机/私网/IP/CIDR/端口独立授权与明文 HTTP 勾选。
- [x] C04 DNS/实际地址/重定向/重试复查与解析结果固定。
- [x] C05 不继承 cookies、不自动走代理、敏感头不跨 origin。
- [x] C06 宿主持有凭据、按服务绑定、插件只使用凭据 ID。
- [x] C07 上传/下载分块、超时、大小限制、取消和流中撤权。
- [x] C08 网络+文件组合权限准确告知可外传数据。

## D. 文件、图片与剪贴板

- [x] D01 文件选择与图片上下文，明确操作后发送，引用绑定会话。
- [x] D02 读/写/删/监视独立授权，文件与目录范围。
- [x] D03 高级 all-user-accessible 跨盘访问与 ACL 错误处理。
- [x] D04 可移动介质/UNC 额外范围，宿主控制区排除且展示。
- [x] D05 Windows 最终路径/句柄身份与 reparse/ADS/device/hardlink 安全。
- [x] D06 冲突版本、原子写入、两端移动校验和失败清理。
- [x] D07 默认回收站，永久/递归删除需要明确确认。
- [x] D08 分块资源上限、偏移、取消、会话结束与撤权清理。
- [x] D09 watcher 复查、解绑、窗口销毁清理。
- [x] D10 剪贴板文本/图片读取与写入按已授权能力执行。

## E. 生命周期、状态、原生与诊断

- [x] E01 activate/context/themeChanged/suspend/resume/permissionsChanged/dispose。
- [x] E02 系统主题解析为实际浅/深色，上下文仅明确操作更新。
- [x] E03 SDK 自定义 snapshot/restore；大小、版本、超时与序列化校验。
- [x] E04 恢复确认后转移所有权；失败保留原窗口；旧窗口请求失效。
- [x] E05 可信原生模式展示 exe/hash/argv/cwd/权限后果，安装不执行。
- [x] E06 原生执行超时/取消/输出限制与进程清理。
- [x] E07 异常/拒绝 Promise/console 元信息桥与错误诊断视图。
- [x] E08 脱敏审计、任务查看、诊断导出，不记录正文与秘密。

## F. 安装、文档与交付

- [x] F01 同版同内容提示已安装，同版不同内容默认拒绝。
- [x] F02 开发重装与降级必须显式选择，数据兼容/备份可恢复。
- [x] F03 目录与数据库安装恢复日志，启动补偿与索引失败真实状态。
- [x] F04 存储、网络、文件批处理、组合权限和原生工具示例。
- [x] F05 开发指南覆盖从零开发、API、权限、错误与调试。
- [x] F06 新能力安全/兼容/集成回归通过，记录命令与数量。
- [x] F07 真实 Windows WebView2 授权、拒绝、撤销、上下文和独立窗口验收。
- [x] F08 最终 EXE/NSIS 安装包构建，验证资源、安装与启动。
- [x] F09 交付路径、SHA-256、验收报告与剩余限制一致。

## 验证记录

54 项开发任务已完成，并按验收报告映射到源码、自动化与真实桌面证据。

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| Rust 格式及单元/集成测试 | 78 passed，0 ignored | `test-artifacts/release-20261204/rust-tests.log` |
| 干净源码依赖安装、前端/SDK/CLI、示例、生产构建 | 前端 150 passed；SDK/CLI 22 passed；全部命令 exit 0 | `test-artifacts/clean-source-*/result.json`，最终目录与文件哈希记录在交付清单 |
| 独立安装 SDK/CLI npm 压缩包 | 仓库外生成项目测试/校验/预览/打包通过 | `test-artifacts/tooling-package-*/result.json`，最终目录见交付清单 |
| 最终 EXE 的 v1 回归 | 默认嵌入、按钮/SVG 命中、窗口与状态迁移通过 | `test-artifacts/plugin-desktop-1796372389848/result.json` |
| 最终 EXE 的 v2 平台 | 14 项通过，0 跳过，含诊断实际导出 | `test-artifacts/plugin-platform-1796372331403/result.json` |
| NSIS 安装/启动/卸载 | exit 0，生产资源和隔离数据库正确 | `test-artifacts/release-20261204/` |
| 安装后 EXE 的 v2 平台 | 14 项通过，0 跳过，含实际更新与备份恢复 | `test-artifacts/plugin-platform-1796372467317/result.json` |

交付：`releases/0.2.0/Qtools.exe`、`Qtools_0.2.0_x64-setup.exe`、开发工具 npm 包、6 个示例插件及 `delivery-manifest.json`。EXE 和安装包的大小、SHA-256、Tauri 安装标记差异、源码验证来源详见验收报告。

验收环境为 Windows 11 x64 / WebView2。真实 C:/D: 文件读写、Windows ACL、回收站、原生对话框/剪贴板/程序、HTTP/取消均已验证。UNC 独立权限和可移动卷策略通过自动化测试，未宣称实际 SMB/物理移动设备互操作已验；签名认证、市场与云服务属于方案排除范围。完整边界见验收报告末节。
