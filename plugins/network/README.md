# 插件联网示例

演示宿主网络 API：向输入的网址发送 GET 请求，或读取分块下载的数据并统计字节数。请求和下载都支持取消。

在仓库根目录运行 `npm run plugin:examples` 生成示例包，也可运行 `npm run plugin -- pack plugins/network --out plugins/network/network.qplugin` 单独打包。安装包后，在设置 → 插件中查看插件信息并运行。源码位于 `src/`；网络操作由界面按钮触发。

开发预览运行 `npm run plugin -- dev plugins/network`。需要联网的实际行为应在桌面程序中验证。清单中的 `network.request` 与 `network.private` 说明示例的网络用途；`capabilities` 只作信息展示，不是调用授权清单。

清单使用 manifest v3 和 `qtools.plugin/3` 协议，最低宿主版本为 `0.4.0`。开发细节见[插件开发指南](../../docs/plugins/developer-guide.md)。
