# 内部子窗独立验收复核（2026-12-20）

结论：暂不通过。

范围：基于提交 `81e7262445669466100952836d23c870abbfda28` 的当前未提交开发树，复核 v3 `command.internal` 改动。本轮没有发布、改版本、提交或创建标签。

## 阻断项

内部命令仍可从全局快捷键启动，与“仅由插件打开”的约定不符：

- `src-tauri/src/plugin_shortcuts.rs` 的 `set_plugin_command_shortcut` 只检查命令 ID 存在，未排除 `internal`；`retain_existing` 也会保留此类绑定。
- `src-tauri/src/plugin_commands.rs` 的 `dispatch` 使用 `invocation: "shortcut"` 启动绑定命令。
- `src-tauri/src/lib.rs` 的 `prepare_plugin_session_for_window` 恰好允许内部命令的 `shortcut` 调用，且跳过隐藏状态检查。因此该调用路径无法区分插件发起的打开与用户快捷键。

此项由调用链静态核查确认，未进行本轮桌面实机复现。建议在快捷键配置、存量绑定恢复及执行路径排除内部命令，并为插件打开使用独立的来源判定；增加回归覆盖后重新验收。

## 本轮执行结果

| 检查 | 结果 |
| --- | --- |
| `npm run version:check` | 通过，统一版本 0.9.2 |
| `npm run plugin:skill:check` | 通过 |
| `npm run plugin:skill:test` | 通过，分发包独立使用验证 |
| `npm run plugin:test` | 118 项通过 |
| `npm test` | 23 个文件、484 项通过；有 React 重复 key 警告 |
| `npm run build` | 通过 |
| `git diff --check` | 通过 |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 两次均被构建脚本文件占用阻断（Windows os error 32），未完成 Rust 测试 |

本轮未复验原生窗口行为，既有 `internal-plugin-windows-20261220.md` 中的实机证据保留为此前记录，不计为本轮实测通过项。
