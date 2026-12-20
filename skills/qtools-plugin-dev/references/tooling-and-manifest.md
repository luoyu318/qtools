# 工具链与清单

本快照核对 Qtools、SDK 与 CLI 当前统一为 0.10.0；宿主提供 Node 24.13.0，开发 CLI 需要 Node >=20。技能附带 `assets/tooling/qtools-plugin-sdk-0.10.0.tgz` 和 `assets/tooling/qtools-plugin-0.10.0.tgz`，版本与 SHA-256 见 [分发清单](../assets/tooling/bundle.json)。平台组件按统一版本同步；插件清单中的最低宿主兼容版本按实际 API 单独填写。不要假定这些包已在公共 registry 发布。

当前开发工作区的工具包还校验 v2/v3 上下文规则 `directory/multiple/maxItems/patterns`、v3 命令 `mode` 与 `contributes.searchProviders`。无界面 action/background 需 backend；动态搜索还需 `lifecycle:'persistent'`，提供者不能超过 8 项。CLI 静态校验通过不表示旧同版本安装包已包含宿主实现；新增功能的最低发行版本尚待发布验收，不能提高既有插件历史兼容下限冒充支持。接口边界见 [当前源码新增能力](host-apis.md#当前源码新增能力)。

既有 Qtools-Plugins 七款 UI 插件仍使用 manifest v2、协议 `qtools.plugin/2`、本地 0.2.0 SDK/CLI，最低宿主 `>=0.2.0, <1.0.0`。维护时使用项目自己的 lockfile、tooling 和脚本。新建面向 0.4.x 的插件使用下面的 v3 工具链；需要旧宿主支持时先确认真实能力，不擅自提高最低版本。

## 仓库内开发

仓库内可直接从根目录使用当前 CLI：

```powershell
npm run plugin -- init ..\my-plugin --template hybrid --id dev.example.my-plugin
```

随后按下一节安装真实依赖，`$skillRoot` 指向仓库的 `skills/qtools-plugin-dev`。刷新技能工具包使用 [维护流程](maintaining.md)，不要把新包写进历史 releases 目录。

## 只持有此技能

在仓库外的任务目录执行。`$skillRoot` 设为本技能实际绝对路径；`$projectRoot` 必须不存在或为空。先把工具包安装到独立目录，再创建项目：

```powershell
$skillRoot = (Resolve-Path './qtools-plugin-dev').Path
$toolRoot = Join-Path (Get-Location) 'qtools-dev-tools'
$projectRoot = Join-Path (Get-Location) 'my-plugin'
$sdkPackage = (Join-Path $skillRoot 'assets/tooling/qtools-plugin-sdk-0.10.0.tgz').Replace('\', '/')
$cliPackage = (Join-Path $skillRoot 'assets/tooling/qtools-plugin-0.10.0.tgz').Replace('\', '/')
npm install --prefix "$toolRoot" --ignore-scripts --no-audit --no-fund "$sdkPackage" "$cliPackage"
$pluginCli = Join-Path $toolRoot 'node_modules/qtools-plugin/bin/qtools-plugin.mjs'
node "$pluginCli" init "$projectRoot" --template hybrid --id dev.example.my-plugin

# 源码包自带工具包，以相对 file: 依赖移交。
New-Item -ItemType Directory -Force (Join-Path $projectRoot 'tooling') | Out-Null
Copy-Item -LiteralPath $sdkPackage, $cliPackage -Destination (Join-Path $projectRoot 'tooling')
npm --prefix "$projectRoot" pkg set "dependencies.@qtools/plugin-sdk=file:tooling/qtools-plugin-sdk-0.10.0.tgz" "devDependencies.qtools-plugin=file:tooling/qtools-plugin-0.10.0.tgz"
npm --prefix "$projectRoot" pkg set "scripts.build=qtools-plugin build ." "scripts.validate=qtools-plugin validate . --host-version 0.4.2" "scripts.dev=qtools-plugin dev ." "scripts.pack=qtools-plugin pack . --host-version 0.4.2"
npm install --prefix "$projectRoot" --ignore-scripts --no-audit --no-fund
npm run --prefix "$projectRoot" build
npm run --prefix "$projectRoot" validate
npm run --prefix "$projectRoot" pack
node "$pluginCli" validate "$projectRoot/dev.example.my-plugin-0.1.0.qplugin" --host-version 0.4.2
Get-FileHash -Algorithm SHA256 "$projectRoot/dev.example.my-plugin-0.1.0.qplugin"
```

每一步成功后再执行下一步。npm 仍可能从 registry 或缓存安装 semver，此流程不承诺无缓存离线安装。hybrid/node 把 SDK 保留在 dependencies、CLI 放在 devDependencies；纯 UI 可将 SDK 放入 devDependencies。`--ignore-scripts` 适用于官方工具包，业务依赖若需要原生编译或构建脚本，按其真实要求在开发机准备。

`ui` 模板使用静态 UI，`react` / `vue` 使用 Vite，`hybrid` 使用 UI + Node，`node` 使用无界面的持久后台。init 要求空目录，生成起始源码；静态 UI 会首次构建，框架源码可在尚无 dist 时导入。后台模板可以在安装 SDK 前初始化；已有插件不重新 init。后台 validate/pack 需要已安装的生产 SDK。UI 模板生成脚本可能包含工具绝对路径，以上本地 bin 脚本同样适用 UI。模板测试只验证清单，不能代替业务测试。

## 真实宿主源码联调

在 Qtools「设置 → 开发者」导入项目并点击「运行插件」，插件 UI 会打开在主搜索窗口。点击项目卡片展开其正下方的设置，可选择命令、输入测试文本、编辑开发入口、查看日志和打包；再次点击可收起。运行界面右上角提供重载、调试与「独立窗口」，使用 `qtools.state.register` 提供窗口迁移状态。纯 Node 项目通过项目日志观察后台。

静态 UI 的 `development.entry` 通常为 `src/index.html`；保存源码后宿主重载并重新激活当前命令和测试输入。清单和后台变更也会重建会话；激活处理器应考虑重复执行的副作用。React/Vue 项目先执行 `npm install`、`npm run dev`，保持开发服务终端运行，再导入、运行。模板使用 Vite 7，开发机需 Node 20.19+ 或 22.12+；默认回环地址为 `http://127.0.0.1:5173/`。修改端口时同时更新 manifest 的开发入口与 Vite server/HMR 配置。HMR 通常保留会话和编辑状态。

按 [自动化调试教程](automated-debugging.md) 将 `$projectRoot` 设为插件目录的绝对路径。AI agent 使用 `qtools-plugin session status --project "$projectRoot" --json` 读取当前会话，再调用 run/logs/inspect/action/screenshot。`qtools-plugin dev . --host --watch --json` 也只连接已有活动会话，由源码宿主负责监听；没有会话时先在开发者中心运行项目。它不会启动其他宿主。旧快照会话的 watch 仍构建并加载成功快照，失败时保留上一成功代次，且不自动运行命令。普通 `dev` 为浏览器 mock 预览，不能证明真实宿主 API 或 Node 生命周期。

### 同 ID 开发项目

包含共存变更的宿主允许正式插件与同 ID 源码、以及多个同 ID 源码目录并存。保留磁盘 `manifest.json` 的原 ID，不为导入修改 ID，也不先卸载正式版。宿主只在内存里派生开发运行 ID，通常为 `<源码ID>.dev.<24位项目key>`；原 ID 超长时会缩短前缀并加入摘要。同一规范化目录的 key 稳定，移动或复制到不同目录会形成不同项目。搜索开发命令带 `[开发]`，卡片显示源码 ID 和运行 ID；CLI `pack` 使用源码原 ID。

`DevProject`、`DevStatus`、CLI watcher `project.loaded` 和启动元数据 `development` 中的 `pluginId` 是开发运行 ID，`sourcePluginId` 是源码原 ID。多个开发登记、数据与独立窗口可以共存；同一宿主的 CLI 通道关联当前联调项目。切换时先在开发者中心运行目标项目，通道随之切换，再用该目录的 `--project` 发现和鉴权，并重新读取状态；不用原 ID 选会话。兼容旧宿主时新增字段可能缺失，不解析后缀猜测原 ID；Node/API 字段见 [运行身份](host-apis.md#开发运行身份与数据)。

新项目使用独立宿主管理数据，不自动复制正式插件数据。升级旧开发登记时，只有旧记录的来源 hash 与该项目一致，才复制 SDK KV、Node 数据文件和窗口状态；源保留，目标已有内容不覆盖，无法确认归属的正式记录不动。凭据因身份绑定需在新开发实例重新配置，原身份记录保留。不要手动挪走正式数据或删除正式插件来修复导入问题；先查看项目日志。此版没有正式数据快照入口。Node 自定路径、原生 `fs` 和远程业务资源仍由插件选用测试资源。

## 清单与构建行为

完整字段见 [v3 Schema](manifest-v3.schema.json)，类型概要见 [UI 类型](sdk-api.d.ts)。CLI 与 Rust 还检查资源和引擎等语义。

```json
{
  "manifestVersion": 3,
  "id": "dev.example.my-plugin",
  "name": "我的插件",
  "version": "0.1.0",
  "engines": { "qtools": ">=0.4.2, <1.0.0", "node": ">=24.0.0, <25.0.0" },
  "entry": "dist/index.html",
  "backend": "backend/index.mjs",
  "lifecycle": "on-demand",
  "capabilities": [{ "id": "node.runtime", "reason": "在本地后台处理文件与长任务" }],
  "contributes": { "commands": [{ "id": "main", "title": "我的插件", "keywords": ["my-plugin"] }] },
  "data": { "version": 1, "compatibleVersions": [] }
}
```

- `id` 是稳定小写反向域名，软件 `version` 是严格 SemVer。`description`、`publisher`、`icon` 可选。保留既有命令 ID。`engines.qtools/node` 用 Rust 兼容的逗号比较式，不用 npm 的 OR / hyphen / x 范围；CLI 默认校验宿主为 0.4.2，其他目标版本显式传 `--host-version 0.4.2`。
- `entry` 是可选 HTML，`backend` 是可选 .mjs/.cjs/.js，二者至少一个。`lifecycle` 默认 on-demand；persistent 要求 backend。`contributes.commands` 最多 32 个，v3 可以为空，适合无界面后台。`commands[].accepts` 表达文本 MIME、文件扩展名、图片上下文匹配，不用于限制直接 Node 行为。
- `capabilities` 是 `[{id,reason}]`，仅用于展示；0.4.x 的旧 `permissions` 也不授予或拒绝调用。`resources` 列出额外包内目录/文件。CLI 自动纳入 dist、backend 所在顶层目录、后台递归生产/可选依赖、v3 的 package/lock、LICENSE/NOTICE；不交付开发依赖。避免在整体纳入的目录放秘密或测试数据。workspace 依赖链接会物化，其他符号链接拒绝。
- `icon` 是包内图片，如 `dist/icon.svg`。宿主显示上限 512 KiB，支持 PNG/JPEG/GIF/WebP/ICO/SVG；远程/data URL 不可用。核对归档实际包含图标，显示失败时宿主用默认图标。
- `data.version` 是持久格式，省略等于 1；`compatibleVersions` 只声明真正可读/可迁移的旧格式，宿主不自动转换数据。它独立于插件软件版本和窗口快照版本。
- `window` 是 0.4.2 的可选独立 UI 窗口配置，v2/v3 且有 entry 时可用。`frame` 为 host/custom，省略保留宿主标题栏；宽高、最小最大尺寸以逻辑像素配置，host 下限 520×380，custom 下限 64×64，尺寸上限 8192。支持 resizable/maximizable/transparent/shadow 与 position:center|remember；不要写入原生异形、穿透、整体透明度等未实现字段。精确接口与拖放合同见 [窗口与文件拖放](host-apis.md#窗口与文件拖放)。

validate 只读且不会刷新 dist，先 build 再校验；pack/dev 会构建。默认静态项目复制 src 到 dist；框架项目设置 `"qtools": { "build": "npm run build:ui" }`，不要递归调用 CLI build。自有 scripts.build 可让静态 copier 退出，但只有配置 qtools.build 才会使 pack 自动执行该编译。未经编译的 TS/JSX、浏览器裸 npm import 不能直接使用。

安全相对包路径支持 @scope/npm，拒绝绝对路径、穿越、设备名、反斜线、冒号、大小写冲突和尾点/空格。预算为压缩 256 MiB、解压 1 GiB、单文件 256 MiB、32768 文件、manifest 128 KiB；UI 单资源另有 16 MiB 限制。ZIP 固定路径顺序与时间戳，相同字节输入应同哈希；跨 LF/CRLF 检出不能直接保证同哈希。
