# Qtools 插件开发指南

适用：Qtools 0.2.0 / Windows。新增插件采用 manifest v2 与 `qtools.plugin/2`；Base64 保留 v1 验证兼容。完整实施目标见 [开发方案](../plugin-development-plan.md)，本轮验收状态见 [任务清单](../plugin-development-tasks.md)。本指南描述接口与使用方式，最终交付验收以任务清单的证据为准。

## 让 agent 开发插件

仓库提供 [qtools-plugin-dev skill](../../skills/qtools-plugin-dev/SKILL.md)，包含按需读取的开发指引、SDK 类型、清单 Schema，以及可在仓库外安装的 SDK/CLI 压缩包。将整个 `skills/qtools-plugin-dev/` 目录放入 agent 支持的技能目录；Codex 默认使用 `~/.codex/skills/`（设置了 `CODEX_HOME` 时使用其下的 `skills/`）。

可直接向 agent 提出需求，例如：

```text
使用 $qtools-plugin-dev 开发一个 JSON 格式化插件，支持选择文件导入、保存缩进偏好，
切换独立窗口后保留内容。交付源码、业务测试、可安装的 .qplugin 和 SHA-256。
```

技能会区分浏览器模拟、插件自身测试与真实宿主验收；未具备 Windows 宿主环境时会明确列出未验证项。技能的工具链版本与本指南同为 0.2.0，更新平台时须同步工具包和接口快照。

## 从空目录开始

在 Qtools 仓库根目录运行：

```powershell
npm ci
npm run plugin -- init ../my-plugin --id dev.example.my-plugin --name 我的插件
npm run plugin -- test ../my-plugin
npm run plugin -- validate ../my-plugin
npm run plugin -- dev ../my-plugin
npm run plugin -- pack ../my-plugin --out ../my-plugin.qplugin
```

`init` 要求空目录，生成清单、进入 Git 的 `src/`、SDK 普通脚本、测试和本地 npm scripts。`build`、`validate` 和 `pack` 都先从 `src/` 生成 `dist/`。模板的 npm scripts 指向当前 checkout 中 CLI；向其他开发者分发源码时，将 CLI 作为开发依赖安装并替换为 `qtools-plugin` 命令，或使用上述仓库命令。

本轮同时交付 SDK/CLI 的本地 npm 压缩包，尚未发布公共 npm registry。离开仓库也可安装使用（把下列路径替换为交付文件的实际位置）：

```powershell
npm install --save-dev D:/Downloads/qtools-plugin-sdk-0.2.0.tgz D:/Downloads/qtools-plugin-0.2.0.tgz
npx --no-install qtools-plugin init ./my-plugin --id dev.example.my-plugin
cd my-plugin
npm test
npm run validate
npm run pack
```

CLI 按依赖解析 SDK，不依赖两个包在源码仓库中的相邻位置。生成的 npm scripts 指向此次安装的 CLI；移动项目或交给其他开发者时，需在目标环境安装开发工具并使用其命令。仓库的 `node scripts/verify-plugin-tooling-package.cjs` 实际打包、在仓库外安装两个压缩包，再通过生成项目的测试、校验、开发预览与打包。

`dev` 是需要开发者主动执行的本机预览，默认随机端口，只监听 `127.0.0.1`，修改源码会重新校验和打包。浏览器预览模拟插件存储和通知，高权限 API 返回 `E_UNSUPPORTED`。下载生成的 `.qplugin`，在 Qtools 设置 → 插件中检查身份、命令、权限后安装，才可测试真实授权、文件、联网和原生执行。预览的 mock 不构成宿主验收。

安装后从搜索框查找命令标题或关键词。代码不会参与每次键入的搜索；只有明确选择命令后才创建插件会话。文件/图片可由插件工具栏或 SDK 的宿主选择器明确加入活动会话；不要假定系统剪贴板中的所有内容都会自动提供给插件。

## 目录与清单

```text
my-plugin/
  manifest.json
  package.json
  README.md
  plugin.test.mjs
  src/
    index.html
    qtools-sdk.js
    plugin.js
    plugin.css
  dist/                         # 构建产物，通常忽略
```

```json
{
  "manifestVersion": 2,
  "id": "dev.example.my-plugin",
  "version": "0.1.0",
  "name": "我的插件",
  "engines": { "qtools": ">=0.2.0, <1.0.0" },
  "entry": "dist/index.html",
  "contributes": {
    "commands": [{
      "id": "main",
      "title": "我的插件",
      "keywords": ["my-plugin", "示例"],
      "accepts": { "textMimeTypes": ["text/plain"] }
    }]
  },
  "permissions": [
    { "id": "context.text", "reason": "读取用户明确选择此命令时交给插件的文本" },
    { "id": "storage", "reason": "保存此插件自己的编辑偏好，不访问其他插件数据" }
  ]
}
```

清单字段不接收未知属性。插件 ID 使用小写反向域名，命令 ID 使用稳定小写短 ID；版本严格遵循 SemVer，`engines.qtools` 使用 Rust semver 兼容的逗号分隔比较条件。包内路径为相对 ASCII 路径，禁止设备名、反斜线、冒号、`.`/`..`、绝对路径、符号链接和大小写冲突。

限制：包压缩后 25 MiB、解压后 20 MiB、最多 256 文件、单文件 4 MiB；manifest 128 KiB。CLI 校验入口和 HTML 静态资源引用，阻止外链脚本/样式等会被宿主 CSP 拦截的资源。ZIP 固定条目顺序与时间戳，输出 SHA-256；相同输入应生成字节相同的包。

Schema：[v1](../schemas/qtools-plugin-v1.schema.json)、[v2](../schemas/qtools-plugin-v2.schema.json)。Schema 校验结构，CLI 和 Rust 继续做资源、重复 ID、权限关联和兼容性检查。类型以 [SDK 声明](../../packages/plugin-sdk/index.d.ts) 为准；[v1 合约](../plugin-protocol-v1.d.ts) 仅包含旧能力。

## 插件图标

manifest v1、v2 都可通过可选的 `icon` 字段声明插件图标。在 `manifest.json` 的现有对象中增加：

```json
"icon": "dist/icon.png"
```

将图片放在 `src/icon.png`，CLI 的 `build`、`validate` 和 `pack` 会把它复制到 `dist/icon.png` 并打包。`init` 默认不生成图标文件或 `icon` 字段，按需添加。也可以把图片放在插件根目录或其子目录，例如 `assets/icon.png`，然后声明 `"icon": "assets/icon.png"`；CLI 会单独把声明的图标纳入包内。

`icon` 必须是包内相对文件路径，不能填写网络 URL、data URL、绝对路径或 emoji。声明的文件必须存在，并遵守上面的包路径与归档限制。图标为插件级配置，该插件的所有命令共用，不支持在命令中另设 `icon`。显示图标无需申请额外权限。

宿主显示 PNG、JPEG、GIF、WebP、ICO 和 SVG 图标，读取上限为 512 KiB。建议使用 128 × 128 或 256 × 256 的正方形图片；尺寸不是清单的强制条件。SVG 应使用自包含图形，不依赖脚本或外链图片、样式、字体。

安装后的图标会显示在插件管理列表、详情页、搜索结果、历史记录和插件窗口标题栏。未声明图标、安装后读取失败、超过显示上限、内容无法识别或图片加载失败时显示默认图标；不可显示的图片不会让插件安装失败。清单引用缺失文件或不安全路径仍会被 CLI 和安装器拒绝。图标随插件包更新，按正常版本升级流程重新打包安装即可。

插件页面也可通过相对路径加载包内图片。例如在 `src/index.html` 中写 `<img src="./icon.svg" alt="">`，并提供 `src/icon.svg`，构建后会对应 `dist/index.html` 与 `dist/icon.svg`。桌面宿主和开发预览均按图片类型返回 SVG、PNG、JPEG、GIF、WebP、ICO、BMP、AVIF，图片内容保持原样；无需为包内图片声明额外权限。页面图片受单文件 4 MiB 的包资源限制，清单图标另受上述 512 KiB 显示上限限制。

## 初始化、事件与请求

```html
<script src="./qtools-sdk.js"></script>
<script src="./plugin.js"></script>
```

```js
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/2' });
const off = qtools.on('host.activate', activation => {
  const text = activation.context?.kind === 'text'
    ? activation.context.text : activation.query;
  document.querySelector('#editor').value = text;
});
await qtools.ready();
const capabilities = await qtools.capabilities();
if (!capabilities.methods.includes('network.request')) {
  // 给出可读提示，不发送宿主不支持的请求。
}
```

SDK 使用普通脚本以兼容不带 `allow-same-origin` 的 iframe；使用打包器时也可从 `@qtools/plugin-sdk` 导入。初始化只接受父窗口一次性的专属 MessagePort，并校验协议。不要在插件内导入 Tauri 或访问父窗口 DOM。

非 ready RPC 请求编号为严格递增正整数的十进制字符串，例如 `"1"`、`"2"`；不能使用 `"request-1"`。每次新 iframe 拥有新的序列，宿主按窗口/会话所有权拒绝旧通道。请求 params 必须为 JSON 对象，最大 256 KiB。v1 限 60 次/分钟，v2 为分块能力使用更高的宿主限流值，通过 `capabilities` 查询。

```js
await qtools.request('storage.set', { key: 'preferences', value: { compact: true } });
```

成功响应：`{protocol,id,ok:true,result}`；失败：`{protocol,id,ok:false,error:{code,message}}`。SDK 抛出带 `.code` 的 `QtoolsError`。Promise 超时与 AbortSignal 会清理本地等待；网络/原生包装另外发送真实任务取消，分块包装在失败或迭代提前结束时关闭资源。已经完成的操作不会回滚。

| 事件 | 含义 |
| --- | --- |
| `host.activate` | 本次命令、搜索词、明确选择的上下文、实际主题 |
| `host.context` | 用户明确给活动会话加入新文本/文件/图片 |
| `host.themeChanged` | 实际 `light`/`dark` 与强调色变化 |
| `host.suspend` / `host.resume` | 窗口或面板暂停/恢复，可停止昂贵渲染 |
| `host.permissionsChanged` | 授权范围变化，刷新状态并停止依赖旧权限的工作 |
| `host.dispose` | 会话结束，SDK 拒绝待完成请求并关闭连接 |

`on` 返回注销函数。插件自身销毁时调用 `off()`；可调用 `qtools.dispose()` 释放 SDK。窗口迁移由宿主处理，不要另外创建浏览器窗口。

## 授权中心与有效期

清单声明不代表已批准。`permissions.request` 只是把申请交给 Qtools 自有对话框，最终资源与期限由用户确认，Rust 每次检查。设置中的开关决定能力是否开放；资源授权进一步决定能访问哪里。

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

`once` 对一次实际操作生效；一个分块传输持有一次操作的授权直到结束。`session` 随当前会话结束，`persistent` 保存到后续启动。记录绑定插件 ID、包哈希、范围、有效期、revision；代码更新后不能沿用旧包的高权限。返回的 `grant` 记录反映用户批准的真实范围，不能假定与申请值相同。

设置 → 插件 → 权限中心可查看范围、到期时间、任务并撤销。撤权检查发生于新操作、读取/输出块和提交前，关闭监视与传输；已读取内容、已完成写入和已发出的网络数据无法收回。

## 联网、上传、下载与密钥

```js
const controller = new AbortController();
const response = await qtools.network.request({
  url: 'https://api.example.com/status',
  method: 'GET',
  responseEncoding: 'utf8',
  timeoutMs: 10000
}, { signal: controller.signal });
console.log(response.status); // response.data 是正文；不要把敏感正文写进诊断。
```

`network.request` 支持 `url`、`method`、`headers`、字符串 `body`、请求 `encoding`、`responseEncoding`、`timeoutMs`、`credentialId`、`taskId`。返回 `{status,headers,data,encoding}`。小请求/响应正文上限 64 KiB；二进制使用 base64。超时 100–120000 ms。禁止设置 Cookie、Host、连接控制与代理相关头；不会继承浏览器 cookies，broker 不自动走代理。

origin 包括协议、主机和端口。`https://example.com` 不授权 `http://example.com` 或其他端口。私网/本机还需要 `network.private`：`{hosts:['127.0.0.1'],ports:[8080]}`，也可明确 IP/CIDR；明文 HTTP 要在 `network.request` 范围上勾选 `allowHttp`。高级 `{kind:'all-public',methods:[...]}` 开放所有公网，仍不自动开放内网。

宿主验证每一跳、DNS 结果与实际连接地址；重定向最多 5 次。跨来源不会携带受保护凭据，上传不自动重放重定向。HTTP 状态（如 404）作为响应返回，传输/DNS/权限错误通过异常返回。

```js
// 上传需要同时授权该文件的 fs.read 和目标的 network.request。
await qtools.network.upload({
  url: 'https://api.example.com/upload', method: 'POST',
  path: 'D:\\Test\\report.bin', responseEncoding: 'utf8'
}, { signal: controller.signal });

// 下载存入宿主临时传输，按块读取；并不会直接写入任意磁盘路径。
let size = 0;
for await (const chunk of qtools.network.downloadChunks({
  url: 'https://api.example.com/report.bin'
}, { signal: controller.signal })) size += chunk.length;
```

原始下载 API 返回 `{transferId,size,status,headers}`；`network.readChunk({transferId,offset,length})` 返回 base64 `data`、偏移和 `eof`，`network.close` 关闭。最多 256 MiB/传输，块最大 64 KiB，空闲资源会到期。保存下载需另获 `fs.write` 并使用文件分块写入。

SDK 网络方法自动生成 `taskId`；`AbortSignal` 调用 `network.abort({taskId})`，也可自定义任务 ID 后显式取消。取消按读取边界和传输超时生效，不保证收回服务器已经收到的请求。

密钥由用户在宿主设置中录入，绑定插件包哈希、凭据 ID 与 HTTPS origin。插件请求 `credentials.use` 的 `{credentialIds:['service']}` 范围，调用网络时传 `credentialId:'service'`；API 不提供读取原始密钥的方法。只支持宿主允许的身份请求头。服务本身可能在响应中回显收到的凭据，宿主不能把不可信服务的返回值变成秘密保险箱，应绑定可信服务。

同时授权读取文件和联网后，插件可导出所读内容。授权页会提示组合权限后果，开发者必须据实填写用途。

## 文件与任意用户可访问路径

```js
await qtools.permissions.request({
  permission: 'fs.read',
  scope: { kind: 'paths', paths: ['D:\\Test'], recursive: true },
  lifetime: 'session'
});
const { entries } = await qtools.fs.list({ path: 'D:\\Test' });
const result = await qtools.fs.read({ path: 'D:\\Test\\input.txt', encoding: 'utf8' });
```

`fs.read`、`fs.write`、`fs.delete`、`fs.watch` 独立授权。普通 `paths` 范围限制到所选文件/目录；`recursive` 决定后代路径。高级 `{kind:'all-user-accessible',includeRemovable:false}` 允许跨本地磁盘访问当前 Windows 用户有权访问的文件。可移动介质要明确包括，UNC/共享另需 `fs.network` 的主机范围。ACL、文件锁和系统访问拒绝仍然有效，宿主不会提权。

Qtools 的授权数据库、凭据、审计、运行代码与其他控制区不允许普通 broker 读写，选择所有用户文件也不覆盖这些区域。宿主用最终路径和句柄检查资源，拒绝 reparse、junction、符号链接、ADS、设备路径、危险硬链接与范围外别名。遇到这些路径要提示用户选择真实普通路径，不能自行变换拼写绕过。

| 方法 | 参数与返回 |
| --- | --- |
| `fs.stat` | `{path}` → 名称、大小、是否目录、版本等 |
| `fs.list` | `{path}` → `{entries:[...]}`；单目录最多 1024 项 |
| `fs.read` | `{path,encoding:'utf8'|'base64'}` → `{data,encoding,size,version}`，64 KiB 内 |
| `fs.write` | `{path,data,encoding?,expectedVersion?,createNew?}` → 写入大小和新版本；`createNew:true` 拒绝覆盖现有文件 |
| `fs.mkdir` | `{path}`；父目录必须已存在且获授权，不隐式递归创建 |
| `fs.move` | `{path,destination,expectedVersion?}`；来源要 delete，目标要 write，不覆盖目标 |
| `fs.delete` | `{path,recursive?,permanent?,expectedVersion?}`；默认回收站；永久或递归由宿主逐次确认 |
| `fs.watch` | `{path,recursive?}` → `{watchId,mode:'poll',intervalMs}` |
| `fs.poll` / `fs.unwatch` | `{watchId}` → `{events}` / 关闭；监视空闲到期 |

大文件采用 SDK 包装：

```js
async function* converted(sourcePath) {
  for await (const chunk of qtools.fs.readChunks(sourcePath)) yield chunk;
}
await qtools.fs.writeChunks('D:\\Test\\copy.bin', converted('D:\\Test\\input.bin'));
```

需要同时保持来源 read 和目标 write 授权。底层顺序为 `fs.openRead/readChunk/close` 与 `fs.writeBegin/writeChunk/writeCommit/writeAbort`。每块 base64 最大解码 64 KiB，资源绑定当前插件与会话，偏移必须合法，总传输 256 MiB。写入先进入同目录临时文件，提交前检查权限与目标版本，失败保留原文件并清理临时文件；不能把取消 Promise 当成对已完成提交的回滚。

若依赖先前读取的内容进行覆盖，应把 `fs.stat/read` 返回的 `version` 传为 `expectedVersion`，收到 `E_CONFLICT` 时让用户重新加载，不能直接无条件重试覆盖。

## 明确选择的文件、图片与剪贴板

```js
const context = await qtools.context.selectFiles({});
if (context?.kind === 'files') {
  const first = context.items[0];
  for await (const chunk of qtools.context.readChunks(first.ref)) {
    // Uint8Array；引用不是任意磁盘路径。
  }
}
```

`context.selectImage({})`、插件工具栏的添加按钮和 `clipboard.readImage()` 以 `{kind,source,items:[{ref,name,size,mimeType}]}` 返回资源，用户取消选择返回 null。文件/图片须分别声明并获准 `context.files.selected`、`context.image`；`context.readFile({ref,offset,length})` 返回 `{dataBase64,offset,nextOffset,eof,size}`，引用绑定会话和实际选择授权，只读取选择的内容。读到 EOF 自动关闭；提前放弃调用 `context.closeFile({ref})`，或使用会自动关闭的 `context.readChunks` 包装。一次读取图片授权保持到引用读取结束，撤销立即使引用失效。文件/图片加入活动会话触发 `host.context`；v2 不意味着未选择的系统文件或剪贴板内容自动进入激活消息。

剪贴板方法：`readText()`、`writeText(text)`、`readImage()`、`writeImage({dataBase64})` 或 `{ref}`，分别需要对应 read/write 权限。直接 base64 写图上限 200 KiB encoded，大图片使用宿主选中引用，引用写入完成后关闭。引用图片文件最多 32 MiB，像素尺寸/解码内存也有限额；不提供无限正文 JSON。v1 的剪贴板读取仍需逐次宿主确认。

## 通知与窗口

`qtools.ui.notify(message,title?)` 使用 `{message,title}`；不是早期草案的 `level` 字段。通知正文 1–240 字符，标题最多 64 字符。`qtools.ui.resize({width,height})` 同时提供宽高，范围为 360–1600 × 240–1200。`qtools.shell.openUrl(url)` 只打开完整 HTTP/HTTPS URL，需要授权与宿主确认，不支持系统协议或命令行。

## 自定义状态和独立窗口

```js
const unregister = qtools.state.register({
  version: 1,
  snapshot: () => ({ text: editor.getValue(), cursor: editor.getCursor() }),
  restore: async saved => {
    editor.setValue(saved.text);
    editor.setCursor(saved.cursor);
    await editor.whenRendered();
  }
});
```

状态必须是受大小限制的 JSON，适配器版本为正整数，不返回 DOM、函数或循环对象。只注册一个适配器，返回函数可注销。目标 iframe 激活后注册同版适配器，再完成 restore；恢复版本不匹配、抛错、超时或数据不合法时原窗口保留。普通 input/textarea/select 无适配器时继续由宿主自动迁移。

不能依赖 JavaScript 堆在窗口之间存活。React 状态、代码编辑器、canvas 对象和业务模型应转换为有限 JSON。外部任务的凭据/资源不能通过快照复制到其他插件；不要把秘密写进状态。

## 可信本机程序

```js
await qtools.permissions.request({
  permission: 'process.execute',
  scope: { executable: 'C:\\Tools\\converter.exe', args: ['--version'], trusted: true },
  lifetime: 'once'
});
const result = await qtools.process.execute({
  executable: 'C:\\Tools\\converter.exe', args: ['--version'], timeoutMs: 10000
});
```

宿主显示 exe、实际 SHA-256、argv、工作目录与输入并确认；插件不能自己声明“已确认”跳过宿主 UI。exe 必须是现有普通文件，当前 hash 与授权记录一致。`cwd` 和 argv 只约束宿主启动方式，程序自身仍有当前用户的完整文件/网络权限。PowerShell、cmd、Python 等解释器需要显式选择对应 exe，授权等同于信任其代码。

不在安装或激活时执行。超时 100–120000 ms，输出每路 64 KiB，上限/撤权/取消会清理资源组及普通后代；可信恶意程序仍可能主动逃逸或外部持久化，这不是操作系统安全沙箱。结果含 `exitCode`、`stdout`、`stderr`、`durationMs` 与可信模式标记。SDK 自动发送 `process.abort({taskId})` 取消任务，不能恢复它已经改变的系统状态。

## 诊断、升级与发布

宿主收集异常、未处理 Promise 与 console 级别的脱敏元数据；设置中的诊断视图查看 API 结果、耗时、任务与授权。不要向诊断写入文件内容、剪贴板、token、HTTP 正文或完整 URL 查询串。`qtools.diagnostics.report({kind:'error',name:'TypeError'})` 仅用于分类，不是任意正文日志通道。

常见错误：

| 错误码 | 处理建议 |
| --- | --- |
| `E_PERMISSION_DENIED` | 解释用途，让用户主动申请；不能循环弹窗 |
| `E_PERMISSION_EXPIRED` | 操作停止，刷新授权状态，由用户决定是否重新授权 |
| `E_SCOPE_MISMATCH` / `E_SCOPE_DENIED` | 资源超出范围，重新选择正确资源 |
| `E_CONTEXT_EXPIRED` | 会话/引用结束，不能继续使用旧 token |
| `E_SUSPENDED` | 宿主窗口隐藏或最小化已暂停会话，等 `host.resume` 后由用户重试；已取消的传输需重新打开 |
| `E_NOT_FOUND` / `E_IO` | 目标不存在、锁定或 ACL 拒绝，展示可读错误 |
| `E_CONFLICT` | 文件/版本变化，重新读取并确认，不能无条件覆盖 |
| `E_TOO_LARGE` / `E_STORAGE_QUOTA` | 缩小范围、分块或删除本插件不需要的数据 |
| `E_RATE_LIMITED` | 降低并发与频率，暂停轮询 |
| `E_CANCELLED` / `E_TIMEOUT` | 清理 UI，说明实际操作可能已经部分完成 |
| `E_NETWORK` / `E_PROCESS` | 检查服务或可信程序，不自动绕过权限限制 |
| `E_INVALID_PARAMS` / `E_UNSUPPORTED` | 以能力查询和类型为依据修正调用 |
| `E_INTERNAL` | 导出脱敏诊断并提交可复现步骤 |

插件升级版本必须递增。同版本同包提示已安装；同版本不同内容默认拒绝，只能通过明确的开发重装流程；降级需要显式确认并处理持久数据兼容。高权限与密钥绑定包哈希，升级后重新授权。安装中断通过宿主恢复记录处理，不把目录切换与数据库登记当成同一个事务。

使用 `storage` 的 v2 插件可在清单声明数据格式：

```json
"data": { "version": 2, "compatibleVersions": [1] }
```

`version` 是插件存储中 JSON 的格式版本，独立于插件软件版本；省略时视为格式 v1。版本必须为 1–2147483647 的整数，兼容列表最多 32 项且不能重复。宿主检查目标格式是否等于现有格式，或目标 `compatibleVersions` 是否包含现有格式。兼容声明表示插件代码能读取／迁移对应旧格式；宿主不会执行安装脚本，也不会猜测业务 JSON 的结构。开发者必须提供实际迁移测试，数据格式变化时递增版本。

存在不兼容数据时，后端拒绝安装。用户可在安装检查页明确选择「先备份，再重置此插件的存储数据」；备份成功后，插件登记与存储重置在同一 SQLite 事务中提交，失败回滚登记和数据，代码目录按安装日志恢复。升级、开发重装和降级前均保存版本备份，每个插件保留最近 10 份。运行诊断可恢复备份；请先安装能读取备份格式的插件版本。备份／重置仅覆盖插件独立存储，不包含插件自行修改的外部文件。

## 独立测试配置与验收

正常启动使用系统应用数据与缓存目录。需要隔离测试或携带配置时，通过进程环境变量 `QTOOLS_DATA_DIR` 指定绝对数据路径，`QTOOLS_CACHE_DIR` 可另设绝对缓存路径；只设数据路径时，缓存使用其下 `cache/`。数据目录包含 SQLite、插件包、授权和加密凭据，仍属于文件 broker 排除的宿主控制区。显式配置数据目录的实例独立运行，不复用默认配置实例。调试版还兼容旧的 `QTOOLS_TEST_DATA_DIR`。这些变量由启动 Qtools 的用户／测试进程设置，不属于插件 API。

仓库提供 `node scripts/verify-clean-source.cjs`（从 Git 候选文件建立无依赖／无构建产物的副本，执行 `npm ci`、测试、示例打包和构建）、`node scripts/verify-plugin-desktop.cjs`（v1 真实桌面）、`node scripts/verify-plugin-platform-desktop.cjs`（v2 真实桌面）。v2 脚本用 `QTOOLS_TEST_PRODUCTION=1` 和 `QTOOLS_TEST_EXE` 指向正式 EXE 时，可验收实际分发程序；测试数据／缓存独立，原生选择器只操作测试进程，剪贴板在验证后恢复。

发布前依次验证：全新源码构建、业务测试、CLI 校验/确定性打包、真实宿主安装、拒绝授权、范围越界、有效期/撤销、两个插件隔离、大数据/取消、主题/生命周期、独立窗口状态、升级/降级、卸载清理。附上包哈希、最低宿主版本、权限用途和变更日志。本地包当前不代表发布者已经过签名验证。
