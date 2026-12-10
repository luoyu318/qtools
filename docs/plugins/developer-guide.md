# Qtools 插件开发指南

适用：Qtools 0.4.1 / Windows；当前 SDK/CLI 仍为 0.4.0，宿主内置 Node 24.13.0。新插件使用 manifest v3，支持浏览器 UI、独立 Node 后台和无界面后台。v1/v2 插件继续加载；在 0.4.x 宿主中它们的 `permissions` 仅保留为能力说明，不再触发授权或限制调用。维护仍兼容 0.2.x 的插件时保留旧宿主的真实兼容路径。

Agent 开发使用仓库内的 [qtools-plugin-dev 技能](../../skills/qtools-plugin-dev/SKILL.md)。完整目录包含可独立使用的 SDK/CLI tarball、类型、Schema、工作区约定与验证说明，随 Git 和源码归档分发，不需要单独发行附件。主仓库维护者通过 [技能同步与检查](../../skills/qtools-plugin-dev/references/maintaining.md) 刷新资源；不要覆盖用户已安装的全局 skill。

## 创建与构建

以下使用随仓库分发的本地包，在空目录创建 hybrid 插件，并安装其开发工具和生产 SDK：

```powershell
npm run plugin -- init ../my-plugin --id dev.example.my-plugin --template hybrid
$sdkPackage = (Resolve-Path .\skills\qtools-plugin-dev\assets\tooling\qtools-plugin-sdk-0.4.0.tgz).Path
$cliPackage = (Resolve-Path .\skills\qtools-plugin-dev\assets\tooling\qtools-plugin-0.4.0.tgz).Path
New-Item -ItemType Directory -Force ..\my-plugin\tooling | Out-Null
Copy-Item -LiteralPath $sdkPackage, $cliPackage -Destination ..\my-plugin\tooling
npm --prefix ..\my-plugin pkg set "dependencies.@qtools/plugin-sdk=file:tooling/qtools-plugin-sdk-0.4.0.tgz" "devDependencies.qtools-plugin=file:tooling/qtools-plugin-0.4.0.tgz"
npm --prefix ..\my-plugin pkg set "scripts.build=qtools-plugin build ." "scripts.validate=qtools-plugin validate . --host-version 0.4.1" "scripts.dev=qtools-plugin dev ." "scripts.pack=qtools-plugin pack . --host-version 0.4.1"
npm install --prefix ..\my-plugin --ignore-scripts --no-audit --no-fund
npm run plugin -- build ../my-plugin
npm run plugin -- validate ../my-plugin --host-version 0.4.1
npm run plugin -- pack ../my-plugin --out ../my-plugin.qplugin --host-version 0.4.1
```

`--template ui` 创建 UI 插件，`hybrid` 创建 UI + Node，`node` 创建持久后台。init 只接受空目录；旧插件不重新 init。可用 `--manifest-version 2` 创建旧版 UI 结构，Node 模板需要 v3。CLI 和 SDK 可通过本地 npm pack 生成的 0.4.0 压缩包安装；同时指定两个本地依赖后再安装，避免 npm 提前从公共 registry 查找尚未发布的包。

若希望在插件目录运行模板生成的 npm scripts，可切换到项目目录再执行：

```powershell
cd ..\my-plugin
npm run build
npm run validate
npm run pack
```

如果 CLI 已全局或项目内安装，也可以直接使用 `qtools-plugin init`。Node/hybrid 的 `init` 可以在安装生产依赖前完成；`validate` 和 `pack` 会检查 backend 的 SDK 依赖是否已经安装。

开发机安装生产依赖并编译代码，用户机器不执行 npm install。CLI 默认复制旧项目 src/ 到 dist/；拥有框架构建链的项目在 package.json 声明 `"qtools": { "build": "npm run build:ui" }`，CLI 构建时只执行该命令，不替换自定义产物。validate 只读；pack 构建一次、校验后打包。运行自定义构建命令意味着执行开发者配置的本机构建工具。

## v3 清单

```json
{
  "manifestVersion": 3,
  "id": "dev.example.my-plugin",
  "version": "0.1.0",
  "name": "我的插件",
  "engines": { "qtools": ">=0.4.0, <1.0.0", "node": ">=24.0.0, <25.0.0" },
  "entry": "dist/index.html",
  "backend": "backend/index.mjs",
  "lifecycle": "on-demand",
  "capabilities": [{ "id": "notifications.system", "reason": "后台任务完成后显示系统通知" }],
  "resources": ["bin"],
  "contributes": { "commands": [{ "id": "main", "title": "我的插件", "keywords": ["my-plugin"] }] },
  "data": { "version": 1, "compatibleVersions": [] }
}
```

entry 是可选 HTML 路径；backend 是 .mjs、.cjs 或 .js 模块。二者至少存在一个。无界面插件可省略 entry，并使用空 commands。on-demand 按需运行，persistent 随启用的宿主保持后台；后者必须有 backend。关闭或移动 UI 不等于停止后台。停用、更新、卸载和退出 Qtools 会结束后台及其管理的后代进程。

capabilities 是 `{id,reason}` 数组，说明真实用途。缺少声明不会阻止调用。面板显示声明与实际观察到的 Qtools API 使用；Node 直接 fs、网络、原生模块和子进程的内部行为不能据此完整审计。

resources 指定随包资源目录/文件，例如外部程序、模型或 native 依赖。backend 所在顶层目录、package.json、lockfile、LICENSE/NOTICE 和递归生产依赖会纳入包；开发依赖不交付。Node 按正常 package.json 的 type/exports 和 CJS/ESM 规则加载。依赖中的 workspace 链接会在打包时物化为文件；包内其他符号链接被拒绝。

包路径允许安全 ASCII 和 scoped npm 目录，不允许绝对路径、反斜线、冒号、`.`/`..`、设备名、尾点/空格、大小写冲突和路径穿越。压缩包最多 256 MiB、解压后 1 GiB、单文件 256 MiB、最多 32768 文件、manifest 128 KiB。ZIP 按路径排序并固定时间戳，重复输入生成相同 SHA-256。

Schema：[v1](../schemas/qtools-plugin-v1.schema.json)、[v2](../schemas/qtools-plugin-v2.schema.json)、[v3](../schemas/qtools-plugin-v3.schema.json)。CLI 和 Rust 另外验证入口、引擎、重复 ID 和资源存在性。

## UI 与后台通信

UI 使用普通 SDK 脚本或 `@qtools/plugin-sdk/browser`：

```js
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
qtools.on('host.activate', async activation => {
  const result = await qtools.backend.invoke('calculate', { text: activation.query });
  document.querySelector('#result').textContent = JSON.stringify(result);
});
```

Node 后台使用专用入口：

```js
import { qtools } from '@qtools/plugin-sdk/node';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';

qtools.backend.handle('calculate', ({ text }) => ({ length: text.length }));
qtools.lifecycle.onStop(async () => { /* 关闭服务器、数据库和文件句柄 */ });
qtools.onActivate(activation => { console.log('Activated', activation.commandId); });
```

CommonJS：`const { qtools } = require('@qtools/plugin-sdk/node')`，与 ESM 导出同一个宿主 transport。Qtools 注入插件 ID、版本、独立 session、数据目录和 Node 版本，qtools.runtime 可读取这些元数据；不要自己伪造身份或建立 IPC。stdout/stderr 是开发日志，与宿主通信使用独立本地 pipe。

浏览器 UI 继续在隔离 iframe 中运行，不直接获得 require、Tauri、父页面 DOM 或无限浏览器网络权限。Node 后台按当前操作系统用户身份使用 fs、fetch、net、child_process、npm 包和 .node 模块。Windows ACL、UAC、系统策略以及 native ABI/架构要求仍然生效。Node 24 的原生包需在对应平台准备；终端用户不需要编译器。

## 宿主 API 与业务对话框

Node/UI 共用 storage、clipboard、notifications、dialog、shell 等名称。精确类型见 [浏览器 SDK](../../packages/plugin-sdk/index.d.ts) 与 [Node SDK](../../packages/plugin-sdk/node.d.ts)，用 qtools.capabilities() 判断宿主实现的方法，不用 capabilities 声明充当可用性检查。

```js
await qtools.storage.set('preferences', { compact: true });
await qtools.notifications.show({ title: '完成', message: '导出已完成' });
const accepted = await qtools.dialog.confirm({ title: '覆盖草稿？', message: '将替换当前编辑内容。' });
const format = await qtools.dialog.select({ title: '格式', options: [{ id: 'json', label: 'JSON' }] });
const name = await qtools.dialog.prompt({ title: '文件名', defaultValue: 'report' });
```

这些是插件业务对话框。取消分别返回 false/null/null；它们不申请权限。超时、取消与会话结束后处理资源清理，不把取消 Promise 当成已完成系统操作的回滚。

### 选择文件、目录与真实路径

UI 和 Node 后台都可调用 `qtools.context.selectPaths(options?, requestOptions?)`，通过原生选择器获取规范化的真实绝对路径。`options` 支持两个可选布尔字段：`directory` 为 `true` 时选择目录，默认为选择已有文件；`multiple` 为 `true` 时允许多选，默认单选。成功返回 `string[]`，单选时为长度 1 的数组，用户取消返回 `null`。最多选择 64 项，同一会话同时只允许一个路径选择器。

```js
// UI 插件：先等待激活，检查宿主实现，再选择目录。
async function chooseDirectory() {
  await qtools.ready();
  const capabilities = await qtools.capabilities();
  if (!capabilities.methods.includes('context.selectPaths')) {
    throw new Error('当前宿主不支持路径选择，请更新 Qtools。');
  }
  const paths = await qtools.context.selectPaths({ directory: true });
  return paths?.[0] ?? null;
}

// 选择多个已有文件；省略 options 时选择单个文件。
const files = await qtools.context.selectPaths({ multiple: true });
```

Node 后台取得路径后可直接使用标准文件 API：

```js
import { qtools } from '@qtools/plugin-sdk/node';
import { readdir } from 'node:fs/promises';

qtools.backend.handle('chooseDirectory', async () => {
  const paths = await qtools.context.selectPaths({ directory: true });
  if (!paths) return null;
  return { path: paths[0], entries: await readdir(paths[0]) };
});
```

该方法支持协议 v2/v3，Node 后台需要 v3；v1 不支持。插件声明可添加 `{"id":"context.paths.selected","reason":"选择处理目录和输入文件"}`，这只是用途说明，无需额外的权限申请。所选路径仍受宿主会话、受控目录校验和操作系统权限约束；取得路径不代表已完成后续读写操作。接口不读取文件内容，因此不受旧文件上下文的 256 MiB 大小限制。UI 与 Node SDK 均默认等待 5 分钟，可通过第二个参数的 `signal` 取消等待或用 `timeoutMs` 调整等待时间；取消会丢弃后续结果，但原生选择器可能仍需用户关闭。日志不要输出用户选择的完整路径。

`selectPaths` 只返回路径，不创建资源引用，也不会发送 `host.context`。原有 `qtools.context.selectFiles({})` / `selectImage({})` 继续返回文件上下文，`items` 仅包含 `{ref,name,size,mimeType}`，不含真实路径，适合配合 `context.readFile/readChunks` 读取内容。

### 保存文件

UI 保存接口返回 `{ref,name,path}`，其中 `path` 是真实保存路径；使用 qtools.context.writeFile(ref, Uint8Array/ArrayBuffer/字节迭代器) 写入时按 64 KiB 分块、最多 256 MiB，支持临时写入、版本冲突与取消清理。Node 保存接口提供真实 `{path,name}`，直接用 fs.createWriteStream 或外部程序写入，大文件不经过 UI base64 桥接。用户取消保存选择器时，两端均返回 `null`。

旧 UI 文件、网络、进程包装继续可用，但它们受单次消息、分块大小、可用资源和有限任务生命周期约束。需要完整 Node 行为、任意流或持久服务器时，在后台使用标准 Node API。permissions.query/request 只作为旧插件兼容接口，不弹出授权、不创建可阻断操作的 grant。

## 插件图标

清单 icon 指向包内图片，如 dist/icon.png；src/icon.png 经静态构建后可使用，或声明 assets/icon.svg。不支持远程 URL/data URL。所有命令共用插件图标，显示上限 512 KiB，支持 PNG/JPEG/GIF/WebP/ICO/SVG；不可显示时宿主使用默认图标。UI 静态资产仍受浏览器 CSP 和资产服务类型/大小边界约束，后端资源不因此作为网页公开。

## 状态、升级与验证

UI 独立窗口迁移继续使用 qtools.state.register({version,snapshot,restore}) 保存有限 JSON。后台实例与 UI session 分离，不把活跃句柄、函数、凭据或秘密放入窗口快照。data.version 表达插件持久数据格式，兼容声明必须有真实迁移测试；插件版本与数据版本独立。

验证顺序：业务测试、构建、只读 validate、pack、归档 validate、实际桌面安装与生命周期检查。Node 样例应覆盖 ESM/CJS、生产 npm 依赖、fs 流、大文件、子进程、更新卸载释放模块和异常退出。只有真实 Windows 宿主验证才能证明系统通知、原生选择器、后台运行和 UI 迁移可用；浏览器 mock 和 dev --once 不等价。

在 Qtools 宿主源码仓库中，可运行路径选择专项验收：

```powershell
npm run desktop:build -- --debug --no-bundle
node scripts/verify-plugin-path-picker-desktop.cjs
```

该脚本使用隔离的应用数据和 WebView 配置目录，安装使用当前 UI/Node SDK 的混合测试插件，通过 Windows 原生选择器验证文件单选、多选、目录选择、用户取消与 AbortSignal 后丢弃迟到结果。测试目录和 `test-artifacts/result.json` 的位置会输出到终端。

dev 只监听回环地址，提供静态 UI/mock API 预览；Node 后台联调请安装生成包到 Qtools 并查看后台日志。日志中不要记录文件/剪贴板正文、凭据、HTTP 正文或完整环境变量。交付包含源码、README、归档位置、SHA-256、最低版本、能力说明、已执行验证和准确的未验证范围。
