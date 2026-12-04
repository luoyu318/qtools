# 宿主 API：按功能读取

精确签名见同目录 `sdk-api.d.ts`。下面是 Qtools 0.2.0 的调用与决策要点，不是自定义协议的实现说明。

## 能力与权限选择

先用 `await qtools.capabilities()` 查询 `methods`。只声明实际使用的权限；清单不等于资源已授权。

| 需求 | 选择 |
| --- | --- |
| 本次明确传入文本 | `context.text`，从 activate/context 事件取得 |
| 本插件偏好 | `storage`，`qtools.storage.get/set/delete` |
| 用户选择文件/图片 | `context.files.selected` / `context.image`，读取会话引用 |
| 系统剪贴板 | 各自的 `clipboard.readText/writeText/readImage/writeImage` |
| HTTP 请求、上传、下载 | `network.request`，精确 origin/method |
| 本机/私网 | 另加 `network.private` 的主机/IP/CIDR/端口范围 |
| 宿主托管凭据 | `credentials.use`，使用凭据 ID |
| 任意磁盘路径 | 独立的 `fs.read/write/delete/watch` 和对应范围 |
| UNC 共享 | 文件权限外再加 `fs.network` 主机范围 |
| 打开网页、通知、调尺寸 | `shell.openUrl` / `ui.notify` / `ui.resize` |
| 当前用户权限的本机程序 | `process.execute` 的可信模式 |

授权示例应由与业务相关的按钮/操作触发：

```js
const grant = await qtools.permissions.request({
  permission: 'network.request',
  scope: {
    kind: 'origins', origins: ['https://api.example.com'],
    methods: ['GET'], allowHttp: false
  },
  lifetime: 'session'
});
const { grants } = await qtools.permissions.query();
```

有效期是 `once` / `session` / `persistent`，缺少业务理由时选窄范围、短期限。用户可以修改最终范围，以实际 grant 为准。包更新后高权限需重新授权。`once` 的一个分块操作可持续到该传输结束；不能假定下一次操作仍有权。

拒绝/过期/撤销后停止依赖旧授权的操作，让用户决定是否重试；不循环申请。回调与异步按钮中的 Promise 都要处理，界面显示 `error.code` 和可读提示。`E_CONFLICT` 要重新读取/确认，`E_SUSPENDED` 等恢复后重试，`E_CANCELLED/E_TIMEOUT` 不代表已完成的副作用被回滚。

## 文本、文件和图片上下文

先注册 `host.activate` 和 `host.context`。仅使用明确传入的上下文；不能假定激活消息带有全部剪贴板或文件。

```js
const context = await qtools.context.selectFiles({});
if (context?.kind === 'files') {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  for await (const bytes of qtools.context.readChunks(context.items[0].ref)) {
    text += decoder.decode(bytes, { stream: true });
    // 另外按业务设置合理总大小上限，避免无限积累内存。
  }
  text += decoder.decode();
  // 交给业务解析；取消选择时 context 为 null。
}
```

使用流式 `TextDecoder`，多字节字符可能跨块。会话引用 `ref` 不是路径，不能传给 `fs.read` 或持久保存后下次复用。`readChunks` 在 EOF、异常或提前退出时释放引用；手写 `readFile` 循环须在 finally 调用 `closeFile({ref})`。选文件只授予所选内容的引用读取，不授予任意路径访问。

`context.selectImage({})` 和 `clipboard.readImage()` 返回图片引用上下文。文件/图片上下文加入会触发 `host.context`；不要因选择器返回和事件都到达而把同一内容重复追加。

0.2.0 的选择器取消还可能发出 `host.context: null`，虽然该版本 SDK 事件类型只写了 Context。事件处理器也应先判空（如 `if (!context) return`），保留现有内容，再按 kind 分支；不能只检查 selectFiles 的返回值。

剪贴板使用 `qtools.clipboard.readText()` / `writeText(text)`；图片写入用 `{dataBase64}` 或 `{ref}`。直接写入图片的 base64 最多 200 KiB encoded；大图优先引用。只在声明及授权允许的功能里读写。

## 存储、生命周期和窗口状态

`qtools.storage.get('preferences')` 返回 JSON 或 null；`set(key, value)` 和 `delete(key)` 仅作用于本插件。单项值最多 64 KiB、插件存储总量 1 MiB，不是大文件备份空间。不要用 localStorage 代替；宿主 iframe 是 opaque origin。

`host.themeChanged` 给出实际 `light/dark`。暂停昂贵任务用 `host.suspend`，恢复用 `host.resume`；`host.permissionsChanged` 后刷新授权状态，`host.dispose` 时清理自有定时器、watcher 和监听。`qtools.on` 返回注销函数；SDK 会在宿主 dispose 时关闭通道。

复杂状态在脚本初始化期间注册，确保宿主恢复时适配器已可用：

```js
const unregisterState = qtools.state.register({
  version: 1,
  snapshot: () => ({ text: editor.value, mode: currentMode }),
  restore: async saved => {
    editor.value = saved.text;
    currentMode = saved.mode;
    await renderModel();
  }
});
```

快照为有限 JSON，不放 DOM、函数、循环对象、秘密或活跃资源句柄。`restore` 返回前完成恢复。宿主在恢复成功后转移窗口所有权，不能依赖 JS 堆跨窗口存活。普通表单有自动迁移；自定义编辑器、复杂模型或额外 UI 状态使用适配器。

完整快照封装后的 UTF-8 JSON 最多 256 KiB，须计入 JSON 转义及宿主封装的余量，不能按字符数判断。文本/文件工具应合理限制可迁移内容或清楚说明超限时只能保留原窗口；不要承诺任意大内容都能分离，也不要偷偷把大正文写进存储来绕过上限。

异步加载 storage 或激活上下文时，不要在其晚到时覆盖已恢复的编辑状态；明确区分首次输入、偏好和快照恢复。

## 联网、上传、下载与凭据

```js
const controller = new AbortController();
const response = await qtools.network.request({
  url: 'https://api.example.com/status', method: 'GET',
  responseEncoding: 'utf8', timeoutMs: 10000
}, { signal: controller.signal });
if (response.status < 200 || response.status >= 300) {
  // HTTP 错误状态仍是响应，传输/权限错误才抛异常。
}
const body = response.data;
```

origin 包括协议、主机、端口；HTTP 需 `allowHttp:true`，本机/私网另需 `network.private`，例如 `{hosts:['127.0.0.1'],ports:[8080]}`。`{kind:'all-public',methods:[...]}` 仍不包含内网。

小正文请求/响应上限 64 KiB；大响应用 `network.downloadChunks(params, {signal})`。原始 download 返回临时传输引用，不是磁盘文件；保存时另需 fs.write。上传调用 `network.upload({url,method:'POST',path,...},{signal})`，同时需要来源 fs.read 和目标 network.request。文件读取加联网意味着可外传数据，用途应据实说明。

请求不继承浏览器 cookie，不能设置 Cookie/Host/连接或代理控制头。SDK 传入 AbortSignal 时发送实际任务取消；普通 `request` Promise 超时本身不回滚操作。使用 SDK 包装而非手造传输协议。

密钥由用户在 Qtools 设置中录入，绑定包哈希、凭据 ID 与 HTTPS origin。声明 `credentials.use` 并申请 `{credentialIds:['service']}`，网络调用传 `credentialId:'service'`。不硬编码、索要或尝试读取原始密钥，不把响应正文写入诊断。

## 任意路径文件与 watcher

普通路径授权：

```js
await qtools.permissions.request({
  permission: 'fs.read',
  scope: { kind: 'paths', paths: ['D:\\Reports'], recursive: true },
  lifetime: 'session'
});
const { data, version } = await qtools.fs.read({
  path: 'D:\\Reports\\input.txt', encoding: 'utf8'
});
// 覆盖另需 write 授权，并把已读版本传给 expectedVersion。
```

路径来自用户选择/配置，不固定为开发机路径。read、write、delete、watch 独立申请。仅在用户需求确实要求跨盘任意文件时使用 `{kind:'all-user-accessible',includeRemovable:false}`；移动介质要显式包括，UNC 还需要 fs.network。此范围仍受 Windows ACL/文件锁和宿主控制区排除约束，不提权。

小读写使用 `fs.read/write`；大文件使用 `fs.readChunks(path,{signal})` 和 `fs.writeChunks(path,chunks,{signal,expectedVersion,createNew})`。单块 64 KiB、总传输最多 256 MiB。写入会先暂存再提交；失败保留原文件。新文件默认考虑 `createNew:true`，基于旧内容覆盖使用 `expectedVersion`。

`fs.move({path,destination,...})` 要求来源 delete + 目标 write，不覆盖已有目标。`fs.delete({path,...})` 默认回收站，永久/递归有额外宿主确认；测试只操作明确的测试文件，不把用户文件用作破坏性夹具。

`fs.watch({path,recursive?})` 返回 watchId；使用 `fs.poll({watchId})` 取事件，结束时 `fs.unwatch({watchId})`。不要写无间隔轮询，暂停/撤权/销毁时清理。

宿主拒绝设备路径、ADS、junction/reparse、符号链接和危险硬链接等情况。提示选用普通真实路径，不改变路径拼写来绕过限制。

## 可信原生执行

```js
const controller = new AbortController();
await qtools.permissions.request({
  permission: 'process.execute',
  scope: {
    executable: executablePath,
    args: ['--version'], trusted: true
  },
  lifetime: 'once'
});
const result = await qtools.process.execute({
  executable: executablePath, args: ['--version'], timeoutMs: 10000
}, { signal: controller.signal });
```

用户触发后宿主展示实际 exe/hash/argv/cwd/输入与信任后果。参数传字符串数组，不拼接 shell 命令；解释器也属于需要信任的 exe。安装和激活时不自动执行。

程序拥有当前用户权限；cwd、argv、Job 清理和超时不构成系统沙箱。输出每路 64 KiB，超时 100–120000 ms；结果含 exitCode/stdout/stderr/durationMs。取消无法撤回它已经完成的外部操作。

## 通知、窗口与诊断

- `qtools.ui.notify(message,title?)`：正文 1–240 字符、标题最多 64 字符；没有 `level` 参数。
- `qtools.ui.resize({width,height})`：同时传宽高，360–1600 × 240–1200。
- `qtools.shell.openUrl(url)`：完整 HTTP/HTTPS URL，另有权限与宿主确认，不接受系统协议或命令行。
- `qtools.diagnostics.report({kind:'error',name:'TypeError'})`：只报告分类元数据；不记录文件/剪贴板/HTTP 正文、token 或查询串。
