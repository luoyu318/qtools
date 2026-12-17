# Qtools 开发指南

[返回 Qtools 首页](../README.md) · [安装插件开发技能](#安装插件开发技能) · [创建插件](#创建插件) · [运行桌面端](#运行桌面端)

## 安装插件开发技能

`qtools-plugin-dev` 安装在 Agent 的技能目录中。它包含插件开发指南、接口类型、清单 Schema 和本地 SDK/CLI 工具包。Qtools 的「插件管理」只用于安装打包好的 `.qplugin`。

以 Windows 上的 Codex 为例，下载并解压 Qtools 源码，或用 Git 克隆仓库。在仓库根目录打开 PowerShell，运行以下命令。

```powershell
$skills = Join-Path $HOME '.agents/skills'
$target = Join-Path $skills 'qtools-plugin-dev'
if (Test-Path -LiteralPath $target) { throw "技能目录已存在，请先备份并移走原目录：$target" }
New-Item -ItemType Directory -Path $skills -Force | Out-Null
Copy-Item -LiteralPath './skills/qtools-plugin-dev' -Destination $target -Recurse -ErrorAction Stop
Get-ChildItem -LiteralPath $target
```

确认目录中有 `SKILL.md`、`references/` 和 `assets/tooling/`。其他 Agent 请将 `$skills` 改为对应的技能目录。重新打开会话，输入「使用 qtools-plugin-dev 列出可用的插件模板」验证技能是否加载。

## 创建插件

按 [Agent 自动化调试教程](../skills/qtools-plugin-dev/references/automated-debugging.md) 连接桌面端，用静态 UI 示例练习填写、点击、截图、查看日志和修改后复测。

在 **设置 → 开发者** 新建或导入项目，点击 **运行插件** 即可在 Qtools 中调试。支持静态 UI、React、Vue、UI 与 Node 混合插件，以及无界面 Node 后台。

如果已在 Qtools 源码仓库运行过 `npm ci`，也可以在仓库根目录用 CLI 创建项目。

```sh
npm run plugin -- init ../my-plugin --id dev.example.my-plugin --template ui
```

| 资料 | 内容 |
| --- | --- |
| [插件开发指南](plugins/developer-guide.md) · [插件协议](plugin-protocol.md) | 模板、SDK、清单、调试与打包 |
| [插件示例](../plugins/README.md) · [Base64](../plugins/base64/README.md) · [Node 工作台](../plugins/node-workbench/README.md) | UI 与后台示例源码 |
| [Agent 开发技能](../skills/qtools-plugin-dev/SKILL.md) | 完整目录包含指南、类型、Schema 和本地 SDK/CLI 工具包 |
| [仓库安装与发布](plugins/repository-install.md) | 发布 `.qplugin`、识别版本和跟踪更新 |
| [产品与技术设计](product-design.md) · [插件平台路线图](plugin-platform-roadmap.md) | 产品交互、架构与平台规划 |

## 运行桌面端

Qtools 使用 Tauri 2、Rust、React、TypeScript 和 SQLite。准备好 Node.js、Rust、Windows C++ 构建工具和 WebView2 后，在仓库根目录运行以下命令。

```sh
npm ci
npm run desktop
```

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 在浏览器中预览界面。系统快捷键、应用索引、文件操作和插件后台需在桌面端验证。 |
| `npm test` · `npm run plugin:test` | 分别运行前端测试和 SDK/CLI 测试。 |
| `npm run plugin:examples` | 打包示例插件。 |
| `npm run desktop:build` | 构建 Windows 安装程序，输出到 `src-tauri/target/release/bundle/nsis/`。首次构建会下载并校验 Node 运行时。 |
