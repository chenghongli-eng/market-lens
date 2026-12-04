深度研究（Deep Research）是 Folio 中唯一一条把「多个只读金融能力」批量执行、压缩成事实包、再交给模型综合成结构化报告的端到端工作流。本页聚焦它的三个核心机制：**固定能力计划**（保证跨标的、跨策略的报告可比性）、**有界并发取数**（worker 池 + 超时 + 非抛出式失败折叠）、**结构化综合**（数据包 → 合成契约 → 证据绑定的报告装配）。运行中断后的续跑、检查点语义与恰好一次读取边界属于 [检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md)，本页只描述正常路径上的管线结构。
Sources: [research.ts](../../packages/core/src/research.ts#L5-L8), [runner.ts](../../packages/shared/src/research/runner.ts#L61-L70)

## 三层职责与组件拓扑

管线被刻意拆成三块职责不同的对象，边界是「谁决定取什么」「谁执行」「谁拥有持久状态」。`ResearchRunner` 是纯编排器：它不关心 Electron、不关心 IPC，只接收注册表（能力来源）、合成器（分析来源）、执行器（可选注入）、时钟，然后按计划跑完一次运行并返回报告。`ResearchService` 是主进程的**唯一 durable owner**：它持有活跃运行表、命令串行队列、检查点持久化，以及启动时的状态对账；渲染进程看到的进度只是它的投影。`planForStrategy` / `RESEARCH_CAPABILITY_PLAN` 则把「取什么」从运行逻辑里剥离成一个纯函数，使计划可以被测试固定、被持久化、被恢复流程复用。
Sources: [service.ts](../../packages/shared/src/research/service.ts#L35-L56), [runner.ts](../../packages/shared/src/research/runner.ts#L71-L82), [planner.ts](../../packages/shared/src/research/planner.ts#L56-L85)

```mermaid
graph TD
  IPC["IPC: researchStart / researchCancel / researchListReports"] --> SVC["ResearchService<br/>命令串行 + 活跃运行表 + 检查点"]
  SVC --> RUN["ResearchRunner<br/>计划 → 并发取数 → 综合 → 装配"]
  PLAN["planForStrategy / RESEARCH_CAPABILITY_PLAN"] --> RUN
  REG["CapabilityRegistry<br/>只读能力注册表"] --> RUN
  EXE["CapabilityExecutor<br/>超时 / 中止 / 失败折叠"] --> RUN
  SYN["ResearchSynthesizer<br/>Agent-backed 或 Local"] --> RUN
  RUN --> REPO["ResearchReportRepository<br/>reports / evidence / runs.json"]
  SVC --> ONR["onReport 钩子<br/>观点快照 + 差异"]
  SVC --> ONC["onRunComplete<br/>追踪导出（不可失败）"]
```

主进程侧的装配点非常薄：`AgentKernelHost` 用同一个 `createFullRegistry(capabilityFetchers)` 构造注册表，再与 `CapabilityExecutor`、合成器、仓储一起注入 `ResearchService`；`provider === 'local'` 时换成确定性本地合成器，否则用绑定 Agent 内核的 `runResearchSynthesis`。同时 `onReport` 负责把报告转成观点（thesis/outcome 侧）并生成报告差异，`onRunComplete` 负责可观测性导出——两者都发生在持久发布之后，不能反向影响运行结果。
Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L382-L409), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L735-L744)

| 层 | 关键类型 / 文件 | 职责 | 不负责 |
|---|---|---|---|
| 计划层 | `RESEARCH_CAPABILITY_PLAN`、`planForStrategy`、`CAPABILITY_TITLES` | 决定有序能力列表、可用性标记、每能力的输入形态 | 执行、重试、持久化 |
| 执行层 | `ResearchRunner`、`CapabilityExecutor` | 有界并发、超时/中止、失败折叠、数据包构建、报告装配 | 进程重启后的状态恢复 |
| 拥有层 | `ResearchService`、`ResearchReportRepository` | 单活跃运行、检查点、发布顺序、启动对账、幂等重放 | 能力实现与模型调用细节 |

## 固定能力计划：可比性优先于自适应性

计划是一个**常量有序数组**，注释把设计意图写得非常直白：`Fixed so reports are comparable across symbols.` 缺失的能力不会被静默删除，而是保留为 `planned-but-unavailable`，让报告显式呈现「这个维度没数据」，而不是让读者误以为该维度不存在。`planCapabilities` 的 `symbol` 参数当前被 `void symbol` 显式忽略——预留了未来按市场做自适应规划的位置，但今天顺序对所有标的完全一致，只有 `available` 随注册表变化。
Sources: [planner.ts](../../packages/shared/src/research/planner.ts#L4-L21), [planner.ts](../../packages/shared/src/research/planner.ts#L50-L66)

| 计划位 | capabilityId | 报告段落标题 | 输入形态 |
|---|---|---|---|
| 1 | `company.profile` | Company Profile | `{ symbol }` |
| 2 | `market.quote` | Price Momentum | `{ symbol }` |
| 3 | `market.kline` | Price Trend | `{ symbol }`（取数后截断为最近 60 根） |
| 4 | `company.valuation` | Valuation | `{ symbol }` |
| 5 | `company.financials` | Financials | `{ symbol }` |
| 6 | `company.earnings` | Earnings | `{ symbol }` |
| 7 | `company.ratings` | Analyst Ratings | `{ symbol }` |
| 8 | `research.news` | News | `{ symbol }`（取数后进入检索排序） |
| 9 | `market.capitalFlow` | Capital Flow | `{ symbol }` |
| 10 | `portfolio.positions` | Portfolio Position | `{ symbol }` |

`buildCapabilityInput` 是唯一打破「一切能力都吃 symbol」的地方：`research.events`（财务日历）需要结构化的 `{ eventType: 'financial', symbols: [symbol] }` 查询，而不是裸 symbol。这个函数由计划层与 `ResearchService.startNew` 共用，因此「计划里的能力」和「实际下发给执行器的输入」永远由同一段代码推导，不会出现两套参数构造。
Sources: [planner.ts](../../packages/shared/src/research/planner.ts#L87-L97), [service.ts](../../packages/shared/src/research/service.ts#L74-L76)

V5 引入策略后，计划并未变成「自由组合」，而是收缩为**规范全集的子序列**：`COMPREHENSIVE_CAPABILITY_IDS` 定义 canonical order（market → company → research），每个预设只挑选其子集，`strategyCapabilityIds` 在 `strategyId` 为 `undefined` 时原样返回 `basePlan`（兼容无策略的历史运行）。于是 `value` 策略看的是 `profile → valuation → financials → dividends`，`technical` 策略看的是 `kline → intraday → depth → trades → sentiment`，两份报告永远可以按同一顺序对齐段落。
Sources: [presets.ts](../../packages/shared/src/strategies/presets.ts#L30-L48), [presets.ts](../../packages/shared/src/strategies/presets.ts#L74-L110), [planner.ts](../../packages/shared/src/strategies/planner.ts#L4-L18)

```mermaid
flowchart LR
  A["strategyId?"] -->|undefined| B["basePlan<br/>RESEARCH_CAPABILITY_PLAN"]
  A -->|'value' / 'technical' / ...| C["RESEARCH_STRATEGIES[id].capabilityIds<br/>canonical 子序列"]
  B --> D["planForStrategy"]
  C --> D
  D --> E["registry.list() → Set"]
  E --> F["PlannedCapability[] { capabilityId, available }"]
  F --> G["+ buildCapabilityInput(capabilityId, symbol)"]
```

需要强调的语义边界：`plannedCapabilities` 是运行摘要的**长度契约**。测试断言即使 `company.financials` 失败、`company.earnings` 与 `company.ratings` 完全未注册，报告的 `capabilityRuns` 长度仍等于计划长度，且缺失项标记为 `unavailable`；`partial` 报告因此永远不隐藏缺口。
Sources: [runner.test.ts](../../packages/shared/src/research/runner.test.ts#L58-L90), [runner.ts](../../packages/shared/src/research/runner.ts#L451-L470)

## 并发取数：有界 worker、超时与非抛出式失败

取数阶段只有两个魔数：`CONCURRENCY = 4` 与 `TIMEOUT_MS = 20000`。worker 数量取 `min(4, specs.length)`，每个 worker 以共享游标 `next++` 抢任务，循环条件是 `next < specs.length && !signal?.aborted && !workerError`——任何一个 worker 捕获到非能力级异常（例如预算耗尽）都会写入 `workerError`，其余 worker 在下一轮循环边界退出，随后 `throw workerError` 让整次运行失败。这是一种「快速失败但保留已取得的 outcome」的折中：已完成的能力结果已经写入检查点，恢复时可复用。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L32-L33), [runner.ts](../../packages/shared/src/research/runner.ts#L145-L167)

派发前有一道硬门禁：`cap.riskLevel !== 'read'` 直接抛 `RESEARCH_CAPABILITY_UNSAFE`。研究是不可副作用的工作流，写能力（下单、改配置）在这一层被拒绝，而不是依赖上层配置正确。紧接着 `charge('toolCalls', capId)` 在**派发前**记账：它把 `wallClockMs` 重算为「自 startedAt 起」的绝对耗时，调用 `checkBudget` 并在耗尽时抛 `RESEARCH_BUDGET_EXHAUSTED`，然后累加 `toolCalls`（`research.*` 能力额外计一次 `searchIterations`）、递增该能力的 `retry.attempts` 并把 id 写入 `inFlight`。预记账的顺序很关键——一个已被派发但结果未知的调用必须先在账本上存在。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L136-L144), [runner.ts](../../packages/shared/src/research/runner.ts#L109-L123)

`CapabilityExecutor.run` 的契约是**失败永不 reject**：无论超时、中止、上游不可用还是逻辑错误，都折叠成一条 `CapabilityRunRecord` 返回，`status` 由 `classifyStatus` 决定。`UNAVAILABLE_ERROR_CODES` 把「现在服务不了」（CLI 未安装/未认证/限流/超时，以及归一化后的 `AUTH_EXPIRED` / `RATE_LIMITED` / `TIMEOUT`）映射为 `unavailable`，其余为 `failed`，中止信号覆盖为 `cancelled`。超时通过内部 `AbortController` + 与执行 Promise 的 `Promise.race` 实现，并在 `finally` 里清理定时器和监听器，避免 fetch 悬挂导致的资源泄漏。
Sources: [executor.ts](../../packages/shared/src/capabilities/executor.ts#L1-L34), [executor.ts](../../packages/shared/src/capabilities/executor.ts#L60-L100), [executor.ts](../../packages/shared/src/capabilities/executor.ts#L187-L195)

| 记录状态 | 触发条件 | 对报告的影响 |
|---|---|---|
| `success` | `cap.execute` 正常返回，携带 provenance | 进入数据包；可为对应 section 生成 1 条证据引用 |
| `unavailable` | 错误码属于 `UNAVAILABLE_ERROR_CODES` | 计入 `failedCapabilities`；section verdict 应为 `unavailable` |
| `failed` | 其他错误（schema 校验、数据异常、逻辑错误） | 同上，但与「服务不可用」区分，便于归因 |
| `cancelled` | 外部中止信号或执行前已中止 | 运行整体走向 `cancelled` |

检查点写入被一个**串行 Promise 链**保护：`checkpointWrites = checkpointWrites.then(...)`，前一次失败会被 `catch` 吞掉以保持链可继续，但当前调用仍把错误抛给调用者。这意味着 4 个 worker 并发完成时会依次落盘 `structuredClone(cp)` 的快照，不会出现两个写入交错破坏 JSON 文件。每个成功的 outcome 落盘后立即重算 `completedCapabilities` / `failedCapabilities`，并从 `inFlight` 中移除该 id，同时追加一条 `step` 事件——这是后面观察面板与追踪导出的时间线来源。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L100-L108), [runner.ts](../../packages/shared/src/research/runner.ts#L154-L162)

```mermaid
flowchart TD
  S["emit('fetching')"] --> F["specs = plan.filter(available && 未在 outcomes)"]
  F --> G{"riskLevel === 'read'?"}
  G -->|否| X["throw RESEARCH_CAPABILITY_UNSAFE"]
  G -->|是| W["4 个 worker 抢游标"]
  W --> C["charge('toolCalls', capId)<br/>wallClock 重算 + 预算检查 + inFlight"]
  C --> E["executor.run(cap, input, {timeoutMs: 20000, signal})"]
  E --> O["outcome（success / failed / unavailable / cancelled）"]
  O --> P["检查点串行落盘 + step 事件"]
  P --> W
  W -->|游标耗尽 / 中止 / workerError| A["Promise.allSettled(workers)"]
  A -->|workerError| X2["throw → 服务层转 interrupted"]
  A -->|signal.aborted| CA["emit('cancelled')"]
  A -->|正常| SY["emit('synthesizing')"]
```

## 结构化综合：事实包、两条实现与解析契约

综合阶段的输入不是「模型自由发挥的上下文」，而是一段**紧凑的 JSON 事实包**。`buildDataBundle` 只收录 `success` 且带 `result` 的 outcome，键为 `capabilityId`；数组型数据按能力做截断——`market.kline` / `market.intraday` 只保留末尾 60 条（`slice(-60)`），避免长历史把上下文预算吃光。`research.news` 走特殊分支：先转成 `RetrievalSourceInput`（时间戳做秒/毫秒归一），再交给 `rankRetrievalSources`，`topK: 10`、`maxPerDomain: 2`，并把排序决策、聚类与独立来源数写进 `research.news:ranking` 旁路键，最后整块以 `{ trust: 'untrusted', provider, items }` 包装——即使响应格式异常无法排序，外部文本也永远被标记为不可信。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L306-L365), [runner.ts](../../packages/shared/src/research/runner.ts#L367-L410), [runner.ts](../../packages/shared/src/research/runner.ts#L320-L347)

`ResearchSynthesisInput` 把「计划、逐能力结果、事实包」三者并列交给合成器：`plannedCapabilities` 给出段落顺序与完整性基准，`runs` 携带 `status / summary / provenance / error`，`dataBundle` 才是可被引用的数值来源。`ResearchSynthesis` 则是严格形态的输出（`summary`、`stance`、`confidence`、`sections[]`、`bullCase/bearCase/catalysts/risks`），不含任何证据字段——证据在装配阶段由运行记录反填，这样「模型说了什么」和「数据支持什么」在类型层就被分开。
Sources: [research.ts](../../packages/core/src/research.ts#L119-L157)

Agent 路径的提示词把契约写成三段：`[FOLIO_CHECKPOINT_SYNTHESIS_V1]` 哨兵、`INJECTION_DEFENSE_RULES` 防护块、以及逐能力的状态清单与 JSON 形状约束。文本明确要求「Sections must cover every planned capability; a capability that failed or has no data gets verdict "unavailable" with an explicit note. Do not fabricate numbers or events.」——计划完整性在提示词层被再次强制。
Sources: [research-prompts.ts](../../apps/electron/src/main/research-prompts.ts#L11-L42), [sanitize.ts](../../packages/shared/src/research/sanitize.ts#L1-L18)

主进程执行该提示词时创建内部会话 `__folio_internal_research__`，避免合成运行污染用户的 copilot 历史；它订阅内核事件流等 `run_completed` / `run_failed`，240 秒超时与中止信号都会触发 `cancelRun` 并 reject。返回值经 `parseSynthesisJson` 严格解析：`summary` 非空、`stance` 属于枚举、`confidence` 有限并被夹到 `[0,1]`、`sections[]` 每项校验 `key/title/verdict/summary`、四个字符串数组必须存在，任何形状违规都抛 `SYNTHESIS_PARSE_ERROR`。解析同时做输出侧清洗：`scrubInjectedPhrases` 丢弃复述注入话术的句子，若整段被清空则回退原文，以维持非空契约。
Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L896-L958), [agent-synth.ts](../../packages/shared/src/research/agent-synth.ts#L20-L93), [agent-synth.ts](../../packages/shared/src/research/agent-synth.ts#L113-L146)

Pi 扩展侧还有一层运行时防护：`before_agent_start` 检测到提示词包含合成哨兵时，先保存当前工具集再 `setActiveTools([])`，`tool_call` 钩子对任何调用返回 `{ block: true }`，`agent_end` 恢复原工具集。合成被约束为「只读已保存事实」——不发起任何新的外部读取，这既是安全约束，也是恢复期「不产生第二次外部读取」的前提。
Sources: [index.ts](../../packages/pi-extension/src/index.ts#L139-L159)

两条合成实现共用同一契约，但用途完全不同：

| 维度 | Agent-backed（`runResearchSynthesis`） | `LocalResearchSynthesizer` |
|---|---|---|
| 触发条件 | `provider !== 'local'` 的生产路径 | 显式本地模式、测试、Agent 失败回退 |
| 输入消费 | 完整提示词 + JSON 事实包 | 直接解析 `dataBundle` |
| 判定来源 | 模型推理（受提示词与防护规则约束） | 固定启发式：`quote.change` 正负、`kline` 首尾 `close` 差、`valuation.pe` 的 <18 / >40 阈值 |
| 无信号能力 | 要求 verdict 为 `unavailable` 并说明 | 数据存在但无方向性 → `neutral` |
| `confidence` | 模型给出并夹到 `[0,1]` | `successful / planned` 后夹到 `[0.2, 0.8]` |
| 取向 `stance` | 模型给出 | 正/负 verdict 多数表决 |
| 失败行为 | 抛错（有检查点时中断可恢复） | 不会失败，永远产出诚实文本 |

`createAgentSynthesizer` 还提供了一个组合器：Agent 运行抛错时退化为本地合成器，保证「不产出捏造叙事」。但在带检查点的生产路径中，`AgentKernelHost` 直接把 `{ synthesize: this.runResearchSynthesis }` 注入服务，因此模型失败会冒泡为运行错误并被服务层记录为可恢复中断——生产语义是「宁可中断，不要降级成假成功」。
Sources: [synthesizer-local.ts](../../packages/shared/src/research/synthesizer-local.ts#L11-L102), [agent-synth.ts](../../packages/shared/src/research/agent-synth.ts#L95-L111), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L386-L392)

综合调用的异常分流写在 runner 里：若存在检查点且未中止，错误直接抛出（由服务层落成 `interrupted`）；若信号已中止，则 `emit('cancelled')` 并返回无报告；只有无检查点（纯内存运行、测试路径）时才 `emit('failed')`。同时在写入前对 `sections` 做了**按 key 去重**（`new Map(sections.map(s => [s.key, s]))`）——一个 section key 只代表一个报告维度，绝不允许模型输出重复段落。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L192-L236)

## 报告装配：证据只来自运行记录

`assembleReport` 是整条管线里最重要的一段纯函数，它把「计划 + 结果 + 合成」三份输入折叠成 `ResearchReport`。`sections` 逐条对 `outcomeByCapability` 查表：只有 `status === 'success'` 的段落才生成证据引用，引用里的 `runId` 是真实的 `CapabilityRunRecord.id`，`claim` 直接取该段落自身的 `summary`，`capabilityId` 必须与 section key 相同（检查点校验会再次确认这一点），`instrumentId` 优先取 provenance，其次从数据结构里读取。模型散文因此永远无法成为事实来源——它只是被标注了出处的断言。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L419-L449), [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L118-L133)

`capabilityRuns` 覆盖**整个计划**而非仅成功项：未注册的能力被写成 `{ runId: 'missing:<capabilityId>', status: 'unavailable', error: 'Capability not registered' }`，这样 UI 无需理解注册表即可诚实展示缺口。终态 `runStatus` 由 `computeRunStatus` 单点决定：计划全部成功 → `completed`；至少一个成功 → `partial`；一个都不成功 → `failed`。注意它比较的是计划全集与成功集合，因此「策略只选 4 个能力且全部成功」也会被判为 `completed`。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L451-L470), [runner.ts](../../packages/shared/src/research/runner.ts#L412-L417)

报告身份也是确定性的：`id = report-<runId>`，使发布可以按 id 幂等 upsert；`locale` 显式盖章（运行携带的 locale 优先，否则取当前 UI locale），记录「这份散文是用哪种语言写成的」，而不是把报告变成可翻译内容；`instrumentId` 从任一成功 outcome 中取第一个可用的规范化 id，用于把报告绑定到具体上市标的。
Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L476-L502), [research.ts](../../packages/core/src/research.ts#L62-L91)

```mermaid
flowchart LR
  O["RunOutcome[]<br/>record + result"] --> B["buildRuns → runs[]"]
  O --> D["buildDataBundle → JSON 事实包"]
  P["PlannedCapability[]"] --> B
  P --> D
  B --> SYN["synthesizer.synthesize(input)"]
  D --> SYN
  SYN --> S["ResearchSynthesis<br/>sections 去重后写检查点"]
  S --> A["assembleReport"]
  O --> A
  P --> A
  A --> R["ResearchReport<br/>sections+evidence / capabilityRuns / runStatus / report-&lt;runId&gt;"]
```

## 服务编排：命令串行、身份门禁与发布顺序

`ResearchService` 用两条约束把并发风险压到最低。第一是**所有公开方法走同一个命令队列**：`command()` 把 work 串到 `this.commands` 之后并先 `await this.ready`（构造期启动的对账），因此 `start/resume/restart/discard` 不会与启动对账竞争。第二是**每个 symbol 只允许一个活跃运行**：`assertInactive` 在 `start` 与 `resume` 前检查 `active` 表，重复触发抛 `RESEARCH_RUN_ACTIVE`。
Sources: [service.ts](../../packages/shared/src/research/service.ts#L44-L56), [service.ts](../../packages/shared/src/research/service.ts#L62-L93), [service.ts](../../packages/shared/src/research/service.ts#L178-L196)

输入侧的门禁在 `startNew` 完成：symbol 必须匹配 `^[A-Z0-9]{1,6}\.(US|HK|SG|SH|SZ|HAS)$`（否则 `RESEARCH_SYMBOL_INVALID`），`strategyId` 必须是真预设（`isStrategyId`），随后才冻结计划、生成 `research-<uuid>` 运行 id、写入初始检查点（含身份指纹、预算上限、空 retry/inFlight、`started` 事件）并启动运行。
Sources: [service.ts](../../packages/shared/src/research/service.ts#L66-L93)

身份门禁是「可复现报告」的物理保障：`getIdentity` 生成 `{ provider, model, config }`，其中 `config` 是 routing、`api`、`endpoint`、`thinkingLevel` 的 SHA-256 指纹。它既在 `resume` 时与检查点比对（不一致抛 `RESEARCH_IDENTITY_CHANGED`），也通过 `beforeSynthesis` 钩子在**综合前一刻再校验一次**——取数期间用户改了模型配置，也会在进入综合前被拦下，而不是产出一份「用 A 取数、用 B 分析」的报告。
Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L393-L403), [service.ts](../../packages/shared/src/research/service.ts#L95-L115), [service.ts](../../packages/shared/src/research/service.ts#L198-L209)

发布顺序被显式固定为：`saveReport(report)` → `onReport(report)` → 覆盖终态 summary（`status = report.runStatus`、`reportId`、`finishedAt`、`recoverable: false`）、追加 `published` 事件 → `persist` → `onRunComplete`。注释点名了历史缺陷 #73：**绝不先发布 completed/partial 摘要再写报告**，否则 UI 会看到「已完成的运行却没有报告」。`onRunComplete` 被单独 try/catch 包裹，遥测失败不得改写已持久化的终态。
Sources: [service.ts](../../packages/shared/src/research/service.ts#L210-L227)

异常路径把「用户态可恢复」与「内部错误」区分开：捕获后重新从仓储读取最后提交的检查点（而非使用内存中未提交的 worker 状态），把状态改写为 `interrupted` + `recoverable: true` 并 `redact` 错误信息；如果连磁盘都不可用，则只在内存里留下 `failed` 诊断，避免渲染进程无限轮询一个已死的 worker。续跑、重启、丢弃的具体语义与崩溃测试见 [检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md)。
Sources: [service.ts](../../packages/shared/src/research/service.ts#L228-L244), [research-recovery.md](../../docs/research-recovery.md#L1-L12)

## 参数与不变量速查

| 常量 / 不变量 | 值 | 出处与意义 |
|---|---|---|
| 取数并发度 | `4` | worker 数 `min(4, specs.length)`，超时互不阻塞 |
| 单能力超时 | `20_000 ms` | 传入 `executor.run`，超时产生 `CAPABILITY_TIMEOUT` 中止 |
| 综合超时 | `240_000 ms` | Agent 会话级兜底，超时触发 `cancelRun` |
| K 线截断 | 末尾 `60` 条 | 控制事实包体积，同时保留近期趋势 |
| 新闻选取 | `topK: 10`，`maxPerDomain: 2` | 检索排序阶段生效，详见 [检索结果规范化、去重与排序策略](19-jian-suo-jie-guo-gui-fan-hua-qu-zhong-yu-pai-xu-ce-lue.md) |
| 固定计划长度 | 历史计划 10 项；策略为其规范子集 | `plannedCapabilities` 是报告完整性的长度契约 |
| 报告 id | `report-<runId>` | 支撑幂等 upsert 与重复发布 |
| section key | 计划中的 capabilityId，唯一 | 装配前按 key 去重，检查点校验再验一次 |
| 每 section 证据数 | `≤ 1` | 检查点校验显式限制 `evidence.length > 1` 即失败 |
| 写风险能力 | 派发前拒绝 | `RESEARCH_CAPABILITY_UNSAFE`，研究只允许只读能力 |

## 延伸阅读

计划层依赖的注册表与只读约定见 [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)；单个能力内部的提供方路由、熔断与缓存见 [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)；预算与失控检测的整体收敛保证见 [运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)。报告产出后，证据与论点的确定性身份见 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)，引用追溯与论断校验见 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)，观点落地与校准闭环见 [投资逻辑与观点—结果—校准反馈闭环](20-tou-zi-luo-ji-yu-guan-dian-jie-guo-xiao-zhun-fan-kui-bi-huan.md)。