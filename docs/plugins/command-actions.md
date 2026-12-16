# 插件命令模式与全局快捷键

这些新接口需要 Qtools 0.8.0。既有插件省略 `mode` 时保持原有界面命令行为。

## 主搜索框命令入口

在主搜索框输入 `:` 或 `：` 进入命令模式。只输入冒号会列出所有已启用、未隐藏的插件清单命令；继续输入后按命令标题、关键词、插件名称和拼音筛选。此模式只显示插件命令和动态搜索操作，不运行应用或文件搜索。动态搜索提供者收到去掉开头冒号后的正文，例如输入 `:qtl` 时，宿主会按 manifest 声明的 `qtlab` 关键词前缀匹配并把 `qtl` 交给提供者；输入 `:qtlab upper hello world` 时，提供者收到完整正文 `qtlab upper hello world`。

命令模式中空格用于输入参数，上下键选择或预览补全候选，左右键移动输入光标。清单命令和普通动态结果按 Enter 或点击执行；动态补全候选按 Enter 或点击填入输入框，不会执行，之后可继续输入参数。Esc 清空输入并退出。普通搜索仍以 Space 打开选中结果。命令模式的宿主冒号不会传给插件命令的 `query`，参数内部空格会保留。

命令入口由插件 `manifest.json` 的 `contributes.commands` 静态声明，宿主读取、索引并展示这些入口；Node 的 `commands.register()` 只绑定清单命令的后台处理器，不能额外注入搜索命令。动态操作则由 manifest 的 `contributes.searchProviders` 声明查询范围，再由已运行的 Node 提供者针对当前输入返回结果或 `completion` 候选。比如 API 实验室的 `upper`、`reverse` 和 `length` 是后台按 `qtl` 查询动态生成的补全项，不是三条 manifest 命令。

## 命令模式

在 manifest v3 的 `contributes.commands` 中配置 `mode`，命令 ID 与搜索关键词继续由清单声明。运行时 `commands.register()` 只绑定处理器，不会增加清单之外的搜索入口。

| 模式 | 执行方式 | 要求 |
| --- | --- | --- |
| `view`（默认） | 打开界面；已有相同命令的独立窗口时聚焦并传递新激活 | 原有 UI/Node 状态页行为不变 |
| `action` | 直接调用 Node 命令处理器，不打开插件界面 | manifest v3 与 `backend` |
| `background` | 直接调用 Node 命令处理器，不打开插件界面 | manifest v3 与 `backend` |

`action` 与 `background` 当前使用同一请求响应通道，区别是作者声明的业务用途，不是脱离宿主的作业调度策略。它们不创建统一任务中心记录，也不自动启动无限期的不可取消任务。普通命令调用有 60 秒宿主等待上限；超时会通知处理器的 `AbortSignal`。长任务应显式管理资源和取消，不应忽略 `signal` 后继续修改文件或发送网络请求。

```json
{
  "manifestVersion": 3,
  "id": "dev.example.quick-tools",
  "name": "快捷工具",
  "version": "1.0.0",
  "engines": { "qtools": ">=0.8.0, <1.0.0" },
  "backend": "backend/index.mjs",
  "lifecycle": "on-demand",
  "capabilities": [
    { "id": "clipboard.writeText", "reason": "把用户执行的命令结果写入剪贴板" },
    { "id": "notifications.system", "reason": "提示命令执行完成" }
  ],
  "contributes": {
    "commands": [
      { "id": "uuid", "title": "生成 UUID", "keywords": ["uuid"], "mode": "action" }
    ]
  }
}
```

Node 后台按当前系统用户权限执行；能力声明说明用途，不是 Node 原生 API 的沙箱或逐项授权机制。

## 注册处理器

```js
import { randomUUID } from 'node:crypto';
import { qtools } from '@qtools/plugin-sdk/node';

const unregister = qtools.commands.register('uuid', async (input, call) => {
  call.signal.throwIfAborted();
  const value = randomUUID();
  await qtools.clipboard.writeText(value, { signal: call.signal });
  await qtools.notifications.show({ title: 'UUID 已复制', message: value }, { signal: call.signal });
  return { value };
});

qtools.lifecycle.onStop(() => {
  unregister();
});
```

处理器第一个参数为 `{ commandId, query, invocation, context }`，其中 `invocation` 为 `search`、`superPanel` 或 `shortcut`；第二个参数为 `{ sessionId, taskId, signal }`。命令调用没有 UI 会话，`sessionId` 对应后台内部运行会话，不应当作可向 UI 投递事件的目标。需要通知界面时，应使用实际已打开界面的会话或 `backend.broadcast()`。

返回值必须可序列化为 JSON；不要返回迭代器或文件内容大对象。宿主不会把返回的任意字符串自动当作剪贴板内容或粘贴指令。复制结果、系统通知等副作用由处理器主动调用 SDK 实现，并让错误向上传递。全局快捷键调度不消费业务返回值。

`commands.register()` 返回解除处理器的函数；同名处理器和其他后台方法遵循 `backend.handle()` 的登记规则。将 `view` 命令交给此调用路径、执行未安装/停用插件，或执行不存在的命令都会失败。后台启动用于命令调用时不会把初始 `invocation: "background"` 派发为 UI `onActivate()`；后续真正打开 UI 时仍会派发界面激活。

当前无界面命令只接受空上下文或文本上下文。文件和图片上下文含有绑定 UI 会话的引用，尚未建立独立命令运行的资源所有权与清理合同；宿主明确拒绝此类输入，而不是传递一个无法读取或越权复用的引用。需要文件、图片处理的命令暂用 `view` 模式。既有界面命令的上下文合同见[插件开发指南](developer-guide.md)与 SDK 类型。不要把快捷键触发时的空 `query`、空 `context` 当作已获知前台选区。

## 用户管理全局快捷键

进入「设置 → 插件 → 插件详情 → 概览 → 可用命令」，点击命令的「录制快捷键」，按下组合键后立即保存。至少需要 Ctrl、Alt、Shift 或 Win 中的一个修饰键；Esc 取消录制，Tab 离开录制控件。点击「解除绑定」移除该命令的配置。

- 所有已安装插件的清单命令都可以由用户绑定，包括默认 `view`、`action` 和 `background`。
- 呼出 Qtools 的快捷键与插件命令快捷键统一检测冲突；同一插件的两个命令也不能使用同一组合。组合键按系统解析后的等价形式比较。
- 替换失败时保留原绑定，不会因为冲突静默丢失已有配置。系统或其他应用占用会显示失败信息；解决占用后点击「刷新快捷键」重试。
- 插件停用时保留配置并释放注册；重新启用后尝试恢复。卸载插件或更新删除命令后清理对应绑定。绑定在宿主重启后继续保留，每个宿主最多保存 128 个插件命令快捷键。
- `view` 命令复用已有同命令独立窗口并发送新激活；否则在主窗口打开。`action`、`background` 在后台执行，不为此打开状态页。
- 快捷键当前只传递 `invocation: "shortcut"`、空 `query` 与 `null` 上下文，不读取其他应用的选中内容。

快捷键只能由用户在宿主设置中配置。本轮没有开放插件自行注册全局组合键的 `shortcuts.register()`，避免插件在用户不知情时抢占系统快捷键。

## 暂缓的选区与回填能力

`selection.getText()` 和 `paste.text()` 尚未提供。当前宿主缺少经过验证的前台应用身份快照、焦点恢复、选区权限/来源确认和剪贴板事务恢复合同。简单模拟 Ctrl+C/Ctrl+V 会覆盖用户剪贴板、把敏感内容交给错误插件，或将结果输入错误窗口；因此不能用模拟按键冒充安全实现。

需要此工作流的插件可暂时要求用户主动复制或粘贴到 Qtools，再通过现有上下文 API 处理，并把结果显式写入剪贴板让用户自行粘贴。跨应用的自动选区获取和回填应在补齐焦点、来源与恢复测试后再开放。
