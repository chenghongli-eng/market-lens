Folio 的可观测性由**两条物理上完全独立的导出通道**构成，却共用同一套抽象：一条是 Pi 进程内的 LangSmith 扩展（进程级、由第三方 MIT 包负责上报），另一条是 Folio 自己实现的 Langfuse REST 导出器（运行级、由主进程构造并写回分数）。两条通道都必须满足三个硬约束：**关闭时不产生副作用**、**失败时不打断 Agent**、**任何级别下凭据都不出机器**。本页只讨论这条"运行 → 脱敏 → 导出 → 关联"的横切链路；评测数据集、评测器与 CI 门槛分别属于 [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md) 与 [评测 CI 策略：Fixture 门槛与夜间全量运行](22-ping-ce-ci-ce-lue-fixture-men-jian-yu-ye-jian-quan-liang-yun-xing.md)。

理解本页的前提是两层抽象的分工。**`EvaluationBackend` 是提供方中立边界**，core 只依赖它的 `status / findTraces / traceUrl / submitFeedback / submitScores` 五个可选方法，因此 LangSmith、Langfuse、local、none 四种后端对上层是同构的；**`EvaluationRedactor` 是本机脱敏闸门**，它不属于任何后端，而是所有导出路径的必经之处。掌握"边界在上、闸门在中间、通道在下"这个三层结构，后续所有实现细节都能落到确定位置。

Sources: [backend.ts](../../packages/shared/src/evaluation/backend.ts#L1-L50), [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L1-L14)

## 通道定位：进程级扩展 vs 运行级导出器

两条通道的根本差异不在厂商，而在**数据的所有权与生命周期**。LangSmith 通道把 Pi Runtime 当作观测对象：扩展在 `--extension` 参数中被加载，运行在 Pi 自己的进程里，Folio 只负责注入环境变量和事后按 `thread_id` 反查 trace id。Langfuse 通道则把 Folio 的领域快照当作观测对象：主进程在运行收尾时把 `toolCalls`、`capabilityRuns`、`report` 等结构化数据交给 `buildAgentTraceBatch` / `buildResearchTraceBatch` 组装成 ingestion 批次，再直接走 REST 写入。前者"看得见进程内的一切"，但无法表达单次运行的业务语义；后者"只看得见 Folio 显式交付的快照"，却能精确控制 trace 拓扑、metadata 与分数。

下表的每个维度都能在源码中找到对应实现，可作为选择通道时的决策依据。

| 维度 | LangSmith 通道 | Langfuse 通道 |
| --- | --- | --- |
| 代码边界 | 第三方扩展 `@langchain/langsmith-pi-extension`（MIT），仓库内仅保留 re-export 包装 | Folio 自有模块 `packages/shared/src/evaluation/langfuse/*`，core/shared 依赖 |
| 加载方式 | Pi Runtime 启动参数 `--extension`，与 Finagent 扩展并列 | 无进程级加载，主进程按需构造 `LangfuseEvaluationBackend` |
| 配置来源 | 环境变量（`TRACE_TO_LANGSMITH`、`LANGSMITH_PI_API_KEY` 等）注入 Pi spawn env | 设置页开关与主机 + `safeStorage` 凭据库（provider `langfuse`），CLI 可走 `LANGFUSE_*` |
| 传输协议 | 扩展内部实现，Folio 只读上报后的 `/runs/query` | 直连 REST：`/api/public/ingestion`（v3 batch）、`/api/public/projects`、`/api/public/traces` |
| trace id 来源 | 事后按 `thread_id` + 时间窗口查询匹配 | 直接使用 `folioRunId` 作为 trace id（确定性） |
| 数据粒度 | 进程内的模型调用与工具调用 | Folio 快照：输入、工具 span、检索 span、综合 generation、报告、分数 |
| 分数回写 | 仅 `submitFeedback`（人工 score） | `submitScores` 写 5 个确定性 score，落在同一条 trace 上 |
| 关闭条件 | `tracingEnabled=false` 或缺少 LangSmith key → `NoopEvaluationBackend` | 开关关闭 / 缺凭据 / 构造异常 → `NoopEvaluationBackend` |

Sources: [index.ts](../../.pi/extensions/langsmith/index.ts#L1-L9), [resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L63-L91), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1345-L1370), [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L38-L55), [resolve.ts](../../packages/shared/src/evaluation/langfuse/resolve.ts#L20-L42)

```mermaid
flowchart TB
  subgraph Pi["Pi Runtime 进程（外部进程）"]
    EXT_F["finagent 扩展<br/>工具注册 + 隐私包装"]
    EXT_L["langsmith 扩展<br/>读 env → 上报 trace"]
  end

  subgraph Main["Electron 主进程"]
    SET["EvaluationSettings<br/>tracingEnabled / langfuseTracingEnabled<br/>privacyLevel"]
    RED["EvaluationRedactor<br/>本机脱敏闸门"]
    EXP["exporter：快照 → ingestion 批次"]
    BE["EvaluationBackend<br/>（langsmith｜langfuse｜local｜none）"]
    CORR["TraceCorrelationService"]
    STORE["EvaluationStore<br/>run 记录 + traceLink"]
  end

  subgraph Remote["远端（可选）"]
    LS["LangSmith API"]
    LF["Langfuse API"]
  end

  SET -->|"spawn env：TRACE_TO_LANGSMITH / LANGSMITH_PI_*"| EXT_L
  SET -->|"spawn env：FINAGENT_PRIVACY_LEVEL"| EXT_F
  EXT_L --> LS
  EXT_F -->|"工具结果被裁剪后进入上下文"| EXT_L
  Main -->|"run 事件"| RED --> STORE
  RED --> EXP --> BE
  BE -->|"ingestion"| LF
  BE -->|"/runs/query 反查"| LS
  CORR --> BE
  CORR --> STORE
```

图中最容易被忽略的是 `EXT_F → EXT_L` 这条边：Finagent 扩展在工具输出层就把投资组合明细裁掉了，因此即便 LangSmith 扩展把整段对话上报，原始持仓也从未进入上下文——这是隐私分级与追踪导出的耦合点，后文第五节会展开。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2645-L2675), [index.ts](../../packages/pi-extension/src/index.ts#L49-L86)

## LangSmith 通道：扩展注入与 thread_id 事后关联

LangSmith 侧的 Folio 代码极少，全部价值集中在"如何把配置送进 Pi 进程"和"如何把 trace 认回来"两件事。仓库内的扩展入口只是一个稳定路径的包装：开发态指向 `.pi/extensions/langsmith/index.ts`（直接 re-export 官方工厂），打包态指向 esbuild 产物 `extensions/langsmith/index.js`；两者由 `getLangSmithExtensionEntry()` 按 `isPackaged()` 切换，`listBundledPiExtensions()` 保证 Finagent 扩展在前、附加扩展在后。该扩展的构建命令与 Finagent 扩展在同一条 `build:extension` 脚本中产出，依赖树里另有一个本地 vendored 的 `@earendil-works/pi-coding-agent` 包用于扩展开发期的类型与运行时对齐。

Sources: [index.ts](../../.pi/extensions/langsmith/index.ts#L1-L9), [resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L63-L91), [package.json](../../apps/electron/package.json#L25), [package.json](../../package.json#L34-L39)

配置注入遵循"**主进程计算、进程启动生效**"的模型。`buildEnv()` 在 `tracingEnabled` 为真且凭据库中存在 `langsmith` key 时才写入 `TRACE_TO_LANGSMITH=true`、`LANGSMITH_PI_API_KEY`、`LANGSMITH_PI_PROJECT`、可选的 `LANGSMITH_PI_ENDPOINT`，以及一段固定 JSON 作为根 trace metadata（`app`、`environment`、`privacyLevel`）。注意最后一项的语义边界：**env 元数据是应用级的**，它无法按运行变化，因此 `folioRunId`、`symbol`、`strategyId` 这类运行级字段只能通过关联服务事后补上。

| 变量 | 作用 | Folio 侧写入点 |
| --- | --- | --- |
| `TRACE_TO_LANGSMITH` | 扩展总开关 | 仅在开关 + key 同时成立时写 `true` |
| `LANGSMITH_PI_API_KEY` | API key | `safeStorage` 凭据库，仅主进程可见 |
| `LANGSMITH_PI_PROJECT` | 项目名 | `settings.langsmithProject`（默认 `folio-agent`） |
| `LANGSMITH_PI_ENDPOINT` | 自建端点 | 仅当 `settings.langsmithEndpoint` 非空 |
| `LANGSMITH_PI_METADATA` | 根 trace metadata | `{app, environment, privacyLevel}` |

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2650-L2672), [settings.ts](../../packages/shared/src/evaluation/settings.ts#L4-L15)

关联环节是本通道最精巧的部分。Pi 是**常驻进程**，为每次运行重启进程既昂贵又会破坏会话状态，所以 `TraceCorrelationService` 采用"事后窗口反查"策略：以运行时间戳为锚，向前后各放宽 60 秒，附加 `threadId`（= Pi session id = 扩展写入的 `metadata.thread_id`）或 `folioSessionId` 作为过滤条件，向 `findTraces` 要回最多 20 条候选，再从中挑选起始时间落在窗口内且**最晚**的一条作为该次运行的 trace。匹配成功后把 `TraceReference`（backend、traceId、url、threadId、runId、locale）写入评测存储；匹配失败则退化为不带 `traceId` 的引用并保留正确 backend 值。整个过程用 try/catch 包裹，任何后端或网络异常都只产生一条诊断摘要，绝不向 Agent 执行路径抛出。

Sources: [correlation.ts](../../packages/shared/src/evaluation/correlation.ts#L1-L11), [correlation.ts](../../packages/shared/src/evaluation/correlation.ts#L44-L103)

LangSmith 后端的 REST 实现刻意保持最小：`/projects?limit=1` 探测可用性并从首个项目捞出 `org_id`（用于拼接 UI 深链），`/runs/query` 拉取 runs，`/runs/{id}/feedback` 写人工反馈。这里有一个值得记住的坑：**时间窗口必须由客户端在 `start_time` 上自行强制**，因为 `TraceQuery` 约束的是运行起始时间，而把上界委托给请求参数会落到 `end_time` 这个不同字段，且响应循环若不复检就会把窗口外的 run 带回来。当前实现显式在两条边界上 `continue`，测试也断言请求体不含 `end_time`。

Sources: [backend.ts](../../packages/shared/src/evaluation/backend.ts#L127-L207), [observability.test.ts](../../packages/shared/src/evaluation/observability.test.ts#L163-L193)

端到端验证由 `trace-smoke.mjs` 承担：它用 `PiRpcClient` 带两个 `--extension` 启动运行时、发一句 `hi`、检查 stderr 中无扩展加载错误，然后（若配置了 key）等待 5 秒查询 `/runs/query`，断言存在 `metadata.thread_id === sessionId` 的运行。无 LLM 凭据时脚本以"skipped"退出 0，因此可以安全地放进没有密钥的环境；夜间 CI 只注入 `LANGSMITH_PI_API_KEY` 一项 secret。

Sources: [trace-smoke.mjs](../../scripts/eval/trace-smoke.mjs#L1-L123), [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L60)

## Langfuse 通道：一次运行 = 一条 trace

Langfuse 侧完全绕开 SDK，直接用 REST 与官方 v3 batch ingestion 协议对话，理由是"测试可以驱动 mock server，Agent 路径不依赖 SDK 构造函数"。协议层只定义了四种事件类型与两个工具函数（epoch→ISO、UUID），把"事件形状"与"如何组装"彻底分离：`protocol.ts` 不认识 Folio 的任何领域对象，`exporter.ts` 不认识 HTTP。

| 事件类型 | 用途 | 组装者 |
| --- | --- | --- |
| `trace-create` | 每次 Folio 运行的根 trace | `buildAgentTraceBatch` / `buildResearchTraceBatch` |
| `span-create` | 工具、检索能力、输入、报告节点 | 同上（每个工具 / 能力一个 span） |
| `generation-create` | 模型调用（含 token usage）或综合步骤 | Agent 有 `model`/`usage` 时；研究恒发 `research.synthesis` |
| `score-create` | 分数回写，target 为同一 traceId | `LangfuseClient.addScores` |

Sources: [protocol.ts](../../packages/shared/src/evaluation/langfuse/protocol.ts#L1-L43), [exporter.ts](../../packages/shared/src/evaluation/langfuse/exporter.ts#L1-L15)

两种运行的 trace 拓扑并不对称，这是由"可观测什么"决定的，而不是风格选择。Copilot 运行的根 trace 承载用户输入与最终回答，每个 `ToolCallRecord` 变成一个 `tool.<name>` span（status 为 `error` 时 `level=ERROR` 并附 `statusMessage`），当且仅当已知 `model` 或 `usage` 时才追加 `agent.generation`，若运行失败且没有模型信息，则改发一个零时长的 `agent.error` span 以保证错误仍可见。深度研究运行的根 trace 用 `folio.deep_research` 命名，依次挂 `research.input`、每个计划能力一个 `retrieval.<capabilityId>` span（`failed`/`unavailable` 映射为 `ERROR`）、恒发的 `research.synthesis` generation，以及报告 span `research.report`（携带 stance、confidence 与每章证据计数）。

Sources: [exporter.ts](../../packages/shared/src/evaluation/langfuse/exporter.ts#L63-L151), [exporter.ts](../../packages/shared/src/evaluation/langfuse/exporter.ts#L153-L266)

```mermaid
flowchart LR
  subgraph Agent["folio.agent_run"]
    A0["根 trace<br/>input / output / tags"]
    A1["tool.get_quote"]
    A2["tool.get_news"]
    A3["agent.generation<br/>model + usage"]
    A0 --> A1
    A0 --> A2
    A0 --> A3
  end
  subgraph Research["folio.deep_research"]
    R0["根 trace<br/>symbol / query / report"]
    R1["research.input"]
    R2["retrieval.market.quote"]
    R3["retrieval.research.news"]
    R4["research.synthesis"]
    R5["research.report"]
    R0 --> R1
    R0 --> R2
    R0 --> R3
    R0 --> R4
    R0 --> R5
  end
```

trace id 的确定性是本通道相对 LangSmith 的结构性优势：`buildResearchTraceBatch` 与 `buildAgentTraceBatch` 都直接以 `folioRunId` 作为 trace id，因此不需要任何事后反查就能在 `EvaluationRun.traceRef` 上写出可点击链接。但 `LangfuseEvaluationBackend` 仍然实现了 `findTraces`，且策略是"**先本机记忆，后远端查询**"：`flush` 成功后把 trace 记入进程内的 `memory`，`findTraces` 先在记忆里按 session/thread/时间窗过滤，命中即返回，未命中才打远端 `/api/public/traces`。这让关联逻辑在远端不可用或最终一致延迟时依然正确。

Sources: [exporter.ts](../../packages/shared/src/evaluation/langfuse/exporter.ts#L63-L70), [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L72-L142)

metadata 与 tags 是 Langfuse UI 的**可过滤轴**，因此被当作契约而非装饰。核心 invariant 是：`model` / `provider` 只在**回读确认**后才写入，用户"请求的"模型与提供方另存为 `requestedModel` / `requestedProvider`，且刻意不生成对应 tag——这样一次未被应用的请求永远不会被读成"实际运行的模型"（issue #114 的语义修复）。tags 生成前经 `TAG_SAFE` 白名单清洗并截断 80 字符，避免自由文本污染过滤维度；根 metadata 至少包含 `folioRunId` 与 `runKind`，评测运行额外带 `goldCaseId`、`datasetId@version`。

Sources: [metadata.ts](../../packages/shared/src/evaluation/langfuse/metadata.ts#L14-L95), [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L72-L108)

分数回写遵循"**只要可确定性推导，就不上 LLM judge**"的原则。`scoresFromEvaluation` 把评测 registry 的指标映射成五个稳定名字，`scoresFromResearchReport` 直接用报告事实计算：`citation_coverage` = 带证据引用章节占比，`groundedness` 复用该覆盖度并显式在 comment 里标注"Deterministic evidence-ref coverage (not an LLM judge)"，`tool_retrieval_success` = 成功能力数 / 总数，`task_completion` 按 `runStatus` 取 1 / 0.5 / 0，`latency_ms` 为墙钟毫秒。所有 0..1 指标经 `clamp01`，同名分数在 `dedupeByName` 中后写覆盖前写。

| Score 名 | 取值范围 | 计算依据 |
| --- | --- | --- |
| `groundedness` | 0..1 | 证据覆盖度或评测 registry 的 groundedness |
| `citation_coverage` | 0..1 | 带 evidence ref 的章节比例 |
| `task_completion` | 0..1 | `completed` / `partial` / 其它 → 1 / 0.5 / 0 |
| `tool_retrieval_success` | 0..1 | 成功工具或能力比例 |
| `latency_ms` | 毫秒 | 运行墙钟耗时 |
| `human` | 数值 | 可选人工反馈（`submitFeedback`） |

Sources: [scores.ts](../../packages/shared/src/evaluation/langfuse/scores.ts#L1-L111), [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L115-L125)

## 开关解析与失败隔离：可观测性永不打断 Agent

开关解析被刻意收敛到**唯一一个导出函数**。`isLangfuseTracingEnabled` 的优先级是：设置页显式开启即视为开启（可覆盖 `LANGFUSE_TRACING=0`）；否则解析 env，接受 `1/true/yes/on` 的各种大小写与空白形态，`0/false/off/no` 与任何未识别值一律视为关闭。这里存在一段真实的回归历史：`resolveLangfuseBackend` 曾经自行用精确匹配再解析一次 `LANGFUSE_TRACING`，导致同一个 env 值在 helper 与真实 backend 处含义不同（`TRUE` 与 ` on ` 在 helper 开启、在 backend 关闭），修复方式就是"只解析一次"，并由 `tracing-flag.test.ts` 对全部真值/假值拼写与"设置优先"行为做锁定。

Sources: [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L224-L233), [resolve.ts](../../packages/shared/src/evaluation/langfuse/resolve.ts#L16-L30), [tracing-flag.test.ts](../../packages/shared/src/evaluation/langfuse/tracing-flag.test.ts#L17-L47)

凭据解析采用"存储优先、env 兜底"：`parseLangfuseCredential` 同时支持 JSON（`serializeLangfuseCredential` 的产物）与 `public|secret` 竖线格式，非法内容返回 `undefined` 而不是抛错；只有 `storedCredential` 不存在时才退回 `LANGFUSE_PUBLIC_KEY`/`LANGFUSE_SECRET_KEY`。host 的优先级则是 `settings.langfuseHost` → `LANGFUSE_HOST` → `https://cloud.langfuse.com`，`normalizeLangfuseHost` 只做尾部斜杠裁剪。构造函数整体包在 try/catch 中——**解析失败的唯一后果是退回 Noop，而不是让应用启动失败**。

Sources: [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L183-L222), [metadata.ts](../../packages/shared/src/evaluation/langfuse/metadata.ts#L97-L101), [resolve.ts](../../packages/shared/src/evaluation/langfuse/resolve.ts#L27-L42)

`LangfuseClient` 的每个方法都吞掉网络/HTTP 错误并返回状态对象：非 2xx 转为 `Langfuse API <status> <text[:240]>`，abort 转为 `Langfuse request timed out.`，ingestion 响应里的 `errors[]` 会被拼成一条失败原因；`204` 视为成功，10 秒超时由独立 `AbortController` 控制。`LangfuseEvaluationBackend` 在此之上保证 `exportAgentRun` / `exportResearchRun` **永不抛错**：ingest 失败时仍返回带 backend 与 traceId 的 `fallback` 引用，只把原因记进 `lastErrorDetails`，供设置页、主进程错误日志与 `eval:langfuse` CLI 三处诊断读取。

Sources: [client.ts](../../packages/shared/src/evaluation/langfuse/client.ts#L1-L15), [client.ts](../../packages/shared/src/evaluation/langfuse/client.ts#L58-L77), [client.ts](../../packages/shared/src/evaluation/langfuse/client.ts#L128-L159), [backend.ts](../../packages/shared/src/evaluation/langfuse/backend.ts#L144-L181)

降级路径的完整矩阵如下，便于在排障时快速定位"为什么没有 trace"。

| 触发条件 | 结果 backend.kind | 可观测结果 |
| --- | --- | --- |
| Langfuse 开关关闭 | `none`（Noop） | `status()` 返回 `Tracing disabled.` |
| 开关开启但无存储凭据且无 env 凭据 | `none` | `resolveLangfuseBackend` 直接返回 Noop |
| 开关开启、凭据存在、构造抛错 | `none` | resolve 内 try/catch 兜底 |
| ingest 5xx / 超时 / abort | 仍为 `langfuse` | 引用保留 traceId，`lastErrorDetails` 记录原因 |
| 分数回写失败 | 仍为 `langfuse` | `lastErrorDetails` 更新，运行状态不变 |
| LangSmith 未配置 key 或开关关闭 | `none` | `resolveBackend` 返回 Noop |
| LangSmith 网络不可达 / 401 | `none`（`status()` 中） | `available=false` + message 含状态码 |
| 开追踪但关联未命中任何 trace | `langsmith`/`langfuse`，无 `traceId` | 主进程错误日志写"未匹配到 trace" |

Sources: [backend.ts](../../packages/shared/src/evaluation/backend.ts#L54-L62), [resolve.ts](../../packages/shared/src/evaluation/langfuse/resolve.ts#L20-L42), [observability.test.ts](../../packages/shared/src/evaluation/observability.test.ts#L109-L161), [langfuse.test.ts](../../packages/shared/src/evaluation/langfuse/langfuse.test.ts#L311-L330)

主进程把两条通道挂在同一套设置变更模型上。`refreshEvaluationBackend()` 每次重建后端时**优先采用可用的 Langfuse 后端**（它是 Folio 自有的、能写分数的通道），只有在其不可用时才回落到 LangSmith；随后重建 `TraceCorrelationService` 并异步探活。`setEvaluationSettings()` 只要检测到 `tracingEnabled / langsmithProject / langsmithEndpoint / langfuseTracingEnabled / langfuseHost / privacyLevel` 任一变化，就重建脱敏器、重算扩展列表、刷新后端，并 `restart()` LLM 运行时——因为 env 与扩展列表都只在下次 spawn 时生效。凭据的增删则走 `setLangfuseCredential` / `removeLangfuseCredential`，写入后同样刷新后端与 `langfuseConfigured` 镜像位。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1163-L1236), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1345-L1370), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L480-L490)

## 隐私分级：三级粒度与两类强制脱敏

`PrivacyLevel` 只有三档，但脱敏规则是**两条正交的轴**：一条是"披露多少内容"，另一条是"凭据永不出机器"。后者与级别无关，是绝对的。`EvaluationRedactor` 的字段名黑名单覆盖 `apikey / authorization / cookie / token / client_secret / private_key …`，并以通用后缀规则兜底（`key|secret|token|password|passwd|bearer` 结尾、`api_` 前缀），因此 `apiKeyV2`、`signingKey`、`accessToken` 这类历史字段名也不会漏；字符串值再经 `diagnostics/redact.ts` 的九个正则处理，包括 `sk-/rk-/pk-/ak-`、`AKIA…`、`Bearer`、JWT、`gh*_/github_pat_`，以及 **LangSmith 的 `lsv2_` 键**——注释明确说明 `lsv2_` 后缀为十六进制且含下划线，恰好落在 api-key 正则与 base64 正则的盲区里，必须单独覆盖。

Sources: [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L20-L41), [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L68-L74), [redact.ts](../../packages/shared/src/diagnostics/redact.ts#L13-L50)

| 维度 | `minimal` | `standard`（生产默认） | `full`（显式开启） |
| --- | --- | --- | --- |
| 用户输入 / 最终回答 | 不导出（`payload()` 直接返回 `undefined`） | 经文本脱敏后导出 | 经文本脱敏后导出 |
| 工具参数 `args` | `{}` | 深脱敏后保留结构 | 深脱敏后保留 |
| 工具结果 `result` | 丢弃 | 保留（投资组合类降级为 schema 摘要） | 完整保留 |
| 投资组合类工具 | 同 minimal | **降级为 schema 摘要** | 完整保留 |
| `error.message` | 文本脱敏后保留 | 文本脱敏后保留 | 文本脱敏后保留 |
| `toolCall.trace[]` | 丢弃 | 丢弃 | 逐条脱敏保留 |
| 凭据字段 / 凭据形态字符串 | 一律 `[REDACTED]` | 一律 `[REDACTED]` | 一律 `[REDACTED]` |

Sources: [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L126-L172), [exporter.ts](../../packages/shared/src/evaluation/langfuse/exporter.ts#L272-L275), [redactor.test.ts](../../packages/shared/src/evaluation/redactor.test.ts#L20-L57)

投资组合降级是 `standard` 档最具业务含义的一条规则。工具名先经三组正则判定（能力 id `portfolio.`、遗留 id `portfolio-`、以及 `portfolio|position|holding|cash.?flow|assets?` 的子串），命中后 `portfolioSummary()` 把载荷换成**只有形状没有值**的摘要：字符串给出 `length`、数组给出 `length`、对象给出前 32 个 key 名，全部带 `redacted: true`。这条规则的放置位置也是契约的一部分：降级只在 `redactToolCall` 中发生，公开的 `redactValue({toolName})` 路径虽然有同名保护，但无工具上下文的直接调用不会触发降级——测试专门锁定了这个边界，避免有人误以为"随便调 `redactValue` 就能拿到摘要语义"。

Sources: [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L42-L58), [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L175-L188), [redactor.test.ts](../../packages/shared/src/evaluation/redactor.test.ts#L169-L179)

第二道防线在 Pi 侧，与导出通道解耦。`FINAGENT_PRIVACY_LEVEL` 由主进程在每次 spawn 时**无条件写入**（即使为 `full`，以保证级别语义唯一），Finagent 扩展在模块加载时读取一次，然后对投资组合类工具的 `execute` 做包装：原始执行函数与参数、`signal` 完全不变（因此 abort 仍能传播），只在返回文本上截断——保留 `DATA: ` 标记之前的摘要，之后的内容替换为 `[Finagent privacy level <level>: portfolio details redacted]`；若标记缺失，则整段载荷被丢弃。这条链路的因果很重要：**原始持仓从未进入模型上下文，因此也不可能进入任何 trace**，即使远端导出器配置错误也无法泄漏。

Sources: [index.ts](../../packages/pi-extension/src/index.ts#L49-L115), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2645-L2655), [privacy.test.ts](../../packages/pi-extension/src/privacy.test.ts#L122-L145)

## 端到端执行流：一次运行如何落成 trace

把前述零件按真实调用顺序串起来，可以得到主进程侧的完整收尾流程。`observeRunEvent` 订阅内核运行事件，用 `run_started / tool_started / message_completed / run_completed|failed` 累积出一份待结算记录；`settleEvaluationRun` 在终态时先用当前 `EvaluationRedactor` 把答案与工具调用降级、写入 `EvaluationStore`，然后调用 `exportAgentTrace`。导出步骤在存在 `langfuseBackend` 时才生效：它组装快照（`runKind: 'normal'` + `folioVersion`）、拿回 `TraceReference`、随后用 `scoresFromAgentRun` 计算并 `submitScores` 到同一 trace；任何异常只写一条 `Langfuse agent export failed` 诊断。紧接着 `persistTraceLink` 落盘关联，若此时仍无 trace 匹配且追踪已开启，会写一条明确的诊断，而不是静默。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1374-L1462), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1505-L1548)

```mermaid
sequenceDiagram
  participant K as Kernel(RunManager)
  participant H as kernelHost
  participant R as EvaluationRedactor
  participant S as EvaluationStore
  participant E as LangfuseExporter
  participant C as LangfuseClient
  participant T as TraceCorrelation

  K->>H: run_started / tool_started / message_completed
  K->>H: run_completed | run_failed
  H->>H: settleEvaluationRun(status)
  H->>R: redactAnswer(answer) / redactToolCall(toolCall)
  R-->>H: 脱敏后的 run
  H->>S: addRun(run)
  H->>E: exportAgentRun(snapshot, privacyLevel)
  E->>R: 复用同一隐私级别
  E-->>H: {traceId, events}
  H->>C: ingest(batch)
  alt ingest 失败
    C-->>H: {ok:false, error}
    H->>H: mainErrorLog 记录，保留 fallback 引用
  else ingest 成功
    C-->>H: {ok:true, traceId}
    H->>C: addScores(traceId, scoresFromAgentRun(...))
  end
  H->>S: recordTraceLink(runId, traceRef)
  H->>T: 无 Langfuse 时 recordRun(窗口反查 thread_id)
```

深度研究走同构但独立的路径：`exportResearchTrace` 以 `result.summary.id` 为 trace id，把 `capabilityRuns` 映射成检索 span（缺失时按 `plannedCapabilities` 与 `completedCapabilities` 推导 `success/unavailable`），把 `report` 交给 `buildResearchTraceBatch`，再用 `scoresFromResearchReport` 回写同一 trace 并持久化关联。评测实验内部的 `traceRun` 则走第三条并行支路：当 backend 是 `LangfuseEvaluationBackend` 时直接 `exportAgentRun` 并携带 `runKind: 'evaluation'`、`goldCaseId`、`datasetId`、回读确认的 `model/provider`；否则退回 `TraceCorrelationService` 的窗口反查。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1557-L1613), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L774-L830)

最后是消费侧。UI 的 `TraceInspector` 直接渲染 `traceRef` 的四个字段（backend、traceId、threadId、url），并在存在 url 时给出外部跳转——注意该动作的 i18n 文案是"在 LangSmith 中打开"，而实际目标取自 `traceRef.url`，因此 Langfuse trace 也能复用同一入口。

Sources: [TraceInspector.tsx](../../packages/ui/src/components/trace/TraceInspector.tsx#L85-L120), [TraceInspector.tsx](../../packages/ui/src/components/trace/TraceInspector.tsx#L318-L330), [trace.ts](../../packages/i18n/src/locales/zh-CN/trace.ts#L73-L83)

## 验证体系与运维排错

这条链路的测试是按"分层断言"组织的：协议与拓扑在导出器测试里断言事件名，隐私在不变量层面断言"序列化结果不含原始值"，开关在调用点层面断言"helper 与 backend 看到同一个值"，失败隔离在 mock server 层面断言"5xx 不抛错"。这种分层让每类回归都能落到唯一文件，而不是挤在一个集成测试里。

| 关注点 | 测试文件 | 关键断言 |
| --- | --- | --- |
| trace 拓扑（Agent / Research） | `langfuse.test.ts` | 多 span 而非单 generation；`retrieval.*`、`research.synthesis`、`research.report` 均存在 |
| `minimal` 无载荷 | `langfuse.test.ts` | 所有事件 `input`/`output` 均为 `undefined` |
| tags / 凭据解析 | `langfuse.test.ts` | `gold_case:`、`dataset:x@v1`；JSON 与 `pk|sk` 双格式 |
| 开关语义 | `tracing-flag.test.ts` | 全部真值拼写一致；设置优先于 `LANGFUSE_TRACING=0` |
| 三级脱敏 | `redactor.test.ts` | minimal 丢 args/result/trace；standard 摘要化 portfolio；full 仍脱敏凭据 |
| 端到端结算 + 关联 | `observability.test.ts` | 脱敏 run 落盘 + 关联写入；后端失败降级不抛错 |
| 真实进程 + 真远端 | `trace-smoke.mjs` | 扩展无加载错误；存在 `thread_id === sessionId` 的 run |
| 真实导出器 + 可 mock 远端 | `eval:langfuse` | span 名单、score 名单、live SEC 检索、artifact 落盘 |

Sources: [langfuse.test.ts](../../packages/shared/src/evaluation/langfuse/langfuse.test.ts#L232-L300), [tracing-flag.test.ts](../../packages/shared/src/evaluation/langfuse/langfuse.test.ts#L17-L47), [redactor.test.ts](../../packages/shared/src/evaluation/redactor.test.ts#L20-L57), [observability.test.ts](../../packages/shared/src/evaluation/observability.test.ts#L57-L107), [langfuse-live.ts](../../scripts/eval/langfuse-live.ts#L130-L165)

```sh
bun test packages/shared/src/evaluation/langfuse/langfuse.test.ts
bun test packages/shared/src/evaluation/redactor.test.ts
bun run scripts/eval/trace-smoke.mjs   # Pi 进程 + 扩展加载 + thread_id 反查
bun run eval:langfuse                  # 无凭据时自动起本地 mock ingestion
bun scripts/eval/screenshot-langfuse-settings.ts   # 重生成设置页截图
```

`eval:langfuse` 的设计值得单独一提：它始终跑生产 `ResearchRunner`，若 `LANGFUSE_PUBLIC_KEY/SECRET_KEY` 存在则打到该 host，否则在本地起一个 mock ingestion API 并捕获批次，同时附带一次真实的 SEC 检索作为 retrieval span——因此这个"smoke"既不是纯 fixture，也不会在无凭据的机器上失败。产物写入 `artifacts/langfuse-live-last.json`，包含 traceId、traceUrl、health、score 列表与 span 名单。

Sources: [langfuse-live.ts](../../scripts/eval/langfuse-live.ts#L1-L55), [langfuse-live.ts](../../scripts/eval/langfuse-live.ts#L136-L169)

| 症状 | 最可能原因 | 检查点 |
| --- | --- | --- |
| 开关已开但完全没有 trace | 凭据缺失，后端退化为 Noop | 设置页 Langfuse 卡片徽标；主进程日志"credentials are missing" |
| Langfuse 有 trace 但 UI 里没有链接 | ingest 成功但 `traceRef` 未落盘，或 trace id 为空 | `EvaluationStore` 的 traceLink；`lastErrorDetails` |
| `LANGFUSE_TRACING=TRUE` 行为不一致 | 旧版本重复解析 env（已在 `resolve.ts` 收敛） | 升级后跑 `tracing-flag.test.ts` |
| LangSmith 关联恒为 `none` | 时间窗内无匹配 run，或 `threadId` 未取到 | 会话的 `runtimeSessionId`；扩展是否真的加载（stderr） |
| `standard` 下仍看到持仓数字 | 工具名未被 `isPortfolioToolName` 命中，或导出走了 `full` | 工具 id 命名；`settings.privacyLevel` |
| 401 / 403 | key 失效或项目无权 | `testLangfuseConnection` / `testEvaluationConnection` 的 message |
| 导出超时但运行正常 | 10s 超时或远端不可达（预期行为） | `lastErrorDetails` 含 `timed out` |

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1440-L1485), [client.ts](../../packages/shared/src/evaluation/langfuse/client.ts#L128-L159), [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L42-L58), [resolve.ts](../../packages/shared/src/evaluation/langfuse/resolve.ts#L20-L30)

改动这条链路时应守住的三条不变量：**脱敏在导出之前且只在本机发生**（不依赖远端补救）；**任何 backend 调用都不得抛出到 Agent 路径**；**env 只承载应用级配置，运行级语义必须由关联服务或快照携带**。违反任一条都会让"可观测性"变成"可用性风险"。

Sources: [redactor.ts](../../packages/shared/src/evaluation/redactor.ts#L1-L14), [backend.ts](../../packages/shared/src/evaluation/backend.ts#L1-L10), [correlation.ts](../../packages/shared/src/evaluation/correlation.ts#L1-L11)

后续建议按依赖顺序阅读：想看这些 trace 如何被评测利用，读 [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md)；想了解分数如何进入回归门槛，读 [评测 CI 策略：Fixture 门槛与夜间全量运行](22-ping-ce-ci-ce-lue-fixture-men-jian-yu-ye-jian-quan-liang-yun-xing.md)；想确认凭据存储与 IPC 边界的实现，读 [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md) 与 [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md)。