# 验证与交付

运行插件真实业务测试，随后 build、validate、pack、validate 归档并计算 SHA-256。按 [工具链](tooling-and-manifest.md) 安装到项目的 CLI，使用本地 npm scripts；校验显式传目标 `--host-version`，0.4.1 不是 CLI 默认值。validate 只读；同字节源码重复打包应得到同一哈希。仅在构建机安装依赖/执行构建，终端用户安装不执行 npm install。

在插件目录可运行 `npm test`、`npm run build`、`npm run validate`、`npm run pack`，随后 `node ./node_modules/qtools-plugin/bin/qtools-plugin.mjs validate ./dev.example.my-plugin-0.1.0.qplugin --host-version 0.4.1`。项目名/输出以实际清单与 pack 脚本为准；模板测试只校验清单，新增业务必须测试实际输入输出。纯 Node 项目没有 UI，不把 dev 预览当成后台联调。

UI 模拟可验证布局、消息路由与业务逻辑，不能替代真实 Windows 宿主。按插件实际能力验证安装、启动、ESM/CJS、生产 npm、fs 流、子进程、原生模块、系统通知、对话框、保存、关闭UI后后台继续、停用/更新/卸载清理、崩溃隔离和数据兼容。缺少能力声明的调用仍应执行，并在面板显示为未声明使用。

| 证据 | 实际证明 | 不证明 |
| --- | --- | --- |
| node:test / happy-dom + SDK mock | 业务、事件、取消及状态处理 | 绘制与原生系统操作 |
| build / validate / archive validate | 产物、清单、依赖和 ZIP 合同 | 桌面交互或 OS 访问成功 |
| `npm run dev -- --once` | 回环预览服务器可启动并退出 | 按钮交互、Node 后台、真实迁移 |
| 浏览器预览 | 实际观察的布局和低权限交互 | 模拟器未实现的文件/网络/剪贴板/授权 |
| 隔离的真实 Qtools | 实际执行的安装、系统能力与生命周期 | 未操作或只有源码/旧版本证据的场景 |

预览只模拟少量 storage/ui.notify；状态注册也是桩实现。预览页面可能残留旧授权措辞，不代表 0.4.x 生产宿主模型。查看 capabilities.methods 与真实宿主结果，不修改业务来迁就 mock。

使用 context.selectPaths 的插件应在真实宿主验证文件/目录单选、多选、用户取消返回 null，以及 UI/Node 得到的真实路径可用于预期业务。验证 AbortSignal、超时与会话结束后不再使用过期选择结果；selectFiles/selectImage 的文件引用合同保持兼容。SDK mock 和单元测试不证明原生选择器已弹出。

使用隔离测试数据目录，只停止自己启动的测试进程并恢复测试改变的剪贴板。升级递增插件软件版本；data.version 是持久数据格式，兼容列表必须有真实迁移测试。UI state.register.version 是独立合同。

交付可维护源码和无本机绝对路径的脚本、README、包路径、版本、SHA-256、最低宿主版本、能力说明和实际验证结果。准确列出未验证范围；不把浏览器mock、dev --once 或类型校验称为桌面验收。
