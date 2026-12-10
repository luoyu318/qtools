# 插件偏好与状态示例

演示插件独立存储、宿主主题事件和自定义窗口状态恢复。`storage` 在清单中作为能力用途展示，运行时可直接通过 SDK 调用。

在仓库根目录运行 `npm run plugin:examples` 生成示例包，也可运行 `npm run plugin -- pack plugins/preferences --out plugins/preferences/preferences.qplugin` 单独打包。安装包后，在设置 → 插件中查看插件信息并运行。源码位于 `src/`；保存和读取操作由界面按钮触发。

开发预览运行 `npm run plugin -- dev plugins/preferences`。预览可检查界面与状态逻辑，宿主存储和窗口状态应在桌面程序中验证。

清单使用 manifest v3 和 `qtools.plugin/3` 协议，最低宿主版本为 `0.4.0`。能力用途见 `manifest.json`；`capabilities` 用于说明插件会使用的 API，不是调用授权清单。开发细节见[插件开发指南](../../docs/plugins/developer-guide.md)。
