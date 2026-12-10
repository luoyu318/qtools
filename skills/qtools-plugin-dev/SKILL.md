---
name: qtools-plugin-dev
description: "开发、维护、调试和打包 Qtools 的 UI、Node 与混合 .qplugin 插件，使用随附 SDK/CLI 和真实宿主合同。适用于插件交付；不用于 Qtools 宿主平台开发。"
metadata:
  qtools-version: "0.4.1"
  tooling-version: "0.4.0"
---

# Qtools 插件开发

交付可维护源码、可安装的 `.qplugin` 和实际验证记录。本技能对应 Qtools 0.4.1，SDK/CLI 的真实版本仍为 0.4.0；完整目录可独立复制使用，不需要主仓库或全局安装的技能。

## 开始工作

阅读工作区约定、目标插件 README、manifest、package/lockfile、测试与验证记录。维护既有插件时保留插件 ID、命令 ID、数据与最低宿主兼容性，不因新模板而重建项目或强制迁移 v2。新插件默认 manifest v3，按需要选择 `ui`、`hybrid` 或 `node` 模板。能力模型按目标宿主判断：0.4.x 的声明只说明用途；仍支持 0.2.x 的插件必须保留并验证旧宿主授权路径。

创建、依赖安装、清单和构建先读 [工具链与清单](references/tooling-and-manifest.md)。精确字段查 [v3 Schema](references/manifest-v3.schema.json) 或 [v2 Schema](references/manifest-v2.schema.json)，API 查 [UI 类型](references/sdk-api.d.ts) 与 [Node 类型](references/node-api.d.ts)。不要猜接口。

## 实施

- UI 使用生成的普通 SDK 脚本，或经构建器处理的 `@qtools/plugin-sdk/browser`。只创建一个客户端，先订阅事件、注册状态适配器，再等待激活；UI 不直接访问 Node、Tauri 或父页面 DOM。
- Node 使用 `@qtools/plugin-sdk/node`，通过 `qtools.backend.handle` 注册方法，UI 用 `qtools.backend.invoke` 调用。Node 可以使用当前系统用户有权访问的文件、网络、npm、原生模块和子进程；关闭 UI 不会停止后台，停止时用 `lifecycle.onStop` 清理资源。详见 [运行边界与 API](references/host-apis.md)。
- Qtools 0.4.x 的 `capabilities: [{id,reason}]` 和旧 `permissions` 不授予或拒绝调用；用 `qtools.capabilities().methods` 检查实现，不新建 once/session/persistent 授权流程。声明不替代参数校验、会话校验、操作系统权限或业务确认。
- 开发机准备生产依赖和平台资源，用户安装时不执行 npm install。框架编译放入 `package.json` 的 `qtools.build`；CLI 默认静态复制不编译 TS/JSX 或裸 npm import。交付脚本与 `file:` 依赖不能绑定开发机路径。
- 路径选择、文件引用、保存、业务对话框、网络及 UI/Node 生命周期的参数与差异见 [运行边界与 API](references/host-apis.md)。UI 迁移使用 `state.register` 保存有限 JSON，持久数据兼容由插件实现，不能只改版本声明。
- 把业务解析/转换与 DOM、SDK 适配分开；输入无效时清理旧结果，异步操作防止迟到覆盖。输入通过文本显示，绝不执行用户文本。按功能设置上限，提供取消、错误和手动降级；日志不记录正文、密钥或完整路径。

## 交付

在 Qtools-Plugins 集合中工作时，另读 [插件工作区约定](references/plugin-workspace.md)；其中是该集合的维护、界面和交付规则，不约束其他作者的发布方式。按 [验证流程](references/verification.md) 运行业务测试、构建、只读校验、打包、归档校验，记录 SHA-256；区分 mock、CLI 预览与真实宿主证据。

交付源码、README、包的实际位置/获取方式、插件版本、最低宿主、能力用途和验证结果。发布到何处以当前任务和所在仓库约定为准；文档修改不触发重发已有安装包，也不自动授权上传或发布。技能自身随 Qtools Git/源码分发，不增加应用发行附件；维护方式见 [技能同步与检查](references/maintaining.md)。
