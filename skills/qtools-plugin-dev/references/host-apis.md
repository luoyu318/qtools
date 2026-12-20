# 宿主与 Node API

本页面向 Qtools 当前开发源码 / SDK 0.10.0。精确接口见 [UI 类型](sdk-api.d.ts) 和 [Node 类型](node-api.d.ts)。正式插件和静态源码 UI 在 `sandbox="allow-scripts"` 的隔离 iframe 中运行，不带 allow-same-origin，不依赖 localStorage、父页面 DOM、Tauri、CDN、直接 fetch/WebSocket。UI 业务联网用 SDK，完整 Node 功能放后台。

本地开发服务模式为框架资源与 HMR 提供回环 HTTP/WebSocket 代理，并允许该开发 iframe 保持自己的来源。它只用于开发者中心登记的回环服务，不改变正式安装包的 UI 边界，也不提供 Node、Tauri 或宿主 DOM 访问。发布前仍需构建 dist 并在真实宿主安装验证。

静态 UI 使用 CLI 生成的 `qtools-sdk.js` 普通脚本，再加载业务脚本：

```html
<script src="./qtools-sdk.js"></script>
<script src="./plugin.js"></script>
```

```js
// plugin.js（普通脚本不使用顶层 await）
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
qtools.on('host.activate', activation => { /* 接收后续激活，不覆盖已恢复的编辑态 */ });
qtools.on('host.themeChanged', theme => { document.documentElement.style.colorScheme = theme.theme; });
qtools.ready().catch(error => { document.querySelector('#status').textContent = error.message; });
```

模块 UI 可使用 `import { createQtools } from '@qtools/plugin-sdk/browser'`，但必须由构建器处理裸 import；不能直接放进未编译 HTML。协议应与清单版本一致。Node 使用专用入口，宿主注入 transport，无需插件建立 IPC：

```js
import { qtools } from '@qtools/plugin-sdk/node';
qtools.backend.handle('count', ({ text = '' } = {}) => {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  return { characters: [...text].length };
});
qtools.lifecycle.onStop(async () => { /* 关闭数据库、服务器、流与任务 */ });
qtools.onActivate(activation => { /* 后续激活 */ });
```

CommonJS 使用 `const { qtools } = require('@qtools/plugin-sdk/node')`；UI 在激活后调用 `await qtools.backend.invoke('count', {text: '你好'})`。后台内部直接调用业务函数，没有 backend.invoke。

## 当前源码新增能力

以下新增接口需要 Qtools 0.8.0。既有接口的最低兼容版本保持不变。可通过 `capabilities().methods/events` 检测可查询的方法和事件。精确类型及清单字段已同步到本技能附带的声明与 Schema。

- 动态搜索仅面向 manifest v3、已启用且已经运行的 `persistent` Node 后台。清单 `contributes.searchProviders` 每插件最多 8 项，每项声明唯一 `id`、`title` 和 `keywords`/`patterns`；关键词按 ASCII 大小写不敏感的前缀匹配，例如清单声明 `qtlab` 时，输入 `qtl` 也会命中。Node 用 `qtools.search.registerProvider(id, { search(query, call), execute(result, call) })` 绑定处理器。宿主只投递匹配查询，不启动未运行的后台。`search` 返回最多 8 个 `{ id, title, subtitle?, data? }` 执行结果，或 `{ id, title, subtitle?, completion }` 补全候选。补全文本是无开头冒号的完整命令正文，不含控制字符、最多 239 个 UTF-16 单元，且不能同时提供 `data`；它只在命令模式显示，上下键预览、Enter 或点击回填，不创建执行令牌也不调用 `execute`。静态命令入口仍由 `contributes.commands` 声明，`qtools.commands.register()` 只绑定清单已有命令的处理器。动态查询只读且须快速；查询最长 750 毫秒，一次最多选 16 个提供者、显示 32 条结果。`execute` 接收宿主保存的 `{ query, id, data }`。两个回调均接收 `{ sessionId, taskId, signal }`，会话为后台内部身份。重复注册抛出 `E_CONFLICT`，注销函数幂等。
- 搜索结果是宿主缓存的单次、不透明令牌，最多 60 秒有效；绑定搜索代次、插件、包哈希及精确后台实例。旧查询、重启/更新前的结果不能执行，同一 ticket 不能重发查询；显式接受的 execute 不因用户继续输入而取消，但仍受后台调用时限和生命周期限制。插件不自行使用宿主内部搜索命令，不把结果标题/数据当成可执行脚本，也没有 UI `search.setQuery/setResults`、分页、自定义按钮或 `launcher.hide()`。
- manifest v3 命令可声明 `mode: 'view' | 'action' | 'background'`，默认 view。后两者需要 backend，Node 用 `qtools.commands.register(commandId, handler)` 绑定清单已有命令，不新增命令入口。处理器参数是 `{ commandId, query, invocation, context }` 与 `{ sessionId, taskId, signal }`；无界面请求最多等待 60 秒，不打开状态页，只接受空或文本上下文。action/background 当前都是请求响应，不是持久作业。返回 JSON 不自动复制/粘贴，业务副作用必须显式调用并传播错误。用户在插件详情录制/解绑全局快捷键；触发时 query 为空、context 为 null，不包含前台选区。没有 `shortcuts.register/selection.getText/paste.text`。
- UI `backend.on/emit/broadcast/stream/cancel/getStatus` 与 Node `backend.on/emit/broadcast/getStatus` 支持双向 JSON 事件和拉取流。Node `backend.handle` 可返回同步或异步迭代器供 UI `for await` 消费。Node 单播显式传 `{ sessionId: call.sessionId }`；省略时使用当前激活 UI 会话，但 headless 会话不是 UI 事件目标。广播只到同插件就绪 UI。业务事件不保存历史，名称不得使用 `host.`/`backend.` 前缀。任务上限 128、流单项上限 256 KiB、空闲上限 60 秒，关闭 UI 会话取消所属调用；取消不能强行终止忽略信号的 Node 原生副作用，需把 `call.signal` 继续传给业务资源并清理。
- `accepts` 增加 `directory/multiple/maxItems/patterns`（清单 v2/v3）；最多 64 项，超过一项需 `multiple:true`，目录需显式启用。正则 1–8 项、每项最多 256 UTF-8 字节，不支持特殊分组/环视/反向引用。主搜索框支持原生磁盘拖放和最多 5 MiB 的 PNG/JPEG/GIF/BMP/WebP 粘贴图片；文件最多 256 MiB。文件只通过本次激活引用读取，目录为 `{ kind:'directory', name, path, size:null }`。这与页面内 `ui.onFileDragDrop` 的直接路径合同不同。重新激活已有同命令独立窗会发送新 `query/context/activationId`，保留 UI；旧输入引用失效，异步业务须做代次保护。
- UI/Node `storage.keys({offset?,limit?})` 返回 `{keys,total,nextOffset}`，`has(key)` 区分缺失和已存 null，`getMany(keys)` 省略缺失键、保留 null，`getUsage()` 返回 `{usedBytes,quotaBytes,keyCount}`。每页最多 100、批量最多 100 个互不重复键；统计键与存储 JSON 的 UTF-8 字节，现有配额 1 MiB。没有批量原子写入、清空、导入导出、变化订阅或缓存 API。
- UI/Node `system.getTheme()` 返回 Qtools 主窗当前实际原生主题，不猜测 OS 偏好；`getPaths()` 返回 home/desktop/documents/downloads/pictures/music/videos 标准目录，无法获取时为 null；`getInstalledApps({offset?,limit?})` 返回 `{items:[{id,name,path}],total,nextOffset}`，每页最多 100，仅枚举可见应用启动索引，不是 OS 全量安装清单，不披露宿主内部数据目录或隐藏入口。没有前台窗口或 CPU/内存监控 API。

Node 的 `qtools.runtime` 提供 pluginId/version/sessionId/dataPath/nodeVersion。标准 fs、fetch/net、child_process、npm 与原生模块在 Node 后台直接使用；模块需要匹配平台、架构和 Node ABI。

### 开发运行身份与数据

包含同 ID 共存变更的宿主中，Node `qtools.runtime.pluginId` 为当前运行身份，`sourcePluginId` 为原清单 ID；开发项目另有 `projectId` 和 `development:true`。正式插件的两个 ID 相同。UI 与 Node 的 `qtools.capabilities()` 同样可返回 `pluginId/sourcePluginId/projectId/development`。新增字段兼容旧宿主时视为可选；Node 需要原业务 ID 时使用 `qtools.runtime.sourcePluginId ?? qtools.runtime.pluginId`，不要拆分运行 ID 后缀。

开发实例的 SDK KV、Node 宿主管理目录和窗口状态与正式实例及其他项目分开。Node 的本地工作数据写入 `qtools.runtime.dataPath`，不要按原 ID 拼正式数据目录。原生 `fs`、用户自定绝对路径、外部数据库、账号或远程 API 不因开发身份而自动隔离，联调自行选用测试资源。本期没有把正式数据复制到开发项目的快照 API。

多个开发登记、数据与独立窗口可以共存；同一宿主的 CLI 通道关联当前联调项目。切换时先在开发者中心运行目标项目，通道随之切换，再用该目录的 `--project` 连接并重新读取状态。

静态/正式 UI 的 opaque origin 不能当作 localStorage 持久存储；开发服务的独立回环 origin 也有会话生命周期。SDK KV 迁移不代表浏览器 localStorage/IndexedDB 或外部业务数据被复制。旧登记迁移与源码 ID 保持规则见 [同 ID 开发项目](tooling-and-manifest.md#同-id-开发项目)。

Node 的 qtools.ready() 等待初始激活，onActivate 接收后续激活。NodeActivation 在 UI Activation 的基础上扩展 invocation/theme 的取值：后台启动的 invocation 为 background，theme 可为 system，commandId 可以为空。

storage、clipboard、notifications.show、dialog.confirm/select/prompt、shell.openUrl 使用宿主 RPC。参数示例（在激活后的 async 业务处理函数中）：

```js
await qtools.storage.set('preferences', { compact: true });
await qtools.notifications.show({ title: '完成', message: '处理完成' });
const accepted = await qtools.dialog.confirm({ title: '覆盖草稿？', message: '将替换当前编辑内容。' });
const format = await qtools.dialog.select({ title: '格式', options: [{ id: 'json', label: 'JSON' }] });
const name = await qtools.dialog.prompt({ title: '文件名', defaultValue: 'report' });
```

取消业务对话框分别返回 false/null/null，不申请权限。UI 可用 `qtools.network.request({url,method,headers,body,responseEncoding,credentialId})`，返回 `{status,headers,data,encoding}`，不是浏览器 Response。Node 没有 `network` 类型包装，可用通用 `qtools.request('network.request', {url,credentialId,responseEncoding:'utf8'})` 调用同一宿主接口，或用标准 fetch/net 自行联网；原生网络 API 不会自动使用宿主凭据。UI 的旧 fs/network/process 包装受消息、资源、任务边界约束；需要大流、长任务或完整 Node 行为时使用后台。不要因为当前插件包含旧授权代码就复制到面向 0.4.x 的新插件。

`credentialId` 引用仅由宿主配置的凭据，绑定插件 ID、包哈希和精确 HTTPS origin，在发送请求时注入预配置的请求头；跨 origin 重定向会清除自定义请求头。插件没有 `credentials` 命名空间，也没有凭据配置、列表或原文读取 API。更换代码包或开发运行身份后须重新配置匹配凭据；不需要额外 grant 申请，会话生命周期与请求资源限制仍然生效。

UI/Node 共用 `qtools.context.selectPaths(options?, requestOptions?): Promise<string[] | null>`。options 只有可选布尔字段 directory/multiple，默认均为 false：默认单选已有文件，directory:true 选目录，multiple:true 多选。返回规范化真实绝对路径数组，单选长度 1，用户取消返回 null；最多 64 项，同一会话只能有一个路径选择器。支持 v2/v3，Node 后台需 v3，v1 不支持。先用 `(await qtools.capabilities()).methods.includes('context.selectPaths')` 判断宿主是否实现；能力 ID 为 context.paths.selected，仅说明用途，不申请授权。选择结果仍受会话、宿主受控根目录及操作系统校验。UI 与 Node SDK 均默认等待 5 分钟，可用第二参数 signal/timeoutMs 取消或调整等待；取消会丢弃后续结果，但原生窗口可能仍需用户关闭。

selectPaths 不读取内容、不受文件上下文的 256 MiB 限制，不创建文件引用、不产生 host.context 事件。selectFiles/selectImage 仍返回 items:[{ref,name,size,mimeType}]，不含 path，用于通过 context.readFile/readChunks 读取内容。选择路径后，Node 可直接将结果传给 fs、流或外部程序；不要向日志输出用户选择的完整路径。

UI context.saveFile 返回 {ref,name,path}，path 为真实保存路径，可用 ref 和 context.writeFile 进行便捷分块；Node 类型提供 {path,name}，随后用 fs 流或外部程序写入。两端用户取消均返回 null。

capabilities 仅披露；旧 permissions.query/request 是兼容接口，不申请或创建可阻断操作的授权。调用失败按 error.code 处理参数错误、会话结束、取消、超时、冲突、OS拒绝和资源上限。不要用重复授权来恢复调用。

日志只记录方法和脱敏分类，不收集文件/剪贴板正文、凭据或 HTTP 正文。宿主观察不能完整覆盖直接 Node/native/子进程行为。

## 窗口与文件拖放

需要 Qtools >=0.4.2 与 SDK >=0.5.0。清单的 `window.frame` 可选 `host`（默认宿主标题栏）或 `custom`（插件自绘），只影响独立窗口；嵌入主窗仍有宿主返回、调试及独立窗口按钮。`window` 只用于 v2/v3 且有 UI 入口的插件。尺寸、最小最大尺寸、`resizable/maximizable`、`transparent/shadow` 与 `position:center|remember` 见 Schema；单位为逻辑像素。host 最小值不得低于 520×380；custom 默认最小 64×64，各尺寸不得超过 8192。

`shadow` 在 `host` 模式默认 `true`，在 `custom` 模式默认 `false`，显式配置优先；`transparent` 默认值仍为 `host: true`、`custom: false`。阴影由操作系统绘制，宿主外框铺满客户区，无需给页面增加阴影外边距。

`qtools.window.getState()` 查询模式、有效外框、尺寸位置、DPI、最大化/置顶等状态。用 `window.onStateChanged(listener)` 跟踪变化，返回取消订阅函数。首次状态显式查询，不假定事件立即发送。`capabilities.methods` 检查方法，`capabilities.events` 检查 `host.windowStateChanged` 与 `host.fileDragDrop`。

`width/height` 是原生客户区尺寸，含宿主标题栏和内边距，不是 iframe 视口。`x/y` 是外窗左上角，按当前显示器 `scaleFactor` 换算为逻辑屏幕坐标；跨 DPI 显示器后重新查询。原生移动和缩放异步生效，用状态事件确认结果。

只在 `state.mode==='detached'` 时启用 `startDragging()`、`startResize({direction})`、`minimize/maximize/restore/close()`、`setSize({width,height})`、`setPosition({x,y})`、`setTitle({title})`、`setAlwaysOnTop({alwaysOnTop})`；嵌入模式变更返回 `E_UNSUPPORTED`，不会影响宿主主窗。方向为 North/NorthEast/East/SouthEast/South/SouthWest/West/NorthWest。尺寸位置为逻辑像素，屏幕位置允许负值。Node SDK 不提供窗口对象。

自绘标题栏的鼠标处理排除按钮，只在左键时调用 `startDragging`；边缘调用 `startResize`。以有效 `frame` 决定是否绘制标题栏，恢复宿主外框后隐藏自绘栏。独立窗口内按 `Ctrl+Alt+Shift+F12` 恢复宿主标题栏，恢复后的「使用自绘标题栏」按钮切回自绘模式。启动失败时会自动恢复宿主标题栏，错误页只提供宿主窗口控件，不提供切回自绘模式的入口。透明需原生 `transparent:true` 和插件 HTML/CSS 透明背景同时成立。CSS 圆角只改变视觉。需要点击四角时使用原生裁剪。

### 独立启动、托盘与悬浮窗

以下能力适用于包含本次改动的开发宿主。旧版严格校验清单字段，发布前按实际支持的发行版填写 `engines.qtools`。CLI 校验和打包使用 `--host-version` 指定目标版本。仅版本号相同不能证明开发能力已发布。运行时检查 `(await qtools.capabilities()).methods`，并确保页面加载的是随新版工具提供的 SDK。

- v3 的 `window.openMode` 和界面命令的 `openMode` 支持 `detached` 和 `embedded`。未声明时默认内嵌。插件详情页可以覆盖打开和关闭偏好。内嵌页调用 `qtools.window.detach()` 触发状态迁移。
- 使用 `window.closeBehavior: "hideToTray"` 时声明顶层 `tray`。推荐设置 `click: {type:"show",commandId:"main"}`。关闭隐藏保留 WebView，重要后台任务放到 Node。使用 `window.onCloseRequested` 返回 `default`、`close`、`hide` 或 `cancel`，5 秒内完成回复。
- UI 和 Node 共用 `qtools.tray.create/update/getState/remove/onEvent`。每个运行身份一个图标，菜单动作选 `show`、`command`、`event`。混合插件优先由 Node 处理事件。Node 调用 `qtools.window.show({commandId:"main"})` 唤起本插件界面。
- 自绘独立窗可用 `window.setShape({shape:{type:"ellipse"}})`、`window.setOpacity({opacity:0.8})`、`window.setBackdrop({backdrop:"acrylic"})`。整体不透明度影响文字。0 会开启全窗穿透。普通穿透使用 `window.setHitTest({mode:"passthrough"})`，还原传 `normal`。先确认 Qtools 托盘的「运行中的插件」可恢复窗口。
- Windows 自绘独立窗使用 `window.setHitTest({mode:"regions", regions:[{type:"ellipse",unit:"ratio",x:0.25,y:0.25,width:0.5,height:0.5}]})` 只保留中心椭圆可交互。先检查 `(await qtools.window.getState()).supportsRegions`。按光标位置更新穿透，快速越界可能存在延迟。未通过目标设备验证前不要依赖该模式。
- 自动化验证要分别覆盖冷启动、重复激活、取消关闭、关闭隐藏、原会话恢复、退出后图标回收。桌面合成、真实点击、滚轮和多屏缩放需要原生桌面验证，页面截图无法单独证明。

`qtools.ui.onFileDragDrop(listener)` 接收 `enter/over/leave/drop` 并返回取消函数。enter/over/drop 的 `position:{x,y}` 为插件 iframe 视口 CSS 像素，可直接比较目标 DOM 的 `getBoundingClientRect()`；不叠加文档滚动，不推算屏幕/DPI。leave 的 position 为 null。事件以插件内容区为边界，插件内的聊天区等子区域自行做 DOM 命中并绘制提示层。

仅 drop 含 `items:[{path,name,kind:'file'|'directory',size:number|null}]` 和 `errors:[{index,code,message}]`。目录 size 为 null，不递归。路径由宿主校验，拒绝项不暴露其路径。最多 64 项，超出时整批 items 为空；首版只支持真实磁盘文件和目录，虚拟附件不支持。拖放只交付输入，不自动读取/上传/创建旧式 context ref，也不继承 selectFiles 的 256 MiB 大小限制。纯 UI 可用现有 fs.openRead/readChunk/readChunks，Node 可按路径读取和传输；后续调用遵守各自限制。业务读取有副作用时仍由业务按钮触发。

插件刷新、关闭或迁移，以及页面隐藏、会话暂停、出现宿主模态遮罩或取消拖放时清提示，销毁时取消订阅；异步读取用 generation 或 AbortSignal 避免迟到结果覆盖新输入。底层调试器停靠可能造成原生拖放坐标偏差，精确坐标测试使用分离调试器。真实验证覆盖主窗/独立窗、host/custom、聊天区进出、DPI、跨屏、取消、旧会话和多文件/目录。浏览器 mock 不提供这些原生能力。

## UI 状态与生命周期

注册自定义迁移适配器，先校验恢复值再应用；version 是应用自定的窗口快照合同：

```js
const editor = document.querySelector('#editor');
const unregisterState = qtools.state.register({
  version: 1,
  snapshot: () => ({ text: editor.value }),
  restore: saved => {
    if (!saved || typeof saved.text !== 'string') throw new Error('Invalid editor state');
    editor.value = saved.text;
  },
});
qtools.on('host.dispose', () => { unregisterState(); /* 释放业务资源 */ });
```

在 ready 前注册，并防止首次激活或异步偏好加载覆盖恢复值/用户编辑。快照为有限 JSON，宿主封装总上限 256 KiB，按 UTF-8 字节留余量；不要迁移秘密、函数、DOM、句柄或活跃任务。宿主验证自定义版本相等，不提供任意旧快照的自动转换。`data.version/compatibleVersions` 是另一个持久存储合同；插件自己迁移并测试。

UI 收到 host.suspend/resume/dispose，暂停昂贵任务并清理监听、定时器和引用；不要把 UI 关闭或隐藏当作 Node 停止。Node 的 on-demand 在需要时启动，persistent 后台随宿主启用保持；停用、更新、卸载或退出时宿主结束后台及管理的后代进程。onStop 只是受停止时限约束的清理机会，持久数据应在正常操作中可靠写入，不能依赖退出时无限等待。

### 内部子窗（当前开发构建）

v3 `contributes.commands` 中可声明 `internal: true, openMode: "detached"` 的 view 命令，不得声明 `accepts`。该入口不进入启动器或选区菜单；后台通过现有 `qtools.window.show({commandId})` 创建或聚焦该插件的子窗，与主窗保持独立会话和窗口状态。子窗使用相同插件身份、后台和数据，关闭 UI 不停止持久后台。该能力需要包含本次改动的宿主，已发布的旧 0.9.2 不包含。
