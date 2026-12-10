# 宿主与 Node API

UI 在隔离 iframe 中运行，使用 @qtools/plugin-sdk/browser 或 runtime.js。Node 后台使用 @qtools/plugin-sdk/node，宿主通过 globalThis[Symbol.for('qtools.node')] 注入 transport。无需插件自己连接 IPC。

Node: qtools.backend.handle(method,handler)、lifecycle.onStop(handler)、onActivate(handler)、runtime（pluginId/version/sessionId/dataPath/nodeVersion）。UI: await qtools.backend.invoke(method,params)。标准 fs、fetch/net、child_process、npm 与原生模块在 Node 后台直接使用；模块需要匹配平台、架构和 Node ABI。

Node 内部直接调用业务函数；backend.invoke 只提供给 UI。qtools.ready() 等待初始激活，onActivate 接收后续激活。NodeActivation 扩展 UI 的 Activation：后台启动的 invocation 为 background，theme 可为 system，commandId 可以为空。

storage、clipboard、notifications.show、dialog.confirm/select/prompt、shell.openUrl 使用宿主 RPC。UI context.saveFile 返回 {ref,name}，用 context.writeFile 进行便捷分块；Node 返回 {path,name}，随后用 fs 流或外部程序写入。

capabilities 仅披露；旧 permissions.query/request 是兼容接口，不申请或创建可阻断操作的授权。调用失败按 error.code 处理参数错误、会话结束、取消、超时、冲突、OS拒绝和资源上限。不要用重复授权来恢复调用。

日志只记录方法和脱敏分类，不收集文件/剪贴板正文、凭据或 HTTP 正文。宿主观察不能完整覆盖直接 Node/native/子进程行为。
