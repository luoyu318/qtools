# 插件 UI 与 Node 后台通信

Qtools 0.8.0 增加双向事件和流式调用。协议 v3 且清单声明 `backend` 的插件可以在 UI 界面与 Node 后台之间传递 JSON 数据、调用方法并逐项读取流。UI SDK 使用浏览器入口，后台使用 `@qtools/plugin-sdk/node`。支持情况可通过 `qtools.capabilities()` 查询：UI 检查 `methods` 中的后台方法，以及 `events` 中的 `backend.event`。

## 通信方向

| 调用方 | API | 接收方 | 说明 |
| --- | --- | --- | --- |
| UI | `backend.invoke(method, params)` | Node handler | 请求并等待一个 JSON 结果 |
| UI | `backend.stream(method, params, options)` | Node handler | 逐项消费同步或异步迭代器 |
| UI | `backend.emit(name, data)` | Node `backend.on(name)` | 向后台发送事件 |
| UI | `backend.broadcast(name, data)` | 同一插件的所有就绪 UI 会话 | 不会调用 Node handler |
| Node | `backend.emit(name, data, { sessionId })` | 对应 UI 的 `backend.on(name)` | 单播；省略 `sessionId` 时使用当前激活会话 |
| Node | `backend.broadcast(name, data)` | 同一插件的所有就绪 UI 会话 | 返回宿主成功投递的会话数 |

事件是即时通知，不保存历史、不重放。事件监听器需要先注册，再发起可能触发事件的调用。UI 发出的事件由后台异步派发；发送请求完成不代表监听器业务已经完成。需要确认处理结果时，使用 `backend.invoke()` 并由 handler 返回结果。

## 调用与流

后台先注册可供 UI 调用的方法。宿主内部以 `sessionId` 和每次后台进程内递增的代次绑定 UI 会话；代次由宿主管理，插件无需传递。首次调用、流或事件打开会话，后续消息必须匹配同一代次。关闭会话会取消该会话的调用与流，迟到的调用、事件和旧代次重放均会被拒绝；重新激活插件不会重开已关闭的会话。`BackendCall` 带有调用来源的 UI `sessionId`、任务 `taskId` 与取消用的 `AbortSignal`。

```js
import { qtools } from '@qtools/plugin-sdk/node';

qtools.backend.handle('export', async ({ text }, call) => {
  const result = await createExport(text, { signal: call.signal });
  await qtools.backend.emit('export.progress', { done: true }, { sessionId: call.sessionId });
  return result;
});

qtools.backend.handle('tokens', async function* ({ text }, { signal }) {
  for await (const token of generateTokens(text, { signal })) {
    signal.throwIfAborted();
    yield { token };
  }
});

qtools.backend.on('view.ready', (data, sender) => {
  console.log('Ready from UI session:', sender.sessionId, data);
});
```

UI 端使用 `invoke()` 获取单个结果，或用 `for await` 消费流。`BackendOptions` 支持 `signal`、`timeoutMs` 和调用方指定的 `taskId`。可指定任务 ID 以便从其他 UI 控件取消同一任务。

```js
const offProgress = qtools.backend.on('export.progress', progress => renderProgress(progress));
const exported = await qtools.backend.invoke('export', { text: editor.value });

const controller = new AbortController();
const stream = qtools.backend.stream('tokens', { text: editor.value }, {
  taskId: 'token-generation',
  signal: controller.signal,
});
for await (const item of stream) renderToken(item.token);

// 也可取消一个已知 taskId；结束后移除事件监听。
await qtools.backend.cancel('token-generation');
offProgress();
```

取消会令后台 handler 收到 signal 中止通知并拒绝对应 UI 请求。handler 应把 signal 继续传给网络、文件或子进程工作，并在循环中检查；宿主无法强制停止忽略 signal 的任意 JavaScript 代码及其外部副作用。UI 请求可用 `AbortSignal` 或 `backend.cancel(taskId)` 取消；提前结束流迭代也会请求取消。关闭 UI 会话时，该会话的调用会被取消。取消结果使用 `E_CANCELLED`，取消已结束或不存在的任务返回 `false`。

无界面命令没有 UI 调用方；其 `BackendCall.sessionId` 是 Node 后台内部运行身份，不能作为 UI 单播目标。若命令需要更新界面，应使用 `backend.broadcast()`，或使用仍有效且由插件明确持有的 UI 会话 ID。Node SDK 的 `backend.emit()` 默认目标取自最近一次激活信息；长驻后台、多窗口或无界面命令不应把这个默认值当作命令调用方身份。

## 事件、状态与限制

事件名与任务 ID 最多 80 个 ASCII 字符，首字符必须为字母或数字，后续允许字母、数字、下划线、点、冒号和连字符。事件名不能使用 `host.` 或 `backend.` 前缀。事件数据、方法参数和返回值必须是 JSON 数据；事件和普通 RPC 仍受宿主单消息大小上限约束。

每个后台最多同时处理 128 个调用或流任务，同时最多保留 128 个活动或正在关闭的 UI 通信会话。通道繁忙时，取消通知会等待入队，保留的槽位限制同时等待的取消数量。流每次只拉取一项；单项最大 256 KiB，等待下一项的空闲时间最多 60 秒。超限或空闲过期会结束该流。UI SDK 默认单次请求超时为 15 秒；创建 SDK 时配置的默认 `timeoutMs` 范围为 1 毫秒至 300 秒。后台调用选项中的 `timeoutMs` 会覆盖这项默认值，SDK 当前不单独校验该覆盖值；建议同样使用 1 毫秒至 300 秒。

常见错误码包括：`E_UNSUPPORTED`（后台未声明或方法未注册）、`E_INVALID_PARAMS`（名称、参数或流返回值不合规）、`E_CONFLICT`（任务 ID 重复或同一流并发读取）、`E_CANCELLED`、`E_TIMEOUT`、`E_TOO_LARGE`、`E_RATE_LIMITED` 和 `E_CONTEXT_EXPIRED`（插件会话结束、更新或流已过期）。

`backend.getStatus()` 返回 `pluginId`、`status`、`pid`、`startedAt` 和 `lastError`；状态为 `starting`、`running`、`stopped` 或 `crashed`。查询不会启动后台。插件停用、更新、卸载或 Qtools 退出会停止后台；应通过 Node SDK 的 `lifecycle.onStop()` 关闭插件自建的连接、子进程和其他资源。关闭单个 UI 窗口不会停止持久后台。

更完整的 manifest 与运行生命周期说明见[插件协议](../plugin-protocol.md)和[开发指南](developer-guide.md)。
