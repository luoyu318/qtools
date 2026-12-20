# 插件平台 API 实验室

用于验收插件平台新接口，需要 Qtools 0.8.0 或兼容的后续版本。

## 安装与运行

使用 `platform-api-lab.qplugin` 导入插件；也可以在「设置 → 插件开发」导入本目录源码并点击「运行插件」。启用插件后，先搜索 `platform-api-lab` 打开实验室 UI。动态搜索和无界面命令依赖 persistent Node 后台，首次测试前确认插件已启用并运行。

## 手工测试案例

1. **动态搜索**：在主搜索框输入 `:` 进入命令模式，再输入 `:qtl`，应模糊匹配到 `qtlab` 并显示 `upper`、`reverse`、`length` 三条补全。按上下键预览候选，按 Enter 或点击后回填命令；继续输入参数，例如 `hello world`，应显示动态结果 `HELLO WORLD`。也可试 `:qtlab reverse 你好世界` 和 `:qtlab length Qtools`。参数可以包含空格；用上下键选择执行结果，按 `Enter` 或点击执行。按 `Esc` 退出命令模式。输入 `:qtlab upper` 会显示对应帮助。旧的 `qtlab:upper:hello world` 写法仍可用。执行后检查系统通知并粘贴，确认剪贴板内容；修改查询后再执行旧结果，应由宿主丢弃过期结果。
2. **action 命令**：搜索 `lab-action` 并执行。插件 UI 不应为动作打开；系统通知显示调用方式。也可以在插件命令快捷键设置中给“API 实验室后台动作”绑定一个空闲组合键，测试快捷键触发，再解绑。
3. **background 命令**：搜索 `lab-background` 并执行；确认后台通知出现。打开实验室，点“Node 读取共享存储”，检查 `lab.node.note` 与 invocation 信息。
4. **系统信息**：点“读取系统与存储摘要”，检查主题、可用标准目录名称、可见应用索引首 5 项和分页信息。结果不显示完整用户目录。
5. **共享存储**：改写测试文本并点“UI 写共享存储”，再点“Node 读取共享存储”；确认 `lab.ui.note` 对后台可读。`storage.keys/has/getUsage` 用于检查键与配额统计。
6. **后台路径选择**：点“Node 打开多文件选择器”，选取 1–2 个测试文件或取消；应显示所选数量/名称或取消状态，不回显完整路径。路径选择是用户主动触发的。
7. **双向事件**：点“发送后台事件”，结果区先显示发送状态，随后收到带相同文本的 `lab.node.pong`。
8. **流式输出**：点“消费 5 项后台流”，结果应按序列出 1–5 项。可快速关闭 UI，确认会话结束后未继续更新该视图。
9. **能力和重载**：点“查看宿主 API”观察 `capabilities().methods/events`。重载 UI 后再次读后台存储；禁用或停止插件后，后台注册会随生命周期清理。
10. **主搜索框粘贴**：从资源管理器复制一个 `.txt`、`.json` 或图片文件，聚焦主搜索框后按 Ctrl+V；应显示“插件平台 API 实验室”候选。执行后，插件激活结果应列出文件名和类型。也可从截图工具或图片编辑器复制图片后粘贴，检查图片候选和图片上下文摘要。多选文件时，符合声明的项目会一起传入；取消候选或修改查询后，旧上下文不能再次执行。

## 构建和校验

在仓库根目录运行：

```powershell
npm run test --prefix plugins/platform-api-lab
npm run plugin -- build plugins/platform-api-lab
npm run plugin -- validate plugins/platform-api-lab --host-version 0.10.0
npm run plugin -- pack plugins/platform-api-lab --out plugins/platform-api-lab/platform-api-lab.qplugin --host-version 0.10.0
npm run plugin -- validate plugins/platform-api-lab/platform-api-lab.qplugin --host-version 0.10.0
```

该测试包只使用 `lab.*` 存储键，不访问网络、不写入插件数据目录文件，也不改变系统剪贴板，除非用户亲自执行动态搜索结果。
