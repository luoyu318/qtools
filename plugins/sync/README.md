# 插件文件上传示例

演示宿主文件与网络 API 的组合：将输入路径指定的单个文件通过 POST 上传到输入的网址，并显示服务响应。上传会把文件内容发送到目标服务。

在仓库根目录运行 `npm run plugin:examples` 生成示例包，也可运行 `npm run plugin -- pack plugins/sync --out plugins/sync/sync.qplugin` 单独打包。安装包后，在设置 → 插件中查看插件信息并运行。源码位于 `src/`；上传由界面按钮触发，且可取消。

开发预览运行 `npm run plugin -- dev plugins/sync`。请使用测试文件和测试服务验证真实传输。清单中的 `fs.read`、`network.request` 与 `network.private` 说明示例的文件和网络用途；`capabilities` 只作信息展示，不是调用授权清单。

清单使用 manifest v3 和 `qtools.plugin/3` 协议，最低宿主版本为 `0.4.0`。开发细节见[插件开发指南](../../docs/plugins/developer-guide.md)。
