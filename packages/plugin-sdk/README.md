# @qtools/plugin-sdk

Qtools 0.4.0 插件 SDK。浏览器普通脚本使用 `runtime.js` 与 `QtoolsPlugin.createQtools()`；打包器使用 `import { createQtools } from '@qtools/plugin-sdk/browser'`。Node 后台使用 `import { qtools } from '@qtools/plugin-sdk/node'` 或 CommonJS 的 `require('@qtools/plugin-sdk/node')`。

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

`qtools.notifications.show({ message, title? })` 发送系统通知；应用内提示仍使用 `qtools.ui.notify(message, title?)`。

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
