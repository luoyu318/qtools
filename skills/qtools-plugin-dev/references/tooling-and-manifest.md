# 工具链与清单

当前源码快照面向 Qtools、SDK、CLI 0.4.0。CLI 需要 Node >=20；用户机器由宿主提供固定 Node 24 运行时。技能附带 `assets/tooling/qtools-plugin-sdk-0.4.0.tgz` 和 `assets/tooling/qtools-plugin-0.4.0.tgz`，可脱离仓库开发 v3 插件。包尚未发布公共 npm registry 时，同时使用这两个本地压缩包，不使用会自动下载的 npx 命令。

## 仓库内开发

仓库尚未发布公共 npm 包时，先从当前源码生成本地 SDK/CLI 压缩包，再给 hybrid 或 node 项目安装生产 SDK 和开发 CLI。可以从仓库根目录执行：

```powershell
npm pack --workspace @qtools/plugin-sdk --pack-destination .\releases\0.4.0\developer-tools
npm pack --workspace qtools-plugin --pack-destination .\releases\0.4.0\developer-tools
npm run plugin -- init ..\my-plugin --template hybrid --id dev.example.my-plugin
```

随后按下一节在项目 package.json 中一次性指定两个本地包并安装，SDK/CLI 路径换成刚生成的 tarball。这样不会在安装第一个包时尝试从 registry 查找另一个尚未发布的包。

## 只持有此技能

在仓库外的任务目录执行。`$skillRoot` 设为本技能实际绝对路径；`$projectRoot` 必须不存在或为空。先把工具包安装到独立目录，再创建项目：

```powershell
$skillRoot = 'C:/path/to/qtools-plugin-dev'
$toolRoot = Join-Path (Get-Location) 'qtools-dev-tools'
$projectRoot = Join-Path (Get-Location) 'my-plugin'
$sdkPackage = (Join-Path $skillRoot 'assets/tooling/qtools-plugin-sdk-0.4.0.tgz').Replace('\', '/')
$cliPackage = (Join-Path $skillRoot 'assets/tooling/qtools-plugin-0.4.0.tgz').Replace('\', '/')
npm install --prefix "$toolRoot" --ignore-scripts --no-audit --no-fund "$sdkPackage" "$cliPackage"
$pluginCli = Join-Path $toolRoot 'node_modules/qtools-plugin/bin/qtools-plugin.mjs'
node "$pluginCli" init "$projectRoot" --template hybrid --id dev.example.my-plugin

npm --prefix "$projectRoot" pkg set "dependencies.@qtools/plugin-sdk=file:$sdkPackage" "devDependencies.qtools-plugin=file:$cliPackage"
npm install --prefix "$projectRoot" --ignore-scripts --no-audit --no-fund
npm run --prefix "$projectRoot" build
npm run --prefix "$projectRoot" validate
npm run --prefix "$projectRoot" pack
node "$pluginCli" validate "$projectRoot/dev.example.my-plugin-0.1.0.qplugin"
Get-FileHash -Algorithm SHA256 "$projectRoot/dev.example.my-plugin-0.1.0.qplugin"
```

每一步成功后再执行下一步。npm 仍可能从 registry 或缓存安装 semver，此流程不承诺无缓存离线安装。hybrid/node 把 SDK 保留在 dependencies、CLI 放在 devDependencies；安装其他依赖或运行其构建脚本按插件实际需要处理。向别人移交源码时，把 file: 路径换成对方可访问的 tarball，并保留可移植的本地 `qtools-plugin` npm scripts。

`ui` 模板使用静态 UI，`hybrid` 使用 UI + Node，`node` 使用无界面的持久后台。init 只创建空项目和模板文件；后台模板可以在安装 SDK 前初始化。旧插件不重新 init。validate/pack 需要已安装的生产 SDK，并且只把生产依赖放入插件归档。UI 模板生成的 npm scripts 可能包含初始化工具的绝对路径，交付源码前改为 `qtools-plugin build .`、`qtools-plugin validate .` 等本地 bin 命令。

## 清单与构建行为

v3 清单：entry 可选 HTML，backend 可选 .mjs/.cjs/.js，二者至少一个。lifecycle 为 on-demand/persistent，后者要求 backend。contributes.commands 可为空以支持无界面后台。engines.qtools/node 使用 Rust 兼容的逗号比较式。capabilities 是 [{id,reason}]，仅用于展示，不阻止调用。resources 列出额外包内目录/文件；CLI 纳入 backend 目录、生产 dependencies、package.json/lock、LICENSE/NOTICE，不交付开发依赖。

validate 只读；pack/dev 构建一次。默认静态项目复制 src 到 dist；框架项目通过 package.json 的 qtools.build 配置真实构建命令。不要把未经编译的 TS/JSX 当作浏览器产物，也不要让静态 copier 重写已有框架 dist。

安全相对包路径支持 @scope/npm，拒绝路径穿越、设备名、反斜线、冒号、符号链接、大小写冲突和尾点/空格。预算为压缩 256 MiB、解压 1 GiB、单文件 256 MiB、32768 文件、manifest 128 KiB。完整指南见仓库 docs/plugins/developer-guide.md，精确类型见 sdk-api.d.ts/node-api.d.ts，结构见 manifest-v3.schema.json。
