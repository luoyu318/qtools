# Qtools Base64 插件 MVP 示例

该示例实现插件协议 v1 的文本 Base64 编码和解码，可接收搜索词或用户明确传入的超级面板文本。转换使用 UTF-8 与标准 Base64 字母表；解码允许缺少末尾填充和分组空白，但会拒绝非法字符、错误填充及无效 UTF-8。

## 目录

- `manifest.json`：两条命令、搜索词条、可接受文本类型和最小文本上下文权限。
- `dist/`：可装入隔离 iframe 的静态插件入口、样式和转换实现；宿主会为插件脚本生成隔离资源，并在 iframe 内施加禁止网络连接的 CSP。
- `base64.qplugin`：可直接从 Qtools 设置 → 插件安装的示例包。
- `package.ps1`：重新生成包，归档路径保持为 `manifest.json`、`README.md` 和 `dist/...`。
- `demo.html`：隔离预览宿主，通过 sandbox iframe 和专属 MessageChannel 发送搜索或超级面板激活事件。
- `base64.test.js`：转换逻辑测试，覆盖 Unicode、空输入、无填充输入、错误填充和非法 UTF-8。

## 运行与测试

从仓库根目录运行 `npm test -- plugins/base64/base64.test.js`。开发预览可用 Vite 启动仓库，再打开 `/plugins/base64/demo.html`。点“搜索激活 · 编码”会把输入当作搜索激活内容；点“超级面板激活 · 解码”会以 `text/plain` 上下文传入。插件界面中的按钮始终可切换编码或解码。

安装方式：在 Qtools 桌面版打开设置 → 插件 → 选择 `.qplugin` 文件，检查命令并按需授权 `context.text`。安装后可搜索“Base64 编码”或“Base64 解码”；也可在超级面板中选中命令，再把识别到的文本交给对应转换。取消授权后，该插件不再出现在文本上下文候选中。

在仓库根目录运行 `powershell -ExecutionPolicy Bypass -File plugins/base64/package.ps1` 可重新生成包。清单兼容范围覆盖当前 `0.1.x` 宿主；发布时应按实际测试结果更新兼容范围。
