# 宿主与 Node API

UI 在隔离 iframe 中运行，使用 @qtools/plugin-sdk/browser 或 runtime.js。Node 后台使用 @qtools/plugin-sdk/node，宿主通过 globalThis[Symbol.for('qtools.node')] 注入 transport。无需插件自己连接 IPC。

Node: qtools.backend.handle(method,handler)、lifecycle.onStop(handler)、onActivate(handler)、runtime（pluginId/version/sessionId/dataPath/nodeVersion）。UI: await qtools.backend.invoke(method,params)。标准 fs、fetch/net、child_process、npm 与原生模块在 Node 后台直接使用；模块需要匹配平台、架构和 Node ABI。

Node 内部直接调用业务函数；backend.invoke 只提供给 UI。qtools.ready() 等待初始激活，onActivate 接收后续激活。NodeActivation 扩展 UI 的 Activation：后台启动的 invocation 为 background，theme 可为 system，commandId 可以为空。

storage、clipboard、notifications.show、dialog.confirm/select/prompt、shell.openUrl 使用宿主 RPC。

UI/Node 共用 `qtools.context.selectPaths(options?, requestOptions?): Promise<string[] | null>`。options 只有可选布尔字段 directory/multiple，默认均为 false：默认单选已有文件，directory:true 选目录，multiple:true 多选。返回规范化真实绝对路径数组，单选长度 1，用户取消返回 null；最多 64 项，同一会话只能有一个路径选择器。支持 v2/v3，Node 后台需 v3，v1 不支持。先用 `(await qtools.capabilities()).methods.includes('context.selectPaths')` 判断宿主是否实现；能力 ID 为 context.paths.selected，仅说明用途，不申请授权。选择结果仍受会话、宿主受控根目录及操作系统校验。UI 与 Node SDK 均默认等待 5 分钟，可用第二参数 signal/timeoutMs 取消或调整等待；取消会丢弃后续结果，但原生窗口可能仍需用户关闭。

selectPaths 不读取内容、不受文件上下文的 256 MiB 限制，不创建文件引用、不产生 host.context 事件。selectFiles/selectImage 仍返回 items:[{ref,name,size,mimeType}]，不含 path，用于通过 context.readFile/readChunks 读取内容。选择路径后，Node 可直接将结果传给 fs、流或外部程序；不要向日志输出用户选择的完整路径。

UI context.saveFile 返回 {ref,name,path}，path 为真实保存路径，可用 ref 和 context.writeFile 进行便捷分块；Node 类型提供 {path,name}，随后用 fs 流或外部程序写入。两端用户取消均返回 null。

capabilities 仅披露；旧 permissions.query/request 是兼容接口，不申请或创建可阻断操作的授权。调用失败按 error.code 处理参数错误、会话结束、取消、超时、冲突、OS拒绝和资源上限。不要用重复授权来恢复调用。

日志只记录方法和脱敏分类，不收集文件/剪贴板正文、凭据或 HTTP 正文。宿主观察不能完整覆盖直接 Node/native/子进程行为。
