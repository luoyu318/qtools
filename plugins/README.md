# 插件示例

所有示例源码都进入 Git。根目录执行 `npm ci` 后，运行 `npm run plugin:examples` 同步 SDK、验证并打包 v2 示例。Base64 单独运行 `npm run plugin -- pack plugins/base64 --out plugins/base64/base64.qplugin`。设置 → 插件中选择生成的 `.qplugin`，检查用途并授权；安装和激活都不会自动执行文件操作、上传或本机程序。

| 示例 | 内容 | 额外授权 |
| --- | --- | --- |
| `base64/` | v1 兼容、Unicode 文本编解码 | 明确传入文本 |
| `preferences/` | SDK、插件存储、复杂状态迁移 | storage |
| `network/` | 固定来源联网、下载分块与取消 | network.request；本机测试另外 network.private/HTTP |
| `file-batch/` | 列目录、读写转换、冲突与拒绝 | 分别选择 fs.read/fs.write 范围 |
| `sync/` | 本地文件经授权上传 | fs.read + network.request（可外传数据） |
| `native-tool/` | 可信本机程序、argv、超时取消 | process.execute 完全信任模式 |

模板生成的项目含 Node 测试。每个示例的打包检查验证声明、源码资源和协议；真实权限、拒绝、撤销、文件及原生执行的端到端验收由宿主回归完成。示例返回的结果与错误都显示在界面，便于手动比对，不能把预览的模拟结果作为真实能力验收。
