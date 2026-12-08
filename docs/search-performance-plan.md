# 搜索优化开发计划与验证记录

日期：2026-12-08。基线提交：`ceaeef1614ca7ff2392bf73fe00408b0bf79b603`。

## 目标、约束与验收口径

用户目标是在不增加资源、不损失功能、正确性、稳定性和可维护性的条件下，将搜索能力提升 100 倍，尤其是文件搜索开启时。100 倍是挑战目标，不能用某个积压模型的倍率替代全部搜索的验收。

分别记录以下端点：单次原生查询服务时间、连续输入后最新请求的完成时间、输入到应用可执行、输入到文件可执行。结果按顺序比较；CPU、private bytes、工作集、线程、句柄、USER/GDI 对象独立记账。UI 的 DOM 更新计时包括防抖和 IPC，但不声称测到物理屏幕绘制。

本轮保持原有应用排序、拼音、历史记录、插件入口、文件高级表达式、每阶段 160 个候选、最终 40 个文件以及错误状态。文件没有新增副本索引或跨查询 TTL 缓存。工作区不提交、不发布安装包、不替换日常运行的 Qtools。

## 为什么先改工作的生命周期

基线对每次已防抖的输入启动 blocking 任务，依次完成应用与同步文件搜索后一起返回。前端 `requestId` 仅丢弃过期响应，服务端仍完成过期任务。文件 SDK 全局状态由一把 mutex 保护，增加并发不能消除它的串行约束。

当输入间隔是 120ms、一个无结果查询需要约 400ms 时，把旧任务全部完成必然积压。失效输入的剩余检索、转换和结果发布，已经不再服务于用户当前意图。应用结果则已经算完，却仍等待文件结果。

本轮因此先消除失效工作，再拆开两个提供者的交付。保持 110ms 防抖，以便单独验证调度变化。空查询、文件开关关闭时不进入 SDK mutex。单次慢路径查询仍受 Everything 服务时间约束，不能由这一轮消除。

## 开发步骤

| 阶段 | 内容 | 验收方法 | 状态 |
| --- | --- | --- | --- |
| P0 基线 | 冻结源码、测试和真实 SDK 数据 | 源码/SDK/harness SHA-256；同版本依赖构建 | 完成 |
| P0 调度 | 一个文件 worker、一个可替换待查槽、服务端取消 | 乱序命令、取消先到、会话重挂载、teardown 唤醒测试 | 完成 |
| P0 交付 | 应用先回包、文件通过专属 Channel 追加 | 早到文件、迟到错误、稳定选择、应用先可执行测试 | 完成 |
| P1 SDK | 同一 drain 同线程复用回复窗口，同窗替换过期查询 | 同步/异步有序差分、取消后接查、100 次窗口释放 | 完成 |
| P1 产品验收 | 真实 release/WebView、搜索开关与快速输入回归 | 正式 Tauri release 的隔离 profile A/B；历史/快捷入口/插件回归单独记录 | 搜索桌面 A/B 完成；历史刷新 3 项通过；快捷入口/插件键盘布局回归仍待完成 |
| P1 预算核验 | CPU、空闲/峰值内存、线程/句柄与尾延迟 | 原生配对基准及完整桌面资源测量 | 局部完成，尚未全部通过 |
| P2 进一步优化 | 防抖分工、应用任务承载、可证明的候选规划 | 先定位成本，逐项差分与预算验收 | 暂未实施 |

## 实现与维护契约

### 会话和请求

`start_search_session` 分配单调 session ID；分配本身不淘汰当前 UI，首次 `search`/`cancel_search` 才激活。这样，已卸载组件的初始化命令晚到，不会令正在显示的组件失效。较旧 session 不能恢复所有权。

`SearchTicket` 包含 `session_id`、`request_id`、内部 `generation`。请求高水位同时约束 `begin` 与 `cancel`，所以取消命令先于对应搜索到达时，晚到搜索仍被拒绝。旧请求的取消不会取消新请求。

`SearchDispatch<FileSearchWork>` 只有一个可替换待查槽；`worker_running` 覆盖 SDK 会话销毁期。必须先释放 SDK 会话和回复窗口，再调用 `finish_or_continue`。销毁期间新到的工作由原 worker 接续，不丢唤醒，也不会同时拥有两个回复窗口。

应用搜索仍使用既有 `spawn_blocking` 承载，进入工作、取得数据库锁、取得入口读锁和完成后都检查 generation。**有界保证针对文件 worker/pending 槽，不等于整个 Tauri blocking pool 或应用任务队列均已改为有界。**

### IPC 与交互

```text
start_search_session() -> sessionId
search({query, sessionId, requestId, onFiles}) -> 应用 SearchResponse
onFiles(FileSearchResponse{sessionId, requestId, files, fileSearchStatus})
cancel_search({sessionId, requestId})
execute_entry({id, searchSessionId?, searchRequestId?})
```

应用回包的 `filesPending` 表示后续文件批次。文件 Channel 可能早于应用回包；前端最多暂存当前一批，随后合并。过期回包、过期错误、卸载后的回包均被忽略。未通过防抖的输入不创建 Channel、不发送取消。

应用回包后即可执行应用；文件追加按稳定 ID 保持选中项。文件执行必须携带当前 session/request，且 ID 属于当前可见文件批次。执行成功后才清空输入，避免前端 cleanup 先取消自身有效点击。插件视图和上下文识别期间暂停普通搜索。

执行缓存由最近 12 批缩为当前一批，最多 40 项。发布缓存、确认请求有效和文件执行解析共用 dispatch fence；已排进 IPC 的旧消息仍由前端 token 拦截。

`search` 是内部协议，验收脚本也必须迁移。测试不能另建 session 查询或发送极大的 requestId，否则会淘汰真实 Launcher 的 session。桌面 helper 应观察真实 UI 的请求/Channel，并通过实际输入驱动查询。

### SDK 与锁序

SDK 的 Set/Query/Get/Reset、状态检查和会话销毁继续在同一 `file_search` mutex 下。一个 drain 使用同线程创建、派发消息和销毁的隐藏回复窗口；没有新增常驻线程或跨线程 HWND 所有权。

`Everything_QueryW(FALSE)` 提交后，通过消息唤醒等待，10ms 是取消轮询的最长休眠间隔，不是每阶段固定延迟。提交与 `IsDBLoaded` 内部仍含同步 IPC，因此不提供服务挂死时的 10ms 硬中断保证。没有给 `content:` 等慢查询添加任意超时。

只允许当前 ReplyID 进入 `Everything_IsQueryReply`，防止旧回复覆盖 SDK 的进程全局结果列表。取消后下一查询复用同一窗口，替换服务端旧工作；idle 时若仍有 outstanding query，提交同窗 `max=0` 查询后清理 ReplyWindow/ReplyID 并销毁窗口。正常完成不额外提交空查询。取消 IPC 失败时，服务端停止是 best effort，结果发布仍由 generation 阻止。

异步导出缺失或建窗失败时，在同一所有权下回退原同步查询，并继续做阶段边界检查。服务器窗口消失时返回连接错误；不把失败伪装为空结果。

锁关系为：SDK worker 可取得 dispatch，发布时 dispatch 再取得文件缓存；执行路径不等待 SDK。偏好变更在 preferences write 下使 dispatch 失效，而发布不回读 preferences。dispatch callback 禁止重入 dispatch 或等待 SDK。修改这些关系时必须重新检查环路。

Win32 FFI 位于独立文件，结构布局有 ABI 测试。`ReplyWindow` 带非 Send/Sync 的线程归属标记。不要为复用窗口而跨 blocking pool 线程转移 HWND。

## 当前验证证据

### 自动化与真实 SDK

- Rust 全库：151 项中 146 passed / 0 failed / 5 ignored，3.37s；实现前为 130 passed / 2 ignored。
- Everything 专项单线程 live 验证：4 passed / 0 failed，4.88s。包含 10 类查询按 `(id,path,kind,title,subtitle)` 有序逐项对照、取消后同窗接查、100 次建销窗口后 USER 与 process handles 无增长。
- 前端：15 个测试文件、285 项通过；包含 71 项 Launcher/IPC 定向用例。
- `npm run build`（TypeScript 与 Vite）通过；当前版和冻结基线的正式 `tauri build --no-bundle` release 构建通过。正式桌面 A/B 使用的 exe SHA-256：baseline `E4C5BC89848F9739D0E3E4B3163627B4E5389B38DF43BED72A7EADB42B34F19F`、current `BAFDB24D40B7091DA2D113784C3CE58B8D3EAA0277A5EFE0E8F43CCF4C332914`。
- 默认跳过的第 5 项是外部公开插件仓库网络测试，与搜索无关。

### 原生单次配对

两版各 45 次/查询，3 轮 A/B 交替，同一组已有依赖与 `rustc -C opt-level=3`。下表为合并样本，单位 ms；不能与旧的 Python 原型实验相减归因。

| 查询 | 原 P50 | 新 P50 | 原 P95 | 新 P95 |
| --- | ---: | ---: | ---: | ---: |
| `hosts` | 36.795 | 35.311 | 48.638 | 45.545 |
| `qtools` | 38.328 | 34.602 | 43.266 | 41.975 |
| `a` | 18.361 | 18.963 | 21.432 | 22.534 |
| `project report` | 143.398 | 125.843 | 174.978 | 151.129 |
| `项目 报告` | 546.899 | 502.637 | 658.566 | 691.059 |
| 无结果词 | 436.878 | 414.324 | 609.895 | 506.011 |
| `ext:txt hosts` | 60.419 | 63.899 | 76.094 | 85.351 |
| hosts 完整路径 | 133.376 | 142.579 | 197.921 | 207.627 |

24 项逐轮单次对照的有序 `(id,target,kind)` SHA-256 全部相同，状态均为 ready。单次查询总体仍在原数量级；存在约 5%–12% 的样本退化，未通过“任何查询均无退化”的证明。当前没有 Rust 每阶段/建窗插桩，不能把波动确定归因为某个调用，也不能用删除正确性检查来换回时间。

### 连续输入的原生对照

轨迹预先固定为 13 次输入、每次间隔 120ms，前 12 次是不同无结果词，最后为 `hosts`。从最后一次输入到最终结果：

| 轮次 | 原 FIFO 模型 ms | 新产品调度器 ms | 倍率 |
| --- | ---: | ---: | ---: |
| 1 | 3218.332 | 35.300 | 91.17× |
| 2 | 3215.342 | 32.316 | 99.50× |
| 3 | 3550.621 | 29.306 | 121.16× |

三轮输出摘要相同；中位倍率 99.50×。原侧使用严格串行 FIFO 模型，**并未复刻旧 Tauri 线程池和 mutex 获锁顺序**。新侧使用产品 `SearchDispatch`。该数据不包含 110ms 防抖、IPC、应用数据库和 WebView，不能表述为产品端到端 100 倍。

### 原生资源

合计 CPU 秒为 harness（减去单独测得的采样线程 CPU）与两个 Everything 进程之和：

| 负载 | 原，三轮 | 新，三轮 | 结论 |
| --- | --- | --- | --- |
| 单次全套 | 146.828 / 148.938 / 146.266 | 147.594 / 147.984 / 144.391 | 无明显变化；首轮 +0.52% |
| 连续输入 | 40.047 / 39.328 / 39.328 | 13.047 / 11.922 / 11.859 | 分别下降 67.42% / 69.69% / 69.85% |

连续输入 harness 采样峰 private MiB：原 `1.707 / 1.711 / 1.652`，新 `1.602 / 1.605 / 1.605`。采样器停止后的 idle MiB：原 `1.285 / 1.297 / 1.367`，新 `1.355 / 1.359 / 1.355`；前两轮增加约 60–70KiB，不能说严格零字节增加。

新版结束均为 4 threads / 134 handles / 1 USER / 0 GDI，与旧版基本相同。当前原生查询路径未观察到额外常驻线程或窗口。Everything private 的缓慢增长出现在旧版阶段，不能归因为新版。

采样在每次 snapshot 后休眠 100ms，实际平均间隔约 112–136ms，可能漏掉短尖峰。只扣除了采样线程本身的 CPU，未扣主线程 snapshot，也无法消除测量扰动；Everything 进程还可能处理其它后台工作。以上不构成完整产品的资源零增加证明。

### 正式 release / WebView 单轮 A/B

此前桌面尝试使用直接 `cargo build --release` 产出的可执行文件；两版都指向未运行的 `127.0.0.1:1420` 开发服务器，因此空白页启动失败，结果作废。之后对基线归档和当前工作树均使用 `npm run desktop:build -- --no-bundle` 正式构建，并在全新数据、缓存和 WebView profile 中顺序验证。当前脚本直接观察 Launcher 的真实搜索调用和 Channel，不另建搜索 session。完整结果位于 `%TEMP%\qtools-search-audit-20261208\desktop-protocol-ab-r6\result.json`。

两版均通过 5 项检查：应用 fixture 搜索、真实 Everything 文件列表、快速输入后的最新查询稳定 600ms、清空隐藏文件、关闭文件搜索不留旧结果。两版 `hosts` 文件结果均为 40 条，DOM 与原生有序结果哈希完全相同；本轮没有执行任何结果项。单次采样：

| 场景 | 基线 DOM 可用/完成 ms | 当前 DOM 可用/完成 ms | 解释 |
| --- | ---: | ---: | --- |
| 应用与文件混合，应用 fixture 可用 | 518.9 / 518.9 | 117.3 / 482.4 | 当前应用先于文件；最终完整结果约 1.08× |
| 普通 `hosts` 文件搜索，文件 DOM 可用 | 158.5 | 163.2 | 单次文件搜索约 3% 慢，符合单查没有普遍加速的结论 |
| 无结果查询后快速输入 `hosts`，最终文件 DOM | 392.7 | 150.4 | 当前单次观察约 2.61×；旧队列不取消，因此改善小于构造原生 FIFO 实验 |
| 清空时文件隐藏 | 2.3 | 2.1 | 均即时隐藏 |

每个场景只有一次观察，输入到 DOM MutationObserver，不是物理绘制，不能作为稳定 p50/p95 或 100× 验收。资源快照显示 Qtools 主进程 private bytes 基线约 50.09→50.09 MiB、当前约 49.38→49.59 MiB；主进程线程/句柄基线 39→39 / 939→941、当前 39→40 / 941→944。当前结束值低于基线，但本轮单样本出现 1 个额外线程和 3 个句柄；点采样不能区分线程池复用、WebView 波动和瞬时峰值，也没有证明资源严格不增加。故桌面功能 smoke 已通过，资源硬门槛仍待多轮测量。

### 后续验证

2026-12-08 再次用当前工作树构建正式 release，并执行 current-only Launcher 验收。新 exe SHA-256 为 `B60AC57B3A94CCA30EC82EF8F230635730E439E3388DA37A9D9AEA821649C4CF`，位于 `src-tauri/target/release/qtools.exe`；五项检查全部通过，包含应用与文件混合搜索、真实 Everything 40 项结果、有新输入后的稳定性、清空和关闭文件搜索。该轮 current-only 单样本中，应用结果 125ms 可用、混合查询 499.2ms 完成、普通 hosts 文件结果 151.9ms、快速输入后的最新 hosts 结果 151.5ms；当前进程清理前点样本为 40 threads / 976 handles / 54,054,912 private bytes。它没有配对基线，不能用于宣称提速或资源无增长。原始记录：`%TEMP%\qtools-search-audit-20261208\desktop-current-regression\result.json`。

同日用正式 release 对隔离数据库完成 3 项历史刷新验收：快捷入口启动后历史更新、插件激活返回后历史更新、Launcher 重新显示时从数据库追上历史，全部通过。原始记录：`%TEMP%\qtools-search-audit-20261208\history-current-final\result.json`。插件布局脚本里的键盘选择回归仍未完成：其传输 fixture 期间观测到缺少搜索 session/Channel 的调用，尚未厘清是脚本拦截交互还是被测页面另发请求，因此不把该次尝试算作通过或产品回归失败。

## 复现与证据保管

所有原始测量、冻结源码、构建 manifest 和隔离 profile 位于：

```text
%TEMP%\qtools-search-audit-20261208\
  baseline-source\
  paired-native\manifest.json
  paired-native\results.json
  paired-native\analysis-summary.json
  desktop-baseline-source\
  desktop-baseline\qtools-baseline.exe
  desktop-current\qtools.exe
  desktop-baseline-protocol\
  desktop-current-protocol\
  desktop-protocol-ab-r6\result.json
```

不把个人文件路径或数据库提交到仓库。native 报告只保存有序执行身份的摘要。基准 manifest 记录参与测量的源码、SDK 和 harness SHA-256；dispatcher 测量快照与后续工作树只差两处 rustfmt 排版。

```powershell
# 在修改前捕获；已有基线不会被覆盖
./scripts/benchmark-search.ps1 -CaptureBaseline -BaselineDirectory <baseline-dir>

# 复用已经正常 Cargo 构建的依赖；写出冻结快照和两版 exe
./scripts/benchmark-search.ps1 -BaselineDirectory <baseline-dir> `
  -OutputDirectory <new-output-dir> -Mode All -Repetitions 15 -Trials 3

# -SkipBuild 只复用指定 output 中已经冻结的二进制；不代表重新测当前源码
./scripts/benchmark-search.ps1 -BaselineDirectory <baseline-dir> `
  -OutputDirectory <existing-output-dir> -SkipBuild -Mode All -Repetitions 15 -Trials 3

cargo test --manifest-path src-tauri/Cargo.toml --lib --no-fail-fast
cargo test --manifest-path src-tauri/Cargo.toml --lib everything:: `
  -- --ignored --test-threads=1 --nocapture
npx vitest run src --exclude '**/.test-data/**'
npm run build
```

native A/B 是同依赖的配对源码实验，不能冒充完整 release 产品。SDK live 测试与性能基准须串行执行，不与桌面文件查询重叠。测量目录应保留用于复查；清理临时目录前先验证绝对路径，尤其不要递归跟随 node_modules junction 到工作区。

原提交 `ceaeef1614ca7ff2392bf73fe00408b0bf79b603` 从 git archive 提取并以正式 Tauri CLI 发布流程重新构建。直接 Cargo build 的历史基线及初次桌面启动诊断仍留在临时目录作为无效尝试记录；正式 A/B 使用的 EXE 和 SDK 位于 `%TEMP%\qtools-search-audit-20261208\desktop-baseline-protocol\` 与 `desktop-current-protocol\`，完整 A/B 数据和隔离 profile 位于 `desktop-protocol-ab-r6\`。

原生基准复现需要 Windows x64、PowerShell 7、匹配项目的 rustc、已构建且复用的 debug dependency rlibs、`rg`、本机 Everything IPC ready，以及独占的 SDK 测量时段。历史对照须使用上面冻结的 HEAD 归档；现在运行 `-CaptureBaseline` 会错误地把优化版当基线。新一轮测量应使用全新 output 目录，归档 `manifest.json`、源码快照、每轮 JSON 和依赖版本；当前 `-SkipBuild` 不会核验二进制与 manifest 是否对应。基准“未运行产品/Tauri IPC”应理解为不经过 Qtools/Tauri IPC；Everything SDK 仍通过其 IPC 与 Everything 服务通信。

## 后续开发的决策门槛

1. 已完成同提交正式 release/WebView 搜索 A/B 和搜索验收脚本迁移。历史刷新、快捷入口和插件桌面回归仍需运行，且端到端样本量不足。未通过的预算项写明，不能宣布全目标完成。
2. 若单次退化重复出现，增加只用于测量的建窗/提交/等待/转换分段，再判断固定成本与索引时段噪声；不先新增常驻线程或跨线程持窗。
3. 仅在最新请求调度稳定后评估立即返回应用与文件输入合并策略。改变 110ms 必须同时比较相同输入轨迹的服务端工作量和 UI 响应。
4. usage 缓存、应用索引重构只在数据证明占据关键路径后做。调查中这些成本远低于文件服务时间，当前不扩大修改面。
5. 合并文件阶段、字面量快速路径须先给出完整集合/排序/截断/高级语法和动态索引证明。当前没有足够证据，因此不实施 OR 合并或以目录查询推断全盘零结果。
6. 资源硬约束仍有效。局部 CPU 下降或句柄无泄漏不能抵消未经验证的全产品内存增长；未通过的实现保持为待验收改动，不分发替换用户程序。
