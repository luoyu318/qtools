# Node 开发能力示例

要求 Qtools 0.4.0 或以上，manifest v3，UI + Node 后台。Qtools 自带 Node 24，无需在测试电脑另装 Node。安装 `node-workbench.qplugin` 后，搜索 `node-workbench` 或“Node 示例”并打开。

## 手工测试

1. “运行时信息”返回 Node 版本、平台、后台 PID、会话与插件数据目录。
2. 输入中英文或 emoji，点击“文本与 SHA-256”，结果由 Node 内置 crypto 计算。
3. “写入并读取文本”在插件数据目录创建 `note.txt`，返回读回内容与实际字节数。
4. “流式写入 8 MiB”通过 Node stream 创建 `sample-8MiB.bin`，返回 8388608 字节及路径。再次执行会覆盖同名演示文件。
5. “启动 Node 子进程”使用随宿主交付的 Node 执行固定脚本，返回 `child-ready` 和不同于后台的 PID。
6. 先“UI 保存文本”，再“Node 读取存储”，验证 UI 与后台共享本插件的宿主存储。重启插件后仍可读取。
7. “宿主内提示”“业务确认框”演示宿主 API；确认框返回你的选择。
8. “能力信息”展示宿主支持的方法与 `unrestricted` 模式。插件管理页可查看声明与实际宿主 API 调用；声明不参与调用放行。直接 Node fs/crypto/子进程行为不会完整出现在宿主审计中。
9. 在插件管理的后台面板停止或重启后台。停止时 Node 会向数据目录的 `lifecycle.log` 追加一行。关闭插件 UI 不代表停止后台。

所有业务操作均由按钮触发；不访问外部网络，不修改系统剪贴板。普通文本编辑支持窗口状态迁移。

## 开发与验证

仓库内已安装工作区依赖时，使用真实 CLI：

```powershell
npm run plugin -- test plugins/node-workbench
npm run plugin -- build plugins/node-workbench
npm run plugin -- validate plugins/node-workbench
npm run plugin -- pack plugins/node-workbench --out plugins/node-workbench/node-workbench.qplugin
npm run plugin -- validate plugins/node-workbench/node-workbench.qplugin
```

打包会把生产依赖 `@qtools/plugin-sdk` 实体化到归档。仓库外开发时，先按 `skills/qtools-plugin-dev/references/tooling-and-manifest.md` 安装交付的 0.4.0 SDK/CLI 本地压缩包，再运行对应 npm scripts；这些包尚未表示已发布到公共 registry。单元测试实际写入临时目录、核对 UTF-8/哈希和流输出，并启动子进程；宿主 API 与后台生命周期需安装到 Qtools 中验证。
