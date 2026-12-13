# 维护本技能的源码分发

完整 `skills/qtools-plugin-dev/` 由 Git 跟踪，仓库克隆和当前提交的源码归档都会包含它；复制整个目录即可使用。只复制 SKILL.md 会丢失类型、Schema 和工具包。本技能不依赖外部插件工作区、全局 skill 或开发机绝对路径。Qtools 应用发行附件继续只有安装版、便携版，不新增技能或示例插件附件。

以下命令仅适用于 **Qtools 主仓库维护者**，不适用于复制技能后的普通插件项目：

```powershell
npm run plugin:skill:sync
npm run plugin:skill:check
npm run plugin:skill:test
npm run plugin:test
```

`sync` 通过既有 `generate-schema.mjs` 生成 Schema，再复制 SDK 声明（Node 声明的相邻 import 改为本技能的 sdk-api）、v2/v3 Schema；用真实 `npm pack` 更新技能内 SDK/CLI tarball 与 `bundle.json`。入口的 `qtools-version` 来自根 package.json，`sdk-version` 与 `tooling-version` 分别对应 SDK 和 CLI 的 package.json，不因文档改动自动增加。人工指南仍须对照宿主、SDK/CLI 和目标插件实现审核。

`check` 检查入口版本、相对链接、类型/Schema、tarball 清单、SHA-256 和实际打包源码的一致性；文本对比规范化 LF/CRLF，二进制按原字节。`test` 将技能复制到 TEMP，仅使用其附带包安装工具，创建 UI/hybrid/node 项目、执行构建/校验/打包/重复哈希/预览启动，并检查生产依赖与 SDK 入口。结果和命令日志保留在打印的 TEMP 路径；测试不打开真实 Qtools。

`sync` 只维护仓库技能，不会自动更新用户已安装的副本。用户明确要求同步本机技能时，先确认目标不是链接、备份完整原目录并保留自定义文件，再将完整分发目录同步到该目标，核对版本、工具包哈希和相对引用。不要只替换 SKILL.md。

外部 Qtools-Plugins 的 AGENTS.md 只保留工作区入口，链接本技能及 [集合约定](plugin-workspace.md)，不复制另一套 API 文档。更新接口时同步上述资源，更新集合约定时同步外部入口摘要；不改历史 release/tag 或重建应用安装器。
