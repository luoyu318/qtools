# 工具链与清单

## 版本与来源

此技能的工具包和合同快照来自 Qtools 仓库提交 `2c0d2bd`，SDK/CLI/宿主版本为 `0.2.0`，CLI 需要 Node.js 20 或更新版本。两个 npm 包尚未发布到公共 registry；不要用会自动下载的 `npx qtools-plugin` 代替本地工具。

技能目录内：

- `assets/tooling/qtools-plugin-sdk-0.2.0.tgz`：`@qtools/plugin-sdk`。
- `assets/tooling/qtools-plugin-0.2.0.tgz`：`qtools-plugin`。
- `references/sdk-api.d.ts`：原始 `packages/plugin-sdk/index.d.ts` 快照。
- `references/manifest-v2.schema.json`：原始 `docs/schemas/qtools-plugin-v2.schema.json` 快照。

在 Qtools 仓库工作时以对应版本的 `tools/qtools-plugin/`、`packages/plugin-sdk/`、`docs/plugins/developer-guide.md` 为依据。维护技能时同步工具包、类型、Schema 和本文版本，并重新跑仓库外开发验证；不要只更新版本说明。

## 路线一：已有 Qtools 仓库

确认所在位置确实包含 `tools/qtools-plugin/bin/qtools-plugin.mjs` 和 `packages/plugin-sdk/package.json`。不要把示例绝对路径或某台电脑的位置写死。

在仓库根目录运行；依赖已经可用时无需再次安装：

```powershell
npm ci
npm run plugin -- init ../my-plugin --id dev.example.my-plugin --name 我的插件
npm run plugin -- test ../my-plugin
npm run plugin -- validate ../my-plugin --host-version 0.2.0
npm run plugin -- pack ../my-plugin --out ../my-plugin.qplugin --host-version 0.2.0
```

`--out` 相对 CLI 当前工作目录解析。新增插件也可放在用户指定的项目目录，不必放进宿主仓库。

## 路线二：只持有此技能

在任务目录内创建专用工具目录，把两个本地压缩包一起安装，避免 CLI 去 registry 寻找尚未发布的 SDK。下面假设当前目录是任务目录，`$skillRoot` 已根据实际技能位置设置为绝对路径：

```powershell
$toolRoot = Join-Path (Get-Location) 'qtools-dev-tools'
New-Item -ItemType Directory -Path $toolRoot -Force | Out-Null
npm install --prefix "$toolRoot" --save-dev --no-audit --no-fund `
  "$skillRoot/assets/tooling/qtools-plugin-sdk-0.2.0.tgz" `
  "$skillRoot/assets/tooling/qtools-plugin-0.2.0.tgz"
if ($LASTEXITCODE -ne 0) { throw 'Qtools tooling installation failed' }
$pluginCli = Join-Path $toolRoot 'node_modules/qtools-plugin/bin/qtools-plugin.mjs'
node "$pluginCli" init ./my-plugin --id dev.example.my-plugin --name 我的插件
node "$pluginCli" test ./my-plugin
node "$pluginCli" validate ./my-plugin --host-version 0.2.0
node "$pluginCli" pack ./my-plugin --out ./my-plugin.qplugin --host-version 0.2.0
```

路径包含空格时保持引号。类 Unix shell 使用同样的 npm/node 命令及其原生路径写法。安装工具会按 npm 依赖需要使用缓存或下载 `semver`，不等于已验证离线安装；离线环境需要已有依赖缓存。

`init` 仅接受不存在或空的目标目录；不要先在目标里安装 npm 包再初始化。已有插件不再次 init。

## 实际 CLI

```text
qtools-plugin init <directory> [--id dev.example.tool] [--name Name]
qtools-plugin build [directory]
qtools-plugin validate [directory|file.qplugin] [--host-version 0.2.0]
qtools-plugin pack [directory] [--out file.qplugin] [--host-version 0.2.0]
qtools-plugin test [directory]
qtools-plugin dev [directory] [--port 0] [--once]
```

`test` 在插件根目录发现 Node test runner 测试文件；常用 `*.test.mjs` 或 `*.test.js`，不能把 Vitest 文件交给它。已有测试框架使用项目自己的命令。

`build` 复制 `src/`；有 src 时 validate/pack/dev 也会覆盖 `dist/`。源码放进版本控制，dist 可重建。普通脚本通过 `<script src="./qtools-sdk.js"></script>` 再加载业务脚本；不要直接放入带裸 npm import 的模块或未经编译的 TS/JSX。

`dev` 仅在 `127.0.0.1` 提供低权限预览，源码修改后重新校验/打包。`--port 0` 为随机端口；`--once` 启动后立即关闭，用于检查启动链路。不要让一次性验收留下长期运行的服务器。

模板 npm scripts 嵌入当前 CLI 绝对路径，本机可直接运行 `npm test` / `npm run validate` / `npm run pack`。向别人交付源码时，在目标环境把两个工具包安装为该项目开发依赖，并改为 `qtools-plugin validate .` 等本地 bin 命令；记录可复现安装步骤，不保留作者电脑路径。

## 清单的最小结构

这是使用文本与插件独立存储的 v2 示例；按实际用途删除或添加字段：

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
    { "id": "context.text", "reason": "读取用户明确交给本次插件命令的文本" },
    { "id": "storage", "reason": "只保存本插件的编辑偏好和设置" }
  ],
  "data": { "version": 1, "compatibleVersions": [] }
}
```

字段约束：

- 插件 ID 为小写反向域名；命令 ID 为稳定的小写短 ID；软件版本严格 SemVer。
- `engines.qtools` 使用 Rust 兼容的逗号比较式，不能使用 npm 的 `||`、hyphen range 或 x range。
- `permissions` 为 `{id,reason}` 对象数组；reason 为 8–200 字符，写真实用途。
- `accepts.textMimeTypes` 要求 `context.text`；`fileExtensions` 要求 `context.files.selected`；`image:true` 要求 `context.image`。扩展名形如 `.json`。
- `data` 只允许 v2 + `storage`；删除 storage 时也删除 data。该版本描述持久数据格式，独立于插件软件版本和窗口快照版本。
- 未知属性被拒绝；不要自行添加 `main`、`activationEvents`、权限通配符等其他平台字段。
- 包内路径使用 ASCII 相对路径，禁止绝对路径、反斜线、设备名、`.`/`..`、符号链接、大小写冲突。界面文字可以用中文，路径限制不限制显示内容。
- 包含 manifest、dist、可选 README 和声明图标。包压缩后最多 25 MiB、解压后 20 MiB、256 文件、单文件 4 MiB、manifest 128 KiB。不要把 node_modules、密钥或工作数据放入 dist。

Schema 是结构参考，CLI 继续校验版本、资源引用、权限关联和 ZIP。不能只靠 JSON Schema 声称安装可用。

维护旧 v1 时，manifestVersion 和 SDK protocol 分别为 `1`、`qtools.plugin/1`，权限仅限 `context.text`、`storage`、`clipboard.readText`、`ui.notify`、`shell.openUrl`，没有 data 或文件/图片接受声明。不能在 v1 清单里直接添加 v2 能力；需要这些功能时将最低宿主版本和协议一并升级。
