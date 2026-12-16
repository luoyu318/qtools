# 插件动态搜索提供者

这些新接口需要 Qtools 0.8.0。动态搜索是 Node 后台能力；浏览器 SDK 不提供搜索提供者注册接口。

## 声明与匹配范围

在 manifest v3 中声明 `contributes.searchProviders`，同时提供 `backend` 并设置 `lifecycle: "persistent"`。每个插件最多声明 8 个提供者，`id` 在该插件内唯一。SDK 注册只绑定已声明提供者的处理器，不增加清单之外的查询订阅，也不接管应用、文件或其他插件的搜索结果。

```json
{
  "manifestVersion": 3,
  "id": "dev.example.length-search",
  "name": "长度换算",
  "version": "1.0.0",
  "engines": { "qtools": ">=0.8.0, <1.0.0" },
  "backend": "backend/index.mjs",
  "lifecycle": "persistent",
  "capabilities": [
    { "id": "clipboard.writeText", "reason": "执行用户选中的换算结果时复制数值" }
  ],
  "contributes": {
    "commands": [],
    "searchProviders": [
      { "id": "length", "title": "长度换算", "keywords": ["len"] }
    ]
  }
}
```

Node 后台仍按当前系统用户权限执行，能力声明不是 Node 原生操作的沙箱。

| 字段 | 合同 |
| --- | --- |
| `id` | 1–48 个小写 ASCII 字母、数字或单连字符，不以连字符开头或结尾 |
| `title` | 非空白，最多 64 个字符 |
| `keywords` | 可省略；最多 8 个互不重复、无空白的关键词，每个最多 32 个字符 |
| `patterns` | 可省略；最多 8 个互不重复的正则，每个为 1–256 UTF-8 字节 |

`keywords` 与 `patterns` 至少有一个非空数组，二者按“或”匹配。宿主去掉首尾空白后，以查询的第一个空白分隔单词匹配关键词前缀，仅忽略 ASCII 大小写；声明 `qtlab` 时输入 `qtl` 或 `qtlab` 都会命中，输入 `qtlabx` 不命中。正则匹配去掉首尾空白后的完整查询字符串，但不会隐式加锚点，需要全串匹配时自行写 `^` / `$`。

普通搜索模式仍由 Space 打开当前选中项。用户需要输入带空格参数的动态查询时，可先在主搜索框输入 `:` 或 `：` 进入命令模式；命令模式接受空格和完整参数正文，提供者收到的查询不含开头冒号。例如用户输入 `:qtl` 时，本提供者因声明了 `qtlab` 关键词前缀而被查询，并收到 `qtl`。此模式只显示插件命令和动态操作，不运行应用或文件搜索。普通动态结果可点击执行，也可用上下键选择后按 `Enter`。

正则由宿主 Rust `regex` 引擎最终校验，禁止特殊分组 `(?`、前后向断言和反向引用；JSON 字符串中的反斜线须写成 `\\`。CLI 和 Schema 会预检声明，但 JavaScript 与 Rust 的 Unicode/正则语法及编译限制并不完全相同，不能把 JavaScript `RegExp` 成功编译当作宿主验收证据。

宿主只把命中声明规则的非空查询交给已启用、已经运行的持久后台；搜索不会为了补结果启动一个未运行后台。一次查询最多选择 16 个提供者，传入的 `query` 保留用户原输入，不自动删除关键词或首尾空白。查询最多 1024 UTF-8 字节；不要声明匹配所有输入的宽泛规则，也不要记录用户输入正文或把查询默认上传到远程服务。

## 注册与结果

Node SDK 提供 `qtools.search.registerProvider(id, { search, execute })`，两个回调都接收 `{ sessionId, taskId, signal }` 作为第二个参数。`sessionId` 是后台内部会话，不是任意 UI 会话的事件投递凭据。

```js
import { qtools } from '@qtools/plugin-sdk/node';

const unregister = qtools.search.registerProvider('length', {
  search(query, call) {
    call.signal.throwIfAborted();
    const match = /^len\s+([0-9]+(?:\.[0-9]+)?)\s+cm$/i.exec(query.trim());
    if (!match) return [];
    const metres = Number(match[1]) / 100;
    if (!Number.isFinite(metres)) return [];
    return [{
      id: 'metres',
      title: `${metres} m`,
      subtitle: '执行后复制米数',
      data: { metres },
    }];
  },
  async execute(result, call) {
    call.signal.throwIfAborted();
    if (result.id !== 'metres' || !Number.isFinite(result.data?.metres)) {
      throw new Error('换算结果无效，请重新搜索。');
    }
    await qtools.clipboard.writeText(String(result.data.metres), { signal: call.signal });
    return { copied: true };
  },
});

qtools.lifecycle.onStop(unregister);
```

`search(query, call)` 同步或异步返回结果数组。应保持只读、快速且可取消，不在用户尚未执行结果时修改文件、剪贴板或远程业务数据。

| 结果字段 | 合同 |
| --- | --- |
| `id` | 提供者本次结果内唯一；非空，最多 80 UTF-8 字节，不含控制字符 |
| `title` | 非空白，最多 128 个字符 |
| `subtitle` | 可省略，最多 256 个字符，默认空字符串 |
| `data` | 可省略，JSON 序列化后最多 16 KiB，默认 `null`；仅供执行时回传 |

执行结果可额外提供 `completion` 字符串作为命令候选。补全候选要求 `completion` 为非空、最多 239 个 UTF-16 单元，不含控制字符、不以 `:` / `：` 开头，且不同时提供 `data`。例如 `:qtlab` 可以返回 `completion: "qtlab upper "`、`"qtlab reverse "` 和 `"qtlab length "` 三项。宿主只在命令模式展示补全候选；上下键高亮时预览输入框文本，按 Enter 或点击后才确认回填，之后用户可以继续输入参数。补全候选不生成执行令牌，也不会调用提供者的 `execute`；需要执行时，用户继续输入参数并由提供者返回普通执行结果。

每个提供者最多返回 8 项，每次查询合计最多显示 32 项。未知字段、重复 ID、无效类型或任一超限结果会使该提供者整批结果被丢弃，不影响其他正常提供者和宿主搜索。结果只支持上述字段，不接受 `method`、脚本、外部执行目标或自定义操作按钮；`title` 与 `subtitle` 按文本显示。宿主根据自己的记录生成执行入口，不从结果内容推导任意命令。

`execute(result, call)` 接收宿主保存的 `{ query, id, data }`，其中 `id` 是原结果的业务 ID，不是宿主令牌。省略结果 `data` 时，执行参数仍包含 `data: null`，因此 `SearchExecution<D>.data` 的类型为 `D | null`，执行处理器应处理空值。执行返回值须为可序列化的 JSON；当前 Launcher 只等待完成，不自动展示返回值、打开界面或复制任意返回字符串。复制、通知等用户可见副作用应由处理器显式实现，并传递 `call.signal`。

注册成功后返回幂等注销函数，释放查询和执行两个处理器。重复注册同一提供者 ID 抛出 `E_CONFLICT`；只提供一个回调、无效 ID 或非函数回调抛出 `E_INVALID_PARAMS`。宿主底层调用名为 `search.query.<id>` / `search.execute.<id>`，插件作者应使用注册接口，不自行从 UI 调用宿主内部搜索命令或伪造执行令牌。

## 查询代次与取消

宿主把动态结果绑定到当前搜索会话、请求编号和内部 generation。相同 ticket 最多处理一次动态查询，即使前一次没有结果、失败、令牌被消费或过期，也不能用旧 ticket 重发；用户重新输入会产生新的请求。旧响应不能覆盖新结果，旧 ticket 也不能执行新结果。

每个提供者查询最多等待 750 毫秒；用户修改或清空输入、取消搜索、切换会话时，宿主废弃旧 generation 并丢弃待处理调用。已过期请求不会开始新的后台查询；待处理请求的取消或超时通过 `call.signal` 通知后台。处理器应把信号交给 `fetch`、SDK 请求等可取消操作，并在耗时步骤前检查信号。取消不会回滚已发生的副作用，也不能强行终止忽略信号的 JavaScript 或原生代码。

单个提供者超时、抛错或返回无效数据时不显示该提供者结果，应用与文件搜索仍可使用。本轮没有流式增量、分页、选中事件、任意输入框控制或加载状态控制 API；路线图中的 `search.getQuery/setQuery/setResults/onSelect` 等不是已实现接口。`completion` 只允许声明式文本回填，不能替代这些宿主控制 API。

## 执行令牌与后台实例隔离

宿主只向 Launcher 返回标题、副标题和随机生成的 48 位小写十六进制不透明 `entryId`；原始 `query`、业务 `id` 和 `data` 留在宿主内存缓存，不由前端执行参数重新提供。令牌绑定 ticket、插件 ID、包哈希、提供者 ID 和精确后台实例身份。

- 一批结果从发布开始最多有效 60 秒。新 ticket 替换旧缓存；取消的 ticket 无法执行，过期数据在后续缓存访问时清理，不写入磁盘。
- 每个令牌最多消费一次。消费与搜索代次校验在同一围栏内完成，并发执行只有一个调用能取得令牌；失败不会恢复令牌，其他兄弟结果不会因此被消费。
- 执行前重新检查插件存在、启用、manifest v3、持久后台、包哈希和提供者声明，再在后台调度 gate 内复核精确实例身份。
- 停止/重启、停用后重新启用、源码重载、升级或重新安装导致后台实例变化时，旧令牌不能在新实例中执行；即使插件 ID、PID 或包哈希没有变化也不例外。宿主不会为了执行旧令牌重启后台，用户须重新搜索。

选择结果并通过宿主校验后，执行是用户已明确接受的业务任务，不再沿用查询的 750 毫秒期限，也不会仅因继续输入、清空查询或新搜索代次而自动取消。它仍受后台一般调用的 60 秒等待上限以及后台停止、停用、升级、卸载、宿主退出等生命周期约束。调用取消/超时可通知 `execute` 的 `call.signal`；插件须协作停止并自行处理已发生副作用，不能据此宣称事务回滚或 exactly-once 业务执行。

本轮不提供持久任务调度、崩溃后恢复、自动重试或跨重启续跑。失败后应重新搜索，由用户决定是否再次执行；重要业务自行设计幂等键和确认步骤。后台生命周期与通用取消细节见[后台通信指南](backend-events.md)，无界面命令与快捷键见[命令模式与全局快捷键](command-actions.md)。
