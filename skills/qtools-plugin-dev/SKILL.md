---
name: qtools-plugin-dev
description: "为 Qtools 新建、修改、调试和打包 .qplugin 插件，使用实际 SDK/CLI 接入 UI、Node 后台、文件、网络和状态迁移。Use for Qtools plugin development and installable plugin delivery; host platform development is outside this skill's scope."
metadata:
  qtools-version: "0.4.0"
---

# Qtools 插件开发

交付可维护源码、有效 .qplugin 和实际验证记录。新增插件默认 manifest v3；UI、UI + Node、无界面后台使用同一包格式。旧 v1/v2 继续加载，permissions 只作为能力说明。capabilities 声明不授予或拒绝调用，不再申请 once/session/persistent grant。

## 开始工作

先检查已有项目 ID、命令、数据、构建链和目标宿主版本，保留已有约定。仓库内以 tools/qtools-plugin、packages/plugin-sdk 和 docs/plugins/developer-guide.md 为准；脱离仓库时使用本技能 assets/tooling 内附带的 0.4.0 SDK/CLI。先读 [工具链与清单](references/tooling-and-manifest.md)；清单结构查 [v3 Schema](references/manifest-v3.schema.json)，UI/Node 精确接口分别查 [浏览器类型](references/sdk-api.d.ts) 和 [Node 类型](references/node-api.d.ts)。

## 实施

1. 使用实际 CLI init；ui、hybrid、node 模板分别对应 UI、混合与持久后台。已有项目不重新 init。
2. UI 使用普通脚本 runtime.js 或浏览器入口；Node 使用 import { qtools } from '@qtools/plugin-sdk/node' 或对应 require。UI 不直接访问 Node、Tauri 或父页面 DOM。
3. Node 通过 qtools.backend.handle 注册方法；UI 用 backend.invoke(method,params) 调用。后台按当前操作系统用户权限使用 fs、网络、npm、原生模块与子进程。关闭 UI 不表示后台停止；用 lifecycle.onStop 清理资源。
4. 用 capabilities [{id,reason}] 如实说明用途。未声明调用仍执行；不要添加授权弹窗或循环 permissions.request。操作系统 ACL/UAC 和宿主参数、资源、生命周期校验继续有效。
5. 开发机准备生产依赖和 native/平台资源，用户安装时不执行 npm install。框架编译放入 package.json 的 qtools.build；validate 只读，pack 构建一次。不要用旧静态复制流程覆盖框架输出。
6. 选择目录或已有文件并获取真实路径使用 context.selectPaths({directory?,multiple?})，取消返回 null；selectFiles/selectImage 仍返回文件引用。保存大文件使用 Node fs 流；UI saveFile 返回 {ref,name,path}，ref/base64 分块接口只是便捷方式。精确参数见类型，不猜接口。业务确认、选择、输入对话框不属于权限管理。
7. UI 窗口迁移用 state.register 保存有限 JSON；不要复制句柄、秘密、函数或活动任务。
8. 运行真实业务测试、构建、只读校验、打包、归档校验和所需桌面验证，见 [验证流程](references/verification.md)。浏览器 mock 与 dev --once 只能证明预览可启动；宿主 API 与生命周期细节见 [宿主与 Node API](references/host-apis.md)。

## 交付

给出源码和 README、归档路径、SHA-256、最低宿主版本、能力说明及实际验证。不要记录文档/剪贴板正文、凭据、HTTP 正文或整个环境变量。能力面板只统计宿主 API，不承诺完整审计直接 Node/native/子进程行为。缺少真实 Windows 宿主验证时精确列出未验证项，不编造通过结果。
