![Qtools · 想到，即可到达。](docs/assets/readme/qtools-banner.png)

<p align="center">
  按下 <kbd>Alt</kbd> + <kbd>Space</kbd>，在一个搜索框里启动 Windows 应用、查找文件、运行插件。
</p>

<p align="center">
  <strong><a href="#下载">下载 Windows 版</a></strong> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文件搜索">文件搜索</a> ·
  <a href="#插件扩展">插件扩展</a>
</p>

![Qtools 首页，搜索框为空，下方两行各显示 8 个常用应用](docs/assets/readme/launcher.png)

## 下载

**Windows x64 · v0.9.1**　[更新说明](docs/releases/v0.9.1.md) · [发行页与 SHA-256 校验值](https://gitee.com/luoyu318/qtools/releases/tag/v0.9.1)

| 下载 | 启动方式 |
| --- | --- |
| [安装版 EXE](https://gitee.com/luoyu318/qtools/releases/download/v0.9.1/Qtools_0.9.1_x64-setup.exe) | 双击安装包，按提示完成安装。 |
| [便携版 ZIP](https://gitee.com/luoyu318/qtools/releases/download/v0.9.1/Qtools-0.9.1-portable-win-x64.zip) | 完整解压到可写目录，运行 `qtools.exe`。数据保存在同目录的 `data/` 中。 |

运行需要 WebView2。两个版本都内置插件运行环境，截图中的插件可[按需安装](#插件扩展)。

<details>
<summary>升级与便携版数据迁移</summary>

升级前先退出旧版 Qtools。更新便携版时请保留自己的 `data/`，并保留包内的 `.qtools-portable` 标记、`node/` 目录、`Everything64.dll` 和许可证文件。

首次运行便携版时，Qtools 会将旧版默认用户目录中的使用记录、偏好、快捷入口、插件和插件数据合并到便携目录。已有便携数据优先，原目录会保留。

</details>

## 快速开始

1. 按 <kbd>Alt</kbd> + <kbd>Space</kbd> 呼出搜索框。
2. 输入应用名、拼音、首字母或别名。例如，输入 `jsq` 查找计算器。
3. 用方向键选择结果，按 <kbd>Enter</kbd> 打开。按 <kbd>Esc</kbd> 返回或清空输入，输入为空时再按一次即可隐藏面板。

点击搜索框右侧的 **Q 图标** 打开设置。

| 想做什么 | 在哪里设置 |
| --- | --- |
| 更换呼出快捷键、调整显示位置或开机启动 | **通用** |
| 固定使用截图中的白色主题 | **主题与外观 → 界面模式 → 浅色** |
| 给应用起别名，或隐藏不常用的结果 | **搜索** |
| 添加常用网址、便携程序、文件或文件夹 | **快捷入口**，也可以直接拖入文件或文件夹 |

临时打开目录或网页时，直接粘贴已有目录的绝对路径或 HTTP(S) 网址，选中对应卡片后按 <kbd>Enter</kbd> 即可。

## 文件搜索

文件搜索默认关闭。运行 Everything 标准版或 Portable 版并启用 IPC，再到 **设置 → 搜索** 打开 **搜索文件名**。请保持 Everything 在后台运行，Lite 版不支持此功能。

输入文件名或部分路径即可搜索。例如，输入 `docs\releases\v0.8`，就能在本机的项目文件夹里找到 0.8 系列的更新说明。

![Qtools 通过 Everything 列出项目中 v0.8.0 至 v0.8.3 的四份更新说明及所在目录](docs/assets/readme/file-search.png)

Qtools 按文件名和路径匹配，不检索文件内容。未安装 Everything 也可以搜索应用、快捷入口和插件。

## 插件扩展

### 从仓库安装

1. 打开 **设置 → 插件管理 → 从仓库安装**。
2. 粘贴仓库地址 [https://gitee.com/luoyu318/qtools-plugins](https://gitee.com/luoyu318/qtools-plugins)，点击 **添加并检查**。
3. 找到需要的插件，点击 **查看并安装**，核对来源、命令和能力声明后确认安装。

![设置中的插件管理与仓库订阅页面，列出可查看并安装的局域网传输、Base64 工具和 JSON 工具](docs/assets/readme/repository-install.png)

从[插件发行页](https://gitee.com/luoyu318/qtools-plugins/releases)下载 `.qplugin` 后，无需解压。保持 Qtools 运行，在资源管理器里拖动一个插件包，移到屏幕右下角的 **Qtools 安装面板** 上松手。核对插件信息后，点击 **安装插件**。

也可以把插件包直接拖入插件管理页，或点击 **安装本地插件** 选择文件。

### 查找命令

可以直接搜索插件名。想浏览所有可用命令，输入 `:` 或 `：`，用上下方向键选择，按 <kbd>Enter</kbd> 确认。选中补全项时，按回车会先填入文本，方便继续输入参数。

![输入冒号进入命令模式，当前选中 JSON 工具，下方列出时间戳、JWT、Base64 等插件命令](docs/assets/readme/commands.png)

### 在搜索框里处理 JSON

打开 **JSON 工具**，在左侧粘贴 JSON，右侧就会显示解析树。切换到 CSV、YAML 或 XML 可以查看转换结果。需要对照其他窗口时，按 <kbd>Ctrl</kbd> + <kbd>D</kbd> 将插件移到独立窗口。

![JSON 工具在 Qtools 中解析示例数据，左侧显示格式化的 JSON 文本，右侧展开插件数组](docs/assets/readme/plugin.png)

### 更新与后台管理

- **仓库订阅** 支持公开的 Gitee 和 GitHub 仓库。点击 **检查更新** 查看新版并手动确认安装。停止订阅会保留已安装的插件。
- **插件管理** 可以查看插件声明的能力和运行状态，也可以停止或重启后台。部分插件关闭窗口后仍会在后台运行。
- 插件可以默认以独立窗口启动，也可以使用透明或半透明背景、自定义窗口形状和插件托盘图标。详情见[插件开发指南](docs/plugins/developer-guide.md)。
- **本地数据** 包括设置、快捷入口、使用记录和插件数据。启动器记录入口的使用次数和时间，不保存原始搜索词。

> **只安装你信任的插件。** 插件后台可以用当前 Windows 账户的权限读写文件、访问网络或启动其他程序。能力声明不会限制这些操作，调用记录也无法覆盖所有后台行为。

### 让 Agent 帮你做插件

把下面这段话发给支持本地技能的 Agent，即可让它安装 [Qtools 插件开发技能](skills/qtools-plugin-dev/SKILL.md)。

```text
请从 https://gitee.com/luoyu318/qtools.git 获取 Qtools 源码，
将 skills/qtools-plugin-dev 整个目录安装到你的用户技能目录。
如果已有同名技能，请先保留原有副本和自定义文件。
安装后检查 SKILL.md、references 和 assets/tooling 是否齐全，并告诉我安装位置。
```

安装后可以直接说「使用 qtools-plugin-dev 帮我做一个文本去重插件，保留原来的行序，打包成 .qplugin」。也可以按[手动安装步骤](docs/development.md#安装插件开发技能)自行配置。
