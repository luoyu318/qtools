# GitHub 在线插件安装隔离宿主实测（2026-12-20）

结论：在线安装验收未完成，真实 GitHub API 访问限流阻断了仓库发现，不能记为下载安装通过。

使用本轮重新构建的调试宿主，在独立数据、缓存、WebView、AppData、临时目录下启动，通过真实设置页的“插件管理 → 仓库订阅”提交 `https://github.com/luoyu318/qtools-plugins`。没有 mock 网络、替换 IPC 响应或使用本地插件包代替在线下载。

- 时间：2026-12-20 13:21:37 至 13:21:44（北京时间）。
- 测试宿主 PID 4568，CDP 端口 10348。
- EXE SHA-256：`f50b4e999dbd32c7ccaf8fdacbaa22206bf66a67c64d75c994a5df77247f7342`。
- 初始插件列表和仓库列表均为空。
- 公开 API 预检返回 `API rate limit exceeded`；真实宿主返回“仓库访问受限或接口额度不足；目前仅支持无需登录的公开仓库，请稍后重试。”，设置页展示相同错误。
- 仓库地址被识别为 github 平台；没有获得插件候选，下载、安装及安装后来源关联未执行。
- 隔离宿主进程树已结束；用户原有 `D:/Software/Qtools/qtools.exe`（PID 25712）保持运行，未修改用户宿主。

证据：[真实页面截图](evidence/github-online-20261220/repository-result.png)、[宿主结果 JSON](evidence/github-online-20261220/result.json)、[API 预检响应](evidence/github-online-20261220/api-preflight.json)。原始日志及隔离目录位于 `.test-data/github-online-1797744097003/`。

重跑：`node scripts/verify-github-repository-online.mjs`。支持 `QTOOLS_TEST_REPOSITORY` 指定公开的 GitHub 插件仓库，`QTOOLS_DEBUG_PORT` 指定独立端口。脚本在发现成功后选择兼容且没有 Node 后台的插件，调用真实仓库预检及安装入口，核对安装哈希、磁盘安装标记和仓库来源。需要 GitHub 未登录 API 额度恢复且仓库已发布可用 `.qplugin` 正式版附件，才能继续完成这些检查。

本轮调试构建成功；没有发布、提交、打标签或切换 GitHub 身份。
