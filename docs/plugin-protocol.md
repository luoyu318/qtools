# Qtools 插件协议 v1 与 v2

本协议是 Qtools 自有协议。v1 保留既有文本插件兼容；v2 面向 Qtools 0.2.0，增加资源授权、网络、文件、图片与可信原生能力。完整 API 用法见 [开发指南](plugins/developer-guide.md)，本轮完成状态和验收证据见 [开发任务清单](plugin-development-tasks.md)，设计边界见 [开发方案](plugin-development-plan.md)。列出接口不替代任务验收。

## 分版本约定

| 项目 | v1 | v2 |
| --- | --- | --- |
| 清单 | `manifestVersion: 1` | `manifestVersion: 2` |
| 消息 | `qtools.plugin/1` | `qtools.plugin/2` |
| Schema | [v1 JSON Schema](schemas/qtools-plugin-v1.schema.json) | [v2 JSON Schema](schemas/qtools-plugin-v2.schema.json) |
| 公开类型 | [v1 类型](plugin-protocol-v1.d.ts) | [SDK / v2 类型](plugin-protocol-v2.d.ts) |
| 权限 | 原有五项 | 清单声明 + 用户确认的资源范围和有效期 |
| 上下文 | 文本 | 文本，以及用户明确加入的文件/图片引用 |

清单结构、宿主兼容范围和消息协议是三个不同版本约束。未知清单/协议版本必须拒绝，不能静默按旧版解释高权限。宿主发送 `{type:'qtools:init',protocol}` 与专属 MessagePort，SDK 通过通道协商并可固定预期协议。

## 清单与插件包

`.qplugin` 是 ZIP，包含 `manifest.json` 和清单 `entry` 指向的静态 HTML/JS/CSS 等资源。插件 ID 使用小写反向域名；命令 ID 是插件内唯一稳定短 ID；版本为严格 SemVer，兼容范围使用 Rust semver 语法。静态索引贡献命令，不在每次键入时执行插件代码。

v1 最小示例（可在 0.1.x 与 0.2.0 使用）：

```json
{
  "manifestVersion": 1,
  "id": "dev.example.text-tool",
  "version": "0.1.0",
  "name": "文本工具",
  "engines": { "qtools": ">=0.1.0, <1.0.0" },
  "entry": "dist/index.html",
  "contributes": {
    "commands": [{
      "id": "convert",
      "title": "文本转换",
      "keywords": ["convert", "转换"],
      "accepts": { "textMimeTypes": ["text/plain", "application/json"] }
    }]
  },
  "permissions": [
    { "id": "context.text", "reason": "读取用户明确交给本次转换命令的文本内容" }
  ]
}
```

v1 仅接受文本；其 Schema 与类型不再列入图片、文件、网络等未属于 v1 的能力。v2 示例见 [开发指南](plugins/developer-guide.md#目录与清单)。

包路径为包内相对路径，禁止绝对路径、反斜线、冒号、设备名、`.`/`..`、符号链接、路径穿越和大小写冲突。安装器独立检查 ZIP、资源、重复 ID、兼容性与限额，不信任 CLI 已经校验的结果。压缩包 25 MiB、解压后 20 MiB、最多 256 文件、单文件 4 MiB；清单 128 KiB。

v1、v2 清单均支持可选的插件级 `icon`，值为真实包内文件的相对路径，例如 `"icon": "dist/icon.png"`。所有命令共用插件图标，不设命令级图标。宿主显示 PNG、JPEG、GIF、WebP、ICO 和 SVG，图标读取上限 512 KiB；未声明、安装后读取失败、超限、无法识别或图片加载失败时显示默认图标，不阻止插件使用。清单指向缺失文件或不安全路径仍按资源校验拒绝。完整源码与打包示例见 [插件图标](plugins/developer-guide.md#插件图标)。

安装比较版本与包哈希。同版本同内容表示已安装，同版本不同内容默认拒绝；开发重装与降级必须显式选择。目录暂存、切换、数据库登记、索引刷新与清理分别留恢复状态，启动时处理未完成安装。publisher 文本不是验证过的发布者身份。

## 激活、隔离与请求

每条命令的宿主条目 ID 为 `plugin:<plugin-id>/<command-id>`。用户选中命令后，宿主创建绑定插件、命令、窗口和包身份的会话。文本只在获准且明确选择后提供；文件/图片引用由宿主明确选择器或工具栏加入，不等同于任意路径文件权限。

插件运行在 `sandbox="allow-scripts"` 的 iframe，不带 `allow-same-origin`，使用专属 MessagePort。插件无法直接调用 Tauri、宿主 DOM、其他插件会话和存储。CSP 保持 `connect-src 'none'`；v2 网络走 Rust broker，不放开 iframe 直接连接。

握手时插件发送 `plugin.ready`，宿主发送 `host.activate` 并等待状态桥 ready/restore 完成。其他请求必须使用严格递增正整数的十进制字符串：

```json
{
  "protocol": "qtools.plugin/1",
  "id": "1",
  "method": "storage.get",
  "params": { "key": "preferences" }
}
```

成功响应为 `{protocol,id,ok:true,result}`；失败为 `{protocol,id,ok:false,error:{code,message}}`。不能使用早期草案的 `request-1` 编号，也不能靠中文错误文本推导错误码。请求 params 是 JSON 对象，最大 256 KiB；大数据通过有范围校验的引用和 64 KiB 分块处理。

宿主每次检查当前窗口所有权、会话、插件启用状态、声明、能力开关、资源授权、编号、限流与参数。新窗口只有完成恢复并报告 ready 后才取得所有权；旧窗口从此不能发请求。迁移失败保留原窗口。关闭、停用或卸载撤销会话并清理任务。

## 方法与权限

v1 权限和方法：

| 权限 | 方法与限制 |
| --- | --- |
| `context.text` | 本次明确激活的文本上下文；不等于读取系统剪贴板 |
| `storage` | `storage.get/set/delete`，当前插件独有命名空间 |
| `clipboard.readText` | 当前剪贴板文本；v1 每次通过宿主确认 |
| `ui.notify` | `{title?,message}`，标题 64 字符/正文 240 字符 |
| `shell.openUrl` | `{url}`，只打开完整 HTTP/HTTPS URL，宿主确认 |

v2 基础方法包括 `plugin.capabilities`、`permissions.query`、`permissions.request` 与上述兼容方法，新增能力包括：

| 能力 | 权限与边界 |
| --- | --- |
| 文件/图片选择与引用读取 | `context.files.selected`、`context.image`；明确选择且只作用于本会话 |
| 剪贴板写入/图片 | 分别声明 `clipboard.writeText`、`clipboard.readImage`、`clipboard.writeImage` |
| 窗口尺寸 | `ui.resize`，宿主尺寸限制 |
| 网络请求/上传/下载/取消 | `network.request`；精确 origin/method 或显式所有公网 |
| 本机/内网 | 额外 `network.private`，主机/IP/CIDR 与端口范围；HTTP 单独勾选 |
| 托管凭据 | `credentials.use`，宿主按插件包与 HTTPS 服务绑定，插件不读取原始密钥 |
| 文件读/写/删/监视 | `fs.read`、`fs.write`、`fs.delete`、`fs.watch` 彼此独立 |
| 全部用户文件 | 高级 `all-user-accessible`，尊重 ACL/锁，排除宿主控制区；不自动提权 |
| UNC/共享 | 额外 `fs.network` 主机范围，连接前校验 |
| 可信本机程序 | `process.execute`，当前用户权限，完全信任模式 |

精确参数、结果、取消、错误和示例以 [开发指南](plugins/developer-guide.md) 与 [SDK 类型](../packages/plugin-sdk/index.d.ts) 为准。`plugin.capabilities` 返回宿主实际可用的方法和限额；不能因为本文提到一个能力就跳过能力查询。

## 授权与安全边界

授权为“声明 → 宿主对话框 → 范围/期限 → Rust 每次检查”。默认拒绝，可选一次、当前会话和持久；高权限绑定包哈希。资源范围与当前 revision 每次、每块、提交前复查，撤权停止后续数据和任务。已完成写入、已发送请求和已交付内容不能撤回。

同一插件 ID 更新或重装时，安装检查默认勾选此前已获准且目标版本仍声明的权限，新增权限默认关闭，用户可以在确认安装前调整。插件存储和启用状态保留；不兼容的数据格式仍需明确确认备份后重置。v2 → v2 安装确认后，仅将上一包仍有效、且本次仍勾选的持久资源授权绑定到新包哈希，范围和到期时间保持原值；一次性、会话、过期及其他旧包的授权不继承，旧会话在替换前结束。新增资源范围仍需单独授权。插件 ID 和发布者名称不构成来源身份验证，安装更新包前仍需确认来源。

网络重定向、DNS 与实际目标都要复查并固定已验证连接，cookies 不继承，敏感凭据不跨来源传递。文件路径不能只做字符串前缀判断；Windows reparse、设备/ADS、最终路径、硬链接和并发替换都属于安全检查。原生程序本身有当前用户的权限，cwd/argv/超时与资源组不构成文件或网络沙箱。

同时开放文件读取和网络意味着插件可能导出所读内容。全用户文件范围仍排除 Qtools 的授权库、凭据、审计与运行代码；权限界面明确说明，不能暗示完全不受边界的系统访问。

## 生命周期、状态与诊断

事件为 `host.activate`、`host.context`、`host.themeChanged`、`host.suspend`、`host.resume`、`host.permissionsChanged`、`host.dispose`。主题发送实际浅/深色；上下文只在明确操作后更新。插件自行在暂停时降低开销，不默认为拥有后台常驻授权。

SDK 的 `qtools.state.register({version,snapshot,restore})` 将复杂状态交给宿主注入桥；有限 JSON、版本与超时检查。恢复不成功时保持源窗口，避免编辑器内容丢失。普通表单继续自动迁移。

日志和诊断只记录脱敏元数据（插件、方法、结果码、时间、耗时、异常类别），不记录剪贴板/文件正文、token、HTTP body、完整查询串或搜索词。SDK 可报告分类信息，不能将诊断当任意正文通道。

## 开发和验收

实际 CLI：`init`、`build`、`dev`、`validate`、`test`、`pack`；不再只是拟议名称。SDK 提供 Promise、数字序号、超时、任务取消、事件清理、类型和自定义状态，宿主仍独立验证。

从空目录流程见 [开发指南](plugins/developer-guide.md#从空目录开始)。[Base64 v1](../plugins/base64/README.md) 与 [v2 示例](../plugins/README.md) 的源码进入 Git，dist 由源码生成。示例覆盖偏好、网络、文件批处理、文件上传与可信本机工具，所有系统操作由用户按钮显式触发。

运行 `npm run plugin:test` 验证 SDK/CLI；`npm test` 验证前端和示例业务；Rust 与真实 Windows WebView2/安装验收在 [任务清单](plugin-development-tasks.md)记录。签名、发布者认证、插件市场、市场自动升级与云服务不包含在本地能力开放范围内。
