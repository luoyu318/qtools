# @qtools/plugin-sdk

Qtools 插件 SDK 0.10.0。窗口与原生文件拖放能力需要 Qtools 0.4.2；原有方法保持兼容。浏览器普通脚本使用 `runtime.js` 与 `QtoolsPlugin.createQtools()`；打包器使用 `import { createQtools } from '@qtools/plugin-sdk/browser'`。Node 后台使用 `import { qtools } from '@qtools/plugin-sdk/node'` 或 CommonJS 的 `require('@qtools/plugin-sdk/node')`。

普通 `<script>` 中使用异步函数等待激活：

```js
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
qtools.on('host.activate', activation => { /* 渲染本次激活 */ });
async function main() {
  await qtools.ready();
  const capabilities = await qtools.capabilities();
  console.log(capabilities.methods);
}
main().catch(error => { console.error(error.code, error.message); });
```

调用方法与资源范围见 [开发指南](../../docs/plugins/developer-guide.md)。v3 的 capabilities 是信息披露字段，缺少声明不会阻止调用；宿主展示实际使用的 Qtools API。Node 后台可直接使用 Node 标准库、npm 生产依赖、子进程、原生模块和随包资源，调用按当前操作系统用户权限执行。

当前开发宿主允许源码项目与同 ID 正式插件共存。源码清单保持原 ID，宿主在内存中生成带项目 key 的独立开发运行 ID，打包仍使用源码原 ID。UI/Node 的 `await qtools.capabilities()` 可返回 `pluginId`、`sourcePluginId`、`projectId` 与 `development`：`pluginId` 是宿主运行身份，`sourcePluginId` 是原清单身份，后两个字段标识开发项目。正式实例的两个 ID 相同；兼容旧宿主时这些新增字段均视为可选，不解析开发后缀反推原 ID。

Node 的 `qtools.runtime` 同样提供上述信息，原有 `dataPath` 指向当前实例的数据目录。例如：

```js
import { qtools } from '@qtools/plugin-sdk/node';
import { join } from 'node:path';

const sourcePluginId = qtools.runtime.sourcePluginId ?? qtools.runtime.pluginId;
const settingsPath = join(qtools.runtime.dataPath, 'settings.json');
```

SDK `storage`、Node 宿主管理数据及窗口状态按开发项目分开，停止或移除开发项目不操作正式实例。Node 原生 `fs`、自定绝对路径和外部服务不由此自动隔离，业务测试应使用自己的测试资源。此变更没有正式数据快照入口。旧开发数据迁移的归属检查、目标保留和凭据重新配置规则见[正式版与开发版共存](../../docs/plugins/developer-guide.md#正式版与开发版共存)。

多个开发项目的登记、数据与独立窗口可以共存；同一宿主的 CLI 通道关联当前联调项目。切换时先在开发者中心运行目标项目，再用该目录的 `--project` 连接并重新读取状态。

`qtools.notifications.show({ message, title? })` 发送系统通知；应用内提示仍使用 `qtools.ui.notify(message, title?)`。

UI 的 `qtools.network.request/upload/download` 可通过 `credentialId` 使用宿主预配置的凭据。Node 没有 `network` 或 `credentials` 类型包装，可用通用 `qtools.request('network.request', { url, credentialId })` 调用相同宿主接口，返回 `{ status, headers, data, encoding }`。凭据绑定插件 ID、包哈希和精确 HTTPS origin，由宿主注入请求头；插件没有凭据原文读取或配置 API。直接使用 Node `fetch`、`net` 不会自动注入宿主凭据，详见[网络与宿主托管凭据](../../docs/plugins/developer-guide.md#网络与宿主托管凭据)。

当前开发宿主新增 `storage.keys/has/getMany/getUsage` 和 `system.getTheme/getPaths/getInstalledApps`，UI/Node 共用只读合同；分页、配额、空值区别、标准目录及应用索引过滤边界见[只读存储与系统信息](../../docs/plugins/storage-system.md)。旧宿主通过 `capabilities().methods` 检测支持情况。

插件可在 manifest v2/v3 的 `window.frame` 选择 `host` 或 `custom`，默认使用宿主标题栏。`custom` 只影响独立窗口，插件页面铺满客户区，自行绘制标题栏与缩放边缘；嵌入主窗口时保留宿主返回、调试和独立窗口入口。独立窗口内按 `Ctrl+Alt+Shift+F12` 可恢复宿主标题栏，再点击「使用自绘标题栏」切回；插件根据有效 `frame` 更新界面。启动失败时会自动恢复宿主标题栏，错误页只提供宿主窗口控件，不提供切回自绘模式的入口。窗口尺寸、最小最大尺寸、透明背景、阴影与位置策略见 `PluginWindowOptions`。CSS 圆角只改变视觉。需要点击四角时使用原生裁剪。

### 独立启动、托盘与悬浮窗

以下能力适用于包含本次改动的开发宿主。旧版严格校验清单字段，发布前按实际支持的发行版填写 `engines.qtools`。CLI 校验和打包使用 `--host-version` 指定目标版本。仅版本号相同不能证明开发能力已发布。运行时检查 `(await qtools.capabilities()).methods`，并确保页面加载的是随新版工具提供的 SDK。

- v3 的 `window.openMode` 和界面命令的 `openMode` 支持 `detached` 和 `embedded`。未声明时默认内嵌。插件详情页可以覆盖打开和关闭偏好。内嵌页调用 `qtools.window.detach()` 触发状态迁移。
- 使用 `window.closeBehavior: "hideToTray"` 时声明顶层 `tray`。推荐设置 `click: {type:"show",commandId:"main"}`。关闭隐藏保留 WebView，重要后台任务放到 Node。使用 `window.onCloseRequested` 返回 `default`、`close`、`hide` 或 `cancel`，5 秒内完成回复。
- UI 和 Node 共用 `qtools.tray.create/update/getState/remove/onEvent`。每个运行身份一个图标，菜单动作选 `show`、`command`、`event`。混合插件优先由 Node 处理事件。Node 调用 `qtools.window.show({commandId:"main"})` 唤起本插件界面。
- 自绘独立窗可用 `window.setShape({shape:{type:"ellipse"}})`、`window.setOpacity({opacity:0.8})`、`window.setBackdrop({backdrop:"acrylic"})`。整体不透明度影响文字。0 会开启全窗穿透。普通穿透使用 `window.setHitTest({mode:"passthrough"})`，还原传 `normal`。先确认 Qtools 托盘的「运行中的插件」可恢复窗口。
- Windows 自绘独立窗使用 `window.setHitTest({mode:"regions", regions:[{type:"ellipse",unit:"ratio",x:0.25,y:0.25,width:0.5,height:0.5}]})` 只保留中心椭圆可交互。先检查 `(await qtools.window.getState()).supportsRegions`。按光标位置更新穿透，快速越界可能存在延迟。未通过目标设备验证前不要依赖该模式。
- 自动化验证要分别覆盖冷启动、重复激活、取消关闭、关闭隐藏、原会话恢复、退出后图标回收。桌面合成、真实点击、滚轮和多屏缩放需要原生桌面验证，页面截图无法单独证明。

`window.shadow` 在 `host` 模式默认 `true`，在 `custom` 模式默认 `false`，清单显式值优先。阴影由操作系统绘制，宿主外框继续铺满客户区，无需通过页面外边距预留阴影空间。`window.transparent` 的默认值仍为 `host: true`、`custom: false`。

```js
const capabilities = await qtools.capabilities();
if (capabilities.methods.includes('window.getState')) {
  const state = await qtools.window.getState();
  if (state.mode === 'detached') await qtools.window.setSize({ width: 720, height: 600 });
}
const offWindow = qtools.window.onStateChanged(state => { /* 更新自绘窗口按钮 */ });
const offDrop = qtools.ui.onFileDragDrop(event => {
  if (event.phase === 'drop') {
    for (const item of event.items) { /* item.path 可交给 fs 或 Node 后台处理 */ }
  }
});
```

`qtools.window` 提供拖动、八向缩放、最小化、最大化、还原、关闭、尺寸、位置、标题和置顶控制。尺寸与屏幕位置使用逻辑像素，允许负屏幕坐标。除 `getState` 外只操作当前独立插件窗口；嵌入页面调用变更方法返回 `E_UNSUPPORTED`。Node SDK 不提供窗口对象。

`width/height` 是原生窗口客户区尺寸，包含宿主标题栏和内边距，不等于插件 iframe 视口。`x/y` 是外窗左上角屏幕坐标，按当前显示器的 `scaleFactor` 换算；跨 DPI 显示器移动后重新读取状态。原生移动、缩放异步生效，应通过状态事件确认结果。

`onFileDragDrop` 的 `enter/over/drop.position` 是插件 iframe 视口内 CSS 像素，与 `getBoundingClientRect()` 一致，不加文档滚动距离；`leave.position` 为 `null`。仅 `drop` 提供 `items: { path, name, kind, size }[]` 与逐项 `errors`，目录的 `size` 为 `null`。最多 64 项，超出时整批拒绝；目录不递归，文件内容不会自动读取，也不自动创建文件引用。纯 UI 插件可用现有 `qtools.fs` 流式读取，后台可按路径处理；这些操作继续遵守各自的限制。提示层直接绘制在插件 DOM。两个订阅方法均返回取消函数；`capabilities.events` 可检查事件支持。真实磁盘文件与目录之外的虚拟拖放首版不支持。

`qtools.context.selectPaths(options?, requestOptions?)` 打开原生选择器，返回所选文件或目录的真实绝对路径数组；取消返回 `null`。浏览器 UI 与 Node 后台使用相同接口：

```js
const files = await qtools.context.selectPaths(); // 单个已有文件
const manyFiles = await qtools.context.selectPaths({ multiple: true });
const directories = await qtools.context.selectPaths({ directory: true, multiple: true });
if (directories) {
  const directory = directories[0]; // 可传给 Node 后台或后续文件操作
}
```

`directory` 和 `multiple` 均默认为 `false`。该接口支持协议 v2/v3，Node 后台需要 v3；调用前可用 `(await qtools.capabilities()).methods.includes('context.selectPaths')` 检查宿主。清单中的能力 ID 为 `context.paths.selected`，仅说明用途，不额外申请授权。最多选择 64 项，同一会话同时只允许一个路径选择器。结果为规范化的绝对路径，仍受操作系统权限、宿主受控目录和会话校验；接口不读取文件内容、不受旧文件上下文的 256 MiB 限制，也不创建引用或产生 `host.context` 事件。UI 与 Node SDK 均默认等待 5 分钟，可在第二个参数传入 `signal` 或 `timeoutMs`；取消等待会丢弃后续结果，但原生窗口可能仍需用户关闭。

`qtools.context.selectFiles({})` 与 `selectImage({})` 保留原来的文件上下文格式：`items` 中为 `{ ref, name, size, mimeType }`，不含 `path`。需要通过引用读取文件内容时使用这些接口，需要路径时使用 `selectPaths`。

`qtools.dialog.confirm/select/prompt` 显示宿主对话框；取消分别返回 `false` 或 `null`，同一会话同时只允许一个对话框。UI 端的 `qtools.context.saveFile(options)` 返回 `{ ref, name, path }`，其中 `path` 是真实保存路径；可用 `qtools.context.writeFile(ref, bytesOrChunks)` 分块写入。保存引用绑定当前插件会话，用户取消返回 `null`；UI 分块写入最多 256 MiB，取消或错误会清理未提交的临时文件。

Node 保存接口返回 `{ path, name }`，供 Node `fs`、流和外部程序使用，不经过 UI 分块桥接，因此不受上述 256 MiB 上限限制。直接文件写入的容量、权限、冲突和失败清理由插件及操作系统处理；宿主 RPC 的单条消息与生命周期约束仍然生效。

`qtools.state.register({version:1,snapshot:()=>data,restore:saved=>{data=saved}})` 委托宿主注入桥；恢复必须在返回前完成。返回的函数注销适配器。

Node 使用 `qtools.backend.handle(method, handler)` 注册供 UI 调用的方法；UI 使用 `qtools.backend.invoke(method, params)`。Node 内部直接调用业务函数。`qtools.ready()` 等待初始激活数据，`qtools.onActivate(handler)` 接收后续激活；无界面启动时 `NodeActivation.invocation` 为 `background`，主题可为 `system`，不保证有界面命令 ID。

UI 与后台之间的事件、流、取消、状态查询和生命周期限制见[后台通信指南](../../docs/plugins/backend-events.md)。

动态搜索提供者在 manifest v3 的 `contributes.searchProviders` 声明关键词或正则，并使用 `persistent` Node 后台。Node 通过 `qtools.search.registerProvider(id, { search(query, call), execute(result, call) })` 注册；两个回调的 `call.signal` 支持取消。`search` 返回最多 8 个 `{ id, title, subtitle?, data? }` 执行结果，也可返回 `{ id, title, subtitle?, completion }` 命令补全候选。补全候选只会在主搜索框命令模式中显示，方向键预览、Enter 或点击填入输入框，不会调用 `execute`；`completion` 是不含开头冒号的完整命令正文，不得包含控制字符，且不能同时提供 `data`。执行结果的 `execute` 接收宿主保存的 `{ query, id, data }`；省略结果 `data` 时，执行参数的 `data` 为 `null`，对应 `SearchExecution<D>.data: D | null`。注册返回幂等注销函数，重复注册同一 ID 抛出 `E_CONFLICT`。提供者只会收到命中声明规则的查询，主搜索结果保持宿主生成；旧查询和停用、升级后的结果不能执行。

```js
import { qtools } from '@qtools/plugin-sdk/node';
import { writeFile } from 'node:fs/promises';

qtools.backend.handle('export', async ({ text = '' } = {}) => {
  const target = await qtools.context.saveFile({ suggestedName: 'export.txt' });
  if (!target) return null;
  await writeFile(target.path, text, 'utf8');
  return { name: target.name };
});
qtools.lifecycle.onStop(async () => { /* 关闭本插件的服务器、数据库与活动任务 */ });
qtools.onActivate(activation => { /* 处理后续命令激活 */ });
await qtools.ready(); // Node ESM 允许顶层 await。
```

Node 入口的 transport 由 Qtools 后台 bootstrap 注入到 `globalThis[Symbol.for('qtools.node')]`，插件代码不需要自行建立宿主 IPC。旧 `permissions.query/request` 只返回 `mode: 'unrestricted'`、`enforced: false` 的兼容状态，不授予权限、不创建授权记录，也不阻断调用；新插件无需请求授权。

从仓库根目录运行 `npm run plugin:test`，覆盖浏览器 SDK、Node SDK、后台 bootstrap 和 CLI。仅测试 SDK 包时运行 `npm test --workspace @qtools/plugin-sdk`。
