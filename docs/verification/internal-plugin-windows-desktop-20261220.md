# 内部子窗隔离宿主实机验收（2026-12-20）

结论：本次阻断项修复的隔离宿主实机复验通过，9 组检查通过。

使用本轮构建的 Windows 调试宿主，实际运行 WebView2 和插件 Node 后台；通过 CDP 操作真实页面及宿主 IPC，通过原生 Win32 夹具切换实际窗口焦点，并从宿主回读原生窗口状态。没有使用浏览器 mock。

## 环境与证据

- 执行：`node scripts/verify-internal-plugin-windows.mjs`。脚本与原生焦点夹具均已保留在本仓库；插件包可用 `QTOOLS_TIMER_PACKAGE` 指定。
- 时间：2026-12-20 13:13:16 至 13:13:36（北京时间）。
- 隔离宿主 PID：23780；重启后 PID：3812；独立数据、缓存、WebView、AppData 和临时目录，调试端口 10328。
- EXE：`src-tauri/target/debug/qtools.exe`；SHA-256：`9158d73477581df3a77ad99ce30d450b73df56e7c99e3ba4a60ee872aca2cf26`。
- 插件：定时提醒 0.2.2；SHA-256：`f651867737c54ab5b6686c61e0c3bb920692298d4be40a262be09006076a3b6f`。
- [完整结果 JSON](evidence/internal-plugin-windows-20261220/result.json)、[内部子窗截图](evidence/internal-plugin-windows-20261220/internal-child.png)、[主窗截图](evidence/internal-plugin-windows-20261220/main-with-child.png)、[命令搜索截图](evidence/internal-plugin-windows-20261220/launcher-command-search.png)。最终证据已纳入仓库，原始运行目录为 `.test-data/internal-window-native-1797743596576/`。

## 检查结果

| 检查 | 结果 |
| --- | --- |
| 隔离安装、安装哈希和真实 Node 后台启动 | 通过 |
| 内部命令新增全局快捷键被拒绝；普通命令绑定可注册、可解除 | 通过 |
| 宿主分别以 search、shortcut 启动内部命令均被拒绝 | 通过 |
| 主窗通过插件后台 window.show 创建内部子窗，两个会话不同 | 通过 |
| 重复打开复用原子窗会话，窗口仍为两个 | 通过 |
| 置顶及取消置顶：原生 alwaysOnTop 与按钮状态一致 | 通过 |
| 原生焦点切换：focused 为 true/false/true，opacity 为 1/0.55/1 | 通过 |
| 应用搜索、浮窗搜索及冒号命令搜索不泄露内部入口 | 通过 |
| 停止宿主后向隔离数据库预置旧内部命令快捷键，重启后快捷键列表及数据库均清空，直接启动仍被拒绝 | 通过 |

两次最终宿主进程树已结束，端口 10328 无监听。用户原有 `D:/Software/Qtools/qtools.exe`（PID 25712）仍在运行；未对其执行安装、重启或配置修改。

## 过程与范围

首次启动脚本在 Tauri bridge 注入前请求 IPC 失败，已补充就绪等待，记录保留于 `.test-data/internal-window-native-1797743477855/`。第二次尝试中 CDP Page.bringToFront 未造成真实 Windows 失焦，因此透明度检查失败，记录保留于 `.test-data/internal-window-native-1797743489818/`；改用原生焦点夹具后通过，未把合成焦点当作实测证据。修订后再次完整运行上述最终验收，9 组通过。

两次失败的结果快照也已归档：[bridge 未就绪](evidence/internal-plugin-windows-20261220/bridge-not-ready.json)、[CDP 焦点尝试](evidence/internal-plugin-windows-20261220/cdp-focus-attempt.json)。

隔离宿主的默认 Alt+Space 与用户现有宿主冲突，页面显示快捷键占用提示，属于并存环境限制；本轮普通插件命令使用 Ctrl+Alt+Shift+F12 注册成功后解除。没有物理按键触发、托盘鼠标交互、通知中心、窗口拖动、多屏或其他 DPI 的验收结论；窗口缩放比例为 125%。截图为真实 WebView 内容截图，不代表桌面合成阴影或透明像素证据。

版本仍为 0.9.2 开发树；未发布、提交、打标签或替换用户正式宿主。
