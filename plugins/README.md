# 插件示例

以下目录中的源码都纳入仓库。安装依赖后，在根目录运行 `npm run plugin:examples` 打包六个 UI 示例；Base64 示例继续使用 v1 清单，可单独运行 `npm run plugin -- pack plugins/base64 --out plugins/base64/base64.qplugin`。

Node 混合示例使用同一 CLI 单独打包：`npm run plugin -- pack plugins/node-workbench --out plugins/node-workbench/node-workbench.qplugin`。此包包含生产 SDK，供桌面测试 Node 后台能力。

在设置 → 插件中安装生成的 `.qplugin`，查看每个插件声明的能力用途，再手动运行相应命令。能力声明用于展示插件使用的宿主 API。示例将文件、联网和进程操作放在明确的按钮后，便于手动测试。

| 示例 | 内容 | 展示的能力 |
| --- | --- | --- |
| `base64/` | v1 兼容、Unicode 文本编解码 | `context.text` |
| `preferences/` | 插件存储、主题与自定义状态迁移 | `storage` |
| `network/` | GET 请求、分块下载与取消 | `network.request`、`network.private` |
| `file-batch/` | 列目录、读取文本并创建转换副本 | `fs.read`、`fs.write` |
| `sync/` | 上传指定的本地文件 | `fs.read`、`network.request`、`network.private` |
| `native-tool/` | 指定程序、参数、工作目录与停止操作 | `process.execute` |
| `node-workbench/` | UI 与 Node 通信、文件流、子进程、跨 UI/后台存储 | `node.runtime`、`storage`、`ui.notify`、`ui.dialog` |
| `window-drop-panel/` | 可选宿主或自绘标题栏、透明圆角、窗口控制、聊天区原生文件拖放 | `window`、`ui.fileDragDrop`、`fs.read` |

窗口与拖放示例需要 Qtools `0.4.2`，其余示例按各自清单的最低宿主运行。Base64 保留 v1 协议以覆盖旧清单兼容路径。打包验证声明、资源和协议；文件、网络、原生进程以及窗口迁移应在桌面宿主中验证。开发说明见[插件开发指南](../docs/plugins/developer-guide.md)。
