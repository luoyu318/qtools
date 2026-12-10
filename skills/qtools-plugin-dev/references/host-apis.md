# 宿主与 Node API

本页面向 Qtools 0.4.1 / SDK 0.4.0。精确接口见 [UI 类型](sdk-api.d.ts) 和 [Node 类型](node-api.d.ts)。UI 在 `sandbox="allow-scripts"` 的隔离 iframe 中运行，不带 allow-same-origin，不依赖 localStorage、父页面 DOM、Tauri、CDN、直接 fetch/WebSocket。UI 联网用 SDK，完整 Node 功能放后台。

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

Node 的 `qtools.runtime` 提供 pluginId/version/sessionId/dataPath/nodeVersion。标准 fs、fetch/net、child_process、npm 与原生模块在 Node 后台直接使用；模块需要匹配平台、架构和 Node ABI。

Node 的 qtools.ready() 等待初始激活，onActivate 接收后续激活。NodeActivation 在 UI Activation 的基础上扩展 invocation/theme 的取值：后台启动的 invocation 为 background，theme 可为 system，commandId 可以为空。

storage、clipboard、notifications.show、dialog.confirm/select/prompt、shell.openUrl 使用宿主 RPC。参数示例（在激活后的 async 业务处理函数中）：

```js
await qtools.storage.set('preferences', { compact: true });
await qtools.notifications.show({ title: '完成', message: '处理完成' });
const accepted = await qtools.dialog.confirm({ title: '覆盖草稿？', message: '将替换当前编辑内容。' });
const format = await qtools.dialog.select({ title: '格式', options: [{ id: 'json', label: 'JSON' }] });
const name = await qtools.dialog.prompt({ title: '文件名', defaultValue: 'report' });
```

取消业务对话框分别返回 false/null/null，不申请权限。UI 可用 `qtools.network.request({url,method,headers,body,responseEncoding})`，返回 `{status,headers,data,encoding}`，不是浏览器 Response；Node 没有这个类型包装，直接用标准 fetch/net。UI 的旧 fs/network/process 包装受消息、资源、任务边界约束；需要大流、长任务或完整 Node 行为时使用后台。不要因为当前插件包含旧授权代码就复制到面向 0.4.x 的新插件。

UI/Node 共用 `qtools.context.selectPaths(options?, requestOptions?): Promise<string[] | null>`。options 只有可选布尔字段 directory/multiple，默认均为 false：默认单选已有文件，directory:true 选目录，multiple:true 多选。返回规范化真实绝对路径数组，单选长度 1，用户取消返回 null；最多 64 项，同一会话只能有一个路径选择器。支持 v2/v3，Node 后台需 v3，v1 不支持。先用 `(await qtools.capabilities()).methods.includes('context.selectPaths')` 判断宿主是否实现；能力 ID 为 context.paths.selected，仅说明用途，不申请授权。选择结果仍受会话、宿主受控根目录及操作系统校验。UI 与 Node SDK 均默认等待 5 分钟，可用第二参数 signal/timeoutMs 取消或调整等待；取消会丢弃后续结果，但原生窗口可能仍需用户关闭。

selectPaths 不读取内容、不受文件上下文的 256 MiB 限制，不创建文件引用、不产生 host.context 事件。selectFiles/selectImage 仍返回 items:[{ref,name,size,mimeType}]，不含 path，用于通过 context.readFile/readChunks 读取内容。选择路径后，Node 可直接将结果传给 fs、流或外部程序；不要向日志输出用户选择的完整路径。

UI context.saveFile 返回 {ref,name,path}，path 为真实保存路径，可用 ref 和 context.writeFile 进行便捷分块；Node 类型提供 {path,name}，随后用 fs 流或外部程序写入。两端用户取消均返回 null。

capabilities 仅披露；旧 permissions.query/request 是兼容接口，不申请或创建可阻断操作的授权。调用失败按 error.code 处理参数错误、会话结束、取消、超时、冲突、OS拒绝和资源上限。不要用重复授权来恢复调用。

日志只记录方法和脱敏分类，不收集文件/剪贴板正文、凭据或 HTTP 正文。宿主观察不能完整覆盖直接 Node/native/子进程行为。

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
