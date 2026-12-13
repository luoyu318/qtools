# qtools-plugin

Qtools 插件的项目模板、源码联调和发行包工具。推荐在桌面版「设置 → 开发者」新建或导入项目，然后点击「运行插件」，在 Qtools 主搜索窗口中查看插件界面。项目登记会保留，重启 Qtools 后可以继续开发；开发命令也会出现在宿主搜索中。

仓库内使用 `npm run plugin -- <command>`；安装 CLI 后使用 `qtools-plugin`。CLI 要求 Node >=20，不依赖 PowerShell。

也可将 SDK 与 CLI 的本地 npm 压缩包一起安装到仓库外的项目：`npm install --save-dev <qtools-plugin-sdk-0.7.0-rc.1.tgz> <qtools-plugin-0.7.0-rc.1.tgz>`，再使用 `npx --no-install qtools-plugin`。SDK 是显式依赖，模板生成不依赖 checkout 的目录结构。压缩包不代表已经发布到公共 registry。

```text
npm run plugin -- init ../my-plugin --id dev.example.my-plugin --template ui
npm run plugin -- init ../react-plugin --id dev.example.react-plugin --template react
npm run plugin -- init ../vue-plugin --id dev.example.vue-plugin --template vue
npm run plugin -- test ../my-plugin
npm run plugin -- validate ../my-plugin
npm run plugin -- dev ../my-plugin
npm run plugin -- session status --project ../my-plugin --json
npm run plugin -- session run main --project ../my-plugin --text "测试输入" --json
npm run plugin -- session logs --project ../my-plugin --json
npm run plugin -- session screenshot --project ../my-plugin --out artifacts/plugin.png --json
npm run plugin -- session stop --project ../my-plugin --json
npm run plugin -- pack ../my-plugin --out ../my-plugin.qplugin
```

`init --template ui|react|vue|node|hybrid` 分别创建静态 UI、React、Vue、持久 Node 后台、UI + Node 后台项目，默认 manifest v3。只接受空目录，不覆盖已有项目。静态 UI 也支持 `--manifest-version 2`。

CLI 0.7.0-rc.1 支持 Qtools 0.4.2 的可选 `window` 清单配置。`window.frame` 省略或设为 `host` 使用宿主标题栏，`custom` 让独立窗口由插件自绘；嵌入主窗仍有宿主控件。配置仅用于 v2/v3 UI，尺寸与最小最大值会由 CLI 和宿主分别校验。SDK 0.7.0-rc.1 的 `qtools.window` 提供窗口控制，`qtools.ui.onFileDragDrop` 接收插件视口 CSS 坐标和实际 drop 后的文件路径。示例见 `plugins/window-drop-panel`，精确合同见[开发指南](../../docs/plugins/developer-guide.md#独立窗口与自绘标题栏)。

- `ui`：可立即导入开发者中心并运行，修改 `src/` 文件后自动刷新，无需先安装前端依赖。
- `react` / `vue`：在生成目录执行 `npm install`、`npm run dev`，保留开发服务终端，再在开发者中心运行。模板使用 Vite 7，开发机需 Node 20.19+ 或 22.12+。发布前执行 `npm run build`。
- `node` / `hybrid`：先安装生产 SDK 和开发 CLI。若公共 registry 尚无对应版本，使用随源码分发的本地 tarball；再导入、运行并查看项目日志。Node 模板没有 UI，开发中心会提供启动后台的开发命令。

桌面包自带运行宿主联调所需的 Node 和 CLI；项目自己的前端构建链与生产依赖在开发机准备。宿主不会自动启动或停止项目的 Vite 终端。

## 源码入口

项目 `manifest.json` 中的 `entry` 始终指向发行产物；可用本地扩展 `development.entry` 指定开发入口：

```json
{
  "entry": "dist/index.html",
  "development": { "entry": "src/index.html" }
}
```

框架项目将 `development.entry` 改为 `http://127.0.0.1:5173/`。开发中心也提供入口编辑框。静态入口须为项目内安全的 HTML 相对路径；开发服务只支持无凭据、无片段的回环 HTTP 地址。项目可以在尚无 `dist/` 时登记和运行。正式包仍使用严格清单合同，CLI 打包时去掉 `development`，源文件保持原样；正式 manifest schema 描述发行包，源码扩展由 CLI 和开发者中心单独校验。

Vite 模板固定使用 `127.0.0.1:5173`，设置 `strictPort`、CORS 与同端口 HMR WebSocket。修改端口时，同时修改 `development.entry` 和 `vite.config.js` 中的 `server.port` / `server.hmr`。同时运行多个框架项目时分配不同端口。

当前宿主直接加载开发源码。点击项目卡片，可展开或收起紧跟该卡片下方的设置；其中可选择命令、输入测试文本、修改开发入口、查看日志和打包。运行界面右上角提供重载、调试与「独立窗口」，由同一个宿主迁移插件，编辑状态使用 `qtools.state.register` 保存和恢复。开发数据按项目隔离，开发命令不会作为正式插件安装；移除登记会保留源码和数据。

静态源码保存、清单或后台变更会重建开发会话，并重新激活当前命令及输入。激活处理器需考虑重复文件、网络等副作用。框架项目由开发服务器热更新，通常保留当前会话和编辑状态。

## 同 ID 源码项目

包含共存变更的当前宿主可同时保留正式插件和相同 ID 的开发源码，不需要修改 `manifest.json` 或卸载正式版。不同源码目录即使使用同一原 ID，也会得到各自稳定的项目 key 与开发运行 ID；通常为 `<源码ID>.dev.<24位项目key>`，超长原 ID 会安全缩短。开发命令有 `[开发]` 标记，卡片分别展示源码 ID 与运行 ID，宿主管理的 KV、Node 数据目录和窗口状态独立。`pack` 从源码清单读取原 ID，不把开发运行 ID 写入发行包。

CLI 使用规范化的 `--project <directory>` 发现和鉴权会话，不按源码 ID 匹配。多个开发项目的登记、数据与独立窗口可以共存；同一宿主的联调通道关联当前项目。切换时先在开发者中心运行目标项目，通道随之切换，再对 `session` 命令传该目录并重新读取状态。`session status` 和宿主 watcher 的 `project.loaded` 可含 `pluginId`、`sourcePluginId`：前者为开发运行 ID，后者为源码原 ID；运行清单的 `manifest.id` 也可能是派生后的开发 ID。旧宿主不返回这些字段时按旧合同读取，不手改源码 ID 以匹配运行清单。

新项目不自动复制正式插件数据，也没有正式数据快照入口。旧开发登记仅在来源 hash 确认后迁移宿主管理数据，保留源及已有目标；Node 自行访问的文件和外部业务资源不自动隔离。完整规则见[正式版与开发版共存](../../docs/plugins/developer-guide.md#正式版与开发版共存)。

## 构建与交付

`build`/`validate`/`pack` 对旧项目保留 `src/` 到 `dist/` 的复制约定；`validate` 只读。v3 项目可在 `package.json` 的 `qtools.build` 配置真实前端构建，manifest 的 `backend` 会随包交付，`dependencies` 中的生产 npm 依赖也会纳入包；构建阶段需要在开发机执行 `npm ci`。源码、符号链接、设备名、路径穿越、大小写冲突、资源缺失、非法版本、未知字段和体积限制都会校验；capabilities 仅用于披露。归档固定 1980-01-01 时间戳并按路径字节序排序，不包含源码、`.git`、测试或开发依赖。

自定义插件图标：将图片放在 `src/icon.png`，在 manifest v1/v2 中添加 `"icon": "dist/icon.png"`，构建后会随包交付。也可声明 `dist/` 外的包内相对路径，例如 `assets/icon.png`；CLI 会单独纳入该文件。`init` 不生成默认图标。宿主显示 PNG、JPEG、GIF、WebP、ICO 和 SVG，读取上限 512 KiB；超限、无法识别或加载失败时使用默认图标，CLI 不因图片内容不可显示而拒绝包。声明的路径必须安全且文件存在，不能使用远程 URL 或 data URL。详见 [插件图标](../../docs/plugins/developer-guide.md#插件图标)。

`test` 真正调用 Node test runner 并传回退出码；采用 Vitest 等其他框架的旧插件应运行自己的测试脚本。`dev` 需要主动执行，只监听 `127.0.0.1`，校验 Host 头并且只提供已打包的静态资源，不会暴露项目任意路径。预览模拟插件独立存储与通知，拒绝联网、文件、系统剪贴板和原生执行。源文件修改会重新校验、打包和刷新；真实宿主 API、后台生命周期与窗口迁移必须在 Qtools 桌面安装包中测试。

`dev --once` 用于 CI 验证开发服务能启动并正常退出；`--port` 可指定本机端口。`validate file.qplugin` 会实际解析 ZIP 并检查 CRC、中央/本地条目、一致路径和解压上限。`--host-version` 可用于兼容矩阵，默认 0.4.2。v3 的 Node 引擎默认面向 Qtools 随应用交付的 Node 24 主版本。

## CLI 与 AI agent 联调

先在开发者中心运行项目，再从另一个终端调用同一个会话，例如 `qtools-plugin session status --project <directory> --json`。宿主通过当前用户受保护的 Named Pipe 提供 JSON-RPC；项目挂载后输出 `project.loaded` 与 generation，握手后产生 `view.ready` / `runtime.ready`。`--json` 的标准输出只包含机器可读 JSON，诊断写入标准错误。

`session` 命令连接同一个开发会话，可查询状态、运行清单命令、重载、读取日志、检查有限 UI 结构、执行受限操作、截图和停止。命令需要项目的 `.qtools/dev/session.json` 或显式 `--session`；会话 token 从受保护文件读取，不写入命令行、JSON 输出或日志。截图和 UI 操作必须带当前 generation，过期视图会被宿主拒绝。Node-only 项目不提供截图。

`dev <project> --host --watch` 只连接已运行的桌面会话。支持源码挂载的会话由宿主负责文件监听，CLI 只观察状态，不重复打包或启动第二个源码监听器。没有活动会话时，先打开 Qtools，在开发者中心导入并运行项目；CLI 不启动其他宿主。内部旧快照会话仍构建并加载 `.qplugin`，构建失败保留上一成功代次，更新成功后不自动重放命令。关闭开发会话后 CLI 监听自动退出。

没有单独安装 CLI 时，可从 Qtools 目录调用 `node\node.exe resources\qtools-plugin\bin\qtools-plugin.mjs session status --project "D:\Plugins\my-plugin" --json`。完整流程见[插件开发指南](../../docs/plugins/developer-guide.md)。

回归测试：`npm run plugin:test`。Schema 同步：`node tools/qtools-plugin/generate-schema.mjs`。示例源码中的 SDK 同步与打包：`npm run plugin:examples`。
