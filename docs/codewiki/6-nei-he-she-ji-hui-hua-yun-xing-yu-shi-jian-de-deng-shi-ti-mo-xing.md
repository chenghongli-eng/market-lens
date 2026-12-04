Folio 的 Agent 层不是"UI 状态 + 后台调用"的松散组合，而是一个以**实体（entity）**为骨架的内核：会话（Session）、运行（Run）、消息（Message）与事件（Event）各自拥有稳定身份、独立生命周期和明确的写入权，全部由主进程持有，渲染进程只能读取或触发。本页只讨论这一层实体模型的**判据、身份、生命周期与所有权边界**；Pi 传输细节、协议 v1 的完整契约、预算与失控检测、JSON 仓储的原子写分别由后续页面承接。

Sources: [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L7), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L52-L59)

## 一等实体的判据：身份、生命周期、写入权

判断某个概念在内核中是否"一等"，代码里可以找到三条可验证的判据。**身份**：存在由内核分配的稳定标识，且该标识会写入磁盘（`Session.id`、`Run.id`、`Message.id`）。**生命周期**：拥有显式状态字段与终态集合，而非隐含在函数调用栈中（`SessionStatus`、`RunStatus`）。**写入权**：只有主进程路径可以创建与变更它，渲染进程的 Jotai atom 明确自述为"view cache"（会话与消息的唯一事实来源在内核侧）。

Sources: [index.ts](../../packages/core/src/index.ts#L133-L153), [index.ts](../../packages/core/src/index.ts#L167-L196), [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L6-L20)

用这三条判据可以把内核里出现的概念分成两类。一等实体包括 `Session`/`SessionMeta`、`Message`、`Run`、`AgentEvent`/`StreamEvent`。派生或瞬态概念则被刻意排除在实体之外：`WorkspaceContext` 是渲染进程当下的关注对象，从不持久化；`RuntimeSession` 是运行时侧的会话句柄（`status: 'active' | 'inactive' | 'error'`），属于适配器内部映射，不是内核记录；`SessionMeta.messageCount`/`lastMessageAt` 是索引层的**去规范化派生字段**，由消息写入路径回填，而非独立实体。

Sources: [index.ts](../../packages/core/src/index.ts#L313-L322), [index.ts](../../packages/core/src/index.ts#L434-L440), [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L80-L93)

| 实体现 | 定义位置 | 身份字段 | 状态机 | 持久化 |
|---|---|---|---|---|
| `Session` / `SessionMeta` | `packages/core/src/index.ts` | `id`（UUID） | `idle / running / error` | `sessions.json` 索引 |
| `Message` | `packages/core/src/index.ts` | `id`（UUID） | 不可变（追加写入） | `sessions/<id>/messages.json` |
| `Run` | `packages/core/src/index.ts` | `id`（UUID） | `running / completed / failed / cancelled` | `sessions/<id>/runs.json` |
| `AgentEvent` | `packages/core/src/index.ts` | `id` + `runId` + `sequence` | 8 种类型，终态 `run_completed`/`run_failed` | 不落盘（仅转发） |
| `StreamEvent` | `packages/core/src/stream-events.ts` | `runId` + `sequence` | 12 种类型，终态 `run_completed`/`cancelled`/`error` | `stream-events/stream-events.jsonl` |

Sources: [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L9-L12), [message-repository.ts](../../packages/shared/src/storage/message-repository.ts#L9-L19), [run-repository.ts](../../packages/shared/src/storage/run-repository.ts#L9-L19), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L39-L42)

## 实体图谱与所有权分层

所有权在四个组件之间严格切分：`AgentKernel` 是组合根（持有三者）；`SessionManager` 拥有会话生命周期与会话/消息/运行的**读**路径；`RunManager` 拥有运行生命周期、事件广播与运行的**写**路径；`AgentRuntime` 拥有运行时侧对话（每个 Folio 会话一个 runtime 会话文件）。三个 `Repository` 只是文件形状的适配器，不承载语义。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L60-L91), [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L15-L33), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L111-L152)

```mermaid
flowchart TD
  subgraph Renderer["渲染进程（只读投影）"]
    UI["Jotai: sessionsAtom / messagesAtomFamily"]
  end

  subgraph Main["主进程 AgentKernelHost"]
    K["AgentKernel（组合根）"]
    SM["SessionManager（会话 + 读路径）"]
    RM["RunManager（运行 + 广播）"]
    RT["AgentRuntime（Pi / Local）"]
  end

  subgraph Disk["userData 磁盘"]
    S1[("store/sessions.json")]
    S2[("store/sessions/&lt;id&gt;/messages.json")]
    S3[("store/sessions/&lt;id&gt;/runs.json")]
    S4[("store/stream-events/stream-events.jsonl")]
    S5[("pi-sessions/&lt;id&gt;.jsonl")]
  end

  UI -->|"kernel:hydrate / sessions:getMessages / sessions:listRuns"| K
  K --> SM
  K --> RM
  K --> RT
  SM -->|写| S1
  SM -->|写| S2
  SM -->|读| S3
  RM -->|写| S3
  RM -->|追加| S4
  RT -->|对话文件| S5
  RM -->|"agent:event / agent:stream"| UI
```

这张图里最值得注意的一点是 `RunRepository` 被注入**两次**：`SessionManager` 持有它仅用于 `listRuns`/`getRun`，`RunManager` 持有它用于 `create`/`update`。于是"读走会话、写走运行"成为一条可观察的约定——`AgentKernelHost` 的 `sessions:listRuns` 直接落到 `kernel.sessions.listRuns`，从不经过 `RunManager`。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L70-L90), [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L95-L101), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L523-L541)

## 三重身份：sessionId、runId、messageId

内核刻意维护**三个互不等价的身份**，这是整套事件模型的支点。`sessionId` 标识一段对话；`runId` 标识"一次 generation"；`messageId` 标识一条可复用的 assistant 消息。ADR 0001 明确记录：一条 message 可以跨多次 run（编辑、重生成、分叉），但一次 assistant generation 恰好绑定一个 run。因此 run 级事件（`run_started`、`run_completed`、`tool_*`、`citation_added`、`status`、`error`）只携带 `runId`，message 级事件（`message_started`、`text_delta`、`message_completed`、`cancelled`）才携带 `messageId`。

Sources: [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L30-L51), [stream-events.ts](../../packages/core/src/stream-events.ts#L50-L72)

实现上，`messageId` 不是"消息落盘时才有"的产物，而是在 run 启动时就**预分配**：`RunProtocol` 随 run 全程传递 `{ sequence, messageId, text }`，其中 `messageId = randomUUID()` 在 `prepareRun` 中生成，最终作为持久化 assistant 消息的 `id` 写入。这样事件流里的 `messageId` 与磁盘上的 `Message.id` 天然一致，UI 无需在终态时做 id 重映射。适配器据此决定注入与否：`messageish = opts?.messageId ? { messageId } : {}`，仅在 message 级分支展开。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L97-L109), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L271-L285), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L386-L400), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L38-L59)

`sequence` 是事件在 run 内的**位置身份**，`timestamp` 被明确排除在身份之外（协议层把它从 epoch 毫秒转成 ISO 8601 字符串，仅供展示与排序）。幂等键因此是 `runId + sequence`，`messageId` 刻意不参与——重复补发不会二次插入文本或工具卡片。

Sources: [stream-events.ts](../../packages/core/src/stream-events.ts#L50-L63), [0001-stream-event-protocol.md](../../docs/adr/0001-stream-event-protocol.md#L61-L66), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L38-L44)

| 身份 | 分配者 | 作用域 | 是否持久化 | 是否参与幂等键 |
|---|---|---|---|---|
| `sessionId` | `SessionManager.createSession` | 整个会话 | 是（`sessions.json`） | 否 |
| `runId` | `RunManager.prepareRun` | 一次 generation | 是（`runs.json`） | 是 |
| `messageId` | `RunManager.prepareRun`（预分配） | 一条 assistant 消息 | 是（`messages.json`） | 否 |
| `sequence` | `RunManager.emit`（唯一汇聚点重排） | run 内单调 +1 | 是（事件日志） | 是 |
| `timestamp` | 各产生方 | 展示 | 是 | 否 |

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L236-L244), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L557-L572), [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L43-L57)

## 会话实体：索引、1:1 运行时文件与派生统计

会话是唯一"自带外部资源"的实体。`createSession` 在生成 UUID 的同时用会话 id 拼出运行时对话文件路径 `runtimeSessionPath = <piSessionDir>/<id>.jsonl`，形成 Folio 会话与 Pi 会话之间**稳定的 1:1 映射**——这不是运行时侧的随机分配，而是内核在创建时就钉死的不变量，因此重启后仍能定位到同一份对话上下文。`runtimeSessionId` 则是运行时回填的标识（Pi 侧 `get_state` 刷新），与路径互补。

Sources: [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L43-L57), [index.ts](../../packages/core/src/index.ts#L135-L147), [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L148-L161)

会话的持久化被拆成"索引 + 每会话目录"两级。`sessions.json` 存 `SessionMeta[]`（列表视图所需的元数据，按 `updatedAt` 倒序）；消息与运行各自落在 `sessions/<id>/messages.json` 与 `sessions/<id>/runs.json`（运行按 `startedAt` 倒序读出）。这样列表渲染只读一个小文件，对话打开时才加载正文——是实体边界直接决定了 I/O 边界。

Sources: [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L9-L42), [message-repository.ts](../../packages/shared/src/storage/message-repository.ts#L17-L33), [run-repository.ts](../../packages/shared/src/storage/run-repository.ts#L17-L29)

`messageCount` 与 `lastMessageAt` 由 `appendMessage` 在写入消息后**回填索引**：消息是事实，会话索引是它的投影。这解释了为什么删除会话是两级级联——`SessionRepository.remove` 先在索引的写锁临界区内移除条目并写出，再删除该会话的 `messages.json` 与 `runs.json`；而 `AgentKernel.deleteSession` 在级联之前先做运行守卫，`hasActiveRun` 为真时抛 `RUN_IN_PROGRESS`，保证"运行永不落入已被删除的会话"。

Sources: [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L80-L93), [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L44-L58), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L105-L119)

会话的 `status` 是运行状态的**单向投影**，而非并发锁：`prepareRun` 把它写成 `running`，`execute` 结算时写回 `idle`（同时刷新 `recentSymbols`）。真正的互斥由 `RunManager` 的 `startingSessionId` / `activeRun` 承担。类型上还声明了 `'error'`，但内核对会话只写 `running` / `idle` 两个值——失败信息归属到 `Run.error`，会话本身不负责任何错误语义。

Sources: [index.ts](../../packages/core/src/index.ts#L133-L138), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L253-L253), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L402-L405), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L177-L185)

## 消息实体：run 的输入锚点与输出归档

消息分两次写入，位置各不相同。**输入侧先写**：`prepareRun` 在创建 `Run` 记录之后、调用运行时之前，就把 `role: 'user'` 的消息追加到会话；这意味着即便运行时随后崩溃，用户的输入仍然是已持久化的会话事实。**输出侧后写**：`execute` 结算时才归档 assistant 消息，其 `id` 取自 `protocol.messageId`，并附带 `toolCalls`（由 `toRecord` 归一化 `status` 为 `success`/`error`）与 `financialEvidence` 证据信封。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L236-L253), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L386-L400), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L621-L632)

这里有一条反直觉但重要的规则：**基础设施级失败不产生 assistant 消息**。当 `run.status === 'failed'` 且错误码属于 `isRuntimeInfraCode`（Pi 进程未起来/未存活）时，归档被跳过——注释给出的理由是"失败不是答案"，持久化一条 assistant 风格消息只会污染对话；UI 改以专用横幅呈现。真正的任务失败（工具错误、任务失败）则保留消息，把错误文本作为内容兜底。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L382-L401), [run-manager.test.ts](../../packages/shared/src/kernel/run-manager.test.ts#L272-L306)

| 维度 | `Message` | `Run` |
|---|---|---|
| 语义 | 对话事实（人对助手） | 执行事实（一次 generation） |
| 写入时机 | run 开始前（user）/ 结算后（assistant） | 开始前创建，结算时 `update` |
| 可变性 | 追加即不可变 | 状态、answer、stopReason 可变 |
| 数量关系 | 一次正常 run 产出 1 条 assistant；infra 失败产出 0 条 | 归属 1 个 session |
| 承载身份 | 自身 `id`（跨 run 可复用） | `id` + `messageId`（预分配） |

Sources: [index.ts](../../packages/core/src/index.ts#L155-L196), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L236-L252), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L380)

## 运行实体：状态机、单飞与收敛保证

`Run` 是内核里唯一"有明确终态集合"的实体：`running → completed | failed | cancelled`，并额外携带 `stopReason`（`completed / budget_exhausted / loop_detected / retry_storm / cancelled / error`）与 `stopDetail`。类型注释把设计意图写得很直白——`completed` 是唯一的成功值，被预算或失控检测截断的运行不算普通答案，因此遥测、评测与 UI 都按 `stopReason` 分支，而不是"所有终态都是成功"。

Sources: [index.ts](../../packages/core/src/index.ts#L167-L196)

```mermaid
stateDiagram-v2
  [*] --> running: startRun（写 user message + run 记录）
  running --> completed: runtime 产出 run_completed
  running --> cancelled: cancelRun（RUN_CANCELLED）/ 预算或失控 stop
  running --> failed: 非取消类错误（进程崩溃、工具失败、协议畸形）
  cancelled --> [*]
  failed --> [*]
  completed --> [*]

  note right of cancelled
    stopReason 与 stopDetail 随终态落盘
  end note
```

**单飞（single-flight）是全局限定而非按会话限定**：`startRun` 在任何 `await` 之前就把 `startingSessionId` 置为该会话 id，`isRunning()` 与 `hasActiveRun()` 同时覆盖"正在准备"与"正在执行"两种状态；因此并发启动两次，第二次必然收到 `RUN_IN_PROGRESS`，无论两次是否指向同一会话。这条约束源自运行时（Pi 一次只处理一个 prompt），但被建模成内核不变量而非适配器细节。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L196-L222), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L177-L186), [run-manager.test.ts](../../packages/shared/src/kernel/run-manager.test.ts#L156-L190)

取消被建模成**协作式信号**而非强制中断：`cancelRun` 只在目标确实是当前活动运行时才置 `cancelRequested`、清除墙钟定时器并调用 `runtime.cancel()`；语义上的终态仍由事件流决定——运行时理应显式产出 `RUN_CANCELLED`，`execute` 才据 `cancelRequested || failure.code === 'RUN_CANCELLED'` 判定 `cancelled`。若流失在此之前结束（例如运行时 spawn 失败，从未产出终态事件），`execute` 在解锁 `activeRun` 之后**合成**一个终态事件，且复用原 `protocol`，使 `sequence` 续排、`messageId` 不丢。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L291-L300), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L371), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L407-L428), [run-manager.test.ts](../../packages/shared/src/kernel/run-manager.test.ts#L308-L334)

| 终止路径 | 落盘 `run.status` | `stopReason` | 流上的终态事件 |
|---|---|---|---|
| 运行时正常结束 | `completed` | 不写（`stop` 仅由护栏设置） | `run_completed` |
| 用户取消 | `cancelled` | 不写 | `cancelled{reason:'user'}` |
| 预算耗尽 | `cancelled` | `budget_exhausted` | `cancelled{reason:'budget'}` |
| 重复工具调用 / 检索循环 | `cancelled` | `loop_detected` | `cancelled{reason:'runtime'}` |
| 重试风暴 | `cancelled` | `retry_storm` | `cancelled{reason:'runtime'}` |
| 运行时崩溃 / 工具失败 | `failed` | 不写 | `error` |

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L610-L619), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L14-L19), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L88-L107)

收敛保证的作用域需要精确表述：**凡进入 `execute` 的 run，都会在 `activeRun = null` 之前完成持久化结算**（`runs.update` → assistant 消息归档 → 会话写回 `idle`），因此应用内的下一个 run 只会在上一个完全落盘后开始。若整个进程被杀，磁盘上留下的是最后一次成功写入的状态；`AgentKernel` 的构造路径只组装管理器与仓储，不含对陈旧 `running` 记录的启动期对账步骤。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L410), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L60-L91)

## 事件实体：`AgentEvent` 与 `StreamEvent` 的双轨制

事件层同时存在两套类型，且被刻意设计为"协议化升级"而非替换。`AgentEvent` 是内部 8 种类型的隐式协议，信封含 `id / sessionId / runId / timestamp / sequence`；`StreamEvent` 是其 v1 版本，12 种类型、带 `protocolVersion: 1`、把 `message_delta`（全量快照）换成 `text_delta`（增量）、新增 `tool_progress` / `citation_added` / `status` / 独立的 `cancelled`，并让 `messageId` 可选。迁移期两者并存，`RunManager` 一次广播同时产出两条通道。

Sources: [stream-events.ts](../../packages/core/src/stream-events.ts#L1-L46), [index.ts](../../packages/core/src/index.ts#L210-L237), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L159-L167)

`sequence` 的重排发生在**唯一汇聚点**。运行时（适配器）与 `RunManager` 都会自产事件并各自计数，`run_started` 与 runtime 的首个事件都会从 1 开始；因此 `RunManager.emit` 在广播前统一改写为 `protocol.sequence += 1`，既保证 run 内严格 +1，也让"合成终态事件"能自然续排。理解这一点是理解 replay 游标正确性的前提。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L538-L561)

事件的广播被拆成两条独立订阅通道：`subscribe`（遗留 `AgentEvent`，IPC `agent:event`）与 `subscribeStream`（协议 `StreamEvent`，IPC `agent:stream`）。协议信封刻意不含 `sessionId`，所以通道签名把 `sessionId` 作为**旁路参数**一并传出：`listener: (sessionId, event) => void`，宿主侧再包成 `{ sessionId, event }` 推给渲染进程。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L154-L167), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L500-L521), [preload/index.ts](../../apps/electron/src/preload/index.ts#L202-L230)

事件实体的一个关键设计是：**记录先于订阅**。`emit` 无论是否存在实时订阅者，都会把映射出的 `StreamEvent` 写入 `StreamEventHistory`（内存 LRU：最多 32 个 run、单 run 2000 条），再由 `StreamEventHistory.append` 并行落盘到可选日志。这让 replay 的数据源独立于 UI 是否连接——重连补发不依赖"当时有没有人在听"。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L557-L580), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L16-L67)

事件日志因此成为**第四类持久化**，且生命周期与 `Run`/`Message` 完全解耦：`AgentKernel` 把 `streamLogDir` 固定为 `<storageDir>/stream-events`，日志文件是 `stream-events.jsonl`，按 `DEFAULT_MAX_LOG_RUNS = 64` 在 `load()` 时收缩，坏行跳过、同 run 重复/倒退的 `sequence` 幂等丢弃，任何读写失败降级为纯内存而不阻塞实时链路。恢复路径（`restore`）只装入内存、绝不回写，避免"启动即重写"导致历史重复。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L88-L90), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L21-L31), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L54-L117), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L1-L11)

`replay` 的返回值本身就是实体模型的一部分：`{ recoverable, events, atEnd }`。未知 run、游标超前、段不连续（缓冲截断）都返回 `recoverable: false`，但同时用"末事件是否为终端事件"独立决定 `atEnd`——这样调用方能区分"流丢了但已结束"与"流丢了还在跑"，而不是把不可恢复误读为未同步。

Sources: [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L28-L35), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L100-L129), [stream-history.test.ts](../../packages/shared/src/kernel/stream-history.test.ts#L104-L132)

## 组合根：依赖注入如何固化实体边界

`AgentKernel` 的构造函数就是实体模型的装配说明书：一个 `JsonFileStore` 指向 `storageDir`，被夹具成三个仓储；`SessionManager` 拿到会话/消息/运行三个仓储加 `piSessionDir`；运行时按 `provider` 解析（`local` 或 `pi-runtime`，测试可显式注入 `runtime`）；`RunManager` 再拿到 `SessionManager`、运行仓储、运行时、预算/失控策略与 `streamLogDir`。依赖方向单向：`Kernel → Manager → Repository / Runtime`，没有任何反向引用。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L66-L91), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L126-L142)

| 选项 | 作用 | 是否随实体落盘 |
|---|---|---|
| `storageDir` | 会话/消息/运行/事件日志的根 | 是（路径不入库） |
| `piSessionDir` | 每会话 runtime 对话文件目录 | 是（`Session.runtimeSessionPath`） |
| `provider` / `runtime` | 选择或注入 `AgentRuntime` 实现 | 否 |
| `budgets` / `searchTools` / `runaway` | 运行护栏（详见预算页） | 否 |
| `now` / `scheduler` | 时钟与定时器注入，保证测试确定性 | 否 |

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L21-L50), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L45-L79)

`AgentRuntime` 契约是"实体模型与后端解耦"的关键：`ensureSession({ id, title, sessionPath, recentSymbols })` 把 Folio 会话映射成运行时会话；`run(input)` 返回 `AsyncIterable<AgentEvent>`（事件即流转单位，而非回调）；`cancel` 与可选的 `disposeSession` 让取消和会话清理都发生在实体粒度上。`execute` 在驱动流之前先 `ensureSession` 传入 `session.runtimeSessionPath`，会话身份因此从内核一路贯通到运行时文件。

Sources: [index.ts](../../packages/core/src/index.ts#L531-L549), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L314-L331)

宿主层只做两件事：给组合根提供真实路径，并把实体通道映射成 IPC。`AgentKernelHost` 用 `join(userData, 'store')` 与 `join(userData, 'pi-sessions')` 构造内核（未传入 `budgets` / `searchTools` / `runaway`，即应用默认不启用护栏但保留全部接线点），然后把 `kernel:hydrate`、`sessions:create|delete|getMessages|listRuns`、`runs:start|cancel|stream-replay` 暴露为白名单通道，事件通过 `agent:event` / `agent:stream` 单向下推。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L465-L478), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L523-L613), [preload/index.ts](../../apps/electron/src/preload/index.ts#L202-L230)

## 重启与恢复：实体重建顺序

重启后的恢复遵循严格的依赖顺序，而不是一次性反序列化：先 `kernel:hydrate` 取会话索引，再按需加载某会话的消息与运行，事件历史在内核构造时从 JSONL 恢复进内存，运行时对话上下文则在首次 `run` 时通过 `ensureSession` 的会话文件路径重新加载。

```mermaid
sequenceDiagram
  participant UI as 渲染进程
  participant H as AgentKernelHost
  participant K as AgentKernel
  participant SM as SessionManager
  participant RM as RunManager
  participant LOG as StreamEventLog
  participant RT as AgentRuntime

  H->>K: new AgentKernel（装配仓储/管理器/runtime）
  K->>LOG: load()（最近 64 个 run，坏行跳过）
  LOG-->>RM: persisted events → StreamEventHistory（仅内存）
  UI->>H: kernel:hydrate
  H->>SM: listSessions()
  SM-->>UI: SessionMeta[]（新建 Jotai 视图缓存）
  UI->>H: sessions:getMessages(sessionId)
  H->>SM: listMessages()
  SM-->>UI: Message[]
  UI->>H: runs:stream-replay({ runId, lastSequence })
  H->>RM: replayStream()
  RM-->>UI: { recoverable, events, atEnd }
  UI->>H: runs:start(sessionId, content)
  H->>RM: startRun()
  RM->>RT: ensureSession({ sessionPath })
  RT-->>RM: RuntimeSession（对话上下文已恢复）
```

端到端测试把这条链路固定为契约：同一 `storageDir` 上新建内核即可恢复会话、用户/助手消息与 `status: 'completed'` 的运行记录；续跑同一会话时不带标的也能沿用 `recentSymbols` 解析出上下文——证明"会话身份 → runtime 文件 → 对话记忆"三段映射在重启后依然成立。

Sources: [agent-kernel.test.ts](../../packages/shared/src/kernel/agent-kernel.test.ts#L132-L174), [stream-replay.e2e.test.ts](../../packages/shared/src/kernel/stream-replay.e2e.test.ts#L56-L56)

## 设计权衡一览

| 决策 | 收益 | 代价 |
|---|---|---|
| 全局单飞（一次仅一个 run） | 与 Pi 单 prompt 模型一致，事件序列无交错 | 多会话无法并行推理 |
| 会话索引存派生统计（`messageCount`） | 列表视图只读一个小文件 | 写入路径需回填，存在短暂不一致窗口 |
| `messageId` 预分配而非落盘时分配 | 事件与持久化身份天然一致，UI 无需重映射 | run 启动即为不可能失败的 run 预留了一个消息身份 |
| 双事件族并存（`AgentEvent` + `StreamEvent`） | 迁移可增量、旧渲染路径不破 | 消费方必须同时处理两套形状 |
| 事件历史"内存 + 可选磁盘日志" | 实时链路不被磁盘故障阻塞；replay 跨重启可用 | 两套淘汰策略（32 run / 64 run）需要分别理解 |
| 会话状态作为运行的投影 | 会话不需独立状态机与时序推理 | 状态不可当作并发锁使用，互斥必须读 `RunManager` |
| `run_failed` 归一为 `cancelled`/`error` | 主动终止与异常失败在协议层可区分 | 归一映射表成为必须维护的契约 |

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L97-L109), [session-manager.ts](../../packages/shared/src/kernel/session-manager.ts#L80-L93), [stream-history.ts](../../packages/shared/src/kernel/stream-history.ts#L16-L19), [stream-event-log.ts](../../packages/shared/src/kernel/stream-event-log.ts#L21-L22), [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L14-L19)

## 继续阅读

实体模型向下沉到两个方向。**传输方向**：`AgentRuntime` 的具体实现如何把 Pi 的 JSONL 原始事件折叠成 `AgentEvent`，见 [Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)。**协议方向**：`StreamEvent` 的单调序号契约、取消语义与断线回放的完整规范，见 [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)。运行护栏如何作用于本页的 `Run` 状态机，见 [运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)；本页涉及的仓储原子写与写锁，见 [原子化持久化：JSON 仓储抽象与写锁机制](10-yuan-zi-hua-chi-jiu-hua-json-cang-chu-chou-xiang-yu-xie-suo-ji-zhi.md)。