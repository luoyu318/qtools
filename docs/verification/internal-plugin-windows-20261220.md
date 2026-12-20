# 插件内部子窗验收（2026-12-20）

当前 0.9.2 开发树增加 v3 command.internal，限制为无 accepts 的 detached view。常规索引和选区菜单不包含此入口，插件后台 window.show 仍可创建/复用同身份子窗；主窗和子窗保持独立会话与原生状态。

验证：Rust 插件测试 24 项、CLI 48 项、前端构建、version:check、plugin:skill:check、tauri build --debug --no-bundle 通过。隔离宿主安装 timer-tool 0.2.2：启动器仅显示主入口，双窗口独立会话、重复打开复用、原生置顶与按钮状态、原生焦点透明度 1/0.55/1 通过。插件工作区 timer-tool/VERIFICATION.md 记录具体证据。没有替换用户正式宿主；旧版同号宿主不支持该能力。未发布、未创建 tag。
