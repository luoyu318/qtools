# 插件偏好与状态示例

独立存储、宿主主题与自定义窗口状态迁移。

在仓库根目录执行 `npm run plugin:examples`；也可直接执行 `npm run plugin -- pack plugins/preferences --out plugins/preferences/preferences.qplugin`。安装包在设置 → 插件中检查并安装。源码位于 src/，按钮显式触发操作；拒绝授权时会显示后端错误码。开发预览运行 `npm run plugin -- dev plugins/preferences`，高权限能力必须在真实宿主中验收。

权限：`storage`。各权限用途见 manifest.json；网络与文件组合可外传文件内容，可信本机程序具有当前用户权限。请使用专用测试目录与测试服务。

共享 SDK 的版本随 `npm run plugin:examples` 同步；开发完整说明见 [开发指南](../../docs/plugins/developer-guide.md)。
