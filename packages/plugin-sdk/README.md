# @qtools/plugin-sdk

Qtools 0.2.0 插件 SDK。浏览器普通脚本使用 `runtime.js` 与 `QtoolsPlugin.createQtools()`；打包器使用 `import { createQtools } from '@qtools/plugin-sdk'`。默认在 `qtools:init` 中协商协议，生产插件可以传 `{protocol:'qtools.plugin/2'}` 固定协议。

```js
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/2' });
qtools.on('host.activate', activation => { /* 渲染本次激活 */ });
await qtools.ready();
const capabilities = await qtools.capabilities();
```

调用方法与资源范围见 [开发指南](../../docs/plugins/developer-guide.md)。所有权限都由宿主执行，SDK 中的检查不代表授权。通用 `request` 的 AbortSignal/超时停止本地等待；网络/原生方法会发送任务取消，分块文件包装会关闭具体传输，已经完成的操作无法回滚。

`qtools.state.register({version:1,snapshot:()=>data,restore:saved=>{data=saved}})` 委托宿主注入桥；恢复必须在返回前完成。返回的函数注销适配器。

测试：`node --test packages/plugin-sdk/sdk.node.mjs`。
