# 自绘窗口与文件拖放

当前候选版本为 0.7.0-rc.1；示例接口的最低宿主版本为 0.4.2。示例不依赖 Node 后台或 npm 安装，使用随源码复制的普通 SDK 脚本。

在「设置 → 开发者」导入本目录并运行，插件先在宿主主窗口中显示。点击右上角「独立窗口」后显示插件自绘标题栏、透明圆角、八向缩放边缘和最小化、最大化、置顶、关闭按钮。`manifest.json` 中的 `window.frame` 可选择 `host` 或 `custom`；省略配置时使用宿主标题栏。透明圆角属于视觉效果，原生窗口命中区域仍然是矩形。

独立窗口内按 `Ctrl+Alt+Shift+F12` 可恢复宿主标题栏；点击恢复后出现的「使用自绘标题栏」按钮即可切回。示例监听有效窗口状态，切换时会同步显示或隐藏自己的标题栏。

从文件管理器把真实文件或目录拖到聊天区。提示层直接绘制在插件 DOM 中；宿主事件提供 iframe 视口 CSS 坐标，示例用聊天区的 `getBoundingClientRect()` 判断命中。只有 `drop` 才含路径。目录不递归，点击「读取首段」时用 `qtools.fs` 读取所选文件的前 4 KiB；示例不会上传文件。

在仓库根目录执行：

```powershell
npm run plugin -- build plugins/window-drop-panel
npm run plugin -- validate plugins/window-drop-panel --host-version 0.4.2
npm run plugin -- pack plugins/window-drop-panel --out plugins/window-drop-panel/window-drop-panel.qplugin --host-version 0.4.2
```

修改共享 SDK 后，将 `packages/plugin-sdk/runtime.js` 复制到本目录的 `src/qtools-sdk.js`，然后重新构建。开发源码入口保留在 `development.entry`；打包会移除此字段。编辑列表使用 `state.register` 在窗口迁移时保留。

验收时应覆盖主窗与独立窗、宿主标题栏与自绘模式、最大化还原与置顶、取消拖放、聊天区进出、多文件和目录，以及不同 DPI 和跨屏移动。将实际测试结果与未覆盖环境分别记录；浏览器预览不提供原生窗口或真实路径拖放能力。
