# 关于页打包验收（2026-12-20）

结论：0.10.0 关于页通过隔离宿主实测，可进入正式打包发布。

- 使用 `scripts/package-windows-debug.ps1` 生成的完整目录包启动真实 Windows 宿主；版本 0.10.0，源提交 5ce2263464e8（包含本次待提交修改），二进制 SHA256 见证据。
- 数据、缓存、AppData、WebView2 用户目录及临时目录独立，测试后只终止自建宿主进程树，未使用日常宿主配置。
- 显示版本 0.10.0；Gitee/GitHub 仓库入口图标、文本、可用状态正确，无横向溢出；截图人工核对通过。
- 点击实际页面按钮，使用 CDP 函数断点观察真实 IPC 参数（不替换 IPC）；GitHub 使用 `platform: github`，Gitee 保持默认平台。原生打开调用均成功，不支持的平台被后端拒绝。
- 首轮脚本尝试替换只读 Tauri invoke 导致观测为空；改用函数断点后复测通过，产品代码无需修改。
- 自动化：前端 485 通过；SDK/CLI 118 通过；Rust 347 通过、5 忽略；版本一致性、技能分发同步和技能独立使用验收通过。宿主、SDK、CLI 及内置开发工具包统一为 0.10.0。

证据：[结果](evidence/about-page-20261220/result.json)、[截图](evidence/about-page-20261220/about-page.png)。复测脚本：`scripts/verify-about-page-desktop.mjs`，通过 `QTOOLS_TEST_EXE` 指定打包后的宿主。

内部子窗验收沿用本次功能提交的独立实机记录。GitHub 插件仓库在线下载安装未验收通过，用户已决定自行验证，不作为本次发布新增能力。
