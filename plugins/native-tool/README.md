# 插件本机工具示例

演示宿主进程 API：运行输入的可执行文件，参数以 JSON 字符串数组提供，工作目录可选。目标程序以当前用户身份运行；操作由界面按钮触发并可请求停止。

在仓库根目录运行 `npm run plugin:examples` 生成示例包，也可运行 `npm run plugin -- pack plugins/native-tool --out plugins/native-tool/native-tool.qplugin` 单独打包。安装包后，在设置 → 插件中查看插件信息并运行。源码位于 `src/`。

开发预览运行 `npm run plugin -- dev plugins/native-tool`。请先使用明确指定的测试程序验证桌面宿主中的实际执行和停止行为。清单中的 `process.execute` 说明示例的进程用途；`capabilities` 只作信息展示，不是调用授权清单。

清单使用 manifest v3 和 `qtools.plugin/3` 协议，最低宿主版本为 `0.4.0`。开发细节见[插件开发指南](../../docs/plugins/developer-guide.md)。
