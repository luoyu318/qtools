# 插件可信本机工具示例

明确选择程序、argv 与工作目录；程序具有当前用户权限。

在仓库根目录执行 `npm run plugin:examples`；也可直接执行 `npm run plugin -- pack plugins/native-tool --out plugins/native-tool/native-tool.qplugin`。安装包在设置 → 插件中检查并安装。源码位于 src/，按钮显式触发操作；拒绝授权时会显示后端错误码。开发预览运行 `npm run plugin -- dev plugins/native-tool`，高权限能力必须在真实宿主中验收。

权限：`process.execute`。各权限用途见 manifest.json；网络与文件组合可外传文件内容，可信本机程序具有当前用户权限。请使用专用测试目录与测试服务。

共享 SDK 的版本随 `npm run plugin:examples` 同步；开发完整说明见 [开发指南](../../docs/plugins/developer-guide.md)。
