# Qtools 插件开发指南

适用：当前 Qtools 开发版本 / Windows；插件 CLI 0.10.0，SDK 0.10.0，宿主内置 Node 24.13.0。新插件使用 manifest v3，支持浏览器 UI、独立 Node 后台和无界面后台。v1/v2 插件继续加载；在 0.4.x 宿主中它们的 `permissions` 仅保留为能力说明，不再触发授权或限制调用。维护仍兼容 0.2.x 的插件时保留旧宿主的真实兼容路径。开发者中心的新建、源码直载和框架热更新属于当前开发版本，已发布的 0.4.1 不包含这些入口。

Agent 开发使用仓库内的 [qtools-plugin-dev 技能](../../skills/qtools-plugin-dev/SKILL.md)。完整目录包含可独立使用的 SDK/CLI tarball、类型、Schema、工作区约定与验证说明，随 Git 和源码归档分发，不需要单独发行附件。主仓库维护者通过 [技能同步与检查](../../skills/qtools-plugin-dev/references/maintaining.md) 刷新资源；仓库同步命令不会自动覆盖已安装的技能副本，用户明确要求更新时应先备份完整目录并保留自定义内容。

## 创建与构建

以下使用随仓库分发的本地包，在空目录创建 hybrid 插件，并安装其开发工具和生产 SDK：

```powershell
npm run plugin -- init ../my-plugin --id dev.example.my-plugin --template hybrid
$sdkPackage = (Resolve-Path .\skills\qtools-plugin-dev\assets\tooling\qtools-plugin-sdk-0.10.0.tgz).Path
$cliPackage = (Resolve-Path .\skills\qtools-plugin-dev\assets\tooling\qtools-plugin-0.10.0.tgz).Path
New-Item -ItemType Directory -Force ..\my-plugin\tooling | Out-Null
Copy-Item -LiteralPath $sdkPackage, $cliPackage -Destination ..\my-plugin\tooling
npm --prefix ..\my-plugin pkg set "dependencies.@qtools/plugin-sdk=file:tooling/qtools-plugin-sdk-0.10.0.tgz" "devDependencies.qtools-plugin=file:tooling/qtools-plugin-0.10.0.tgz"
npm --prefix ..\my-plugin pkg set "scripts.build=qtools-plugin build ." "scripts.validate=qtools-plugin validate . --host-version 0.4.2" "scripts.dev=qtools-plugin dev ." "scripts.pack=qtools-plugin pack . --host-version 0.4.2"
npm install --prefix ..\my-plugin --ignore-scripts --no-audit --no-fund
npm run plugin -- build ../my-plugin
npm run plugin -- validate ../my-plugin --host-version 0.4.2
npm run plugin -- pack ../my-plugin --out ../my-plugin.qplugin --host-version 0.4.2
```

`--template ui` 创建静态 UI，`react` / `vue` 创建 Vite 框架项目，`hybrid` 创建 UI + Node，`node` 创建持久后台。init 只接受空目录；旧插件不重新 init。可用 `--manifest-version 2` 创建旧版静态 UI；框架和 Node 模板需要 v3。CLI 0.10.0 和 SDK 0.10.0 可通过本地 npm pack 生成的压缩包安装；同时指定两个本地依赖后再安装，避免 npm 提前从公共 registry 查找尚未发布的包。

若希望在插件目录运行模板生成的 npm scripts，可切换到项目目录再执行：

```powershell
cd ..\my-plugin
npm run build
npm run validate
npm run pack
```

如果 CLI 已全局或项目内安装，也可以直接使用 `qtools-plugin init`。Node/hybrid 的 `init` 可以在安装生产依赖前完成；`validate` 和 `pack` 会检查 backend 的 SDK 依赖是否已经安装。

开发机安装生产依赖并编译代码，用户机器不执行 npm install。CLI 默认复制旧项目 src/ 到 dist/；拥有框架构建链的项目在 package.json 声明 `"qtools": { "build": "npm run build:ui" }`，CLI 构建时只执行该命令，不替换自定义产物。validate 只读；pack 构建一次、校验后打包。运行自定义构建命令意味着执行开发者配置的本机构建工具。

### 开发者中心与源码联调

打开「设置 → 开发者」，点击「新建插件」选择静态 UI、React、Vue、Node 或混合模板；也可「导入项目」选择包含 `manifest.json` 的已有源码目录。项目保存在开发列表中，重启 Qtools 后仍可继续；开发命令会加入宿主搜索。

点击项目的「运行插件」，插件界面在 Qtools 主搜索窗口内打开。运行界面右上角提供重载、调试与「独立窗口」按钮，左侧可返回搜索。点击开发者中心的项目卡片，可展开或收起紧跟该卡片下方的设置；其中可选择命令、输入测试文本、修改开发入口、查看日志和打包。项目卡片也可直接打开源码目录。无界面 Node 模板通过项目日志观察后台执行，开发者中心提供启动后台的开发命令。

静态源码保存、清单或 Node 后台变更后，宿主会重建开发会话，重新激活当前命令和测试输入。激活处理器应考虑重复运行的文件、网络等副作用；需要明确确认的业务不要仅因刷新而自动执行。框架 HMR 由开发服务器处理，通常保留当前会话和编辑状态。

React/Vue 项目先在项目目录执行 `npm install`、`npm run dev`，保持服务运行，再在开发者中心运行插件。模板使用 Vite 7，开发机需 Node 20.19+ 或 22.12+。模板固定使用 `http://127.0.0.1:5173/`，配置 CORS 与同端口 HMR，保存代码后由开发服务更新宿主中的插件界面。宿主不会代替开发者运行或终止 npm 终端；端口占用会由 Vite 明确报错。多个框架项目需分配不同端口，并同步修改 `manifest.json` 与 `vite.config.js` 的端口/HMR 配置。

源码清单可以添加开发入口，生产 `entry` 保持指向发行产物：

```json
{
  "entry": "dist/index.html",
  "development": { "entry": "src/index.html" }
}
```

框架项目将 `development.entry` 设为本机开发服务地址，例如 `http://127.0.0.1:5173/`。此字段也可在项目详情编辑。入口必须是项目内安全的 HTML 相对路径，或无凭据、无片段的回环 HTTP 地址；不需要先生成 `dist/` 才能运行开发项目。`development` 仅属于源码扩展，CLI 打包时校验并移除它，正式包继续使用严格清单合同，项目源文件保持原样。

开发项目与数据按项目隔离，不作为正式插件安装。移除登记会保留源码和开发数据。需要独立窗口时，点击运行界面右上角的「独立窗口」或按 `Ctrl+D`（macOS 为 `⌘D`），由同一个宿主迁移当前插件。脚本在窗口迁移后应重新查询当前视图，再执行 UI 操作或截图。桌面包自带 Node 和 CLI，插件自己的框架构建依赖、生产 npm 依赖仍需在开发机安装。

### 正式版与开发版共存

当前开发源码支持导入与已安装正式插件具有相同 `manifest.id` 的源码项目，也支持不同源码目录使用同一个插件 ID。无需卸载正式插件或修改源码 ID。此规则需要包含共存变更的构建；早期 0.4.2 测试包仍可能显示同 ID 冲突提示。

宿主在内存中派生开发运行 ID，通常为 `<源码插件ID>.dev.<24位项目key>`；源码 ID 很长时会安全缩短前缀并加入摘要，避免超过 ID 上限。同一规范化源码目录得到稳定的项目 key，不同目录得到不同 key；复制或移动到其他目录后属于另一开发项目。导入和运行不会为实现共存改写磁盘中的清单，`pack` 仍使用源码原 ID 和生产清单。不要自行修改清单为开发运行 ID，也不要通过拆分 `.dev.` 后缀反推源码身份。

项目卡片展示源码 ID 与开发运行 ID，搜索中的开发命令带 `[开发]` 标记；正式命令仍可使用。开发实例各自拥有运行会话、SDK `storage`、Node 宿主管理数据目录与窗口位置/大小。新项目默认使用新的开发数据，不自动读取正式插件数据。停止、刷新或移除某个开发项目只处理该项目；移除登记仍保留其源码和开发数据。

调试工具中的 `DevProject.pluginId`、`DevStatus.pluginId`、启动数据的 `development.pluginId` 及 CLI `project.loaded.pluginId` 是开发运行 ID，`sourcePluginId` 是源码原 ID。UI 与 Node 的 `qtools.capabilities()` 可返回 `pluginId`、`sourcePluginId`、`projectId`、`development`；Node 的 `qtools.runtime` 同样提供这些身份信息。在新宿主中，正式插件的两个 ID 相同，开发项目的 `development` 为 `true`。兼容旧宿主时将这些新增字段视为可选；Node 需要原业务身份时可使用 `qtools.runtime.sourcePluginId ?? qtools.runtime.pluginId`。CLI 始终使用 `--project` 指定源码目录定位会话，不能用原插件 ID 代替项目路径。

多个开发项目的登记、数据与独立窗口可以共存；同一宿主的 CLI 联调通道关联当前联调项目。切换时先在开发者中心运行目标项目，通道随之切换，再用该目录的 `--project` 重新读取状态并执行操作。

升级已有开发登记时，宿主先确认旧安装记录的来源 hash 与该源码项目一致，再把旧 SDK KV、Node 数据文件和窗口位置/大小复制到新开发 ID。源数据保留，目标已有内容不被覆盖；无法确认归属的正式插件记录不参与迁移。旧凭据保留在原身份下，因身份绑定需要在新开发实例重新配置。迁移失败应先查看项目错误与日志，保留原数据再重试，不通过删除正式插件解决。

这里隔离的是宿主管理的数据和运行身份。Node 的原生 `fs`、插件自行选择的绝对路径、外部数据库与远程业务账号仍可能指向正式资源，联调时由插件使用专门的测试路径和账号。静态 iframe 不依赖浏览器持久存储，开发服务的浏览器 origin 也有独立生命周期，不能把 SDK KV 迁移视为包含 localStorage/IndexedDB 的全量迁移。本期不提供从正式版复制测试数据的快照入口，也不把开发数据自动同步回正式版。

### CLI 与 AI agent

先在开发者中心运行项目，再从插件根目录连接同一个真实宿主会话。参见 [Agent 自动化调试教程](../../skills/qtools-plugin-dev/references/automated-debugging.md)。

```powershell
$projectRoot = (Resolve-Path .).Path
qtools-plugin session status --project "$projectRoot" --json
qtools-plugin session run main --project "$projectRoot" --text "示例输入" --json
qtools-plugin session logs --project "$projectRoot" --json
qtools-plugin session inspect --project "$projectRoot" --json
qtools-plugin session screenshot --project "$projectRoot" --out artifacts/plugin.png --json
qtools-plugin session stop --project "$projectRoot" --json
```

`project.loaded` 表示真实宿主已校验并挂载项目，插件握手后报告 `view.ready` 或 `runtime.ready`。截图和有限 UI 操作必须绑定当前 generation，旧目标会被拒绝。Node-only 插件不提供 UI 截图。`--json` 输出机器可读结果，诊断写入标准错误。

`qtools-plugin dev . --host --watch --json` 只接入已有活动会话。支持源码挂载的宿主接管监听，CLI 只观察状态，不重复构建或重新打包；没有活动会话时，先打开 Qtools 并在开发者中心导入、运行项目。CLI 不自动启动其他宿主。内部旧快照会话的 watch 仍构建并加载成功快照，构建失败保留上一成功代次，更新后不自动重放命令。普通 `qtools-plugin dev` 继续提供浏览器/mock 预览，真实 UI、Node 后台和宿主 API 使用桌面会话验证。

没有单独安装 CLI 时，可从 Qtools 目录调用 `node\node.exe resources\qtools-plugin\bin\qtools-plugin.mjs session status --project "D:\Plugins\my-plugin" --json`。CLI 通过项目 `.qtools/dev/session.json` 查找会话；Named Pipe token 从当前用户受保护文件读取，不放到命令行、URL、JSON 输出或日志。Node 插件仍按当前 Windows 用户权限运行。插件调用的远程业务 API 仍可能需要网络。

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

Qtools 0.8.0 新增 manifest v3 的 `view`、`action`、`background` 命令模式、Node `commands.register()` 与用户管理的全局快捷键；无界面命令不打开后台状态页。精确输入合同、运行限制和未实现的选区/回填能力见[命令模式与全局快捷键](command-actions.md)。

持久 Node 后台可在 `contributes.searchProviders` 声明关键词或正则，并通过 `qtools.search.registerProvider()` 向主搜索提供动态结果。关键词支持前缀匹配；提供者也可返回不执行的 `completion` 文本候选，供命令模式回填。注册、结果上限、查询代次取消、60 秒单次令牌与后台实例隔离，以及执行任务的独立生命周期，见[动态搜索提供者](dynamic-search.md)。动态搜索需要 Qtools 0.8.0。

capabilities 是 `{id,reason}` 数组，说明真实用途。缺少声明不会阻止调用。面板显示声明与实际观察到的 Qtools API 使用；Node 直接 fs、网络、原生模块和子进程的内部行为不能据此完整审计。

resources 指定随包资源目录/文件，例如外部程序、模型或 native 依赖。backend 所在顶层目录、package.json、lockfile、LICENSE/NOTICE 和递归生产依赖会纳入包；开发依赖不交付。Node 按正常 package.json 的 type/exports 和 CJS/ESM 规则加载。依赖中的 workspace 链接会在打包时物化为文件；包内其他符号链接被拒绝。

包路径允许安全 ASCII 和 scoped npm 目录，不允许绝对路径、反斜线、冒号、`.`/`..`、设备名、尾点/空格、大小写冲突和路径穿越。压缩包最多 256 MiB、解压后 1 GiB、单文件 256 MiB、最多 32768 文件、manifest 128 KiB。ZIP 按路径排序并固定时间戳，重复输入生成相同 SHA-256。

正式包 Schema：[v1](../schemas/qtools-plugin-v1.schema.json)、[v2](../schemas/qtools-plugin-v2.schema.json)、[v3](../schemas/qtools-plugin-v3.schema.json)。这些 Schema 描述发行合同，不包含源码专用的 `development` 扩展。CLI 和 Rust 另外验证入口、引擎、重复 ID 和资源存在性；开发者中心与 CLI 单独校验源码入口并在发布前剥离开发配置。

## 独立窗口与自绘标题栏

内嵌插件就绪后，`Ctrl+D`（macOS 为 `⌘D`）在插件输入框和宿主标题栏都可用。输入法正在组字或宿主对话框打开时不会切换窗口。插件已在独立窗口中运行时，该组合键由插件自行处理。自定义编辑器可通过 `qtools.state.register` 保存和恢复有限的 JSON 编辑状态。

Qtools 0.4.2 起，具有 UI 入口的 v2/v3 插件可以选择宿主标题栏或自绘标题栏。省略 `window` 或使用 `"frame": "host"` 时，独立窗口继续使用宿主外框与窗口按钮；`"frame": "custom"` 让插件铺满独立窗口客户区，自行绘制标题栏、边框和按钮。此配置只影响独立窗口，插件在主窗口内运行时仍保留宿主返回、调试和独立窗口入口。纯后台插件与 v1 不支持该配置。

```json
{
  "engines": { "qtools": ">=0.4.2, <1.0.0" },
  "window": {
    "frame": "custom",
    "width": 720, "height": 600,
    "minWidth": 420, "minHeight": 360,
    "maxWidth": 1600, "maxHeight": 1200,
    "resizable": true, "maximizable": true,
    "transparent": true, "shadow": false,
    "position": "remember"
  }
}
```

尺寸单位为逻辑像素，单个尺寸值范围为 64–8192，显式宽高须落在有效最小与最大尺寸内。宿主外框模式的最小值不能低于 520×380，自绘模式默认最小值为 64×64。初始尺寸省略时以 800×640 为基础，结合约束与显示器工作区调整；已有窗口保存尺寸也会按当前配置约束。`resizable`、`maximizable` 默认 `true`；`shadow` 在宿主外框模式默认 `true`，自绘模式默认 `false`，显式配置优先。`transparent` 在宿主外框模式默认 `true`，自绘模式默认 `false`。`position` 默认 `center`；`remember` 记住可恢复的窗口位置。

阴影由操作系统绘制，宿主外框保持铺满客户区，不为阴影恢复页面外边距。自绘插件可按需要显式配置 `shadow:true` 或 `shadow:false`，原生阴影的实际外观由操作系统决定。

SDK 0.10.0 提供 `qtools.window`。先判断宿主方法支持，再按当前窗口状态启用控件：

```js
const capabilities = await qtools.capabilities();
if (!capabilities.methods.includes('window.getState')) throw new Error('需要 Qtools 0.4.2');
let state = await qtools.window.getState();
const offWindow = qtools.window.onStateChanged(next => { state = next; });
titlebar.addEventListener('mousedown', event => {
  if (event.button !== 0 || event.target.closest('button') || state.mode !== 'detached') return;
  event.preventDefault();
  qtools.window.startDragging().catch(showError);
});
resizeEdge.addEventListener('mousedown', event => {
  if (event.button !== 0 || !state.resizable) return;
  event.preventDefault();
  qtools.window.startResize({ direction: 'SouthEast' }).catch(showError);
});
```

窗口方法包括 `getState`、`startDragging`、`startResize`、`minimize`、`maximize`、`restore`、`close`、`setSize({width,height})`、`setPosition({x,y})`、`setTitle({title})` 和 `setAlwaysOnTop({alwaysOnTop})`。缩放方向使用 `North/NorthEast/East/SouthEast/South/SouthWest/West/NorthWest`。窗口状态给出 `mode`、`frame`、逻辑尺寸与位置、`scaleFactor`、最小化、最大化、置顶及配置状态；屏幕坐标可以为负。状态事件不代替首次 `getState()`。

`width/height` 对应原生客户区，包含宿主标题栏和内边距，不等于插件 iframe 视口。`x/y` 对应外窗左上角，使用当前显示器缩放比例下的逻辑屏幕坐标；跨 DPI 显示器后重新查询。移动和缩放异步生效，通过状态事件确认。

除查询外的方法仅操作当前会话拥有的独立窗口，嵌入页面返回 `E_UNSUPPORTED`，不会修改主宿主窗口。Node SDK 不提供窗口对象。尺寸和最大化操作仍遵守清单配置；标题为 1–128 字符。在独立窗口内按 `Ctrl+Alt+Shift+F12` 可恢复宿主标题栏；恢复后的宿主标题栏提供「使用自绘标题栏」按钮，可切回插件自绘模式。启动失败时会自动恢复宿主标题栏，错误页只提供宿主窗口控件，不提供切回自绘模式的入口。插件应根据窗口状态变化显示或隐藏自己的标题栏。

透明窗必须同时使用 `transparent:true` 与透明的插件 HTML/CSS 背景。CSS 圆角或透明区域只改变视觉，原生窗口命中区域仍为矩形；整体透明度、原生裁剪、局部或整窗鼠标穿透、屏幕坐标映射和原生浮层不在本期接口内。完整源码见[自绘与拖放示例](../../plugins/window-drop-panel/README.md)。

## 插件原生文件拖放

UI v2/v3 插件可订阅 `qtools.ui.onFileDragDrop(listener)`。它返回取消订阅函数；可用 `capabilities.events?.includes('host.fileDragDrop')` 检查支持。事件以插件内容区为边界，宿主完成原生物理坐标、DPI 和 iframe 偏移转换。插件可直接与自身 DOM 的 `getBoundingClientRect()` 比较，把提示层绘制在聊天区或其他目标区域内：

```js
const offDrop = qtools.ui.onFileDragDrop(event => {
  const rect = chat.getBoundingClientRect();
  const position = event.position;
  const inside = position && position.x >= rect.left && position.x < rect.right
    && position.y >= rect.top && position.y < rect.bottom;
  hint.hidden = !(inside && (event.phase === 'enter' || event.phase === 'over'));
  if (event.phase === 'drop' && inside) {
    renderFiles(event.items); // { path, name, kind: 'file'|'directory', size: number|null }
    renderFailures(event.errors); // { index, code, message }
  }
});
qtools.on('host.dispose', offDrop);
```

`enter/over/drop.position` 是插件 iframe 视口内的 CSS 像素，不是屏幕坐标或文档滚动坐标；无需推算窗口原点，也不要叠加 `scrollX/scrollY`。`leave.position` 固定为 `null`，可带结束原因。进入与悬停事件不含路径，只有用户真正放下时的 `drop` 才交付已校验路径与基本信息。取消拖放、窗口迁移、重载、关闭或模态遮罩会结束当前提示；插件收到暂停或销毁事件时也应清理业务提示层。

最多处理 64 项，超出时整批 `items` 为空并返回 `E_TOO_LARGE`。其他错误按原始输入索引逐项返回，不向插件披露被拒绝路径；目录不递归，目录大小为 `null`。首版面向真实文件系统中的文件和目录，没有磁盘路径的邮件附件等虚拟对象不支持。事件只交付输入，不自动读取、上传或创建旧式文件引用，也不套用 `context.selectFiles` 的 256 MiB 文件上限。纯 UI 插件可调用现有 `qtools.fs` 流式读取，或把路径交给 Node 后台；后续读写仍遵守对应接口与操作系统限制。

调试器停靠在 WebView 内时，底层框架存在拖放位置偏差限制；需要精确验证坐标时使用分离的调试器，并同时验收不同 DPI、跨屏和窗口尺寸变化。开发与正式安装包都应实测，浏览器 mock 无法证明真实路径或原生拖放成功。

## UI 与后台通信

### 超级面板输入与重复激活

当前开发宿主支持在命令的 `accepts` 声明 `textMimeTypes`、`fileExtensions`、`image`、`directory`、`multiple`、`maxItems` 和 `patterns`。新增规则需要 manifest v2/v3。`directory` 与 `multiple` 默认关闭；文件、目录输入最多 64 项，`maxItems` 不得超出该上限，超过 1 时必须同时启用 `multiple`。文件扩展名包含前导点，按大小写不敏感匹配，`*` 匹配任意文件；目录必须显式启用。`patterns` 仅匹配文本，接受 1–8 个不超过 256 字节的简单正则表达式，不支持 `(?` 扩展、回溯引用与环视。声明 `textMimeTypes` 时需同时命中 MIME 和任意一项正则；只声明 `patterns` 时可按内容直接匹配文本。

在主搜索框粘贴图片、粘贴从资源管理器复制的文件或目录，或拖入真实磁盘文件、目录后，宿主按实际类型展示候选命令。粘贴图片仅接受不超过 5 MiB 的 PNG、JPEG、GIF、BMP、WebP，宿主会验证 Base64 和格式签名，不进行完整图像解码；业务仍需处理图片解码错误。文件匹配按扩展名进行，不保证文件内容与扩展名一致，每个文件不超过 256 MiB。Windows 文件粘贴由宿主读取原生剪贴板路径并转换成短期上下文令牌；前端只收到令牌和文件名，不接受页面直接提交路径。路径只在用户确认某个候选命令后交付；取消、窗口隐藏和输入切换后应重新粘贴或拖入。磁盘文件通过 `activation.context.items` 中的 `ref` 交付，使用 `qtools.context.readChunks(ref)` 读取；目录项为 `{ kind: 'directory', name, path, size: null }`，目录不递归枚举，业务可交给 Node 或已有 `qtools.fs` 接口。该输入与插件页面内的 `ui.onFileDragDrop` 是不同入口，后者继续交付用户实际拖入的路径，不自动创建引用。

再次执行已在独立窗口运行的同一 UI 命令时，宿主保留 iframe、会话与未保存编辑状态，通过 `host.activate` 交付新的 `query`、`context` 和可选的 `activationId`；Node 后台对应收到 `onActivate`。旧文件引用随输入替换失效，需重新获取本次 `context`。迁移或握手中的窗口会在就绪后读取最新激活，不重放所有中间输入。`qtools.ready()` 用于等待初始激活或读取当前激活，不是重复激活订阅；请在等待前注册 `qtools.on('host.activate', handler)`。兼容旧宿主时将 `activationId` 视为可选，不从其内容推导顺序。

主搜索框也会识别已存在的绝对目录路径（含空格的路径可用引号括起），并提供“在资源管理器中打开”的候选。目录在显示和执行时都必须仍然是有效目录。命令模式不显示目录直达候选。

激活处理器应保留未提交的编辑状态，并防止旧异步结果覆盖新输入，例如：

```js
let requestId = 0;
qtools.on('host.activate', async activation => {
  const currentRequest = ++requestId;
  const result = await qtools.backend.invoke('calculate', { text: activation.query });
  if (currentRequest !== requestId) return;
  document.querySelector('#result').textContent = JSON.stringify(result);
});
```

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

开发项目的 `qtools.runtime.pluginId` 是宿主生成的开发运行 ID，原清单 ID 在可选的 `sourcePluginId` 中；`projectId` 与 `development` 用于识别源码会话。宿主管理数据优先写入 `qtools.runtime.dataPath`，不要按源码原 ID 拼出正式插件的数据路径。旧宿主可能省略新增字段，见[正式版与开发版共存](#正式版与开发版共存)。

浏览器 UI 继续在隔离 iframe 中运行，不直接获得 require、Tauri、父页面 DOM 或无限浏览器网络权限。Node 后台按当前操作系统用户身份使用 fs、fetch、net、child_process、npm 包和 .node 模块。Windows ACL、UAC、系统策略以及 native ABI/架构要求仍然生效。Node 24 的原生包需在对应平台准备；终端用户不需要编译器。

## 宿主 API 与业务对话框

Node/UI 共用 storage、clipboard、notifications、dialog、shell 等名称。精确类型见 [浏览器 SDK](../../packages/plugin-sdk/index.d.ts) 与 [Node SDK](../../packages/plugin-sdk/node.d.ts)，用 qtools.capabilities() 判断宿主实现的方法，不用 capabilities 声明充当可用性检查。

当前开发宿主新增 `storage.keys/has/getMany/getUsage` 与 `system.getTheme/getPaths/getInstalledApps`；分页、配额及应用索引边界见[只读存储与系统信息](storage-system.md)。

```js
await qtools.storage.set('preferences', { compact: true });
await qtools.notifications.show({ title: '完成', message: '导出已完成' });
const accepted = await qtools.dialog.confirm({ title: '覆盖草稿？', message: '将替换当前编辑内容。' });
const format = await qtools.dialog.select({ title: '格式', options: [{ id: 'json', label: 'JSON' }] });
const name = await qtools.dialog.prompt({ title: '文件名', defaultValue: 'report' });
```

这些是插件业务对话框。取消分别返回 false/null/null；它们不申请权限。超时、取消与会话结束后处理资源清理，不把取消 Promise 当成已完成系统操作的回滚。

### 网络与宿主托管凭据

UI 使用 `qtools.network.request/upload/download` 发起宿主网络请求。Node SDK 没有 `network` 或 `credentials` 类型包装，但可通过通用 `qtools.request('network.request', { url, credentialId, responseEncoding: 'utf8' })` 调用相同宿主接口，返回 `{ status, headers, data, encoding }`，不返回浏览器 `Response`。普通 Node 联网也可直接使用 `fetch`、`net` 等原生 API；原生请求不会自动使用宿主保存的凭据。

`credentialId` 必须对应已由宿主配置的凭据。宿主把凭据绑定到插件 ID、当前包哈希和精确 HTTPS origin，只在请求时注入预配置的请求头；包或开发运行身份变化后须重新配置。跨 origin 重定向会清除自定义请求头，防止凭据头被转发到其他来源。插件没有创建、列举、删除或读取凭据原文的 API，也没有 `credentials.request()`。此能力不需要额外的 grant 申请，仍受会话生命周期、目标绑定和请求资源上限约束。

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

Node SDK 提供 `context.selectFiles/selectImage`，但没有 `readFile/readChunks/closeFile/writeFile` 包装；Node 如需读取自己选择的引用，可用通用 `qtools.request('context.readFile', { ref, offset, length })` 逐块读取，读到 EOF 后引用会释放。提前停止读取时，调用 `qtools.request('context.closeFile', { ref })` 释放引用。由 UI 激活输入的文件引用有单独的归属规则：同插件、同包哈希的 Node 后台可按会话合同读取该激活引用；其他插件、已升级包或不相关 UI 会话不能复用。处理一般本机文件时优先使用 `selectPaths` 后调用 Node `fs`，不需要显式管理引用和分块。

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

开发者中心的桌面验收使用 `node scripts/verify-developer-center.cjs`；React/Vue 的真实开发服务验收使用 `node scripts/verify-developer-services.cjs`。后者在独立测试目录中创建模板并安装依赖，依次启动 Vite、通过普通宿主导入运行、验证热更新保留编辑内容和真实 SDK 存储，输出日志、截图及 `artifacts/result.json`。已有安装依赖的模板项目可通过 `QTOOLS_TEST_REACT_PROJECT`、`QTOOLS_TEST_VUE_PROJECT` 指定，验收会先复制它们，保留原目录。可用 `QTOOLS_TEST_EXE` 指定测试包可执行文件，用 `QTOOLS_DEBUG_PORT` 调整桌面调试端口；Vite 模板使用 5173 端口，运行前需保持空闲。

Node 与混合模板的源码后台验收使用 `node scripts/verify-developer-backends.cjs`，默认调试端口为 9387。脚本从本地工具资源复制 SDK，移走模板初始化生成的发布预览，验证真实源码运行、后台调用与流式导出、保存源码后重启、过期会话拒绝、正式插件管理边界，以及移除和重新导入后数据保留。该脚本也支持 `QTOOLS_TEST_EXE` 与 `QTOOLS_DEBUG_PORT`，所有项目、宿主数据和截图均位于新的独立测试目录。

桌面联调优先使用「设置 → 开发者」新建或导入项目并在当前宿主运行。AI agent 可在插件运行时执行：

```powershell
# 在 Qtools 仓库根目录执行，按实际位置替换插件路径
$projectRoot = (Resolve-Path ../my-plugin).Path
npm run plugin -- session status --project "$projectRoot"
npm run plugin -- session run main --project "$projectRoot" --text "测试输入"
npm run plugin -- session logs --project "$projectRoot" --follow
npm run plugin -- session screenshot --project "$projectRoot" --out .qtools/dev/current.png
```

CLI 可查看状态和日志、触发命令、检查界面、执行限定的 CSS 目标操作并保存当前界面截图。真实 API、文件、网络和 Node 行为以宿主实际实现为准；截图与日志只应保存必要内容，不要记录用户数据正文、凭据或完整环境变量。开发交付应包含源码、README、归档位置、SHA-256、最低版本、能力说明、已执行验证和准确的未验证范围。

源码项目的 UI `console` 正文仅进入开发日志，方便定位联调问题；正式安装插件仍只记录调用元信息，不保存控制台正文。
