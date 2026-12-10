# Qtools Base64 插件 MVP 示例

该示例实现插件协议 v1 的文本 Base64 编码和解码，可接收搜索词或用户明确传入的超级面板文本。转换使用 UTF-8 与标准 Base64 字母表；解码允许缺少末尾填充和分组空白，但会拒绝非法字符、错误填充及无效 UTF-8。

## 目录

- `manifest.json`：两条命令、搜索词条、可接受文本类型及文本上下文能力说明。
- `src/`：进入 Git 的插件入口、样式和转换源码；自动化测试直接导入这里的转换实现。
- `dist/`：由 CLI build/pack 从 `src/` 生成，不能作为唯一源码；宿主在 iframe 内施加禁止直接联网的 CSP。
- `base64.qplugin`：可直接从 Qtools 设置 → 插件安装的示例包。
- `package.ps1`：调用 CLI 验证源码、重建 `dist` 并确定性打包，归档路径为 `manifest.json`、`README.md` 和 `dist/...`。
- `demo.html`：隔离预览宿主，通过 sandbox iframe 和专属 MessageChannel 发送搜索或超级面板激活事件。
- `base64.test.js`：转换逻辑测试，覆盖 Unicode、空输入、无填充输入、错误填充和非法 UTF-8。

## 运行与测试

从仓库根目录运行 `npm ci`、`npm test -- plugins/base64/base64.test.js`。全新检出不需要预存 `dist`：`npm run plugin -- pack plugins/base64 --out plugins/base64/base64.qplugin` 会从源码重建并校验。开发预览用 `npm run plugin -- dev plugins/base64`；也可先运行 build，再用 Vite 打开 `/plugins/base64/demo.html`。点“搜索激活 · 编码”会把输入当作搜索激活内容；点“超级面板激活 · 解码”会以 `text/plain` 上下文传入。

安装方式：在 Qtools 桌面版打开设置 → 插件 → 选择 `.qplugin` 文件，查看命令和 `context.text` 能力说明。安装后可搜索“Base64 编码”或“Base64 解码”；也可在超级面板中选中命令，再把识别到的文本交给对应转换。能力说明仅展示插件会使用的接口，不是授权开关。

在仓库根目录运行 `powershell -ExecutionPolicy Bypass -File plugins/base64/package.ps1` 也可重新生成包。该示例保留 v1 清单和 `qtools.plugin/1` 协议，用于验证新版宿主对既有 v1 插件的兼容性。其他 API 示例见[插件目录说明](../README.md)和[插件开发指南](../../docs/plugins/developer-guide.md)。
