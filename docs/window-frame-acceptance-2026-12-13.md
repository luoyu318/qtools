# 窗口圆角与主题边线修复验收 · 2026-12-13

本次处理了 Windows 原生阴影窗口四角不贴合，以及深色界面顶部角落出现浅色细线的问题。

## 浅色圆角补验

用户实测指出白色桌面上白色窗口的圆角不易辨认，而黑色桌面上的同一窗口圆角正常。原因是透明原生圆角露出的白色桌面与白色窗口表面几乎同色，原来的浅色细边也不足以勾勒弧线。现对主搜索窗仅在原生阴影模式下加深 1 px 边线颜色，边线仍从主题的 `--border` 与 `--muted` 取色混合，深浅主题都适用；保留原生圆角、原生阴影和铺满客户区的布局。

补验结果：

- `npm test -- --reporter=dot`：22 个测试文件、408 项通过。
- 更新便携包的实际桌面回归：9 项通过、0 项失败、5 项真实系统输入检查跳过。
- 新版便携 EXE 在浅色和深色主题下分别对黑、白背景完成 4 次原生窗口捕获；窗口可见状态、位置、背景夹具均已恢复，前台窗口保持不变。目视确认白色背景下有更清楚的角部边线，黑色背景下原有圆角保持正常。
- 新 ZIP 解压后 89 个文件的长度与 SHA-256 均与构建清单一致。

补验截图和结果：

- [浅色主题白底原生窗口](../test-artifacts/window-frame-outline-20261213/api-theme-light-white/after-owned-window.png)
- [浅色主题黑底原生窗口](../test-artifacts/window-frame-outline-20261213/api-theme-light-black/after-owned-window.png)
- [浅色主题上角放大图](../test-artifacts/window-frame-outline-20261213/light-corners-6x.png)
- [深色主题白底原生窗口](../test-artifacts/window-frame-outline-20261213/api-theme-dark-white/after-owned-window.png)
- [深色主题黑底原生窗口](../test-artifacts/window-frame-outline-20261213/api-theme-dark-black/after-owned-window.png)
- [四次窗口捕获结果](../test-artifacts/window-frame-outline-20261213/result.json)
- [更新包桌面回归](../test-artifacts/window-frame-outline-desktop-20261213/result.json)

新版测试包：

- [Windows x64 便携 ZIP](../test-build/portable-window-outline-20261213/Qtools-0.4.2-debug-win-x64-20261213-124835-243.zip)
- [解压后的可执行文件](../test-build/portable-window-outline-20261213/unpacked/Qtools-0.4.2-debug-win-x64-20261213-124835-243/qtools.exe)
- [逐文件校验结果](../test-build/portable-window-outline-20261213/archive-verification.json)
- [构建信息与 SHA-256 清单](../test-build/portable-window-outline-20261213/build-info.json)

ZIP 大小为 **44,696,708 字节**，SHA-256：

```text
dc9b21abea32f1f39cdf01d44d863bee64e056a3a0fbf1bf9a15cdb6ea1722be
```

EXE SHA-256：

```text
3463230088b7e709cf4322f9c3e79ed679a0417600b2d5a4d2c64dc214feb5ac
```

## 修改

- 主搜索窗、设置窗及使用宿主标题栏的独立插件窗，在启用 Windows 原生阴影时取消页面最外层 CSS 圆角，让 WebView 内容铺满客户区，并由 Windows 原生窗口裁切圆角。自绘插件窗和浏览器预览仍使用各自样式。
- `useTheme` 将浅色、深色偏好同步到当前 Tauri 窗口；跟随系统时交由系统决定原生窗口主题。桌面能力列表已开放窗口主题设置权限。
- 待发布说明已更新，说明原生圆角与页面圆角的配合方式。

## 验收

| 检查 | 结果 |
| --- | --- |
| `npm test -- --reporter=dot` | 22 个测试文件、406 项通过 |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 252 项通过、5 项忽略；忽略项依赖本机搜索客户端、公共网络或独占桌面资源 |
| `npm run plugin:skill:check` | 通过 |
| 原生阴影与主题采样脚本 `-CompileOnly` | 两个脚本均通过编译检查 |
| `npm run desktop:build -- --debug --no-bundle` | 通过；构建保留若干既有 unused/dead-code 警告 |
| 便携 ZIP 与逐文件校验 | ZIP 可解压；89 个文件的大小与 SHA-256 均匹配构建清单 |
| 解压后的便携 EXE 桌面回归 | 9 项通过、0 项失败、5 项跳过；跳过项为真实系统文件拖放、鼠标拖动标题栏及边缘缩放 |
| 实际原生窗主题截图 | 便携 EXE 在浅色和深色偏好、黑白背景下完成 4 次捕获；窗口位置、可见状态和背景夹具均恢复。检查深色黑底截图时，顶部两角未见白色毛刺 |

桌面验收使用 Windows 11 build 26300、125% 缩放、独立便携数据目录。截图由应用内保存主题偏好触发当前主题钩子与原生窗口 API 后采集；未通过脚本直接改写原生主题属性。像素图用于目视验收，没有将任意数值阈值当作通过标准。真实文件拖放和物理鼠标手势未在此次验收中执行。

## 证据与便携包

- [桌面回归结果](../test-artifacts/window-frame-final-desktop-20261213/result.json)
- [最终桌面回归截图目录](../test-artifacts/window-frame-final-desktop-20261213/)
- [浅色窗口，黑色背景](../test-artifacts/window-frame-native-theme-20261213/api-theme-light-black/after-owned-window.png)
- [深色窗口，黑色背景](../test-artifacts/window-frame-native-theme-20261213/api-theme-dark-black/after-owned-window.png)
- [深色窗口，白色背景](../test-artifacts/window-frame-native-theme-20261213/api-theme-dark-white/after-owned-window.png)
- [主题原生窗口采样结果](../test-artifacts/window-frame-native-theme-20261213/result.json)
- [Windows x64 便携 ZIP](../test-build/portable-window-frame-20261213/Qtools-0.4.2-debug-win-x64-20261213-005001-369.zip)
- [已解压可执行文件](../test-build/portable-window-frame-20261213/unpacked/Qtools-0.4.2-debug-win-x64-20261213-005001-369/qtools.exe)
- [便携包校验结果](../test-build/portable-window-frame-20261213/archive-verification.json)
- [构建信息与 SHA-256 清单](../test-build/portable-window-frame-20261213/build-info.json)

便携包大小为 **44,696,742 字节**。ZIP SHA-256：

```text
75f01fc4dfdcbb39b6e22674d4fcc0d04ae264b8dc65df483c35925046e0c6c1
```

EXE SHA-256：

```text
ead3d0448343fc7be5be04bb5284486278e6be53ffbb2b105d996c8b6707d985
```

测试包位于新目录，没有覆盖已存在的便携包；未创建提交。
