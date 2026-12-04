# Qtools

以全局搜索框为入口的 Windows 桌面效率工具。目标体验对齐 uTools，逐步提供应用启动、快捷入口、内置工具和插件扩展。

桌面程序已具备应用搜索与启动、可拖入文件的快捷入口、设置、历史记录，以及 JSON、时间戳和计算器工具。插件平台 0.2.0 在保留 v1 文本插件兼容的基础上，增加 v2 资源授权、联网、文件/图片、可信本机工具、SDK 与开发 CLI；实施和验收状态见任务清单。

## 项目文档与原型

- [产品与技术设计方案](docs/product-design.md)：范围、交互、架构、数据、接口、迭代顺序与验收标准。
- [Qtools 插件协议 v1 / v2](docs/plugin-protocol.md)：清单、隔离通道、权限、安全边界与生命周期。
- [插件平台开发方案](docs/plugin-development-plan.md)：联网、任意用户文件访问、原生执行等能力的设计与授权开放。
- [插件开发任务清单与验收记录](docs/plugin-development-tasks.md)：逐项实施状态、证据与 Windows 交付。
- [插件开发指南](docs/plugins/developer-guide.md)：从零生成模板、SDK、API、资源授权、打包和调试。
- [Agent 插件开发 skill](skills/qtools-plugin-dev/SKILL.md)：供 agent 按真实 SDK/CLI 开发并交付插件，附独立开发工具包、类型与 Schema。
- [插件平台 0.2.0 验收报告](docs/plugins/acceptance-2026-12-04.md)：54 项任务的验证映射、Windows 交付及实际验证边界。
- [插件隔离验证实验页](docs/plugin-lab/index.html)：运行两个 sandbox 插件会话，验证隔离、权限和上下文边界。
- [Base64 插件 MVP 示例](plugins/base64/README.md)：可安装的 `.qplugin`，覆盖 UTF-8 编解码、搜索激活和超级面板文本上下文。
- [v2 插件示例](plugins/README.md)：偏好、联网、文件批处理、文件上传和可信本机程序。
- [可点击交互原型](docs/prototype/index.html)：直接用浏览器打开，不需要安装依赖或启动开发服务。

原型首页只展示历史记录，输入关键词后切换为搜索结果，统一采用方块布局，支持四向选择。另可体验主题切换、设置导航，以及 JSON、时间戳和计算器工具。工具右上角提供「独立窗口」，支持携带当前内容分离使用和返回主窗口；浏览器可能需要允许弹出窗口。系统快捷键、应用索引、应用启动和系统配置均为演示，不会改变本机设置。

## 实施进度

1. V0.1 核心链路已实现：快捷键、搜索面板、应用索引与启动、自定义入口、历史记录、托盘和设置。
2. V0.2 核心链路已实现：计算器、JSON、时间戳工具，以及工具分离和独立窗口。
3. 插件平台 0.2.0：v1 兼容与 v2 能力扩展共同维护，完整开发与验收进展记录在 [任务清单](docs/plugin-development-tasks.md)。

项目使用 Tauri 2、Rust、React、TypeScript 和 SQLite。

插件开发：`npm ci` 后运行 `npm run plugin -- init ../my-plugin --id dev.example.my-plugin`；`npm run plugin:test` 验证 SDK/CLI；`npm run plugin:examples` 从源码同步并打包 v2 示例。浏览器开发预览只模拟低权限功能，真实权限与 Windows 操作在桌面宿主中验收。
