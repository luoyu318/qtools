# 原生窗口阴影验收记录 · 2026-12-12

在界面铺满客户区的基础上，主搜索窗、设置窗和默认宿主标题栏独立插件窗已恢复原生外投影。此前 CSS 阴影依赖窗口内的透明留白，移除留白后不能再由 WebView 绘制窗外阴影。本轮改用原生阴影，不恢复 CSS 外边距。

## 实现与默认值

- 主窗 `tauri.conf.json` 与设置窗 builder 开启原生阴影。
- 插件 `window.shadow` 根据清单外框决定默认值：`host` 默认 `true`，`custom` 默认 `false`，显式设置始终优先。SDK 方法与字段结构不变。
- Windows 11 通过 `DwmSetWindowAttribute(DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE)` 抑制额外系统边线；较旧系统不支持该属性时保留其正常窗口行为，不阻止启动。
- `.launcher`、`.desktop-window-frame` 继续 `margin:0` 并铺满客户区；没有恢复透明阴影留白或更改自动高度测量。
- SDK 类型说明、开发手册、Schema 生成器、仓库分发 skill 与本机安装 skill 已同步。Schema 通过文字说明条件默认值，不写会误导自绘插件的固定布尔默认值。

## 测试与实际桌面结果

| 项目 | 结果 |
| --- | --- |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib plugin_window::tests` | 6 项通过，覆盖默认外框、自绘外框与显式阴影配置优先级 |
| `npm run plugin:skill:sync` | 版本、链接、类型、Schema、工具包清单及源码一致性检查通过 |
| skill-creator validator | 仓库与本机安装副本均有效；本机 14 个文件与仓库 SHA-256 一致 |
| `npm run desktop:build -- --debug --no-bundle` | TypeScript、Vite 和 Rust 构建通过；保留既有 unused / dead-code 警告 |
| 最终 ZIP 全新解压 | 89 个文件数量、大小及 SHA-256 全部一致 |
| 最终解压 EXE 桌面回归 | 9 项通过，17 组 WebView 四边布局测量通过，5 条真实输入检查显式跳过 |
| 窗外投影证据 | 主窗、设置窗、默认独立插件窗均完成背景对照、实际窗外截图和像素采样；目视确认渐变投影可见 |

实际桌面验收于北京时间 **2026-12-12 22:33:09 至 22:33:44** 执行，环境为 **Windows 11 build 26300、125% 显示缩放**，使用最终 ZIP 解压后的 EXE、独立项目和数据目录，测试进程 **PID 30024** 已结束。

原生阴影开启后，Windows 窗口外矩形包含隐藏缩放边界；本机左右及底部 clientInset 为 9 物理像素，顶部为 1 物理像素，DWM 可见外框与客户区各边只相差 1 物理像素。该结果不再符合上一轮“outer 与 client 完全相等”的无阴影测量，但没有重新引入 CSS 透明留白。WebView 外层四边仍贴合客户区，最大化及还原后也保持正常。

窗外采样使用仅属于本次 PID、EXE 路径和 HWND 的窗口，放置不激活的均匀底板，在同一目标 ROI 比较隐藏和显示窗口的两组截图；不截取全桌面，不发送鼠标键盘。四边排除圆角后均出现随距离变化的暗化，背景底色误差及重复帧差异为 0。例如主窗左右外侧 1–2 像素平均暗化约 39、7–14 像素约 26，底侧分别约 71 和 62，单位为 0–255 亮度差。夹具记录原始统计而非以任意阈值判定成功，结合截图确认实际阴影。

三次采样均恢复原可见状态与位置，移除底板，前台 HWND 在各次采样前后保持一致。真实文件拖放、标题栏拖动、边缘缩放手势、其他 Windows 版本、跨屏和混合 DPI 未在本轮补验。

证据：

- [最终桌面结构化结果](../test-artifacts/window-shadow-delivery-20261212-223300/result.json)
- [主窗与窗外阴影](../test-artifacts/window-shadow-delivery-20261212-223300/native-shadow-launcher/after-owned-window.png)
- [设置窗与窗外阴影](../test-artifacts/window-shadow-delivery-20261212-223300/native-shadow-settings/after-owned-window.png)
- [默认独立插件窗与窗外阴影](../test-artifacts/window-shadow-delivery-20261212-223300/native-shadow-default-plugin/after-owned-window.png)
- [主窗背景对照与像素统计](../test-artifacts/window-shadow-delivery-20261212-223300/native-shadow-launcher/result.json)
- [本机 skill 同步与备份](../test-artifacts/window-shadow-skill-sync.json)

## 便携测试包

版本仍为宿主 **0.4.2**、SDK **0.5.0**、CLI **0.6.0**，没有创建提交或覆盖已安装版本。

- [Windows x64 调试便携 ZIP](../test-build/portable-native-shadow-20261212-223230-640/Qtools-0.4.2-debug-win-x64-20261212-223230-680.zip)
- [可执行文件，需保留同目录资源](../test-build/portable-native-shadow-20261212-223230-640/Qtools-0.4.2-debug-win-x64-20261212-223230-680/qtools.exe)
- [构建信息与来源](../test-build/portable-native-shadow-20261212-223230-640/build-info.json)
- [解压校验记录](../test-build/portable-native-shadow-20261212-223230-640/archive-verification.json)

ZIP 大小 **46,300,193 字节**，SHA-256：

```text
cf804d6578367479009c1c8aeff07c7d88ccf69619176a4d4fab6097e88e28e1
```

EXE SHA-256：

```text
83230e6e359e01c4e4b32a29146b2e8e722a88e758e1912932346a029d7dedca
```

完整解压到新的可写目录后启动 `qtools.exe`，保留全部资源文件。便携数据位于该目录下的 `data`。
