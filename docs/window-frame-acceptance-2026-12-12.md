# 界面贴合窗口边框验收记录 · 2026-12-12

本记录对应 22:00 的无阴影测试版。随后根据阴影反馈恢复了原生外投影，同时保留贴边布局；最终测试包与新的原生边界测量见[原生窗口阴影验收](window-shadow-acceptance-2026-12-12.md)。

主搜索窗、设置窗和默认宿主标题栏的独立插件窗已移除每边 8 CSS px 的透明阴影留白。外层铺满原生客户区，保留普通窗口圆角；最大化时移除宿主圆角，自绘插件继续决定自己的视觉样式。没有开启原生阴影，也没有更改 SDK API。

## 实现

- `src/styles.css`：外框宽度为 100%、高度为 100vh、margin 为 0、box-shadow 为 none；同步嵌入插件、最大化和浏览器预览布局。
- `src/features/Launcher.tsx`：独立测量内部自然内容高度，窗口目标高度仅加实际上下边线，不再预留旧的 18 px。外层填满用户保存的窗口尺寸，后续内容减少仍可自动缩小。
- `src-tauri/src/dev/projects.rs`：实际桌面回归发现首次导入后快速保存可能漏刷，现于登记新项目前采样源码 fingerprint，并在项目对轮询线程可见前建立 baseline；已有项目的 baseline 不会被重复登记覆盖。
- `scripts/verify-plugin-window-drop-desktop.cjs`：记录 17 组实际 WebView 四边测量，以及仅属于本次测试进程的原生 outer/client/DWM 矩形。采样前显式显示主窗，防止失焦隐藏导致遗漏。

## 验证结果

| 验证 | 结果 |
| --- | --- |
| Launcher、WindowFrame、App detached、PluginView 针对性前端测试 | 4 文件、176 项通过 |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib dev::projects::tests` | 21 项通过，包含 4 项首次保存监听回归 |
| `npm run desktop:build -- --debug --no-bundle` | TypeScript、Vite、Rust 编译通过；有既有 unused / dead-code 警告 |
| 最终 ZIP 全新解压后逐文件核验 | 89 个文件的数量、长度和 SHA-256 全部一致 |
| 最终解压 EXE 实际桌面验证 | 9 项通过，5 条原生输入检查显式跳过 |
| WebView 界面四边测量 | 17 组全部通过，允许 1.01 CSS px 边线与取整误差 |
| 原生窗口矩形采样 | 主窗、设置窗、默认独立插件窗的 outer/client/DWM bounds 一致，四边 clientInsets 均为 0 |

最终桌面验证于北京时间 **2026-12-12 22:00:43 至 22:01:06** 执行，显示缩放为 **125%**，测试 PID 为 **38060**。测试进程已结束；原安装实例 `D:\Software\Qtools\Qtools.exe`（当时 PID 35088）继续运行。测试使用独立数据、项目和 WebView profile。

主窗与默认独立插件窗外层的四边 DOM 偏差为 0。嵌入插件保留宿主 1 物理像素边线，在 125% 缩放下约为 0.8 CSS px；嵌入主窗高度有约 0.4 CSS px 的像素取整差异，没有整条透明留白。已验证默认与自绘独立窗的最大化、还原、尺寸调整、恢复宿主标题栏及极小窗口启动失败后的可操作错误页。

没有执行真实鼠标拖放、标题栏拖动和边缘缩放手势，没有注入替代拖放事件；本轮不重复宣称这些交互通过。混合 DPI、跨显示器及其他缩放比例尚未进行设备验证。

证据：

- [结构化桌面结果与几何数据](../test-artifacts/window-flush-delivery-20261212-220100/result.json)
- [主搜索窗截图](../test-artifacts/window-flush-delivery-20261212-220100/00-launcher-flush.png)
- [设置窗截图](../test-artifacts/window-flush-delivery-20261212-220100/00-settings-flush.png)
- [默认宿主标题栏独立插件窗截图](../test-artifacts/window-flush-delivery-20261212-220100/02-host-detached.png)
- [源码启动失败后的恢复截图](../test-artifacts/window-flush-delivery-20261212-220100/20-tiny-startup-failure-recovered.png)

首次桌面回归的 [失败证据](../test-artifacts/window-flush-20261212-214800/result.json) 保留。该轮几何检查已通过，但新项目在登记后约 522 ms 保存源码，早于首次 700 ms 轮询，旧实现将修改后的源码当成初始状态并漏刷。修复后重建并对最终 ZIP 解压 EXE 完成上述验证。

## 测试包

宿主版本为 **0.4.2**，SDK 为 **0.5.0**，CLI 为 **0.6.0**。本轮保留已有工作区修改，没有创建提交。

- [Windows x64 调试便携 ZIP](../test-build/portable-window-flush-20261212-215958-055/Qtools-0.4.2-debug-win-x64-20261212-215958-097.zip)
- [可执行文件，需保留同目录资源](../test-build/portable-window-flush-20261212-215958-055/Qtools-0.4.2-debug-win-x64-20261212-215958-097/qtools.exe)
- [构建信息](../test-build/portable-window-flush-20261212-215958-055/build-info.json)
- [解压核验结果](../test-build/portable-window-flush-20261212-215958-055/archive-verification.json)
- [SHA256SUMS](../test-build/portable-window-flush-20261212-215958-055/SHA256SUMS.txt)

ZIP 大小为 **46,299,265 字节**。ZIP SHA-256：

```text
6930a5eafba73df19be21062bb909ca9f3984e109db78fccdd6c4f75c6483a74
```

EXE SHA-256：

```text
e24cad5419e1216745176fc31cce583a283c543b5a5f498a8a6c77a92a95bf3a
```

完整解压到新的可写目录，启动其中的 `qtools.exe`。便携数据保存于该目录的 `data`；本次交付没有安装或覆盖当前使用的版本。
