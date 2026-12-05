# qtools-plugin

仓库内直接运行 `npm run plugin -- <command>`，或 `npm install` 后使用 workspace 的 `qtools-plugin` 可执行命令。命令由 Node >=20 运行；CLI 不依赖 PowerShell，不会在打包时执行插件代码。

也可将 SDK 与 CLI 的本地 npm 压缩包一起安装到仓库外的项目：`npm install --save-dev <qtools-plugin-sdk-0.2.0.tgz> <qtools-plugin-0.2.0.tgz>`，再使用 `npx --no-install qtools-plugin`。SDK 是显式依赖，模板生成不依赖 checkout 的目录结构。压缩包不代表已经发布到公共 registry。

```text
npm run plugin -- init ../my-plugin --id dev.example.my-plugin
npm run plugin -- test ../my-plugin
npm run plugin -- validate ../my-plugin
npm run plugin -- dev ../my-plugin
npm run plugin -- pack ../my-plugin --out ../my-plugin.qplugin
```

`build`/`validate`/`pack` 会从 `src/` 重建项目自己的 `dist/`。没有 `src` 的传统项目保留现有 `dist`；源码、符号链接、设备名、路径穿越、大小写冲突、资源缺失、非法版本、未知字段、权限用途和体积限制都会校验。归档固定 1980-01-01 时间戳并按路径字节序排序，不包含源码、`.git`、测试、凭据或 `node_modules`。

自定义插件图标：将图片放在 `src/icon.png`，在 manifest v1/v2 中添加 `"icon": "dist/icon.png"`，构建后会随包交付。也可声明 `dist/` 外的包内相对路径，例如 `assets/icon.png`；CLI 会单独纳入该文件。`init` 不生成默认图标。宿主显示 PNG、JPEG、GIF、WebP、ICO 和 SVG，读取上限 512 KiB；超限、无法识别或加载失败时使用默认图标，CLI 不因图片内容不可显示而拒绝包。声明的路径必须安全且文件存在，不能使用远程 URL 或 data URL。详见 [插件图标](../../docs/plugins/developer-guide.md#插件图标)。

`test` 真正调用 Node test runner 并传回退出码；采用 Vitest 等其他框架的旧插件应运行自己的测试脚本。`dev` 需要主动执行，只监听 `127.0.0.1`，校验 Host 头并且只提供已打包的静态资源，不会暴露项目任意路径。预览模拟插件独立存储与通知，拒绝联网、文件、系统剪贴板和原生执行。源文件修改会重新校验、打包和刷新；真实权限与窗口迁移必须在 Qtools 桌面安装包中测试。

`dev --once` 用于 CI 验证开发服务能启动并正常退出；`--port` 可指定本机端口。`validate file.qplugin` 会实际解析 ZIP 并检查 CRC、中央/本地条目、一致路径和解压上限。`--host-version` 可用于兼容矩阵，默认 0.2.0。

回归测试：`npm run plugin:test`。Schema 同步：`node tools/qtools-plugin/generate-schema.mjs`。示例源码中的 SDK 同步与打包：`npm run plugin:examples`。
