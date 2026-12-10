# 插件文件批处理示例

演示宿主文件 API：列出输入目录中的文件，并将其中最多 10 个小于等于 64 KiB 的 `.txt` 文件复制为大写内容的 `.uppercase.txt` 文件。结果文件采用新建方式，避免覆盖已有文件。

在仓库根目录运行 `npm run plugin:examples` 生成示例包，也可运行 `npm run plugin -- pack plugins/file-batch --out plugins/file-batch/file-batch.qplugin` 单独打包。安装包后，在设置 → 插件中查看插件信息并运行。源码位于 `src/`；目录读取和写入由界面按钮触发。

开发预览运行 `npm run plugin -- dev plugins/file-batch`。真实文件操作应在桌面程序中用测试目录验证。清单中的 `fs.read` 和 `fs.write` 说明示例的文件用途；`capabilities` 只作信息展示，不是调用授权清单。

清单使用 manifest v3 和 `qtools.plugin/3` 协议，最低宿主版本为 `0.4.0`。开发细节见[插件开发指南](../../docs/plugins/developer-guide.md)。
