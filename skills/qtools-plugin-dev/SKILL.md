---
name: qtools-plugin-dev
description: "为 Qtools 新建、修改、调试和打包 .qplugin 插件，使用实际 SDK/CLI 接入文本、文件、联网、权限和状态迁移。Use for Qtools plugin development and installable plugin delivery; host platform development is outside this skill's scope."
metadata:
  qtools-version: "0.2.0"
---

# Qtools 插件开发

把用户需求落实成可维护的插件源码、有效的 `.qplugin` 与实际验证记录。此技能附带 Qtools 0.2.0 的 SDK/CLI npm 包、SDK 类型和 manifest v2 Schema，离开 Qtools 仓库也可开发。用户指定其他宿主版本时，先核对对应版本的真实接口，不把此快照当成未来版本承诺。

## 开始工作

先检查已有插件、项目说明、目标宿主版本和可用工具；已有项目沿用其 ID、命令 ID、数据及构建约定。只询问会影响功能或权限边界、又无法从任务和文件推断的信息。常规技术选择直接完成。

先读 [工具链与清单](references/tooling-and-manifest.md)，选择仓库 CLI 或技能内的独立工具包。新增插件默认 manifest v2 + `qtools.plugin/2`；维护 v1 时保持兼容，升级到 v2 需明确处理最低宿主版本和权限变化。

按需读取：

- 精确方法签名、参数与返回值：[SDK 类型](references/sdk-api.d.ts)。实现 API 前查对应声明，不猜方法名或字段。
- 清单结构：[v2 Schema](references/manifest-v2.schema.json)。最终仍须通过 CLI 的语义和归档校验。
- 使用上下文、存储、授权、文件、联网、原生执行或复杂状态时：[宿主 API](references/host-apis.md) 中对应章节。
- 测试、打包、升级与交付：[验证流程](references/verification.md)。

## 实现流程

1. 用实际 CLI `init` 创建新目录；修改已有插件时直接维护其源码。明确输入、输出、命令和必要权限，删除模板中未使用的权限及关联字段。
2. 默认写普通 HTML/CSS/JS。**CLI 只将 `src/` 复制到 `dist/`，并不编译 TypeScript/JSX 或打包 npm 依赖；validate/pack/dev 也会重建 dist。** 使用框架时先建立真实编译链，保证 CLI 收到的是可直接加载的静态资源。
3. 保留 CLI 复制的 `src/qtools-sdk.js`，用普通 `<script>` 在业务脚本前加载。创建一个 SDK 实例，先绑定激活/主题事件，再等待 ready；普通脚本中不要使用顶层 await：

   ```js
   const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/2' });
   qtools.on('host.activate', activation => {
     const text = activation.context?.kind === 'text'
       ? activation.context.text : activation.query;
     // 将本次明确传入的文本交给业务模型。
   });
   qtools.on('host.themeChanged', ({ theme }) => {
     document.documentElement.style.colorScheme = theme;
   });
   async function start() {
     const activation = await qtools.ready();
     document.documentElement.style.colorScheme = activation.theme;
     const capabilities = await qtools.capabilities();
     // 按 methods 判断此宿主是否支持用到的能力。
   }
   start().catch(showError);
   // showError 由插件实现，在界面呈现 error.code 和可读提示。
   ```

4. 把可独立测试的业务逻辑与 DOM/SDK 交互分开。对真实输入输出、错误和关键状态写测试，替换仅断言模板清单的初始测试。
5. 文件操作、上传、联网及本机执行从符合用户需求的明确操作触发。先声明必要权限，再通过宿主申请实际范围；按用户批准的范围执行，不自动扩大到全部文件、所有公网或持久授权。
6. 复杂编辑器/业务状态注册 `qtools.state.register`，使独立窗口与返回面板可恢复。处理相关生命周期、取消和资源清理；不要自己创建浏览器窗口代替宿主窗口迁移。
7. 执行插件自身测试、项目校验、打包和归档校验。按所用能力完成可执行的宿主验证；详细要求见验证流程。

## 宿主约束

- 插件在不含 `allow-same-origin` 的 sandbox iframe 中运行。使用 SDK，不依赖 Tauri、Node、父窗口 DOM、localStorage、直接 fetch/WebSocket 或 CDN；外部资源走授权 broker，依赖打入静态资源。
- 清单声明不是用户授权。宿主自有对话框与 Rust 检查负责最终授权，开发插件代码不需要额外的模拟“授权确认”流程，也不能绕过真实宿主确认。
- 优先使用明确选择的文件引用；任意路径、全部用户文件、私网、共享目录、凭据和原生执行按实际用途另行申请。文件读写不暗含联网，安装插件不暗含执行原生程序。
- 依据 `error.code` 处理拒绝、越界、冲突、暂停、取消与超时。拒绝后提供可操作的提示，不循环申请，不用中文错误文本推断错误码。
- 日志和诊断不记录密钥、文件/剪贴板正文或 HTTP 正文。自定义状态只保存恢复窗口所需的有限业务 JSON，可包含正在编辑的文本，不放密钥、凭据或活跃资源句柄；秘密使用宿主托管的凭据 ID。

## 完成交付

交付源码位置、有效的 `.qplugin` 路径、SHA-256、最低宿主版本、权限用途、实际运行的验证及剩余未验证项。项目移交时消除模板 npm scripts 中本机 CLI 的绝对路径依赖，说明如何安装开发工具。浏览器 mock、`dev --once` 和单元测试通过都不能替代真实宿主的授权、系统操作及窗口迁移验收。
