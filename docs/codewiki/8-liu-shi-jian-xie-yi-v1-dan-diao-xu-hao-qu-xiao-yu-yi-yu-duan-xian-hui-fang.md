本页剖析 Folio 中 `AgentEvent` 之上的**协议层升级**：一个带版本号、带单调序号契约、区分 run/message 双身份、并显式建模取消与重连补流的流式事件协议。范围限定在协议本身的四件事——信封结构（envelope）、序号重排（sequence 汇聚点）、取消归一化（`cancelled`）、断线回放（replay 可恢复性判定）。预算与失控检测的收敛保证、JSON 仓储写锁、渲染进程的视图投影分别属于其他页面，此处只在与协议交界处引用。

Sources: [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L1-L22), [stream-events.ts](../../packages/core/src/stream-events.ts#L1-L9)

## 1. 问题原点：隐式协议无法支撑"取消"与"重连"

旧的事件通道是一个**隐式协议**：8 种事件类型经单条 IPC 通道 `agent:event` 推送，信封虽然已有 `id / sessionId / runId / timestamp / sequence` 字段，但缺四样东西——协议版本（无前向兼容门控）、所有生产者共同遵守的单调 `sequence` 契约（支撑幂等与 resume）、独立的 `cancelled` 事件（UI 只能从 `run_failed` 里猜）、以及 `tool_progress / citation_added / status` 的类型化载荷。ADR 因此把 v1 定义为"纯类型 + 枚举"的协议层交付，先落地契约、零运行期变更，再逐步替换旧协议。

Sources: [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L7-L22), [stream-events.ts](../../packages/core/src/stream-events.ts#L1-L9)

| 维度 | 旧 `AgentEvent` | Stream Event Protocol v1 |
|---|---|---|
| 版本门控 | 无 | `protocolVersion: 1` 常量 + 信封字段 |
| 事件类型数 | 8 | 12（新增 `tool_progress`、`citation_added`、`status`、`cancelled`） |
| 增量文本 | `message_delta` 携带 `delta` + 全量 `answer` 快照 | `text_delta` 仅携带增量 `text` |
| 取消建模 | 由 `run_failed.error.code` 推断 | 独立 `cancelled{reason, partial}` 终端事件 |
| 身份 | `runId` | `runId`（恒有）+ `messageId`（仅 message 级） |
| 序号所有权 | 各生产者自行计数 | `RunManager.emit` 唯一汇聚点重排 |
| 传输通道 | `agent:event`（push） | `agent:stream`（push）+ `runs:stream-replay`（invoke） |

Sources: [index.ts](../../packages/core/src/index.ts#L210-L237), [stream-events.ts](../../packages/core/src/stream-events.ts#L11-L48), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L20-L30)

下图给出双协议并存的运行期拓扑：`AgentEvent` 是**唯一事实来源**，v1 事件是它在 `emit` 汇聚点上的派生投影；两条通道同时向渲染进程推送，互不阻塞。

```mermaid
flowchart LR
  subgraph Runtime["Runtime 层（AgentEvent 生产者）"]
    A1["LocalRuntimeAdapter<br/>sequence 自 0 重置"]
    A2["PiEventAdapter<br/>sequence 自 0 递增"]
  end
  subgraph Kernel["RunManager（协议唯一汇聚点）"]
    E["emit(event, protocol)<br/>sequence = ++protocol.sequence"]
    M["toStreamEvents()<br/>AgentEvent → StreamEvent"]
    H["StreamEventHistory<br/>内存 ring + LRU"]
    L["StreamEventLog<br/>JSONL 追加"]
  end
  subgraph Transport["IPC（Electron main → renderer）"]
    C1["agent:event（legacy push）"]
    C2["agent:stream（v1 push）"]
    C3["runs:stream-replay（invoke）"]
  end
  R["renderer: KernelBridge<br/>runAtoms + streamAtoms"]

  A1 --> E
  A2 --> E
  E --> M
  M --> H
  H --> L
  E --> C1
  M --> C2
  C1 --> R
  C2 --> R
  C3 --> H
  R -. 重连握手 .-> C3
```

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L557-L580), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L503-L517), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L40-L66)

## 2. 信封：一个版本门控、两个身份、一个幂等键

v1 信封刻意保持扁平，只承担四件事：**前向兼容**（`protocolVersion: 1`）、**双重身份**（`runId` 与可选 `messageId`）、**顺序游标**（`sequence`）、**展示时间**（`timestamp`，ISO 8601 UTC，明确"永不作为身份"）。`type` 是唯一判别字段，`payload` 不再重复 `type`，因此 `StreamEventTypeToPayload` 可用映射类型把每个类型绑定到唯一载荷形状。

Sources: [stream-events.ts](../../packages/core/src/stream-events.ts#L50-L82), [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L30-L52)

| 字段 | 必填 | 语义 | 是否参与身份 |
|---|---|---|---|
| `protocolVersion` | 是 | 恒为 `1`，前向兼容门控 | 否 |
| `runId` | 是 | 一次 generation 的唯一身份 | 是（幂等键一半） |
| `messageId` | 否 | 稳定的 assistant message id，仅 message 级事件携带 | 否 |
| `sequence` | 是 | run 内严格单调 `+1`，从 1 开始 | 是（幂等键另一半） |
| `type` | 是 | 12 种事件之一的判别字段 | 否 |
| `timestamp` | 是 | ISO 8601 UTC，仅展示/排序 | 否 |
| `payload` | 是 | 由 `type` 参数化的形状 | 否 |

Sources: [stream-events.ts](../../packages/core/src/stream-events.ts#L64-L82)

身份模型的关键取舍是 **message 与 run 分离**：一条 message 可以跨多次 run（编辑 / 重生成 / fork），而一次 assistant generation 恰好绑定一个 run。因此 `message_started / text_delta / message_completed / cancelled` 四类事件携带真实 `messageId`，`run_started / run_completed / tool_* / citation_added / status / error` 只带 `runId`。这个"真实 id"不是临时值——`RunManager` 在 run 启动时预分配 `protocol.messageId`，并在落盘 assistant message 时复用同一个 id，所以协议里的事件与持久化消息可以按 id 直接对齐。

Sources: [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L45-L51), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L271-L274), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L386-L392)

类型层面还有一处工程细节值得注意：`StreamEvent<T>` 用**映射联合**（`{[P in T]: StreamEventEnvelope<P>}[T]`）而非 `StreamEventEnvelope<StreamEventType>` 索引联合。前者让 `switch (event.type)` 收窄后可直接访问对应 `payload` 字段，后者会退化为"payload 是 12 种形状的并集"，消费者必须再写一次类型断言。

Sources: [stream-events.ts](../../packages/core/src/stream-events.ts#L76-L82)

## 3. 单调序号：为什么必须有唯一汇聚点

`sequence` 契约看起来简单（run 内严格 `+1`），但在多生产者结构下几乎必然破裂：`LocalRuntimeAdapter` 每次 `run()` 都把 `this.sequence = 0` 重置，`PiEventAdapter` 同样从 0 递增；而 `RunManager` 自己也会产出事件（`run_started`，以及流提前失败时合成的终端事件）。两边各自计数时，`run_started` 与 runtime 的首个事件会**同时为 1**，幂等键与 replay 游标随即失效。

Sources: [local-runtime-adapter.ts](../../packages/shared/src/agent/local-runtime-adapter.ts#L55-L58), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L29-L45), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L275-L288)

解决方案是把重排收敛到 `emit()` 这一个出口：无论事件来自 runtime 还是来自 `emitRunEvent` 合成，进入 `emit` 后统一执行 `sequence = (protocol.sequence += 1)`，再做广播与协议映射。`protocol` 是一个**随 run 传递的局部对象**（`{ sequence, messageId, text }`）而不是从 `activeRun` 上读取——这一点是必需的，因为 `activeRun` 在合成终端事件之前已被置 `null`，只有局部对象能让合成事件"续排序号且不丢 messageId"。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L99-L108), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L557-L580), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L405-L431)

下图展示汇聚点之后的三条并行去向（legacy 广播、历史记录、实时订阅）——注意**历史写入不依赖是否有订阅者**，这正是断线期间事件仍然可补发的前提。

```mermaid
flowchart TD
  I["任意来源事件"] --> S["stamped.sequence = ++protocol.sequence"]
  S --> B["legacy listeners<br/>agent:event 广播"]
  S --> T["toStreamEvents(stamped, {messageId, partialText})"]
  T --> H["streamHistory.append()<br/>无条件写入"]
  T --> D{"streamListeners.size > 0 ?"}
  D -->|是| P["逐条推送给 agent:stream 订阅者"]
  D -->|否| N["跳过推送（renderer 掉线）"]
```

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L557-L580)

端到端测试把这条契约固定为断言：`events.map(e => e.sequence)` 必须等于 `[1, 2, …, n]`。带工具与不带工具的两条真实链路分别产出了 `run_started → message_started → text_delta → message_completed → run_completed` 与 `run_started → tool_started → tool_result → message_started → text_delta → message_completed → run_completed` 两段严格连续的序列，说明工具事件同样纳入同一计数器。

Sources: [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L80-L95), [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L263-L290)

## 4. 幂等：三层去重，判据一致、行为不同

`runId + sequence` 是幂等键，但这个键在链路上被检查了三次，每次都承担不同职责。三层的判据一致（同一 run 内 `sequence <= 已见最大值` 视为重复），但响应的"严重性"递进：内存层静默拒绝写入，磁盘层计数并丢弃，渲染层计数并保留可观测指标。

| 层级 | 位置 | 判据 | 行为 | 可观测性 |
|---|---|---|---|---|
| 内存历史 | `StreamEventHistory.push` | `event.sequence <= last.sequence` | `append` 返回 `false`，不入缓冲、不刷新 LRU | 返回值 |
| 磁盘日志 | `StreamEventLog.load` | 每 run 已接受的最大 `sequence` | 丢弃并 `duplicates += 1` | `duplicates` 计数 |
| 渲染进程 | `reduceStreamLog` | `sequence <= lastSeq` 且已存在同 `sequence` 条目 | 丢弃并 `drops += 1` | `drops` / `anomalies` |

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L70-L96), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L72-L96), [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L29-L50)

渲染层 reducer 的性能取舍值得记录：`prev` 始终按 `sequence` 有序，因此重复只可能落在已见区间内，于是只在 `sequence <= lastSeq` 时才做一次线性扫描，避免长流式回答下每条事件全量遍历造成的 O(n²)。此外 reducer 把"重复"与"乱序/gap"分开统计——`drops` 是幂等正常工作的证据，`anomalies` 才是协议健康度告警；乱序事件会被排序插入并计入 `anomalies`，而不是被丢弃。

Sources: [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L33-L50), [streamAtoms.test.ts](../../packages/ui/src/atoms/streamAtoms.test.ts#L30-L57)

## 5. 取消语义：终态必须被显式声明

取消路径的设计目标是让 UI **不再从失败里推断用户意图**。`cancelRun` 只在三要素全部匹配当前活跃 run 时生效（`sessionId` + `runId`），否则静默返回——这避免了过期 UI 状态误杀新 run；匹配后置 `cancelRequested`、取消墙钟定时器并委托 runtime 取消。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L292-L300)

```mermaid
sequenceDiagram
  participant UI as renderer
  participant Host as AgentKernelHost
  participant RM as RunManager
  participant RT as Runtime / PiEventAdapter
  participant Ad as stream-event-adapter
  UI->>Host: cancelRun({sessionId, runId})
  Host->>RM: cancelRun(sessionId, runId)
  RM->>RM: cancelRequested = true（三要素匹配才生效）
  RM->>RT: runtime.cancel()
  RT-->>RM: message_completed(answer 快照)
  RT-->>RM: run_failed(RUN_CANCELLED)
  RM->>RM: emit() 统一重排 sequence
  RM->>Ad: toStreamEvents(run_failed, {messageId, partialText})
  Ad-->>UI: cancelled{reason:'user', partial:{text}}
```

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L292-L300), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L107-L124), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L91-L108)

`run_failed` 的四种 `error.code` 被归一为 `cancelled` 而不是 `error`，因为它们都是"被主动终止"而非"运行出错"；其余失败才落到 `error`，并保留 `code / message / retryable`。这条归一化表是协议层唯一的语义映射逻辑，独立于 runtime 实现。

| `error.code` | 协议事件 | `reason` | 触发来源 |
|---|---|---|---|
| `RUN_CANCELLED` | `cancelled` | `user` | 用户 `cancelRun` |
| `BUDGET_EXHAUSTED` | `cancelled` | `budget` | 预算护栏终止 |
| `RETRY_STORM` | `cancelled` | `runtime` | runaway 检测（重试风暴） |
| `LOOP_DETECTED` | `cancelled` | `runtime` | runaway 检测（搜索循环） |
| 其他 | `error` | — | 真实失败，`retryable: false` |

Sources: [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L10-L18), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L91-L108)

`cancelled.payload.partial.text` 的数据源同样是精心选择的：`RunManager` 在收到 `message_delta` / `message_completed` 时把 `answer`（**累计快照**）写入 `protocol.text`，而协议映射把 `message_delta.answer` 丢弃、只用 `delta` 生成 `text_delta.payload.text`。换言之，**增量用于渲染、快照用于取消兜底**——若取消发生在流式中途，客户端可以从 `partial.text` 直接恢复已产出的完整文本，无需自行拼接增量。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L333-L341), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L61-L63), [index.ts](../../packages/core/src/index.ts#L265-L270)

取消与预算终止还共享一条**单一终态**规则：`cancelled` 布尔值由 `cancelRequested || failure.code === 'RUN_CANCELLED'` 决定，持久化的 `run.status` 与发出的协议事件由此同一个最终状态派生，避免"UI 显示已取消、磁盘记成失败"的分叉。若 runtime 在终止前没有产出任何终端事件（例如进程拉起失败），`RunManager` 会合成一个 `run_failed`，再经同一映射归一为 `cancelled` 或 `error`，保证订阅者**永远能收到终端事件**。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L372), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L409-L431), [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L61-L70)

预算触发的取消走的是同一个 idempotent 停摆路径：`requestSafeguardStop` 首个调用者胜出、后续成为 no-op，把 `stop` 记录与 `cancelRequested` 一次写清，再由 `stopError` 把 `stopReason` 翻译成稳定错误码送进同一归一化管道。预算阈值判定与失控检测的细节属于运行预算页面，此处只需确认协议侧的结论：**无论终止原因是什么，客户端看到的都是同一种 `cancelled` 形状，区别只在 `reason`**。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L506-L521), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L612-L622)

## 6. 断线回放：`recoverable` 与 `atEnd` 是两个正交维度

回放 API 的契约极小：`replay(runId, lastSequence)` 返回 `{ recoverable, events, atEnd }`。`events` 是**游标之后连续且已存在**的那一段；`recoverable=false` 表示"不可能是正常事件流能到达的状态，必须向用户呈现明确失败"，`events` 恒为空数组。`atEnd` 则只描述**末事件是否为终端事件**（`run_completed / cancelled / error`），与 `recoverable` 无关——这样调用方才分得清"流丢了但 run 已结束"（无需再等）与"流丢了且 run 还在跑"（需要继续重连）。

| 场景 | `recoverable` | `events` | `atEnd`（有终端事件时 / 无终端事件时） |
|---|---|---|---|
| 正常游标，尾部连续 | `true` | 连续尾段 | `true` / `false` |
| 游标已在末尾 | `true` | `[]` | `true` / `false` |
| 未知 run | `false` | `[]` | `true`（固定） |
| 游标超前于已知最大 `sequence` | `false` | `[]` | 末事件判定 |
| 段不连续（截断 / 淘汰造成的缺失） | `false` | `[]` | 末事件判定 |

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L24-L38), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L98-L128)

```mermaid
flowchart TD
  A["replay(runId, lastSequence)"] --> B{"run 存在于缓冲?"}
  B -->|否| X1["recoverable=false<br/>events=[]"]
  B -->|是| C{"lastSequence > 末尾 sequence?"}
  C -->|是| X2["游标超前：客户端与历史分歧<br/>recoverable=false"]
  C -->|否| D["tail = 所有 sequence > lastSequence 的事件"]
  D --> E{"tail 为空 或 严格连续?"}
  E -->|否| X3["段缺失（缓冲截断 / LRU 淘汰）<br/>recoverable=false"]
  E -->|是| F["recoverable=true<br/>events=tail"]
  X1 --> G["atEnd = 末事件是否终端"]
  X2 --> G
  X3 --> G
  F --> G
```

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L100-L128)

"游标超前"这一分支容易被忽略但很关键：`lastSequence` 超过该 run 已知最大 `sequence` 时，正常事件流不可能抵达，说明客户端状态与内核历史已经分歧；如果静默当作"已同步"返回空数组，UI 会永久卡在缺数据的状态，因此这里明确判为不可恢复。

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L107-L112)

不可恢复的另一条生产路径是**缓冲上限**。内存层按 run 累积事件，单 run 上限 2000 条、总 run 数上限 32 个（LRU 淘汰最久未活跃者）。长流式回答会产出上千条 `text_delta`，一旦越过 2000 条就截断最旧事件；此时用旧游标重连会落入"段不连续"分支——测试专门覆盖了这条路径，并验证此时 `atEnd` 仍正确为 `true`（run 已结束）。

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L15-L20), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L82-L96), [stream-history.test.ts](../../packages/shared/src/kernel/stream-history.test.ts#L118-L131)

LRU 刷新时机也是契约的一部分：只有**追加成功**才把 run 移到队尾；被幂等拒绝的 `append` 不算"活跃"，不改变淘汰顺序。否则淘汰实际退化为按首次出现顺序的 FIFO，最近仍在活跃的 run 会先于陈旧 run 被淘汰——这正是该处显式 `splice` 重排的由来。

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L74-L96), [stream-history.test.ts](../../packages/shared/src/kernel/stream-history.test.ts#L79-L108)

| 层 | 上限常量 | 值 | 超限行为 | 后果 |
|---|---|---|---|---|
| 内存（per run） | `MAX_EVENTS_PER_RUN` | 2000 | 截断最旧事件 | 旧游标重连 → 不可恢复 |
| 内存（run 数） | `MAX_RUNS` | 32 | LRU 淘汰最久未活跃 run | 该 run 整体不可回放 |
| 磁盘（run 数） | `DEFAULT_MAX_LOG_RUNS` | 64 | `load` 时裁剪并重写文件 | 超出保留窗口的历史在重启后消失 |

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L15-L20), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L20-L23)

## 7. 磁盘层：跨重启回放与"只恢复、不回写"不变式

ADR 的 open question #1 承认 v1 的 replay 数据源是纯内存，进程重启即丢。后续补齐的磁盘层把事件同步追加为 JSONL（一行一条 `StreamEvent`），并在启动时装载最近若干 run，使 `replayStream` 跨重启可用；同时坚持两条降级原则——坏行跳过、重复/倒退的 `(runId, sequence)` 幂等丢弃，任何读写失败一律降级为内存 only，绝不阻塞实时事件链路。

Sources: [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L1-L11), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L44-L58)

这里最容易犯的错误是把"恢复"实现成"重新追加"：如果启动装载时把读出的历史再写回日志，序列会从 `[1,2]` 膨胀为 `[1,2,1,2]`，从第二次重启起 replay 的连续性检查即告失败。因此 `StreamEventHistory` 把两条路径彻底分开——`restore()` 只入内存、绝不落盘，`append()` 先入内存、成功后再交给日志；构造时只调用 `restore`，`log.append` 只出现在实时路径。

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L8-L11), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L42-L66)

`load()` 是唯一允许写盘的时机，且只在 run 数超过 `maxRuns` 时裁剪重写，用于控制磁盘占用；正常规模的装载不触碰文件。E2E 用"连续 3 次重建内核 + 逐次统计行数"把这条不变式固化为断言：文件行数保持不变，且每次重载后全量与断点补发都仍然连续。

Sources: [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L96-L116), [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L168-L203)

装配层面这层是可选的：`RunManagerOptions.streamLogDir` 缺省时退化为纯内存，`AgentKernel` 则固定传入 `join(storageDir, 'stream-events')`，于是生产路径天然具备跨重启回放能力，而单测可以只测内存语义。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L143-L156), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L78-L91)

## 8. 传输与消费侧：通道、游标校验、并行缓存

协议事件经 `agent:stream` 通道推送，载荷是 `{ sessionId, event }`——`sessionId` 由传输层补充，因为信封有意不携带它（信封的身份只有 run 与 message）。重连握手走 `runs:stream-replay` 的 invoke 通道，主进程侧对 `lastSequence` 做严格校验：必须是**非负整数**，负数、小数、`NaN`、`Infinity`、字符串、`undefined` 一律 `INVALID_ARGUMENT`——游标一旦被污染，回放结果将不可信。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L503-L517), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L600-L616), [kernelHost.test.ts](../../apps/electron/src/main/kernelHost.test.ts#L484-L504)

渲染进程目前对两条通道**并行订阅**：`KernelBridge` 同时注册 `onAgentEvent`（驱动既有的 `runAtoms` 投影）与 `onStreamEvent`（喂入新的幂等日志），后者不改变任何渲染路径，只建立一个可被渐进切换的数据源。

Sources: [KernelBridge.tsx](../../packages/ui/src/components/kernel/KernelBridge.tsx#L14-L42), [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L1-L6)

```mermaid
sequenceDiagram
  participant UI as KernelBridge
  participant Pre as preload
  participant Main as main / AgentKernelHost
  participant H as StreamEventHistory
  Note over UI,Main: 正常运行：push 通道
  Main-->>Pre: agent:stream {sessionId, event}
  Pre-->>UI: onStreamEvent(payload)
  UI->>UI: reduceStreamLog：去重 / 排序 / 计数
  Note over UI,Main: 断线重连：invoke 握手
  UI->>Pre: kernel.streamReplay({runId, lastSequence})
  Pre->>Main: ipcRenderer.invoke('runs:stream-replay')
  Main->>Main: 校验 lastSequence 为非负整数
  Main->>H: replay(runId, lastSequence)
  H-->>Main: {recoverable, events, atEnd}
  Main-->>UI: ApiResult 包装后返回
```

Sources: [preload/index.ts](../../apps/electron/src/preload/index.ts#L211-L231), [main/index.ts](../../apps/electron/src/main/index.ts#L137-L139), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L600-L616)

值得指出的是协议通道尚未进入 `docs/architecture.md` 的 IPC 表（那里只列了 `agent:event`），这是文档与实现的已知偏差：`agent:stream` 与 `runs:stream-replay` 是 v1 迁移引入的增量通道。IPC 白名单与通道注册的安全边界另见安全页面。

Sources: [architecture.md](../../docs/architecture.md#L200-L209), [main/index.ts](../../apps/electron/src/main/index.ts#L130-L140)

## 9. 契约验证矩阵

协议的每条契约都有对应测试落点，且测试分层与协议分层一一对应——类型层只验枚举完整性，映射层验语义归一，历史层验边界，E2E 层验真实 runtime 全链路。

| 契约 | 测试文件 | 关键断言 |
|---|---|---|
| 12 种事件枚举且无重复 | [stream-events.test.ts](../../packages/core/src/stream-events.test.ts#L16-L27) | `STREAM_EVENT_TYPES.length === 12`，`Set` 去重后仍为 12 |
| 每个类型都有 typed payload | [stream-events.test.ts](../../packages/core/src/stream-events.test.ts#L21-L26) | 编译期 `Coverage` 映射 |
| `protocolVersion` 恒为 1 | [stream-events.test.ts](../../packages/core/src/stream-events.test.ts#L28-L30) | 常量断言 |
| `message_delta → text_delta` 增量无损 | [stream-event-adapter.test.ts](../../packages/shared/src/kernel/stream-event-adapter.test.ts#L43-L49) | `payload.text === delta` |
| message 级带 `messageId`、run 级不带 | [stream-event-adapter.test.ts](../../packages/shared/src/kernel/stream-event-adapter.test.ts#L92-L106) | 逐类型断言 |
| 取消归一（`user`/`budget`/`runtime`） | [stream-event-adapter.test.ts](../../packages/shared/src/kernel/stream-event-adapter.test.ts#L108-L133) | `reason` 与 `partial.text` |
| 序号严格 `+1` | [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L84-L86) | `map(seq) === [1..n]` |
| 无订阅者时事件仍入历史 | [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L129-L142) | 全程不调用 `subscribeStream` |
| 中途断线拼接等于全量 | [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L205-L226) | `[...received, ...tail]` 与全量相等 |
| 取消事件可补发且 `atEnd=true` | [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L228-L262) | 末事件为 `cancelled` |
| 跨重启回放 + 文件不增长 | [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L145-L203) | 行数恒等、全量连续 |
| 截断/淘汰/超前游标 → 不可恢复 | [stream-history.test.ts](../../packages/shared/src/kernel/stream-history.test.ts#L55-L131) | `recoverable=false` 且 `atEnd` 正交 |
| 游标非法 → `INVALID_ARGUMENT` | [kernelHost.test.ts](../../apps/electron/src/main/kernelHost.test.ts#L484-L504) | 六类非法输入 |

Sources: [stream-events.test.ts](../../packages/core/src/stream-events.test.ts#L16-L67), [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L1-L17)

## 10. 边界与演进：协议先行，渲染后跟

ADR 当前状态仍是 **Proposed**，这意味着 v1 是"可评审的契约"而非既定事实。类型层已完整定义 12 种事件，但转换器目前只覆盖 8 种旧事件能映射出的 9 种结果——`tool_progress`、`citation_added`、`status` 虽在协议中定义，运行时尚无生产者；同理 `run_completed.payload.stopReason` 目前恒为 `completed`，`cancelled` / `budget` 两个取值已在类型里预留却未由转换器产出（取消走的是独立 `cancelled` 事件）。这是"类型先行、实现分批"的自觉取舍，读代码时不应误认为功能缺失。

Sources: [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L35-L109), [stream-events.ts](../../packages/core/src/stream-events.ts#L13-L48), [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L1-L5)

迁移路径明确到四步：先落类型（零运行期变更），再由 `run-manager` 产出新事件，再升级传输层（`kernelHost` + `preload`），最后让渲染层消费；兼容窗口内保留 `message_delta` 作为"重连后的快照回填"事件。当前实现已完成前三步与渲染侧的**并行订阅**，尚未完成渲染路径切换——因此 `streamAtoms` 的定位是"调试与渐进渲染的数据源"，而不是 UI 事实来源。

Sources: [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L72-L79), [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L1-L6)

仍开放的演进项有三类：事件日志的持久化本身尚未版本化（`protocolVersion` 只保护线格式，不保护磁盘行的向后兼容）；回放窗口受内存与磁盘双重上限约束，长会话需要归档策略；`status.phase` 是否只有 `thinking / searching / working` 三态足以表达运行时状态，仍是 ADR 留给评审的问题。这些都与不可变 run manifest 的后续工作交织。

Sources: [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L80-L91), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L20-L30)

## 延伸阅读

协议的上游是事件生产者的形态转换，下游是渲染进程的状态投影：生产者侧见 [Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)，会话/运行/事件的实体模型见 [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)。`cancelled{reason:'budget'}` 背后的判定逻辑见 [运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)，JSONL 与 JSON 仓储的写入原子性见 [原子化持久化：JSON 仓储抽象与写锁机制](10-yuan-zi-hua-chi-jiu-hua-json-cang-chu-chou-xiang-yu-xie-suo-ji-zhi.md)，消费侧投影见 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)，增量文本的安全渲染见 [类型化回答块与流式 Markdown 的安全渲染](26-lei-xing-hua-hui-da-kuai-yu-liu-shi-markdown-de-an-quan-xuan-ran.md)。