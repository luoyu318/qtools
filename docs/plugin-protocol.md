# Qtools 插件协议

本文记录 Qtools 0.4.0 当前实现的插件合同。Qtools 使用自己的清单、浏览器消息桥和 Node 后台通道；清单中的 `capabilities`/`permissions` 是用途说明和界面审计输入，不是运行时授权开关。宿主仍会检查插件会话、窗口所有权、参数、任务取消、操作系统错误、数据根目录和传输上限。

## 版本

| 清单 | 浏览器协议 | 用途 | 状态 |
| --- | --- | --- | --- |
| `manifestVersion: 1` | `qtools.plugin/1` | 早期 UI 插件和基础文本/存储能力 | 兼容加载 |
| `manifestVersion: 2` | `qtools.plugin/2` | 旧 UI 插件的文件、网络和上下文扩展 | 兼容加载 |
| `manifestVersion: 3` | `qtools.plugin/3` | 当前 UI、混合和无界面 Node 插件 | 新插件默认版本 |

清单版本、浏览器协议版本和宿主版本是分别校验的约束。未知版本必须拒绝；不得把新清单静默解释成旧合同。v1/v2 的 `permissions` 字段继续被读取以保持旧包可安装，但不会恢复旧的审批面板或声明缺失拦截。v3 使用 `capabilities: [{id, reason}]`；宿主面板展示声明能力、实际调用计数和来源（UI/Node），而不会把声明当作调用许可。

对应结构见 [v1 Schema](schemas/qtools-plugin-v1.schema.json)、[v2 Schema](schemas/qtools-plugin-v2.schema.json) 和 [v3 Schema](schemas/qtools-plugin-v3.schema.json)。精确浏览器类型见 [SDK 类型](../packages/plugin-sdk/index.d.ts)，Node 帧类型见 [v3 类型](plugin-protocol-v3.d.ts)。

## 清单和归档

v3 插件可以是三种形态：只有 `entry` 的 UI 插件、同时声明 `entry` 与 `backend` 的混合插件，或省略 `entry`、使用空 `contributes.commands` 的无界面后台插件。`backend` 必须是包内 `.mjs`、`.cjs` 或 `.js` 文件；`lifecycle` 为 `on-demand` 或 `persistent`，持久后台必须有 `backend`。

```json
{
  "manifestVersion": 3,
  "id": "dev.example.text-tool",
  "version": "0.1.0",
  "name": "文本工具",
  "engines": { "qtools": ">=0.4.0, <1.0.0", "node": ">=24.0.0, <25.0.0" },
  "entry": "dist/index.html",
  "backend": "backend/index.mjs",
  "lifecycle": "on-demand",
  "capabilities": [
    { "id": "context.text", "reason": "处理用户明确传入的文本" },
    { "id": "storage", "reason": "保存插件自己的偏好" }
  ],
  "contributes": { "commands": [{ "id": "main", "title": "文本工具", "keywords": ["text"] }] }
}
```

`.qplugin` 是固定排序和固定时间戳的 ZIP。归档必须有 `manifest.json`；包内路径拒绝绝对路径、反斜线、冒号、设备名、符号链接、路径穿越、大小写冲突及尾点/空格。当前预算为压缩包 256 MiB、解压后 1 GiB、单文件 256 MiB、最多 32768 个文件、manifest 128 KiB。v3 会纳入 backend 目录、声明的 resources、package.json/lockfile、LICENSE/NOTICE 及递归生产依赖；开发依赖不会交付。用户机器不执行 npm install。

插件图标是包内文件路径（例如 `dist/icon.png` 或 `assets/icon.svg`），不接受远程 URL 或 data URL。读取上限为 512 KiB；图标读取失败使用默认图标，不影响插件安装。

## UI 桥接

UI 在不含 `allow-same-origin` 的 sandbox iframe 中运行，通过宿主发送的专属 `MessagePort` 通信。UI 不直接访问 Tauri、父页面 DOM、其他插件、Node `require` 或任意浏览器网络；网络、文件和系统操作使用 SDK 的宿主 API。

握手消息为 `{type: "qtools:init", protocol}`，插件验证协议后发送 `plugin.ready`。请求使用严格递增的十进制字符串 ID，响应为 `{protocol,id,ok,result}` 或 `{protocol,id,ok:false,error:{code,message}}`。普通 JSON 参数最大 256 KiB；文件、下载和保存使用有范围校验的引用与分块接口，单次传输最大 256 MiB，分块通常为 64 KiB。

UI 通过 `qtools.ready()` 等待初始激活，使用 `host.activate`、`host.context`、`host.themeChanged`、`host.suspend`、`host.resume`、`host.dispose` 等事件。`qtools.state.register()` 将有限 JSON 状态交给宿主保存和恢复；不要把凭据、句柄、函数或活动任务放进快照。

## Node 后台通道

v3 Node 后台由宿主启动随应用交付的 Node 24 运行时。宿主生成随机认证令牌和随机命名管道名，通过环境变量传给 bootstrap；通道是带 LF 结束符的 UTF-8 JSON 行协议，每帧最多 1 MiB，宿主最多并发处理 128 个后台请求。每个后台帧都必须带认证令牌，认证失败或帧超限会关闭通道。

Node bootstrap 先连接、等待 `init` 帧、设置初始 `NodeActivation`，再加载 ESM/CJS 入口并发送 `ready`。入口也可以使用顶层 `await qtools.ready()`。后台启动的 `invocation` 为 `background`，主题可为 `system`，`commandId` 为空。后续 `activate` 帧按顺序交给 `qtools.onActivate`；停止时宿主发送 `stop`，随后执行 `lifecycle.onStop` 并清理进程树、日志和未完成调用。

```js
// ESM
import { qtools } from '@qtools/plugin-sdk/node';
qtools.backend.handle('length', ({ text }) => ({ length: text.length }));
qtools.onActivate(activation => { /* invocation 可为 background */ });
qtools.lifecycle.onStop(async () => { /* 关闭服务器、数据库和文件句柄 */ });
```

```js
// CommonJS；与 ESM 入口共享同一个宿主 transport
const { qtools } = require('@qtools/plugin-sdk/node');
```

Node 后台直接使用标准 `fs`、`fetch`/`net`、`child_process`、npm 生产依赖和原生 `.node` 模块。原生模块必须在目标平台、架构和 Node ABI 上准备；Windows ACL、UAC、系统策略及当前用户权限仍然有效。Node 内部通过普通函数调用自己的 handler；`backend.invoke` 只属于 UI 调用后台 handler。

## API、能力和审计

UI 与 Node 共用 storage、clipboard、notifications、dialog、shell、文件/网络任务和诊断 API；完整签名以 SDK 类型为准。`qtools.capabilities()` 返回宿主支持的方法、能力摘要和限额。`permissions.query/request` 只作为旧客户端的兼容接口，不建立新的审批或阻断流程。

`context.selectPaths` 为 v2/v3 插件提供原生路径选择，UI 和 Node 共用此路由。SDK 签名为 `qtools.context.selectPaths(options?, requestOptions?): Promise<string[] | null>`；`options` 的 `directory`、`multiple` 均为可选布尔值，默认 `false`，分别表示选择目录和允许多选。成功返回所选文件或目录的规范化真实绝对路径数组，单选结果长度为 1，用户取消返回 `null`；v1 返回 `E_UNSUPPORTED`。最多选择 64 项，同一会话同时只允许一个路径选择器。该方法列在 `plugin.capabilities.methods` 中，审计能力归为 `context.paths.selected`；声明此能力不授予或限制调用。宿主仍检查会话、选择结果与受控根目录及操作系统错误。

路径选择不读取文件内容，不受文件上下文的 256 MiB 限制，不建立资源引用，也不触发 `host.context`。原有 `context.selectFiles` / `context.selectImage` 保持返回 `{kind,source,items}`，`items` 只有 `{ref,name,size,mimeType}`，不包含真实路径。UI 与 Node SDK 将 `context.selectPaths` 作为可取消任务发送，使用 `tasks.abort` 关联任务 ID，默认等待 5 分钟；用户关闭选择器返回 `null`，通过 `AbortSignal` 取消则按取消错误处理并丢弃后续结果，原生窗口可能仍需用户关闭。

`context.saveFile` 的实际宿主结果为 `{ref,name,path}`：UI SDK 同步声明此结构，并可使用 `ref` 进行分块写入；Node SDK 提供 `{path,name}` 类型，供标准文件流与外部程序使用。`path` 是真实保存路径，取消返回 `null`。

每次经过宿主 API 路由的调用会生成脱敏审计事件，包含能力、方法、来源、结果码、时间和计数。面板可以显示声明与实际宿主调用的差异。Node 直接使用 fs、网络库、原生模块或子进程的内部行为不经过宿主 API 路由，因此不能被该审计完整覆盖；日志不得记录文件/剪贴板正文、凭据、HTTP body 或完整环境变量。

能力说明不会授予任意路径、任意公网或任意程序权限。宿主仍校验会话身份、受控数据根目录、参数、任务取消、资源引用、网络连接状态和操作系统返回的错误；原生程序和 Node 代码以当前用户身份运行。

## 生命周期和兼容

启用、停用、更新、卸载和应用退出都会停止关联后台及其后代进程；`persistent` 后台在应用启动和插件重新启用时恢复。UI-only 插件不会启动 Node。后台崩溃会进入 `crashed` 状态并保留脱敏错误，面板可请求停止或重启。

v1/v2 UI 插件继续使用各自协议和静态入口；它们不获得 v3 Node 后台合同。新项目请使用 CLI 的 v3 `ui`、`hybrid` 或 `node` 模板，并按照 [开发指南](plugins/developer-guide.md) 安装本地 SDK/CLI 包、构建、校验和打包。真实 Windows 宿主安装、后台生命周期、系统对话框、原生模块和窗口迁移仍需桌面验收；浏览器 mock、单元测试和 `dev --once` 只验证工具链与预览。
