# Qtools 插件平台路线图与实施记录

开发基线为 2026-12-15 的 0.7.4 工作区。本轮功能随 [v0.8.0](releases/v0.8.0.md) 交付。文末保留基线验收记录。

下一阶段优先增强主搜索框和超级面板。用户输入表达式就能看到计算结果，拖入或粘贴文件、粘贴图片后就能选择处理工具，重新唤起已打开的插件时也能传入新内容。后续扩展系统交互、后台通信、窗口管理和插件协作。

本文中的原版本安排、API 名称和清单示例是建议，不构成发布承诺。下方实施记录区分已完成、部分完成和阻塞；没有标为完成的条目不可视为已经交付。API 表格省略 `qtools.` 前缀。当前可用接口见 [UI SDK](../packages/plugin-sdk/index.d.ts)、[Node SDK](../packages/plugin-sdk/node.d.ts) 和[插件开发指南](plugins/developer-guide.md)。

## 当前可用能力与 API

在当前开发源码中，插件包含 UI iframe、可选 Node 后台、manifest 命令/输入声明、会话状态和宿主 API。下列接口以 SDK 类型、清单校验及宿主实现为准；新宿主才有的 API 应先用 `capabilities().methods` 检查。Node 后台在当前系统用户权限下运行，能力声明仅说明用途，不是系统权限沙箱。

| 能力 | UI SDK API | Node SDK / 说明 |
| --- | --- | --- |
| 会话与能力 | `ready()`、`request()`、`on()`、`dispose()`、`capabilities()` | `runtime`、`ready()`、`lifecycle.onActivate/onStop()`；`permissions` 仅为弃用的兼容层 |
| 后台通信 | `backend.invoke/stream/cancel/getStatus/emit/broadcast/on()` | `backend.handle/emit/broadcast/on/getStatus()`；流、事件、取消、会话关闭语义见[后台事件文档](plugins/backend-events.md) |
| 动态搜索与命令 | 由宿主搜索并执行动态搜索结果或 manifest 命令 | `search.registerProvider()`；`commands.register()`；提供者约束见[动态搜索文档](plugins/dynamic-search.md)，无界面与快捷键见[命令文档](plugins/command-actions.md) |
| 上下文与文件引用 | `context.selectPaths/selectFiles/selectImage/readFile/readChunks/closeFile/saveFile/writeFile()` | Node 包装选择/保存方法，不含引用读写 helper，通常用路径和原生 fs；引用绑定调用方会话，激活引用另有同插件后台读取规则；`accepts` 支持目录/多项/简单正则 |
| 数据存储与系统信息 | `storage.get/set/delete/keys/has/getMany/getUsage()`；`system.getTheme/getPaths/getInstalledApps()` | UI/Node 共用宿主管理数据；返回值和分页见[存储与系统文档](plugins/storage-system.md) |
| 剪贴板与交互 | `clipboard.readText/writeText/readImage/writeImage()`、`ui.notify/resize/onFileDragDrop()`、`dialog.confirm/select/prompt()`、`notifications.show()` | Node 可用剪贴板、通知、对话框；原生拖放订阅仅限 UI，Node `ui.resize` 无关联窗口返回 `E_NO_VIEW` |
| 网络与凭据 | `network.request/upload/download/abort/readChunk/close/downloadChunks()`；请求可指定宿主预配置的 `credentialId`，无凭据原文读取接口 | Node 可用 `request('network.request', { url, credentialId })` 复用宿主注入；原生 fetch/net 不自动使用宿主凭据，无 `credentials` SDK 命名空间 |
| 文件与进程 | `fs.stat/list/read/write/mkdir/move/delete/openRead/readChunk/close/writeBegin/writeChunk/writeCommit/writeAbort/watch/poll/unwatch/readChunks/writeChunks()`、`process.execute/abort()`、`shell.openUrl()` | Node 通过原生文件、网络、子进程 API 工作；SDK 提供 `request()` 低层调用但没有 `fs/process/network` 类型包装；UI `tasks.abort()` 是已有取消适配器，不是统一任务中心 |
| 窗口与状态 | `window.getState/startDragging/startResize/minimize/maximize/restore/close/setSize/setPosition/setTitle/setAlwaysOnTop/onStateChanged()`、`state.register()` | 仅当前独立 UI 窗口可变更自身窗口；不提供多窗口创建；UI/Node `diagnostics.report()` 用于有限元数据诊断 |

开发工具包括 UI/React/Vue/Node/hybrid 模板、校验、构建、打包和 host session 联调；清单 Schema、SDK 类型、随包工具与分发技能保持一致。使用上述新增能力需要 Qtools 0.8.0。

## 本轮实施清单

- [x] 动态搜索：manifest v3 `searchProviders`、Node 注册、关键词/正则匹配、主搜索框展示/键盘执行、旧请求取消与迟到结果丢弃、单次结果令牌、包身份和后台实例校验。
- [x] 主搜索目录直达：识别有效绝对目录路径（含空格路径可用引号括起），提供资源管理器打开候选；执行时重新验证，命令模式排除。
- [x] 超级面板：原生拖放文件/目录、Windows 资源管理器复制的文件列表粘贴与剪贴板图片匹配，`accepts.directory/multiple/maxItems/patterns` 校验、文件引用与大小上限、一次性上下文标识、清理过期上下文。
- [x] 重复激活：聚焦已有同命令窗口时投递新 `query/context/activationId`，保留界面和编辑状态；迁移/握手期间交付最新激活。
- [x] 用户命令快捷键：插件详情录制/解绑、宿主键与插件键冲突检查、重启恢复、停用释放、卸载或命令删除清理、失败保留原绑定。
- [x] 无界面命令：manifest v3 `view/action/background`、Node `commands.register()`、搜索与快捷键分发、空/文本上下文；文件/图片无界面执行明确拒绝。
- [x] 双向事件与流：UI/Node 事件和广播、AsyncGenerator 拉取、业务取消、状态查询、调用上限/空闲超时、会话关闭与后台实例隔离。
- [x] 只读存储增强：`keys/has/getMany/getUsage`，分页、缺失值与 JSON null 区分、插件数据隔离与配额统计。
- [x] 只读系统信息：`getTheme/getPaths/getInstalledApps`，实际宿主主题、可为空的标准目录、可见应用索引分页；不暴露宿主内部数据目录。
- [x] 完成最终验证并在本文件记录自动化结果与桌面人工验收边界。

以下保留原规划明细，并逐项标注交付范围；余项的前置条件见文末阻塞表。

## 建议版本路线

| 建议版本 | 主题 | 主要交付内容 |
| --- | --- | --- |
| 0.8.0 | 搜索与命令 | 动态搜索结果、超级面板文件和图片匹配、无界面命令、重复激活时传递新输入 |
| 0.9.0 | 系统交互 | 插件命令全局快捷键、获取选中文本、结果回填、截图、取色 |
| 0.10.0 | 后台通信 | 双向事件、流式输出、任务中心、定时任务 |
| 0.11.0 | 桌面窗口 | 多窗口、悬浮窗、窗口通信、系统托盘 |
| 0.12.0 | 开发基础设施 | 统一设置、存储增强、Everything 文件搜索、系统信息 |
| 0.13.0 | 插件协作 | 插件间通信、工作流、统一 AI 服务 |
| 1.0.0 | 平台稳定 | API 稳定与兼容性保障、签名、运行管理、完整开发文档 |

## 优先开发的十项功能

排名综合考虑用户价值与开发成本，版本安排还要考虑功能依赖。用户价值按五分制估计，开发成本为相对估计。

| 排名 | 功能 | 用户价值 | 开发成本 |
| --- | --- | --- | --- |
| 1 | 动态搜索结果 | 5 | 高 |
| 2 | 文件、图片超级面板匹配 | 5 | 中 |
| 3 | 插件命令全局快捷键 | 5 | 中 |
| 4 | 后台双向通信与流式输出 | 5 | 中 |
| 5 | 无界面快捷命令 | 5 | 中 |
| 6 | 选中文本与结果回填 | 5 | 中高 |
| 7 | 截图与屏幕取色 | 5 | 高 |
| 8 | Everything 文件搜索 API | 4 | 中 |
| 9 | 多窗口与悬浮窗口 | 4 | 高 |
| 10 | 统一插件设置 | 4 | 中 |

## P0 · 搜索、命令与后台通信

### 1. 动态搜索结果与搜索框控制

本轮状态：**部分完成**。

- [x] `search.registerProvider()`、声明式关键词/正则、异步结果、主搜索框展示/键盘执行、取消与过期保护；实际合同见[动态搜索文档](plugins/dynamic-search.md)。
- [ ] `search.getQuery/setQuery/clear/setPlaceholder/setLoading/onQueryChanged/setResults/onSelect/onExecute`、分页、自定义操作按钮、`launcher.hide()`；不把设计草案当作已开放的 SDK。

当前插件通过 `contributes.commands` 注册固定命令。建议让插件在命中规则后直接向主搜索框返回结果和可执行操作。

| 用户输入 | 主搜索框显示 | 可选操作 |
| --- | --- | --- |
| `12*35` | `420` 和原表达式 | 复制结果、查看计算过程 |
| `fy hello` | 译文「你好」和翻译方向 | 复制译文、朗读原文 |

| 建议 API | 用途 |
| --- | --- |
| `search.registerProvider()` | 注册搜索提供者，支持关键词前缀和声明式规则 |
| `search.getQuery()`、`search.setQuery()`、`search.clear()` | 读取、修改和清空搜索内容 |
| `search.setPlaceholder()`、`search.setLoading()` | 设置输入提示和加载状态 |
| `search.onQueryChanged()` | 监听当前插件匹配范围内的输入变化 |
| `search.setResults()` | 返回结果，支持分页和自定义操作按钮 |
| `search.onSelect()`、`search.onExecute()` | 响应结果选中和执行 |
| `launcher.hide()` | 操作完成后隐藏主搜索窗口 |

普通搜索由宿主处理，仅向命中规则的插件传递输入。支持异步返回与请求取消，用户更改查询后丢弃旧请求的迟到结果。

### 2. 超级面板与重复激活

本轮状态：**已完成本轮合同**；文件/图片匹配仅用于 `view` 命令，无界面资源所有权尚未开放。

- [x] 文本/MIME/正则、图片与扩展名、目录、多文件和数量上限；新输入重新激活同一窗口、保留现有 UI。
- [x] 文件支持宿主原生拖放及 Windows 剪贴板文件列表，图片支持粘贴并验证格式签名和上限；引用跟随本次 UI 上下文失效。实际规则与原草案的 `maxItems: 100` 不同，上限是 **64**。

当前启动器主要按文本 MIME 类型匹配插件。清单已有 `accepts.image` 和 `accepts.fileExtensions` 字段，建议补齐启动器匹配与输入传递，并扩展以下场景。

| 输入 | 候选操作 |
| --- | --- |
| 普通文本、JSON | 翻译、AI 润色、格式化、生成类型定义 |
| URL、IP 地址 | URL 解码、二维码生成、IP 查询 |
| 时间戳、颜色值 | 日期转换、颜色转换、取色 |
| 图片、PDF | OCR、图片压缩与编辑、PDF 转换与拆分 |
| 多个文件、文件夹 | 批量重命名、合并、格式转换、整理、目录分析 |
| 符合自定义正则的文本 | 匹配特定业务插件 |

建议在命令的 `accepts` 中增加 `directory`、`multiple`、`patterns` 和 `maxItems`。以下为清单片段草案。

```json
{
  "accepts": {
    "textMimeTypes": ["text/*"],
    "fileExtensions": [".jpg", ".png", ".webp"],
    "image": true,
    "directory": true,
    "multiple": true,
    "patterns": ["^https?://"],
    "maxItems": 64
  }
}
```

已有独立窗口时，当前启动流程主要负责聚焦窗口。建议再次执行同一命令时向已有界面传递新查询和上下文，让翻译工具、图片编辑器等持续接收新内容，同时保留未提交的编辑状态。

相关实现见 [Launcher.tsx](../src/features/Launcher.tsx)、[插件命令匹配](../src-tauri/src/plugin.rs) 和 [focus_plugin_window](../src-tauri/src/lib.rs)。

### 3. 全局快捷键与快捷命令

本轮状态：**部分完成**，详情见[命令模式与快捷键](plugins/command-actions.md)。

- [x] 用户在插件详情绑定/解绑全局快捷键、冲突检测、生命周期释放/恢复；`commands.register()` 与三种命令模式。
- [ ] 插件 `shortcuts.register()` 建议申请流程、`selection.getText()`、`paste.text()`；没有读取快捷键触发前的前台选区，也不模拟粘贴。
- [ ] 无界面命令的文件/图片输入与长任务持久化；当前 action/background 是有等待上限的 Node 请求，不是任务中心或调度器。

允许用户在 Qtools 设置中为任意插件命令绑定快捷键。插件可通过 `shortcuts.register()` 提出建议，由用户决定是否启用。宿主统一处理注册、冲突检测、修改和释放。

| 快捷键示例 | 操作 |
| --- | --- |
| `Alt + T` | 翻译选中文本 |
| `Alt + A` | 打开 AI 助手 |
| `Alt + Q` | 截图识别 |
| `Alt + C` | 提取颜色 |
| `Alt + J` | 格式化 JSON |
| `Ctrl + Alt + V` | 打开剪贴板历史 |

当前纯 Node 插件命令会显示[后台状态页](../src/features/PluginView.tsx)。建议通过 `commands.register()` 区分三种命令运行模式。

| 模式 | 行为 |
| --- | --- |
| `view` | 打开插件界面 |
| `action` | 直接执行并返回结果，可复制结果并隐藏主窗口 |
| `background` | 在后台执行任务 |

生成 UUID、转换时间戳、清理文本空格等适合 `action`。划词翻译等操作可通过 `selection.getText()` 接收用户选中的文本，再通过 `paste.text()` 将处理结果回填原应用。

### 4. UI 与 Node 后台双向通信

本轮状态：**已完成本轮合同**，精确限制与生命周期见[后台事件文档](plugins/backend-events.md)。

- [x] `emit/on/stream/broadcast/cancel/getStatus`，有界消息和任务、拉取背压、AbortSignal、UI 会话关闭清理。
- [x] 插件/包身份、后台实例、调用来源与事件目标校验；Node 原生副作用仍须业务配合取消，不能承诺强制回滚。

在现有 `backend.invoke()` 和 `backend.handle()` 的请求响应模式上，增加后台主动推送、流式返回和业务任务取消。优先覆盖 AI 逐字输出、下载和转码进度、实时日志、WebSocket 消息以及后台服务状态。

| 建议 API | 用途 |
| --- | --- |
| `backend.emit()`、`backend.on()` | 后台发送事件，UI 订阅事件 |
| `backend.stream()` | 流式返回业务结果 |
| `backend.broadcast()` | 向同一插件的多个界面广播 |
| `backend.cancel()`、`backend.getStatus()` | 取消业务任务、查询后台运行状态 |

## P1 · 操作系统集成

### 5. 截图与屏幕取色

本轮状态：**阻塞，未实现**。缺少跨显示器/DPI 的宿主截图选择层、隐藏敏感窗口与权限确认合同，以及 Windows 实屏验收；不以静默全屏抓取替代用户主动选择。

由用户主动发起截图，宿主提供统一的区域选择界面。插件接收结果后可进行翻译、OCR、二维码识别、取色或图片标注。

| 建议 API | 用途 |
| --- | --- |
| `screen.capture()`、`screen.captureRegion()`、`screen.captureWindow()` | 截取屏幕、用户框选区域或指定窗口 |
| `screen.pickColor()` | 屏幕取色 |
| `screen.getDisplays()`、`screen.getCursorPosition()`、`screen.getScaleFactor()` | 获取显示器、鼠标位置和缩放比例 |

### 6. 系统与应用信息

本轮状态：**部分完成**，见[系统信息文档](plugins/storage-system.md)。

- [x] `system.getTheme/getPaths/getInstalledApps`：实际 Qtools 原生主题、存在的标准目录和可见应用启动索引。
- [ ] `getInfo/getLocale/getActiveWindow/getBattery/getNetworkStatus/getResourceUsage`：尚未定义跨平台字段、隐私最小化、权限/空值与刷新成本；应用列表不是系统软件安装清单，主题也不是独立 OS 偏好查询。

| 建议 API | 用途 |
| --- | --- |
| `system.getInfo()`、`system.getLocale()`、`system.getTheme()` | 获取操作系统、语言和主题信息 |
| `system.getPaths()` | 获取桌面、文档、下载等标准目录 |
| `system.getActiveWindow()`、`system.getInstalledApps()` | 获取前台窗口信息和已安装应用列表 |
| `system.getBattery()`、`system.getNetworkStatus()`、`system.getResourceUsage()` | 查询电池、网络、CPU 和内存使用情况 |

### 7. 文件管理与 Everything 搜索

本轮状态：**未扩展插件 API**。已有文件/网络/进程接口继续可用；Everything 目前仍仅服务宿主搜索。

- [x] 复用既有 `fs` 的读写/删除/事务与 `context` 文件引用，不改变旧合同。
- [ ] `files.*`、`fs.copy/exists`、`shell.openPath/showInFolder/trash/getDefaultApp` 的新增包装：需先确定路径披露、分页/取消、图标资源寿命与复制/回收站冲突语义，见文末阻塞表。

复用宿主已有的 Everything 集成、图标提取和系统打开能力。插件可以查询搜索服务状态，在服务未启用或不可用时提供其他操作方式。

| 建议 API | 用途 |
| --- | --- |
| `files.search()`、`files.searchStatus()` | 搜索本机文件、查询搜索服务状态 |
| `files.getIcon()`、`files.getThumbnail()` | 获取文件图标和缩略图 |
| `files.getMimeType()`、`files.getHash()` | 获取文件类型、计算哈希 |
| `fs.copy()`、`fs.exists()` | 复制文件或目录、检查路径是否存在 |
| `shell.openPath()`、`shell.showInFolder()` | 打开文件或目录、在资源管理器中定位文件 |
| `shell.trash()`、`shell.getDefaultApp()` | 移入回收站、查询默认打开程序 |

### 8. 剪贴板增强

本轮状态：**阻塞，未新增**。文本/图片读写继续可用；持续监听和文件/HTML 格式尚无用户开关、排除规则、格式优先级、隐私状态与原生资源清理合同。

在现有文本、图片读写基础上扩展格式与事件。持续监听由用户单独开启，提供可见的运行状态和应用排除设置。

| 建议 API | 用途 |
| --- | --- |
| `clipboard.onChanged()` | 订阅剪贴板变化 |
| `clipboard.readFiles()`、`clipboard.writeFiles()` | 读写文件列表 |
| `clipboard.readHtml()`、`clipboard.writeHtml()` | 读写 HTML |
| `clipboard.getFormats()`、`clipboard.clear()` | 获取可用格式、清空剪贴板 |

### 9. 托盘与系统菜单

开发版已接入插件托盘和宿主恢复菜单。当前接口见 [SDK 文档](../packages/plugin-sdk/README.md)。独立的通用快捷菜单仍在规划中。

让番茄钟、下载管理、系统监控、音乐控制和同步插件在界面关闭后仍能提供常用操作。

| 建议 API | 用途 |
| --- | --- |
| `tray.create()`、`tray.destroy()` | 创建和移除插件托盘图标 |
| `tray.setIcon()`、`tray.setTooltip()` | 更新图标和提示内容 |
| `tray.setMenu()`、`tray.onClick()` | 设置右键菜单、响应托盘点击 |
| `menu.popup()` | 显示原生快捷菜单 |

## P1 · 窗口管理

### 10. 多窗口与悬浮窗口

开发版支持直接独立启动、原生裁剪、整窗透明度与穿透、关闭拦截和隐藏恢复。Windows 自绘独立窗支持指定输入区域。以下为长期规划，实际接口见 [SDK 类型](../packages/plugin-sdk/index.d.ts)。

- [x] 已有窗口重复激活与输入更新，不通过创建新窗口绕过会话隔离。
- [ ] 同命令多实例和插件窗口通信。

在现有独立窗口和自绘标题栏基础上，支持普通独立窗、悬浮窗、临时弹窗、贴边窗口、模态窗口和多实例窗口。典型场景包括桌面时钟、歌词、翻译浮窗、取色结果、AI 侧边栏、插件设置和多文档对比。

| 建议 API | 用途 |
| --- | --- |
| `window.create()`、`window.list()` | 创建和枚举当前插件的窗口 |
| `window.focus()`、`window.show()`、`window.hide()`、`window.center()` | 聚焦、显示、隐藏和居中 |
| `window.setOpacity()`、`window.setFullscreen()` | 调整整体透明度、切换全屏 |
| `window.setIgnoreMouseEvents()`、`window.setSkipTaskbar()` | 控制鼠标穿透和任务栏显示 |
| `window.setResizable()`、`window.setMinSize()`、`window.setMaxSize()` | 动态调整缩放开关和尺寸限制 |
| `window.send()` | 在同一插件的窗口之间发送消息 |
| `window.onBeforeClose()`、`window.onFocus()`、`window.onBlur()` | 关闭前处理未保存内容、监听焦点变化 |

鼠标穿透和无边框悬浮窗口应保留宿主级恢复入口，让用户随时可以恢复操作或关闭窗口。

## P1 · 插件开发基础设施

### 11. 统一插件设置

本轮状态：**阻塞，未实现**。仅新增命令快捷键设置面板，不等于声明式插件配置；需先确定 Schema 默认值/校验/迁移、敏感配置存储与跨 UI/Node 的变更事件合同。

允许插件在清单中声明配置项，由宿主生成通用设置界面。以下草案展示翻译插件的默认语言和自动复制选项。

```json
{
  "contributes": {
    "settings": [
      {
        "key": "language",
        "type": "select",
        "title": "默认翻译语言",
        "default": "zh-CN",
        "options": ["zh-CN", "en", "ja"]
      },
      {
        "key": "autoCopy",
        "type": "boolean",
        "title": "自动复制翻译结果",
        "default": true
      }
    ]
  }
}
```

建议提供 `settings.get()`、`settings.set()`、`settings.getAll()`、`settings.onChanged()`、`settings.reset()` 和 `settings.open()`，用于读写配置、监听变化、恢复默认值和打开设置页。

### 12. 统一任务中心

本轮状态：**阻塞，未实现**。已完成的后台流、取消和运行状态不等于持久任务；还缺任务状态机、重启恢复、暂停能力声明及宿主任务管理入口。

用户关闭插件界面后，仍可在 Qtools 查看图片压缩、视频转码和文件下载等任务的进度，暂停或取消任务并打开结果文件。

| 建议 API | 用途 |
| --- | --- |
| `tasks.create()`、`tasks.update()`、`tasks.list()` | 创建任务、更新进度、查询任务列表 |
| `tasks.pause()`、`tasks.resume()`、`tasks.cancel()` | 暂停、恢复、取消任务 |
| `tasks.complete()`、`tasks.fail()` | 标记完成或失败 |

### 13. 数据存储增强

本轮状态：**部分完成**，见[只读存储文档](plugins/storage-system.md)。

- [x] `storage.keys/has/getMany/getUsage`；保留既有 `get/set/delete` 和 1 MiB 插件 KV 配额。
- [ ] `clear/setMany/onChanged/export/import/cache.*` 与安全配置存储；需先定义批量写事务、变更序号、覆盖确认、数据格式/迁移/备份和过期清理，不能用循环写入冒充原子批量。

| 建议 API | 用途 |
| --- | --- |
| `storage.keys()`、`storage.has()`、`storage.clear()` | 枚举键、检查键是否存在、清空插件数据 |
| `storage.getMany()`、`storage.setMany()` | 批量读写 |
| `storage.onChanged()`、`storage.getUsage()` | 监听变化、查询容量使用情况 |
| `storage.export()`、`storage.import()` | 导出和导入插件数据 |
| `cache.get()`、`cache.set()`、`cache.delete()` | 管理带有效期的缓存 |

另建议由宿主管理安全配置存储，供翻译、AI 等插件保存用户主动配置的服务凭据。

### 14. 定时任务与系统事件

本轮状态：**阻塞，未实现**。宿主缺持久化调度器、睡眠/重启补偿与幂等策略、时区和冲突合同、用户停用入口；不能以不受控的 Node `setInterval` 作为平台定时任务。

宿主统一调度定时任务，处理重启恢复、休眠期间错过的任务和任务冲突，并提供用户管理入口。

| 建议 API | 用途 |
| --- | --- |
| `scheduler.register()`、`scheduler.unregister()`、`scheduler.list()` | 注册、删除、查询定时任务 |
| `system.onResume()`、`system.onSuspend()` | 监听系统恢复与休眠 |
| `system.onLock()`、`system.onUnlock()` | 监听锁屏与解锁 |
| `system.onNetworkChanged()`、`system.onDisplayChanged()` | 监听网络和显示器配置变化 |

## P2 · 插件生态

### 15. 插件间通信

本轮状态：**阻塞，未实现**。当前 API 与资源严格绑定插件身份；需公开服务注册、版本协商、跨插件用户同意、资源转移与停用撤销机制，不能直接复用同插件后台广播。

插件可以主动声明公开服务和兼容版本。调用方可查询已安装且公开服务的插件、判断可用性、打开指定命令、调用公开方法以及传递文本、文件或图片。用户控制插件之间的数据共享范围。

```js
const result = await qtools.plugins.invoke(
  'com.example.translate',
  'translate',
  { text: 'Hello', target: 'zh-CN' }
)
```

### 16. 工作流与自动化

本轮状态：**阻塞，未实现**。依赖第 15 项公开服务和第 12 项任务状态机，还需不可逆步骤确认、取消/补偿、失败重试和凭据边界。

在插件间通信基础上提供可视化工作流，让用户组合多个插件公开的操作。

- 截图翻译流程从用户截图开始，依次执行 OCR、翻译和 AI 润色，最后复制结果并显示系统通知。
- 图片批处理流程接收多张图片，依次压缩、转换为 WebP、批量重命名，再保存到指定目录。

### 17. 统一 AI 服务

本轮状态：**阻塞，未实现**。尚未选定服务端/本地模型协议、凭据保存和配额/计费/数据披露合同；已完成的通用后台流不隐式授权文本、图像发送给模型服务。

作为可选能力，允许用户在宿主统一配置模型服务、本地模型及使用范围。

| 建议 API | 用途 |
| --- | --- |
| `ai.chat()`、`ai.stream()` | 普通对话与流式对话 |
| `ai.models()`、`ai.cancel()` | 查询可用模型、取消生成 |
| `ai.embed()`、`ai.vision()` | 文本向量化、图片理解 |

### 18. 插件可信度与运行管理

本轮状态：**部分已有能力，新增治理阻塞**。

- [x] 既有后台运行状态/重启/停止、Node 退出清理和用途披露；本轮新增通信的状态读取与实例隔离。
- [ ] 发布者签名、CPU/内存计量、崩溃重试策略、版本回退/数据备份及市场治理，仍需下述基础设施与发布政策。

当前 Node 后台以系统用户身份运行，清单能力声明用于展示用途。宿主调用记录无法覆盖全部 Node 原生操作，建议随插件生态扩大同步推进以下工作。

- 验证发布者身份和插件包签名，更新时展示能力声明变化，区分纯 UI 插件和具备本机执行能力的插件。
- 展示后台 CPU、内存和运行时间，支持崩溃恢复、重试次数限制与一键停用。
- 支持插件版本回退、数据备份与恢复。
- 完善插件中心分类、搜索与更新提醒。

## 本轮未完成项的阻塞与解锁条件

“阻塞”表示当前架构、权限/用户确认合同、产品决定或实机证据未具备，不表示已实现，也不表示只能由外部服务解决。以下项目保留未完成状态，后续必须先补齐前置条件与对应验收，再开放 API。

| 范围 | 具体阻塞原因 | 下一步与验收条件 |
| --- | --- | --- |
| 搜索框控制、结果分页/自定义操作、`launcher.hide()` | 目前搜索提供者是无 UI、只读查询 + 显式执行模型；缺活动提供者租约、可见输入写入归属和宿主导航保护。允许后台任意改查询/隐藏主窗会抢占用户输入。 | 设计搜索输入作用域与会话撤销、操作按钮与分页状态模型，补输入竞争/键盘/失效结果回归。 |
| 插件快捷键建议、选区读取/自动回填 | 尚无用户批准建议的 UI、前台应用身份/焦点快照、剪贴板事务恢复与敏感应用排除；模拟 Ctrl+C/V 可能覆盖数据或发送到错误窗口。 | 先交付用户确认和来源可见性，验证焦点变化、剪贴板并发与取消；保留主动复制/粘贴降级。 |
| 无界面文件/图片命令 | 当前文件引用绑定 UI session；headless 命令尚无资源租约、跨调用转移和确定性释放。 | 定义短时调用资源所有权、显式读取接口与取消释放；不能借用旧 UI 引用。 |
| 截图、取色、显示器/鼠标信息 | 缺原生截图/取色选择层、多屏/负坐标/DPI 映射、敏感窗口排除和逐次用户确认。 | Windows 实屏覆盖多 DPI、多显示器、取消与隐藏窗口；只在用户主动选择后交付结果。 |
| 剩余系统信息与持续剪贴板监听 | 数据字段/采集频率/隐私范围未定；缺用户开关、应用排除与可见状态。 | 先最小化返回字段并定义 unavailable/null，再实现可撤销订阅和 OS 资源清理。 |
| Everything / 文件扩展 API | 宿主搜索使用主窗口 `SearchTicket` 与动态结果执行校验；插件不能安全复用该跨窗口全局状态。图标/缩略图、路径披露及复制/回收站还无独立合同。 | 建立插件身份范围的文件搜索会话、分页/取消/服务状态/禁用路径；明确结果路径可见性、图标清理、覆盖与回收站语义并实机测试。 |
| 多窗口、悬浮与托盘 | 当前按同命令单窗迁移，session/文件引用/事件所有者与恢复入口不能直接扩为多实例；托盘菜单缺资源和崩溃清理模型。 | 先定义 windowId 与 session 租约、退出/失联回收、宿主强制恢复入口，再开放穿透/创建/通信。 |
| 统一插件设置与安全配置 | Schema 默认值/类型校验、升级迁移、敏感值加密/导出与多会话事件合同未定。 | 实现配置版本和事务存储、宿主生成设置页、秘钥脱敏及明确用户确认；不能存成普通可导出 KV 冒充安全存储。 |
| 任务中心、调度和系统事件 | 仅有 RPC/后台生命周期，无持久任务表、暂停协议、睡眠漏跑/重复触发/时区策略及用户管理入口。 | 明确状态机、恢复/幂等/退出策略，覆盖重启、休眠、插件卸载和取消竞态。 |
| 存储批量写、清空、变更、导入导出和缓存 | 需要原子事务和配额预检查、变更序号/收件范围、导入迁移/备份/覆盖确认及 TTL 清理；当前只读扩展没有这些保证。 | 先补存储事务与事件合同，使用恶意导入/配额失败/并发写测试保证无半写状态；缓存过期应与持久 KV 分离。 |
| 插件通信与工作流 | 缺服务发现/兼容版本、跨插件数据同意、文件所有权转移和撤销；工作流还依赖任务状态机和补偿策略。 | 定义公开服务 Schema 与用户信任链、取消/超时/停用，随后再实现可视化步骤和重试。 |
| 统一 AI | 模型提供者、凭据、费用和数据出境/本地模型范围未确定。 | 先明确服务配置/脱敏/预算/取消/数据披露，基于已完成的通用流接入，不默认配置外部服务。 |
| 发布者签名、资源管理、回退和市场 | 缺签名信任根/密钥轮换与签名发布渠道；Node 原生行为无法靠宿主 RPC 审计完整覆盖。资源采样、恢复限流及数据降级恢复政策未定。 | 设计签名验证及更新信任策略、进程指标采样/重试上限、插件版本与数据快照迁移；不把能力声明当成执行沙箱。 |
| 桌面人工验收与发布 | 自动化测试不等于真实全局快捷键、OS 拖放、多 DPI 独立窗与安装包端到端验收。工作区保留 0.7.4，不具备新稳定版的干净提交/标签。 | 按新 API 文档手工验证真实 Windows 宿主；随后另行授权版本同步、发布验收、提交/标签与发布，本轮不执行这些操作。 |

## 本轮验证记录

验证日期：2026-12-15（Asia/Shanghai）。基础提交为 `1876405`，以下结果针对包含本轮未提交改动的工作区；根包、SDK、CLI 版本均保持 `0.7.4`。本轮未创建提交、标签、安装包或发布记录，旧发行/历史验收记录保持原样。

| 检查 | 最终结果 |
| --- | --- |
| `npm test` | 23 个测试文件、456 项通过，0 失败；包含 Launcher 95 项、PluginView 99 项与命令快捷键面板 7 项。 |
| `npm run plugin:test` | SDK、CLI 与真实 Node bootstrap 共 114 项通过，0 失败。 |
| `npm run build` | TypeScript 项目检查与 Vite 生产构建通过。 |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 302 项通过、0 失败、5 项忽略；最终结果包含省略搜索结果 `data` 时返回 JSON null 的新增回归。 |
| `cargo check --manifest-path src-tauri/Cargo.toml --lib` | 非测试模式编译检查通过；仍存在既有 unused/dead-code 警告，未扩展本轮范围处理。 |
| `npm run plugin:skill:sync` | Schema、技能类型引用、SDK/CLI tarball、包内容与哈希同步并校验通过；生成器同时处理静态 import 与 `import('./sdk-api.js')` 类型引用，并检查相对类型目标存在。 |
| `npm run devtools:prepare`、`npm run version:check` | 开发工具 bundle 已刷新；宿主、SDK、CLI、锁文件和分发技能在 `0.7.4` 一致，检查通过。 |
| `npm run plugin:skill:test` | 仅使用分发技能的隔离验收通过：UI/hybrid/node 模板构建、校验、导出、预览、重复打包及源码迁移后重现相同包。证据目录为 `%TEMP%\qtools-skill-use-JY8O3b`，其中 `result.json` 保存命令与日志位置。 |
| 本轮新增/修改 Rust 文件的 `rustfmt --check --edition 2021 --config skip_children=true` | 全部通过；文件清单来自 `git diff --name-only -- '*.rs'` 与 `git ls-files --others --exclude-standard -- '*.rs'`。 |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check` | 未通过；仅剩本轮未修改的 `src-tauri/src/dev/server.rs:29` 起若干位置与 `src-tauri/src/plugin_window.rs:670` 的既有格式差异。两文件 `git diff --exit-code` 为空，未为清理旧格式扩大改动。 |
| `git -c core.safecrlf=false diff --check` | 通过；新增文档与命令面板也已检查行尾空白。临时 Git 选项仅关闭换行提示，不修改仓库配置。 |

自动化重点覆盖：声明校验与包往返、搜索取消/过期/单次令牌及实例隔离、上下文伪造/超限/引用失效、重复激活保留状态、快捷键冲突与失败恢复、后台会话代次/拥塞取消/流背压/旧实例拒绝，以及存储分页/null/配额与可见应用过滤。Launcher 另覆盖拖放读取迟到结果不得覆盖新输入或 ESC 撤销的竞态。

5 项 Rust 忽略测试的原因保持原声明：4 项依赖真实 Everything 客户端/文件索引、独占桌面消息窗口或进程资源测量，1 项依赖公网 Gitee；本轮没有将这些测试视为通过。

本轮没有操作真实桌面完成以下人工验收，因此新增能力暂不作为稳定发行验收结论；这些项目属于上文“桌面人工验收与发布”的阻塞范围：

- 使用包含本轮源码的 Windows 宿主验证全局快捷键录制、系统占用冲突、重启恢复、停用释放和无界面命令；自动化 mock 不代表 OS 已实际注册成功。
- 验证原生文件/目录拖入主搜索框、剪贴板图片、独立窗口重复激活及多显示器/DPI 迁移；检查编辑状态保留、旧输入引用失效与取消后不恢复候选。
- 在真实插件 UI/Node 中核对搜索提供者执行、定向事件/广播、流提前退出和关闭窗口取消；以独立命令窗口验证资源归属与后台重启后的旧请求拒绝。
- 验证原生主题、标准用户目录及实际应用索引，随后按仓库发布政策另行完成候选版本、桌面安装包与更新验收。当前构建产物和技能隔离验收不替代这些证据。
