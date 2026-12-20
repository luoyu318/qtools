# Qtools 0.10.0 正式包验收与发布（2026-12-20）

结论：正式包验收通过，已发布至 [Gitee v0.10.0](https://gitee.com/luoyu318/qtools/releases/tag/v0.10.0)，稳定更新序号 13。

- 构建源提交：`5ab64aab456a62ed39bb9215b039533f9e4a82e6`；干净工作区构建，远端注解标签 `v0.10.0` 指向该提交。本文属于发布后的证据归档，不修改发布标签。
- 正式应用在独立数据、缓存、AppData、WebView2 目录中复测关于页：版本、Gitee/GitHub 图标、入口、真实原生打开调用与非法平台拒绝均通过；截图人工核对通过。
- 关于页受测正式二进制 SHA256 与打包应用一致：`b136f875dccc17f144ace76addcc348b89e5d48897dbf968bb9cba83f10bd3c7`。
- 从最终便携 ZIP 解压后验证首次启动与同路径重启，均确认实际前端就绪；已有日常宿主进程 25712 保持不变。
- 前端 485、SDK/CLI 118、Rust 347 项通过（Rust 5 项忽略）。版本一致性、技能分发同步、技能独立使用验收通过。
- 宿主、SDK、CLI、仓库技能统一为 0.10.0；本机 `qtools-plugin-dev` 完整分发的 15 个文件同步并逐一验证哈希，自定义文件保留。旧副本备份：`C:/Users/34454/.agents/skill-backups/qtools-plugin-dev-20261220-133518`。
- 发布期间遇到 Gitee 1 GB 仓库附件配额阻断。经用户明确授权，删除 0.4.0 安装包和便携包两个附件，共 69,491,006 字节；删除前完整下载并核对原 SHA256SUMS，其余附件列表核对未变。备份保存在 `releases/0.10.0/quota-backup/v0.4.0/`。历史版本这两个下载链接失效，标签、发布说明与其他附件保留。
- 最终发布包含且仅包含安装版与便携版两个附件；两项公开下载均核对字节数与 SHA256。发布状态为正式版，稳定清单内容已从 `updates` 分支读回验证。

证据：[验收回执](evidence/release-0.10.0-20261220/acceptance-receipt.json)、[关于页结果](evidence/release-0.10.0-20261220/about-result.json)、[截图](evidence/release-0.10.0-20261220/about-page.png)、[便携启动结果](evidence/release-0.10.0-20261220/startup-evidence.json)、[构建信息](evidence/release-0.10.0-20261220/build-info.json)、[发布回执](evidence/release-0.10.0-20261220/release-receipt.json)、[旧附件备份校验](evidence/release-0.10.0-20261220/backup-receipt.json)、[授权清理回执](evidence/release-0.10.0-20261220/cleanup-receipt.json)。

GitHub 插件仓库在线安装未列为本次通过项，按用户决定由用户自行验证。

## GitHub Release 同步发布

2026-12-20 按用户要求同步至公开的 [GitHub v0.10.0 Release](https://github.com/luoyu318/qtools/releases/tag/v0.10.0)。沿用已验收的源标签、安装版与便携版文件，发布说明包含源提交和文件哈希；两个附件的 GitHub 服务端 SHA256、字节数及匿名公开下载 SHA256 均与 Gitee 发布包一致。发布状态为正式版且已标记为 Latest；现有应用稳定更新源仍为 Gitee。详见 [GitHub 发布回执](evidence/release-0.10.0-20261220/github-release-receipt.json)。
