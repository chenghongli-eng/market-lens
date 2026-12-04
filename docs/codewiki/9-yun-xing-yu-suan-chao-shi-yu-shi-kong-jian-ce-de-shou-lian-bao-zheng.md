一个 Agent 运行最危险的状态不是"失败"，而是"永远 `running`"。本页剖析 `packages/shared/src/kernel/` 中的护栏体系：七个维度的预算契约、墙钟超时的双通道实现、四个确定性失控检测器，以及它们汇聚到同一条幂等停止路径后如何被持久化、投影到协议层与 UI。事件序号/断线回放属于[流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md) 的范畴；Pi 进程内的分层超时细节属于[Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)；提供方的重试与熔断属于[提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)。本页只回答一个问题：**为什么这个运行一定会停下来，以及停下来时留下了什么可验证的证据。**

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L111-L119), [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L1-L9)

## 收敛前提：RunManager 是唯一的终结者

`RunManager` 的类注释把不变量写成了契约而非愿望：每次运行都要把 user message 与 run 记录落盘、驱动 runtime 事件流、把每个 `AgentEvent` 广播给订阅者、落盘最终 assistant message 与 run 结果，并保证**运行永远不会停留在 `running`**——`completed`、`failed`、`cancelled`、进程崩溃、超时，每一条终止路径都会结算它。这条不变量之所以能成立，是因为护栏不使用"另开一个监督协程"的模型，而是把判定点挂在事件循环内部，把超时判定点挂在一个可注入的定时器上，两条通道共享同一个停止函数。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L111-L152)

运行状态机因此只有三个终端出口，且护栏终止被刻意设计为"取消"而不是"成功"：

```mermaid
stateDiagram-v2
    [*] --> running: startRun() 落盘 run + user message
    running --> completed: runtime 发出 run_completed
    running --> failed: 异常、PI_REQUEST_TIMEOUT、协议错误
    running --> cancelled: 用户 cancelRun()
    running --> cancelled: 预算耗尽 / 循环 / 重试风暴（stopReason 记录原因）
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    note right of cancelled
        status=cancelled 是统一的"被主动终止"形态
        原因由 stopReason + stopDetail 承载
    end note
```

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L378), [index.ts](../../packages/core/src/index.ts#L167-L196)

`StopReason` 只有在 core 协议层定义一次，因为它会被 UI、遥测与评测共同读取；`completed` 是唯一的成功值，注释明确写了"被预算或循环截断的运行不是普通答案"。`Run` 记录上新增的 `stopReason` 与 `stopDetail` 字段因此不是日志，而是**机器可读的结论**——`stopDetail` 里保存"哪个预算耗尽、用了多少"或"哪个信号触发、重复了几次"。

Sources: [index.ts](../../packages/core/src/index.ts#L169-L196)

## 预算是一份契约，而不是工作流里的魔法常数

预算模块的定位由文件头注释一句话钉死：默认值来自应用、单个运行可以覆盖、**系统级天花板永远获胜**；耗尽必须以机器可读的 `StopReason` 加上"用光的那个 key"呈现，使 trace、UI 与评测能解释"为什么停"，而不是把它当作普通成功上报。七个维度覆盖了三类成本：时间（`wallClockMs`）、运行时直接观测的计数（`modelCalls`/`toolCalls`/`searchIterations`）、以及提供方回报的用量（`inputTokens`/`outputTokens`/`costUsd`）。

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L1-L56)

| 预算键 | 语义 | 计量来源 | 缺省 |
|---|---|---|---|
| `wallClockMs` | 自 run 启动起的绝对经过时间 | `now() - startedAt`（每次检查重算） | 无限 |
| `modelCalls` | 完成的模型轮次 | 每个 `message_completed` 记 1 | 无限 |
| `toolCalls` | 完成的工具调用 | 每个 `tool_completed` 记 1 | 无限 |
| `searchIterations` | 被识别为"检索"的工具调用 | `searchTools` 模式匹配 + `args.query`/`args.q` | 无限 |
| `inputTokens` | 提供方回报的输入 token | `message_completed.payload.usage` | 无限 |
| `outputTokens` | 提供方回报的输出 token | 同上 | 无限 |
| `costUsd` | 提供方回报的美元成本 | 同上 | 无限 |

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L13-L37), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L439-L455)

解析过程是三层优先级 `overrides ?? defaults`，再与 `ceiling` 取 `Math.min`，被天花板削减的 key 会收集进 `clamped` 数组返回。这里有两个刻意的设计选择：**没有任何一层设置某个 key 时该维度就完全不写进 limits**（"缺席即无限制"，而不是缺席即 0），以及**校验是先跑后算的 fail-loud**——非正数或非有限值直接抛错，注释给出的理由很值得记住："静默忽略的预算比拒绝运行更糟，因为它看起来被强制执行了"。同一套 fail-loud 哲学也出现在检测器阈值上：小于 2 的计数阈值会被拒绝，因为"阈值 1 看起来像护栏，实际在第一个信号就开火"。

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L97-L141), [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L95-L135)

`addUsage` 追加消耗时不修改入参、返回新记录，注释说明了这样做的收益：运行可以上报一条被放弃分支的消耗。否定或非有限增量会被拒绝，使"消耗只增不减"成为可验证的类型外保证。

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L143-L165)

## 判定的确定性：同一状态必然得到同一个理由

`checkBudget` 遍历 `BUDGET_KEYS` 的固定顺序——先墙钟、再运行时直接观测的计数、最后提供方回报的用量——并返回**第一个**耗尽的 key。这个顺序不是实现细节而是契约：多维度同时超限时，报告哪个原因也是确定性的，因此重放同一份 usage 永远得到同一个 `BudgetExhaustion`。

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L23-L37), [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L167-L184)

`RunManager.applyBudget` 是唯一的记账点，其注释交代了时序："预算与检测器在事件已被记账之后评估，因此停止的运行保留它已经产出的证据"。也就是说每个事件先 `emit`（广播 + 写入流历史），再计入用量，再判定；命中则跳出 `for await` 循环。这解释了一个容易误解的行为：一次恰好把预算用满的 `message_completed` 其内容会保留，但运行是以 `cancelled` 收尾——"预算截断不是普通成功"这条契约在此生效。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L325-L351), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L431-L455)

```mermaid
flowchart TD
    A[收到 AgentEvent] --> B[emit: 广播 + 写入 StreamEventHistory<br/>sequence 单调 +1]
    B --> C{事件类型}
    C -->|message_completed| D[modelCalls +1<br/>并入 provider usage]
    C -->|tool_completed| E[toolCalls +1<br/>若是检索工具再 searchIterations +1]
    C -->|其他| F[不记账]
    D --> G[wallClockMs = now - startedAt<br/>绝对值重算]
    E --> G
    F --> G
    G --> H{checkBudget}
    H -->|命中| I[budgetStop → requestSafeguardStop]
    H -->|未命中 且 tool_completed| J[observeToolCall]
    J -->|detected| K[runawayStop → requestSafeguardStop]
    J -->|未命中| L[observeSearchQuery]
    L -->|detected| K
    L -->|未命中| M[继续消费事件流]
    I --> N[break 跳出事件循环]
    K --> N
```

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L439-L479), [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L232-L301)

墙钟被特殊对待：它不是增量累加，而是每次判定都用 `now() - startedAt` 重算的**绝对值**，因此"漏记账"不会导致低估时间。提供方用量则被显式容错——`reportedUsageDelta` 跳过缺失或不可用的值，注释给出验收理由："无法回报 token 或成本的 provider 不能让一个本来正常的运行失败"。这是收敛护栏里唯一的"宁可少算也不误杀"的例外，且它被限制在 provider 回报的维度上。

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L42-L49), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L590-L608)

## 墙钟看门狗：覆盖"事件不再到来"的沉默期

事件驱动的判定有一个结构性盲区：如果 runtime 完全沉默（模型卡住、子进程假活），就永远没有下一个事件来触发 `applyBudget`。墙钟预算因此多了一条定时器通道：`resolveBudget` 之后立刻 `armWallClockBudget`，用注入的 `RunManagerScheduler` 在 `limit` 毫秒后回调 `handleWallClockExpiry`。调度器是接口而非直接 `setTimeout`，目的是让测试能用 `ManualScheduler` 精确推进时间，而不必真的睡 15 分钟。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L45-L58), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L255-L270)

看门狗在 `prepareRun` 里就被武装，早于 `ensureSession`，这个顺序解决了一个真实的竞态：截止时间可能在 `ensureSession` 仍然 pending 时到期。事件循环启动前有一次 `cancelRequested` 检查，明确写着"绝不启动一个在开始前就已被取消的 runtime 运行"——否则会先取消再启动，留下一个无人回收的运行时任务。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L314-L324)

```mermaid
sequenceDiagram
    participant K as RunManager
    participant T as RunManagerScheduler
    participant R as AgentRuntime
    participant P as 持久化层

    K->>K: resolveBudget → limits
    K->>T: setTimeout(limit) 武装看门狗
    K->>R: ensureSession()
    Note over R: 若此处卡住，事件流永不到来
    T-->>K: handleWallClockExpiry(runId)
    K->>K: used = max(now-start, limit)
    K->>K: requestSafeguardStop(budgetStop)
    K->>R: cancel({sessionId, runId})
    K->>K: clearWallClockTimer
    R-->>K: 事件流提前结束（或抛错）
    K->>P: run.status=cancelled, stopReason=budget_exhausted
    Note over K,R: 若 runId 已不是当前活动 run（陈旧回调），直接 return
```

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L481-L522)

两条通道共享一个**幂等停止口** `requestSafeguardStop`：如果当前 run 不存在、`stop` 已设置、或已请求取消，则返回 `false`（什么都不做）。第一个调用者拥有取消权，后续调用者是 no-op。测试用两种方式钉住这一点：手动连发两次定时器回调只产生一次 `runtime.cancel`；上一个 run 已完成但已派发的陈旧回调被触发时，既不取消新 run，也不让 `hasActiveRun` 变成 false。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L504-L522), [run-manager.test.ts](../../packages/shared/src/kernel/run-manager.test.ts#L643-L707)

用户取消走的是另一条语义：`cancelRun` 设置 `cancelRequested` 并清定时器，但**不写 `stop`**，因此该运行的 `stopReason` 保持 `undefined`——UI 与评测可以据此把"用户主动停止"与"护栏停止"区分开。这是 `stop` 与 `cancelRequested` 两个字段并存的原因。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L291-L300), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L368)

## 失控检测：四个确定性信号，纯数据状态

失控检测器的设计约束写在文件头：每个检测器只观察一个信号，同时返回**下一状态**与**决策**，因此调用方可以为每个 run 累积状态并重放；状态是纯数据，每个决策都带着支撑它的数字；检测器**从不调用模型**——分类保持可解释，provider 缺失或抖动都不会破坏护栏。

Sources: [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L1-L67)

| 信号 | 判定依据 | 默认阈值 | 运行时是否接线 |
|---|---|---|---|
| `repeated_tool_call` | 工具名 + 规范化参数完全相同的连续链 | `repeatedToolCallThreshold: 5` | 已接线（每个 `tool_completed`） |
| `repeated_search_query` | 连续近似重复的检索词（token 重叠 ≥ `querySimilarity`） | `repeatedSearchQueryThreshold: 5`，`querySimilarity: 0.9` | 已接线（仅在配置 `searchTools` 时） |
| `no_new_evidence` | 连续迭代返回同一证据集合 | `noProgressIterations: 3` | 已导出，kernel 未调用 |
| `retry_storm` | 滚动窗口内的重试次数 | `retryWindowMs: 60_000`，`retryThreshold: 4` | 已导出，kernel 未调用 |

Sources: [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L69-L93), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L461-L475)

工具调用的"相同"是深度键排序后的规范字符串：`canonicalArguments` 对参数对象递归排序键再 `JSON.stringify`，因此仅属性顺序不同的两个对象会被判为同一次调用；传入原始字符串时先尝试 `JSON.parse` 再排序，两条路径共享同一个 key，因此畸形参数 JSON 不会绕过比较。状态的 key 用 `\u0000` 拼接工具名与规范参数，避免名称与参数的边界歧义。

Sources: [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L137-L166), [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L239-L264)

检索词的相似度刻意不用 Jaccard，而是 `|shared| / min(|a|, |b|)`：搜索循环的典型形态是"同一查询越写越长"，这种度量在加词时仍保持 1，而无关查询仍接近 0。命中重复后，簇保留**最初**那一轮的 token 集合，于是重叠始终对照"开始循环的那次搜索"计算，而不是随措辞漂移；空查询（token 集为空）返回 0，被当作重置而不是误报。

Sources: [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L201-L230), [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L273-L301)

作用域匹配是一个容易被忽略的收敛细节：`toolCallInclude`/`toolCallExclude` 支持 `*` 通配，且**未跟踪的工具是透明的**——它既不计数也不重置链，因此"通过一个被排除的工具轮询状态"无法掩盖另一个被跟踪工具上的循环。默认 `toolCallExclude` 为空，文档建议把 job-status 之类的轮询工具放进去，因为对它们而言重复是合法的。同一套匹配函数 `toolPatternMatches` 被导出，使 RunManager 判定"哪些工具携带检索词"与检测器的"工具作用域"共享同一个定义。

Sources: [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L168-L199), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L524-L536)

检测结果到停止原因的映射与 `budgetStop` 保持同形：`retry_storm` 信号映射为 `retry_storm`，其余循环类信号统一映射为 `loop_detected`，证据（signal、count、tool、窗口大小）完整放进 `detail`；对一个"非检测"构造停止会直接抛错，防止空证据的停止被写入运行记录。

Sources: [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L364-L378)

## 一次停止，六个消费面

停止一旦确定，`RunManager` 按固定顺序结算：读取 `stop` 写入 `run.stopReason`/`stopDetail`；判定 `cancelled`（用户取消或 `RUN_CANCELLED`）；设置 `status`、`answer`、`completedAt`；更新 run 记录；落盘 assistant message（跳过基础设施失败的伪造回复）；把 session 置回 `idle`；清定时器；**最后**才把 `activeRun` 置空以允许下一次运行。顺序的关键在于：`activeRun` 直到运行完全结算（已持久化）才释放。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L356-L410)

护栏终止时 runtime 通常不会自己发出终止事件（它被取消了），因此 `sawTerminal` 为 false 时会合成一个 `run_failed`，错误码取自 `stopError`：`budget_exhausted → BUDGET_EXHAUSTED`、`retry_storm → RETRY_STORM`、其余 → `LOOP_DETECTED`，消息形如 `Run stopped: <reason>. {json detail}`。合成事件携带原 run 的 protocol 对象，因此 `sequence` 继续递增、`messageId` 不丢失——`activeRun` 已解锁也不影响这一点。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L411-L428), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L610-L619)

| 消费面 | 读到的形态 | 行为 |
|---|---|---|
| 持久化 `Run` 记录 | `status: 'cancelled'` + `stopReason` + `stopDetail` | 跨重启可解释，不依赖内存 |
| `agent:event`（AgentEvent） | 合成 `run_failed`，`error.code` ∈ {BUDGET_EXHAUSTED, LOOP_DETECTED, RETRY_STORM} | 渲染层据此区分护栏与故障 |
| 流协议 v1 | `cancelled{reason:'budget'}` 或 `cancelled{reason:'runtime'}` + `partial.text` | 三种终止统一归一为 cancelled |
| 渲染层 `runAtoms` | `lastRunSummary.stopReason/stopDetail`（白名单字段） | 生成"提前停止 + 数字"的助手消息 |
| RunFooter | `trace.footer.stopped` + `stopReasons.*` | 本地化文案"已提前停止 · 运行预算耗尽" |
| 评测聚合 | `stopReason` / `status` | 护栏终止是任务级负样本，不是基础设施无效 |

Sources: [stream-event-adapter.ts](../../packages/shared/src/kernel/stream-event-adapter.ts#L8-L19), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L50-L125), [trace.ts](../../packages/i18n/src/locales/zh-CN/trace.ts#L86-L96), [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L156-L196)

渲染层的解析有一处必须知道的对齐约定：`parseGuardDetail` 从消息里**第一个 `{`** 开始尝试 `JSON.parse`，并且只认领 `key/limit/used/signal/tool/count` 六个字段——这是对"错误消息里附带不可信 JSON"的有意收敛，UI 不会把任意 detail 直出。`describeGuardStop` 输出的一行解释目前是英文硬编码（footer 才是 i18n），新增语言时需要同时检查这两个位置。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L64-L125)

另一个已知的口径差异值得记录：护栏终止在持久化层是 `cancelled`，而 `runAtoms` 的 `run_failed` 分支只在 `RUN_CANCELLED` 时把 summary 标为 `cancelled`，护栏终止得到的是 `failed` + `stopReason`；footer 依靠 `stopReason` 优先渲染"已提前停止"。评测侧同样把持久化的 `status: 'cancelled'` 判为 `cancelled`（进而在聚合中被视为 skipped），这与 `aggregate` 注释里"预算耗尽/工具循环是有效负样本"的意图并不完全一致——需要把护栏终止计入质量指标时，应以 `stopReason` 而非 `status` 为准。评测语义的完整讨论见 [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md)。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L236-L315), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L907-L927), [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L182-L196)

## 收敛不变量清单

护栏的价值取决于"主张 → 机制 → 证据"三者闭合。下表把本页的核心主张与可运行的验证对上：

| 不变量 | 机制 | 证据（可运行） |
|---|---|---|
| 运行永不停留在 `running` | 所有终止路径都走同一段结算段 | `run-manager.ts#L356-L428` |
| 同一 usage 必然得到同一停止理由 | `BUDGET_KEYS` 固定检查顺序 | `run-budget.test.ts`「reports the first exhausted key in a deterministic order」 |
| 覆盖被遮蔽前已在 `ensureSession` 卡死 | 看门狗早于 `ensureSession` 武装 | `run-manager.test.ts#L609-L641` |
| 沉默流也会被结算 | 定时器通道 + `cancel` | `run-manager.test.ts#L538-L568` |
| 停顿但已产出内容不丢 | 先记账后判定 + `answer` 快照 | `run-manager.test.ts#L570-L607` |
| 停止是幂等的 | `requestSafeguardStop` 首调用者胜 | `run-manager.test.ts#L643-L667` |
| 陈旧定时器不误伤下一个 run | `clearWallClockTimer` + `runId` 校验 | `run-manager.test.ts#L669-L707` |
| 单 run 收紧只能到天花板为止 | `Math.min(override, ceiling)` | `run-manager.test.ts#L450-L472` |
| 未配置预算 = 行为不变 | 缺失 limit 即无限制 | `run-manager.test.ts#L709-L720` |
| 提供方用量无法回报时不误杀 | `reportedUsageDelta` 跳过不可用值 | `run-manager.ts#L590-L608` |
| 检测器状态可重放、输入不被改写 | `RunawayStep` 纯数据、返回新 state | `runaway-detector.test.ts#L89-L96` |
| 轮询工具不会掩盖真实循环 | 未跟踪工具透明 | `runaway-detector.test.ts#L177-L208` |

Sources: [run-budget.test.ts](../../packages/shared/src/kernel/run-budget.test.ts#L91-L110), [runaway-detector.test.ts](../../packages/shared/src/kernel/runaway-detector.test.ts#L49-L96), [run-manager.test.ts](../../packages/shared/src/kernel/run-manager.test.ts#L424-L720)

## 接线现状：契约完备度高于接线完备度

这层护栏的能力边界必须按实际接线来读，而不是按导出面来读。`AgentKernelOptions` 暴露了 `budgets`、`searchTools`、`runaway` 三个参数并原样转交 `RunManager`；`RunManager` 构造时把缺省值定为 `{}`——`budgetInput` 为空意味着 `resolveBudget` 返回空 limits，即**运行完全无预算**。而检测器策略为 `{}` 时会在 `withDefaults` 里合入默认阈值，因此**工具循环检测在零配置下就是开启的（阈值 5）**，检索循环检测则因 `searchTools` 默认为空而处于休眠。这条不对称（预算默认关、循环检测默认开）是阅读生产行为时最容易踩错的地方。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L39-L50), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L60-L79), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L136-L152)

生产装配点 `kernelHost` 构造 `AgentKernel` 时并未传入 `budgets`/`runaway`/`searchTools`，因此桌面应用内的 Agent 运行目前靠另外两层保障收敛：默认开启的工具循环检测，以及 Pi RPC 客户端的分层超时（请求、健康、控制、单工具）——其中请求超时会把流以 `PI_REQUEST_TIMEOUT` 结算，`RunManager` 捕获异常后落盘为 `failed`。真正带预算的真实运行只出现在冒烟脚本里。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L465-L480), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L36-L39), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L280-L326), [index.ts](../../packages/core/src/index.ts#L341-L355)

`scripts/eval/budget-smoke.ts` 是把契约变成证据的关键工具：它通过生产路径（`AgentKernel → RunManager → Pi runtime`）跑一次真实 provider 调用，把预算压到"模型来不及自然结束就被护栏停住"的量级，并以退出码而非散文断言结果。脚本同时演示了两个工程习惯：用 `ceiling`（`modelCalls/toolCalls` 25、`wallClockMs` 15 分钟、`costUsd` 5 美元）防止打错的 flag 变成真实账单；等待超时后主动 `cancelRun`，"绝不让真实 provider 的运行继续燃烧"。

Sources: [budget-smoke.ts](../../scripts/eval/budget-smoke.ts#L1-L15), [budget-smoke.ts](../../scripts/eval/budget-smoke.ts#L147-L175), [budget-smoke.ts](../../scripts/eval/budget-smoke.ts#L212-L272)

## 与深度研究管线的第二套预算

深度研究没有复用 `RunManager` 的 `ActiveRun`，而是把预算写进**检查点**：`ResearchCheckpoint.budget` 保存 `{ limits, usage }`，limits 由同一个 `resolveBudget` 计算，usage 由同一个 `addUsage` 递增。这样做是因为研究运行必须跨进程崩溃恢复——用量若只活在内存里，恢复后就等于免费重跑（恢复机制本身见[检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md)）。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L83-L90), [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L11-L38)

研究侧的记账函数 `charge` 每次先把 `wallClockMs` 按 `now() - startedAt` 刷新，再 `checkBudget`，命中则抛 `RESEARCH_BUDGET_EXHAUSTED`（而不是返回停止原因）——因为研究管线用异常来中止并发 worker：任一 worker 抛错即设置 `workerError`，其余 worker 在下一轮循环条件处退出，最后 `Promise.allSettled` 收口再抛出。这正是"预算命中 → 整条并发取数链收敛"的实现方式。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L109-L123), [runner.ts](../../packages/shared/src/research/runner.ts#L146-L167)

检查点校验把预算 schema 也纳入一致性检查：`usage` 的每个 key 都必须来自 `BUDGET_KEYS`，且 `limits` 里不允许出现未知 key，否则整个检查点被判无效（"原始文件保留"）。这条规则的意义在于：恢复运行绝不能从一个"运行时无法强制执行"的预算定义继续，否则护栏看似存在实则失效。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L40-L107)

## 设计取舍与已知边界

| 取舍 | 选择 | 代价 / 边界 |
|---|---|---|
| 护栏触发后的运行状态 | 统一记为 `cancelled`（而非 `failed`） | 需要 `stopReason` 才能区分护栏与用户取消；下游若只看 `status` 会误判 |
| 判定触发时机 | 事件边界 + 墙钟定时器 | 非时间类预算只在事件到来时检查；纯沉默只能靠定时器或 RPC 超时 |
| 预算缺省 | 缺席即无限（默认关闭） | 生产装配未配置时护栏只来自循环检测与 RPC 超时 |
| 停机实现 | 请求 `runtime.cancel()` 并跳出消费循环 | 依赖 runtime 响应取消；不响应的运行时只能靠上层 RPC 超时收口 |
| 检测器状态 | 纯内存（随 `ActiveRun` 存活） | 进程重启后检测器状态归零，不跨恢复累计（预算在研究会话里则持久化） |
| 阈值校验 | 计数阈值必须 ≥ 2，fail-loud | 无法配置"第一次就停"的严格模式；换来的是不会误杀单次合法重试 |
| 提供方用量 | 缺失即跳过 | 无法回报 usage 的 provider 不参与 token/cost 预算，只能靠计数与时间兜底 |
| `clamped` 信息 | `resolveBudget` 返回被天花板削减的 key | `RunManager` 只取 `limits`，削减事实目前不进入 `stopDetail`/UI |

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L255-L259), [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L71-L75), [runaway-detector.ts](../../packages/shared/src/kernel/runaway-detector.ts#L95-L107), [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L504-L517)

理解这层设计的一个更好角度是把它看成"**收敛性证明的运行期实现**"：预算给出有限的上界（时间与计数），检测器给出无进展的判别条件（重复、无新证据、重试聚集），墙钟看门狗兜住"没有事件"的真空，统一的幂等停止口保证无论哪条通道先到都只发生一次终止，最后 `stopReason`/`stopDetail` 让"为什么停"成为可回放的数据而不是不可考的日志。要理解这些停止事件如何被序号化、缓存与断线补发，请继续阅读[流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)；要理解运行记录与事件如何原子落盘，请阅读[原子化持久化：JSON 仓储抽象与写锁机制](10-yuan-zi-hua-chi-jiu-hua-json-cang-chu-chou-xiang-yu-xie-suo-ji-zhi.md)。