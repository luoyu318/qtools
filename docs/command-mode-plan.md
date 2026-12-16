# 主搜索框命令模式实施记录

日期：2026-12-15。基线版本为 0.7.4，本功能属于未发布源码，便携测试包使用 debug 构建，不创建发布提交、标签或更新元数据。

## 交互约定

主搜索框以 `:` 开头时进入命令模式，也识别中文全角 `：`。单独输入冒号显示已启用、未隐藏的全部插件清单命令，包括从未执行过的命令；继续输入后按命令名称、关键词、插件名称和拼音筛选。动态搜索提供者接收去掉前导冒号后的正文，例如 `:qtlab upper hello world`。

命令模式中，空格用于输入参数，上下方向键选择，左右方向键移动光标，回车或点击执行。按 Esc 清空输入并退出，删除开头的冒号也回到普通搜索。命令列表只展示插件命令和动态操作，文件搜索不在该模式运行。普通模式保留 Space 打开选中项的行为。

界面展示模式名称与操作提示，普通搜索占位文本提示冒号入口。执行时去掉宿主前缀，保留正文内部空格和插件原有 `invocation: "search"` 合同。文本粘贴到命令模式时保留浏览器插入行为，图片和文件继续走超级面板。

## 实施任务

- [x] 核对静态命令索引、动态提供者、执行与搜索取消链路。
- [x] 增加命令专用查询分支：空条件列全命令，过滤先于排序/限制，并跳过 Everything。
- [x] 实现冒号模式、命令列表、空格输入、线性导航、执行正文和退出。
- [x] 更新 API 实验室的空格查询语法、帮助与可导入测试插件。
- [x] 覆盖模式切换、粘贴、输入法、迟到结果、普通搜索兼容与执行回归。
- [x] 更新用户测试步骤、开发说明与待发布记录。
- [x] 完成自动化检查并生成包含测试插件的新便携包，记录产物与哈希。

## 验收步骤

1. 导入便携包 `examples/platform-api-lab/platform-api-lab.qplugin` 并启用。
2. 回到主搜索框，输入 `:`：应看到命令列表与操作提示；没有用过的命令也会出现，普通应用与文件不出现。
3. 输入 `:qtl`：应以前缀匹配 `qtlab` 并显示 `upper`、`reverse`、`length` 三项补全；输入 `:qtlab up` 应只剩 `upper`。用上下键预览候选，确认后搜索框回填对应命令并可继续输入参数。
4. 输入 `:qtlab upper hello world`：空格可正常输入，应显示 `HELLO WORLD`。用上下键选中结果后按 Enter，或直接点击，检查通知与剪贴板。
5. 输入 `:qtlab reverse 你好 世界` 与 `:qtlab length Qtools`，检查动态结果。输入 `:lab-action` 并执行，确认后台动作通知且没有打开插件界面。
6. 输入 `:` 后用上下键选择命令，左右键应只移动输入光标。按 Esc 应回到普通搜索，再按 Esc 隐藏窗口。
7. 普通搜索一个应用并按 Space，确认应用继续打开。输入 `：` 也应进入命令模式。
8. 在命令正文中粘贴一段带空格的文本，应插入光标位置；普通模式粘贴图片、资源管理器文件/目录继续显示超级面板候选。
9. 快速切换普通查询与命令查询或按 Esc，旧动态结果不得覆盖新模式，也不得执行。

## 验证与交付

初次冒号命令模式实现的自动化验收结果（后续补全迭代结果见下）：

- `npm test`：23 个测试文件、465 项通过。
- `npm run build`：TypeScript 检查与 Vite 生产构建通过。
- `npm run version:check`：宿主、SDK、CLI 与分发技能均为 0.7.4 并通过检查。
- `npm run plugin:test`：114 项通过。
- `npm run test --prefix plugins/platform-api-lab`：6 项通过。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib search::tests`：23 项通过。
- API 实验室 `.qplugin` 经 CLI 按宿主 0.7.4 校验通过；包内副本再次校验通过。
- `git -c core.safecrlf=false diff --check`：通过。

便携包为 `Qtools-0.7.4-debug-187640542cbf-win-x64-20261215-151307-127.zip`，位于 `.test-data/debug-packages/command-mode-20261215/`，SHA-256：`484de1610f1c1b4348e0f59078b91f58f9b5ad3e1c8df0525f465fce3a2a5977`。包内测试插件 `platform-api-lab.qplugin` 的 SHA-256 为 `3f81dc222288f85b7ac8329102844ebc4ce7f8f8400ead23154134019f93ac0d`。

便携包已生成并完成文件清单与插件归档校验；尚未启动真实 Windows 界面完成人工验收。自动化结果不替代原生键盘、剪贴板与桌面行为测试。

## 命令模糊匹配与补全

本轮补充：输入 `:qtl` 可按 manifest provider 声明的 `qtlab` 关键词前缀命中实验插件；输入 `:qtlab` 展示 `upper`、`reverse`、`length` 三项候选。方向键预览候选时同步回填搜索框显示，按 Enter 或点击确认补全后继续输入参数。补全结果由插件后台生成，不创建执行令牌、不调用 `execute`；参数完整后仍返回普通动态执行结果。

- [x] 将 provider 关键词匹配扩展为大小写不敏感的前缀匹配，并保留正则匹配。
- [x] 为动态搜索结果增加校验过的纯文本 `completion` 候选合同；补全项不产生可执行令牌。
- [x] 在命令模式增加候选列表、方向键预览、Enter/点击回填和继续输入参数。
- [x] API 实验插件为 `qtl` / `qtlab` 提供三项操作补全，支持操作名称前缀筛选。
- [x] 更新 SDK 类型、动态搜索/命令模式说明、插件手工步骤与自动化覆盖。

本轮验证结果：

- `npm test -- src/features/Launcher.test.ts`：106 项通过。
- `npm run test --prefix plugins/platform-api-lab`：7 项通过。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib plugin_search::tests`：13 项通过。
- `npm run plugin:test`：114 项通过。
- `npm run build`、`npm run version:check`：通过。
- `npm test`：23 个测试文件、467 项通过。
- 技能分发包同步检查、插件归档校验与 `git -c core.safecrlf=false diff --check`：通过。
- 最新 API 实验室插件归档 SHA-256：`752b60c401dd4b37c228060172a690953475f7a8b55f8b7ce8cef77b0d8e0366`。
- 最新命令补全便携包：`.test-data/debug-packages/command-mode-autocomplete-20261215/Qtools-0.7.4-debug-187640542cbf-win-x64-20261215-165641-452.zip`，SHA-256：`8387d56cd8c737889c46fd03d3c240696c60700728ea1f53c36abd1e85133203`。

便携包已生成并完成文件清单与插件归档校验；尚未启动真实 Windows 界面完成人工验收。请按上述步骤验证原生方向键、输入框回填、剪贴板和桌面交互。
