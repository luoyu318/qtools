---
name: qtools-plugin-dev
description: "开发、维护、调试和打包 Qtools 的 UI、Node 与混合 .qplugin 插件，使用随附 SDK/CLI 和真实宿主合同。适用于插件交付；不用于 Qtools 宿主平台开发。"
metadata:
  qtools-version: "0.10.0"
  sdk-version: "0.10.0"
  tooling-version: "0.10.0"
---

# Qtools 插件开发

交付可维护源码、可安装的 `.qplugin` 和实际验证记录。本技能核对 Qtools 当前开发源码，应用、SDK 与 CLI 版本均为 0.10.0。开发者中心和源码会话属于当前开发版本，已发布的 0.4.1 不包含这些入口。完整目录附带可独立使用的 SDK/CLI 工具包。

## 开始工作

阅读工作区约定、目标插件 README、manifest、package/lockfile、测试与验证记录。维护既有插件时保留插件 ID、命令 ID、数据与最低宿主兼容性，不因新模板而重建项目或强制迁移 v2。新插件默认 manifest v3，按需要选择 `ui`、`react`、`vue`、`hybrid` 或 `node` 模板。能力模型按目标宿主判断：0.4.x 的声明只说明用途；仍支持 0.2.x 的插件必须保留并验证旧宿主授权路径。

创建、依赖安装、清单和构建先读 [工具链与清单](references/tooling-and-manifest.md)。精确字段查 [v3 Schema](references/manifest-v3.schema.json) 或 [v2 Schema](references/manifest-v2.schema.json)，API 查 [UI 类型](references/sdk-api.d.ts) 与 [Node 类型](references/node-api.d.ts)。不要猜接口。

## 实施

调试或复现问题时，先读 [Agent 自动化调试教程](references/automated-debugging.md)。用插件目录的绝对路径连接真实宿主，先检查项目和控件，再执行操作。修改前后用相同输入复测，并核对截图、日志和业务结果。

- UI 使用生成的普通 SDK 脚本，或经构建器处理的 `@qtools/plugin-sdk/browser`。只创建一个客户端，先订阅事件、注册状态适配器，再等待激活；UI 不直接访问 Node、Tauri 或父页面 DOM。
- Node 使用 `@qtools/plugin-sdk/node`，通过 `qtools.backend.handle` 注册方法，UI 用 `qtools.backend.invoke` 调用。Node 可以使用当前系统用户有权访问的文件、网络、npm、原生模块和子进程；关闭 UI 不会停止后台，停止时用 `lifecycle.onStop` 清理资源。详见 [运行边界与 API](references/host-apis.md)。
- Qtools 0.8.0 新增持久 Node 动态搜索提供者、命令模式补全、v3 无界面命令、用户命令快捷键、后台事件/流和只读存储/系统信息。先核对宿主实现和 `capabilities()`，精确合同见 [当前源码新增能力](references/host-apis.md#当前源码新增能力)。命令入口由 `contributes.commands` 声明，运行时注册只绑定处理器；动态搜索提供者可返回纯文本补全候选，供命令模式回填。不要自行模拟选区读取/粘贴或修改宿主搜索框。
- Qtools 0.4.x 的 `capabilities: [{id,reason}]` 和旧 `permissions` 不授予或拒绝调用；用 `qtools.capabilities().methods` 检查实现，不新建 once/session/persistent 授权流程。声明不替代参数校验、会话校验、操作系统权限或业务确认。
- 开发机准备生产依赖和平台资源，用户安装时不执行 npm install。框架编译放入 `package.json` 的 `qtools.build`；CLI 默认静态复制不编译 TS/JSX 或裸 npm import。交付脚本与 `file:` 依赖不能绑定开发机路径。
- 路径选择、文件引用、保存、业务对话框、网络及 UI/Node 生命周期的参数与差异见 [运行边界与 API](references/host-apis.md)。UI 迁移使用 `state.register` 保存有限 JSON，持久数据兼容由插件实现，不能只改版本声明。
- 开发独立面板时可选 `window.frame: host|custom`，默认保留宿主标题栏。自绘仅作用独立窗；用 `qtools.window` 控制窗口，用 `ui.onFileDragDrop` 接收原生文件拖放，坐标与插件 `getBoundingClientRect()` 一致。路径只在 drop 提供，提示层绘制在插件 DOM；不要推算屏幕原点或把视觉透明当成鼠标穿透。精确配置、恢复入口和开发限制见 [窗口与文件拖放](references/host-apis.md#窗口与文件拖放)。
- 把业务解析/转换与 DOM、SDK 适配分开；输入无效时清理旧结果，异步操作防止迟到覆盖。输入通过文本显示，绝不执行用户文本。按功能设置上限，提供取消、错误和手动降级；日志不记录正文、密钥或完整路径。
- 先在真实 Qtools「设置 → 开发者」导入源码并点击「运行插件」，默认在主搜索窗口打开。v3 界面命令或插件声明 `openMode: "detached"` 时按偏好直接进入独立窗口。托盘和原生透明度、异形裁剪、局部穿透见[独立启动与托盘](references/host-apis.md#独立启动托盘与悬浮窗)。点击项目卡片展开其下方设置；插件右上角可重载、调试或迁移至独立窗口，迁移状态由 `state.register` 提供。Node 模板通过项目日志验证后台。
- 源码可与同 ID 正式插件及其他源码目录共存，宿主自动派生开发运行 ID；保留原清单 ID，打包也保留原 ID。多个开发登记、数据与独立窗口可以共存；CLI 通道关联当前联调项目，切换时先在开发者中心运行目标项目，再用该目录的 `--project` 连接。原身份读可选 `sourcePluginId`，不要改清单来匹配运行 ID。宿主管理数据分开不代表 Node 原生文件或外部业务资源也被隔离；共存与旧数据迁移规则见 [工具链与清单](references/tooling-and-manifest.md#同-id-开发项目)。
- CLI/AI agent 接入同一个活动会话：`qtools-plugin dev . --host --watch --json` 或 `session status/run/logs/inspect/action/screenshot/stop`。CLI 不启动另一个宿主；无会话时先回开发者中心运行。等待 `project.loaded`，需要时显式运行命令，再等待该 generation 的 `view.ready` 或 `runtime.ready`。
- 静态源码保存、清单或后台变更会重建会话并重新激活当前命令和输入，避免在激活处理器中无条件重复不可逆副作用。框架 HMR 通常保留当前会话；旧快照会话的 CLI watch 仅替换成功构建，不自动重放命令。generation 或视图变化后重新查询状态，操作和截图绑定当前 `viewId` 与 generation。

## 交付

在 Qtools-Plugins 集合中工作时，另读 [插件工作区约定](references/plugin-workspace.md)；其中是该集合的维护、界面和交付规则，不约束其他作者的发布方式。按 [验证流程](references/verification.md) 运行业务测试、构建、只读校验、打包、归档校验，记录 SHA-256；区分 mock、CLI 预览与真实宿主证据。

交付源码、README、包的实际位置/获取方式、插件版本、最低宿主、能力用途和验证结果。发布到何处以当前任务和所在仓库约定为准；文档修改不触发重发已有安装包，也不自动授权上传或发布。技能自身随 Qtools Git/源码分发，不增加应用发行附件；维护方式见 [技能同步与检查](references/maintaining.md)。
