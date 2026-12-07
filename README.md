![Qtools 品牌横幅：想到，即可到达。](docs/assets/readme/qtools-banner.png)

# Qtools

一个以搜索框为入口的 Windows 桌面效率工具，让应用、文件和小工具随叫随到。

Windows x64 · v0.3.1 · 本地优先 · 插件扩展

**[下载 Windows 版](#下载) · [下载插件](https://gitee.com/luoyu318/qtools-plugins/releases) · [快速开始](#快速开始) · [功能一览](#功能一览) · [插件扩展](#插件扩展) · [开发与文档](#开发与文档)**

按下 `Alt + Space`，输入应用名、拼音或首字母，再按回车。从打开微信，到找到工作文件，再到唤起插件，都从同一个搜索框开始。

## 下载

当前版本：[v0.3.1](https://gitee.com/luoyu318/qtools/releases/tag/v0.3.1)，适用于 Windows x64。查看[本次更新](docs/releases/v0.3.1.md)。

| 下载 | 适合谁 | 大小 |
| --- | --- | --- |
| [安装版 EXE](https://gitee.com/luoyu318/qtools/releases/download/v0.3.1/Qtools_0.3.1_x64-setup.exe) | 希望通过安装程序完成安装。 | 4.60 MiB |
| [免安装 ZIP](https://gitee.com/luoyu318/qtools/releases/download/v0.3.1/Qtools_0.3.1_x64-portable.zip) | 希望解压后直接运行。 | 6.34 MiB |

[SHA256 校验文件](https://gitee.com/luoyu318/qtools/releases/download/v0.3.1/SHA256SUMS.txt) · [构建信息](https://gitee.com/luoyu318/qtools/releases/download/v0.3.1/build-info.json) · [发行说明](https://gitee.com/luoyu318/qtools/releases/tag/v0.3.1)

## 界面预览

> 以下为界面示意，使用示例数据。

### 应用与快捷入口

名称、拼音、首字母和别名都能搜。方向键选择，回车打开，常用入口留在历史里。

![应用与快捷入口界面示意](docs/assets/readme/launcher.png)

### 文件搜索

接入 Everything，在同一面板搜索文件名和路径；应用与文件分组展示。

![Everything 文件搜索界面示意](docs/assets/readme/file-search.png)

### 插件工具

安装需要的 `.qplugin`，把文本转换、文件处理和联网等能力带进来。

![Base64 文本转换插件界面示意](docs/assets/readme/plugin.png)

## 功能一览

| 功能 | 可以做什么 |
| --- | --- |
| 应用启动 | 用名称、拼音、首字母或别名搜索应用，键盘选择并启动。 |
| 文件搜索 | 通过 Everything 搜索文件名和路径，直接打开目标。 |
| 快捷入口 | 为文件、文件夹、便携程序和网址添加入口；支持拖入文件和目录，设置名称与别名。 |
| 插件扩展 | 安装本地插件，在搜索面板内使用，或切换到独立窗口。 |
| 权限管理 | 逐项批准插件能力与资源范围，随时查看或撤销授权。 |
| 个性化 | 设置深浅色、预设皮肤、主题色和呼出快捷键，保留本机使用记录。 |

## 快速开始

### 1. 下载并启动

在 [下载](#下载) 中选择安装版或免安装版。安装版双击 EXE 完成安装；免安装版完整解压后，运行文件夹中的 `Qtools.exe`。

运行需要 WebView2。免安装版请保留与 EXE 同目录的 `Everything64.dll` 和许可证文件，供文件搜索使用。

### 2. 呼出、搜索、打开

按 `Alt + Space` 呼出面板，输入应用名或拼音首字母，例如用 `wx` 搜索微信。使用方向键选择，按回车打开；`Esc` 逐层返回或清空输入，输入为空时隐藏面板。

在「设置 → 通用」可以修改快捷键、开机启动和显示位置；在「设置 → 主题与外观」调整界面。

### 3. 添加常用入口和工具

在「设置 → 快捷入口」添加常用文件、目录、便携程序或网址，也可以把文件和文件夹拖入添加区域。从 [Qtools Plugins 插件仓库](https://gitee.com/luoyu318/qtools-plugins) 选择并下载需要的 `.qplugin`，再到「设置 → 插件管理」安装。

想搜索本机文件？运行标准版或 Portable 版 Everything，保持后台运行并启用 IPC，再到「设置 → 搜索」开启「搜索文件名」。Lite 版不支持 SDK 搜索。

> Everything 是可选依赖，文件搜索默认关闭。它搜索文件名和路径，不检索文件内容；应用、快捷入口和插件搜索可独立使用。

## 插件扩展

**[浏览插件仓库](https://gitee.com/luoyu318/qtools-plugins) · [下载插件安装包](https://gitee.com/luoyu318/qtools-plugins/releases)**

插件仓库目前提供 **JSON 工具、URL 工具、JWT 解码、翻译工具**，可查看各插件的功能、权限与使用说明，并在发行页下载 `.qplugin` 安装包。

下载后无需解压，在「设置 → 插件管理」选择「安装本地插件」，打开 `.qplugin` 包，在当前页面的预览弹窗中查看用途并选择权限。安装后，从搜索框查找插件命令。文件名带 `-source.zip` 的是开发用源码包，不能作为插件安装。

### 从仓库安装与跟踪更新

在插件管理中粘贴公开的 **Gitee / GitHub 仓库地址**，Qtools 会识别 Release 中的 `.qplugin`，展示插件版本和兼容性；选择插件后查看来源、命令与权限，再确认安装。一个仓库可以发布多款插件，第三方作者也可以直接使用自己的仓库，无需先被官方目录收录。

添加的仓库保存在本机，之后可以检查已安装插件的新版，查看更新说明并确认更新。已有本地插件首次关联仓库、或改用另一仓库更新时需要明确确认；停止订阅不卸载插件。网络异常时保留上次成功识别的列表，已安装插件仍可使用。详见[仓库安装与发布说明](docs/plugins/repository-install.md)。

- **按需安装**：每个工具可以分别安装，选择自己需要的插件；开发示例见本仓库的 [插件示例](plugins/README.md)。
- **范围可控**：能力开关之外，文件、网络和程序执行还需批准具体资源范围。支持一次性、会话和持久授权，可随时撤销。
- **更新沿用**：同一插件 ID 更新时保留启用状态，默认沿用新版仍声明的已有权限；v2 插件保留未过期的持久资源范围。新增权限默认关闭，新增范围需单独批准。
- **配置保留**：更新继续使用原有插件存储；数据格式不兼容时，需要确认备份后重置。一次性、会话和已过期授权不会继承。

设置、快捷入口、使用记录和插件数据保存在本机。使用记录保存已执行入口的次数与时间，不保存原始搜索词。

## 开发与文档

Qtools 使用 Tauri 2、Rust、React、TypeScript 和 SQLite。准备 Node.js、Rust、Windows C++ 构建工具和 WebView2 后，获取本仓库源码，在项目根目录执行：

```sh
npm ci
npm run desktop
```

构建 Windows 安装程序：

```sh
npm run desktop:build
```

安装程序生成在 `src-tauri/target/release/bundle/nsis/`。如自行整理免安装版，请保留 EXE 同目录的 `Everything64.dll`，供文件搜索使用。

浏览器开发预览可运行 `npm run dev`。系统快捷键、应用索引、文件操作和真实插件权限需要在桌面版验证。

| 文档 | 内容 |
| --- | --- |
| [插件开发指南](docs/plugins/developer-guide.md) | 模板、SDK、API、打包与调试。 |
| [仓库安装与发布说明](docs/plugins/repository-install.md) | 从公开仓库安装插件、跟踪更新，以及第三方作者发布约定。 |
| [插件示例](plugins/README.md) · [Base64 示例](plugins/base64/README.md) | 从现有的小工具开始。 |
| [插件协议 v1 / v2](docs/plugin-protocol.md) | 清单、权限、隔离通道与生命周期。 |
| [Agent 插件开发 skill](skills/qtools-plugin-dev/SKILL.md) | 按真实 SDK/CLI 开发插件，含独立工具包。 |
| [产品与技术设计](docs/product-design.md) | 产品范围、交互、架构和数据设计。 |
| [插件平台开发方案](docs/plugin-development-plan.md) | 能力扩展与资源授权设计。 |
| [任务清单与验收记录](docs/plugin-development-tasks.md) | 实施进度、验证证据和 Windows 交付。 |
| [0.2.0 验收报告](docs/plugins/acceptance-2026-12-04.md) | 任务与验证结果的对应关系。 |
| [插件隔离实验页](docs/plugin-lab/index.html) · [交互原型](docs/prototype/index.html) | 下载到本地后用浏览器打开。 |

开发插件：`npm run plugin -- init ../my-plugin --id dev.example.my-plugin`。运行 `npm run plugin:test` 验证 SDK/CLI，`npm run plugin:examples` 打包 v2 示例。
