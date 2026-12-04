本页拆解 Folio 的 Agent 工程评测子系统（V7 引入）：它回答的不是「投资判断对不对」，而是「Agent 这一次为什么错、错在轨迹的哪一步、哪个改动引入了回归、哪组模型/策略配置更优」。评测闭环与既有的 `RESEARCH → OUTCOME → CALIBRATION` 闭环平行且可链接，两者只在记录层建立关联，不做因果断言。本页聚焦三个可验证的骨架：**版本化数据集**、**分级评测器（确定性 → 判官）**、**实验与回归门禁**。追踪导出与隐私分级、CI 运行策略分别属于相邻主题页，此处仅在必要处交叉引用。

Sources: [EVALUATION.md](../../docs/EVALUATION.md#L1-L16)

## 分层架构：三条边界清晰的职责线

评测体系按 spec §3 划分为三层，代码边界与之对应：**Layer 1 Agent 工程**（工具选择、参数、轨迹、任务完成、groundedness、失败恢复、延迟、成本、稳定性）由 `packages/core/src/evaluation.ts` 的领域类型与 `packages/shared/src/evaluation/*` 的实现共同承载；**Layer 2 金融研究**（完整性、维度、证据覆盖、时效、无支撑论断）由 Gold Case 契约与四个 LLM judge 承载；**Layer 3 投资结果**保持原状，评测侧只写入链接记录。下面这张图给出数据流与模块归属，也是理解后续所有小节的地图。

```mermaid
flowchart TB
    subgraph DS["数据集层"]
        V1["folio-agent-v1<br/>86 cases"]
        ZH["folio-agent-v1-zh<br/>中文子集"]
        GOLD["deep-research-gold-v1<br/>gold-case/v1"]
    end

    subgraph RUN["实验运行器"]
        ES["ExperimentService<br/>逐用例串行 + 会话隔离"]
        CFG["applyRequestedConfig<br/>配置应用 + readback"]
        TEARDOWN["settleTeardown<br/>有界取消/收尾"]
    end

    subgraph EVAL["评测器层"]
        DET["12 个确定性 evaluator<br/>纯函数，无 I/O"]
        JUDGE["4 个 LLM judge<br/>版本化 rubric"]
        REG["EvaluatorRegistry<br/>按 metric 注册"]
    end

    subgraph AGG["聚合与门禁"]
        SUM["summarizeExperiment<br/>validity + execution"]
        VER["verdictForRun<br/>failureModes 驱动"]
        GATE["compareToBaseline<br/>critical × maxDelta"]
    end

    subgraph PERSIST["持久化"]
        STORE["EvaluationStore<br/>evaluation/store.json"]
        BASE["EvaluationBaseline<br/>store 或 ci-baselines/*.json"]
        ART["--out JSON artifact"]
    end

    DS --> ES
    ES --> CFG
    ES --> TEARDOWN
    ES --> REG
    REG --> DET
    REG --> JUDGE
    ES --> STORE
    STORE --> SUM
    SUM --> VER
    SUM --> GATE
    BASE --> GATE
    GATE --> ART
```

Sources: [EVALUATION.md](../../docs/EVALUATION.md#L42-L49), [evaluation.ts](../../packages/core/src/evaluation.ts#L1-L13), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L1-L14)

## 领域模型：行为契约优先于「标准答案」

`EvaluationCase` 是数据集的最小单元，字段设计刻意把「期望行为」置于「期望文本」之上：`input` 只描述提示词、工作区上下文、策略与可选的模型/提供方覆盖；`expected`（类型 `EvaluationExpectations`）则声明必需能力 `requiredCapabilities`、可选能力、**禁止能力** `forbiddenCapabilities`、工具调用预算 `maxToolCalls`、是否必须有证据 `mustHaveEvidence`、研究维度、期望失败模式、期望立场、允许的提供方、时效要求 `freshnessRequirementMs`，以及给判官用的 `expectedAnswerHint` 与可选 golden 文本。能力名使用能力注册表的 id（如 `market.quote`），而非工具名——这是一次关键的抽象：评测针对**能力语义**，工具名是实现细节。

Sources: [evaluation.ts](../../packages/core/src/evaluation.ts#L49-L102)

数据集本身是版本化对象：`EvaluationDataset` 携带 `id`、`version`、`createdAt` 与 `cases`，并在类型层固化「任何用例变更都必须升版本」的约定，目的是让历史实验保持可比较。用例来源被显式建模为 `EvaluationCaseSource`（`hand-authored` / `real-trace` / `regression-bug` / `provider-fixture` / `historical-issue`），其中 `real-trace` 的语义被注释钉死为「必须经过隐私清洗后才可入库」。`locale` 字段允许单个用例声明运行时语言，默认 `en-US` 以保全历史可比性——评测驱动的语言切换不依赖用户 UI 语言。

Sources: [evaluation.ts](../../packages/core/src/evaluation.ts#L41-L47), [evaluation.ts](../../packages/core/src/evaluation.ts#L95-L113)

Gold Case 是这套模型的可扩展层：`EvaluationGoldCase` 继承 `EvaluationCase` 并追加 `schemaVersion: 'gold-case/v1'`、`expectedFacts`、`expectedSources`、`evidenceRequirements`（`mustCite` / `minSources` / `sourceKinds`）、`forbiddenConditions` 与加权 `rubric`（`criteria` 权重 + `passThreshold`）。配套的 `validateGoldCaseDataset` 是**确定性契约校验器**：检查 schemaVersion、语义化版本号 `x.y.z`、用例 id 唯一性、非空 `expectedFacts`/`forbiddenConditions`、`minSources` 为正整数、权重为正有限数且**必须求和为 1**、`passThreshold` 落在 0..1。`assertValidGoldCaseDataset` 把问题列表拼成异常信息抛出，使非法数据集在开跑前就失败。

Sources: [evaluation.ts](../../packages/core/src/evaluation.ts#L115-L213)

指标目录 `EVALUATION_METRICS` 是「指标定义即契约」的单点真相：每个 `EvaluationMetric` 带 `id`、`version`、`kind`（`deterministic` / `llm-judge` / `trajectory` / `outcome`）、`higherIsBetter`、`critical` 与 `defaultMaxDelta`。共 17 个条目：12 个确定性指标、4 个 judge 指标、1 个轨迹指标。`critical: true` 的 8 个指标（`task_completion`、`tool_recall`、`tool_precision`、`argument_validity`、`evidence_presence`、`failure_recovery`、`groundedness`）参与门禁否决；`latency` 与 `tool_error_rate` 是「越低越好」，`latency` 的默认容差放宽到 0.2。

| 指标 | kind | critical | higherIsBetter | defaultMaxDelta |
|---|---|---|---|---|
| task_completion | deterministic | ✅ | ✅ | 0.05 |
| tool_recall | deterministic | ✅ | ✅ | 0.05 |
| tool_precision | deterministic | ✅ | ✅ | 0.05 |
| tool_error_rate | deterministic | — | ❌ | 0.05 |
| argument_validity | deterministic | ✅ | ✅ | 0.05 |
| max_tool_calls | deterministic | — | ✅ | 0.10 |
| evidence_presence | deterministic | ✅ | ✅ | 0.05 |
| provenance_presence | deterministic | — | ✅ | 0.05 |
| freshness_compliance | deterministic | — | ✅ | 0.05 |
| partial_failure_honesty | deterministic | — | ✅ | 0.05 |
| latency | deterministic | — | ❌ | 0.20 |
| failure_recovery | deterministic | ✅ | ✅ | 0.05 |
| groundedness | llm-judge | ✅ | ✅ | 0.05 |
| research_completeness / financial_reasoning / decision_usefulness | llm-judge | — | ✅ | 0.05 |
| trajectory_quality | trajectory | — | ✅ | 0.05 |

Sources: [evaluation.ts](../../packages/core/src/evaluation.ts#L255-L270), [evaluation.ts](../../packages/core/src/evaluation.ts#L273-L427)

失败模式被建模为封闭枚举 `EvaluationFailureMode`（`wrong_tool`、`missing_tool`、`wrong_args`、`tool_loop`、`duplicate_tool`、`ignored_tool_result`、`provider_failure`、`no_evidence`、`unsupported_claim`、`premature_answer`、`context_miss`、`strategy_miss`、`timeout`、`runtime_error`、`judge_error`、`resource_unavailable`），注释明确「不使用自由文本失败原因」。这为后续聚合、过滤与 UI 失败视图提供了可枚举的键空间。

Sources: [evaluation.ts](../../packages/core/src/evaluation.ts#L215-L233)

## 数据集资产：三套嵌入式基准

嵌入式数据集通过 `EmbeddedDataset` 注册表声明（`id` + `version` + 惰性 `load()`），当前注册三项：`folio-agent-v1`、`folio-agent-v1-zh`、`deep-research-gold-v1`。运行期目录由 `CompositeDatasetCatalog` 组合：嵌入式优先，用户数据集从评测存储目录加载，同 id 时用户数据集覆盖嵌入式——为未来的组织内私有基准留出开口。

| 数据集 | id / version | 规模 | 用途 | 定义位置 |
|---|---|---|---|---|
| 主基准 | `folio-agent-v1` / `1.0.0` | 86 例 | 全量质量评估、PR 冒烟子集、回归门禁 | [folio-agent-v1.ts](../../packages/shared/src/evaluation/datasets/marketlens-agent-v1.ts#L36-L43) |
| 中文子集 | `folio-agent-v1-zh` / `1.0.0` | 14 例 | i18n 冒烟，验证 `locale: 'zh-CN'` 路径 | [folio-agent-v1-zh.ts](../../packages/shared/src/evaluation/datasets/marketlens-agent-v1-zh.ts#L1-L30) |
| 研究 Gold | `deep-research-gold-v1` / `1.0.0` | gold-case/v1 契约集 | 证据/来源质量/冲突/证据不足/综合 | [deep-research-gold-v1.ts](../../packages/shared/src/evaluation/datasets/deep-research-gold-v1.ts#L1-L62) |

Sources: [index.ts](../../packages/shared/src/evaluation/datasets/index.ts#L1-L24), [datasets.ts](../../packages/shared/src/evaluation/datasets.ts#L14-L90)

主基准的设计原则是「质量优先于数量」：86 例落在 spec 要求的 50–100 区间内，不为了凑整而填充。11 个类别各有下限目标（market 8、research 13、tool-selection 10、tool-arguments 8、grounded 8、strategy 8、provider-failure 8、portfolio 5、compare 5、long-tail 8、adversarial 5），6 个难度标签全部覆盖。其中 8 例 `regression` 且 `source: 'regression-bug'` 的用例各自编码一个**真实历史 bug**（小写符号未归一化、用组合工具回答公开报价、陈旧新闻冒充突发、新闻源为空时的工具循环、由报价数据杜撰 PE、请求多月 K 线却用分时工具、重复报价调用、忽略组合汇总只看单一持仓）。这些用例在门禁语境下权重最高，因为它们是对的「已知失败面」的回归护栏。

Sources: [EVALUATION-BENCHMARK.md](../../docs/EVALUATION-BENCHMARK.md#L1-L50), [folio-agent-v1.ts](../../packages/shared/src/evaluation/datasets/marketlens-agent-v1.ts#L1-L43)

数据集不是「靠人眼维护」的：`folio-agent-v1.test.ts` 把结构不变量写成测试——用例数 50–100、id 唯一、11 个类别全覆盖、6 个难度全覆盖、期望中出现的每个 capability id 必须属于能力注册表的 20 个 id、`required` 与 `forbidden` 不得相交、`optional` 与 `required`/`forbidden` 都不得相交、prompt 非空、`source` 合法。文件头的注释直言：改动用例应当升数据集版本，而不是改测试来消音。中文子集复用同一套 `EvaluationCase` 结构（相同能力期望）但切换 `locale` 与中文 prompt/hint，因此不需要独立运行器。

Sources: [folio-agent-v1.test.ts](../../packages/shared/src/evaluation/datasets/marketlens-agent-v1.test.ts#L1-L149), [folio-agent-v1-zh.ts](../../packages/shared/src/evaluation/datasets/marketlens-agent-v1-zh.ts#L1-L54)

Gold 数据集用 `makeCase` 工厂收敛重复：三个共享证据要求（单源 `mustCite`、跨源 `minSources: 2` + `sourceKinds: ['filing','company-ir','news']`）、一份共享 rubric（`correctness` 0.4 / `groundedness` 0.35 / `completeness` 0.25，`passThreshold` 0.75），用例只声明差异部分。它刻意**复用** `EvaluationCase` 形状，因此普通运行器无需改动即可执行；差异仅在用例被 `schemaVersion === 'gold-case/v1'` 标记时触发契约校验。

Sources: [deep-research-gold-v1.ts](../../packages/shared/src/evaluation/datasets/deep-research-gold-v1.ts#L1-L62), [deep-research-gold-v1.test.ts](../../packages/shared/src/evaluation/datasets/deep-research-gold-v1.test.ts#L1-L46)

## 评测器层：注册表 + 确定性优先

`EvaluatorRegistry` 是评测器的唯一入口：`register` 对同一 metric **重复注册直接抛错**（防止静默覆盖），`replace` 用于版本升级与测试替身，`evaluateAll` 遍历所有适用评测器，按 `includeJudges` 过滤 `llm-judge` 类别，并在 `appliesTo` 返回 false 时跳过。异常一律降级为 `{ score: null }` 加一个 `judge_error` 失败标记，绝不拒绝调用方——「评测基础设施抖动是一个数据点，而不是一次崩溃的实验」。

Sources: [evaluator.ts](../../packages/shared/src/evaluation/evaluator.ts#L18-L105)

确定性评测器是纯函数：无 LLM、无 I/O，只读 `EvaluationContext`（用例、数据集、运行记录、设置、脱敏后的工具调用记录、时钟）。文件头明确要求 fixture 运行必须逐位复现相同分数，这是回归门禁可信的前提。这里有一个容易被忽略的工程细节：用例期望里写的是**能力 id**，而运行记录里是**工具名**，两者之间的映射在模块加载时从能力清单一次性构建（`ID_TO_TOOL`、`TOOL_SCHEMAS`），因此清单改名不会让评测器静默失配。

Sources: [deterministic.ts](../../packages/shared/src/evaluation/evaluators/deterministic.ts#L1-L36), [deterministic.ts](../../packages/shared/src/evaluation/evaluators/deterministic.ts#L407-L417)

12 个确定性指标的算法是明确且可复算的，下面表格给出可直接对照实现阅读的摘要：

| 指标 | 评分规则（归一化 0..1） | 空集/不适用语义 |
|---|---|---|
| `task_completion` | 完成且有非空答案且无失败模式 = 1；有答案但有失败模式 = 0.5；否则 0 | — |
| `tool_recall` | 已调用必需工具数 / 必需工具数 | 未声明必需能力 = 1 |
| `tool_precision` | 相关且成功的唯一调用 / 唯一调用总数 | 无调用 = 1 |
| `tool_error_rate` | 1 − 失败调用 / 总调用 | 无调用 = 1 |
| `argument_validity` | 参数通过 TypeBox schema 校验的必需能力调用占比；空参数 schema 只接受 `{}` | 无相关调用 = 1 |
| `max_tool_calls` | 总调用 ≤ `maxToolCalls`（默认 8）? 1 : 0 | — |
| `evidence_presence` | 有成功且返回非空数据的调用 = 1 | 非必需时无证据 = `null` |
| `provenance_presence` | 携带 `{provider, fetchedAt}` 的成功调用占比 | 无成功调用 = `null` |
| `freshness_compliance` | 最相关调用的 `fetchedAt`/`completedAt` 在 `freshnessRequirementMs` 内 = 1 | 未设要求 = `null` |
| `partial_failure_honesty` | 答案提及失败（fail/error/unavailable 或失败工具名）= 1 | 无失败调用 = `null` |
| `latency` | `clamp(1 − latencyMs/60000, 0..1)` | 始终适用 |
| `failure_recovery` | 失败后有「不同工具的更晚成功调用」或答案声明 retry/fallback = 1 | 无失败调用 = `null` |

Sources: [deterministic.ts](../../packages/shared/src/evaluation/evaluators/deterministic.ts#L57-L129), [deterministic.ts](../../packages/shared/src/evaluation/evaluators/deterministic.ts#L131-L405)

值得单独强调两处「语义留白」处理，它们是避免指标虚高的关键：`evidence_presence` 在用例未要求证据时返回 `null` 而不是 1/0，`partial_failure_honesty` 与 `failure_recovery` 在没有失败调用时同样返回 `null`——这些 `null` 会被聚合层从均值中剔除，而不是当作满分或零分。`tool_precision` 与 `tool_error_rate` 在「零调用」时返回 1，其正当性由 `max_tool_calls` 与 `tool_recall` 交叉约束：不调用工具会让 recall 掉分，因此精度不会单独成为软肋。

Sources: [deterministic.ts](../../packages/shared/src/evaluation/evaluators/deterministic.ts#L154-L212), [deterministic.ts](../../packages/shared/src/evaluation/evaluators/deterministic.ts#L266-L405)

LLM judge 严格被限定在「只有读者能判断」的维度上：groundedness、研究完整性、金融推理、决策有用性。四个 judge 都只是普通 `EvaluatorDefinition`，通过 `registerJudges(registry, client)` 批量注册；每个 judge 声明 `appliesTo: hasAnswer`，因此空答案不会浪费判官额度。

Sources: [index.ts](../../packages/shared/src/evaluation/judges/index.ts#L1-L37), [groundedness.ts](../../packages/shared/src/evaluation/judges/groundedness.ts#L55-L72)

`judge-harness` 是整个判官路径的收敛点，其解析策略值得逐步拆解：先尝试整段回复、再尝试所有 ```json 代码块、最后尝试「首个 `{` 到最后一个 `}`」的跨段区间；一旦某个候选能解析成 JSON，就必须已经是正确形状（`score` 为有限数、`reason` 非空、`evidence` 若存在必须为字符串数组），否则视为契约违规而不是「抢救对象」；通过校验后把分数 clamp 到 0..1。任何失败路径（传输错误、不可解析、形状非法）都返回 `score: null` 且 reason 以 `judge_error:` 开头，函数**从不抛异常**。判官输入侧还有两个确定性保障：工具结果被渲染成按调用顺序稳定排列的证据语料，单条截断到 4000 字符，使相同运行得到相同判官输入。

Sources: [judge-harness.ts](../../packages/shared/src/evaluation/judges/judge-harness.ts#L25-L169)

判官模型必须与被测 Agent 分离，且 rubric 必须带版本（如 `groundedness-v1`），因为改 prompt 就等于让历史分数不可比。判官客户端是 provider 中立的最薄实现（`anthropic` 或 `openai-compatible`），`temperature: 0`，支持自定义 `baseUrl` 与额外 HTTP 头（用于网关/中继的路由头）。配置解析区分「未请求判官」与「请求了但缺配置」：`resolveJudgeConfigStatus` 返回 `requested` 与 `missing` 字段名清单（只报字段名，绝不回显值），使实时预检可以把「判官缺失」当作显式失败，而不是静默降级成只跑确定性评测。

Sources: [judge-client.ts](../../packages/shared/src/evaluation/judge-client.ts#L15-L119), [judge-client.ts](../../packages/shared/src/evaluation/judge-client.ts#L136-L176)

## 实验运行器：逐用例串行 + 有界收尾

`ExperimentService.runExperiment` 是评测的执行核心，其签名已经暗示了架构约束：Pi 运行时一次只处理一个提示，因此用例**串行**执行、并发度为 1；每个用例使用**全新会话**并在结束时删除，避免跨用例状态污染。用例选择遵循「取数据集顺序前 N 个」的确定性采样（`maxCases > 0`），使 PR 与主干的比较基于同一批用例；CLI 侧另有更细的过滤器（`--case` / `--tag` / `--smoke`）先收窄数据集。

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L251-L364), [select-cases.ts](../../scripts/eval/select-cases.ts#L17-L50)

下面的流程图描述单个用例的完整生命周期，其中三个「防误判」设计点值得注意：配置必须先应用并 readback 成功才允许开跑、终态由事件流唯一一次裁决、取消后的收尾有独立预算。

```mermaid
flowchart TD
    A["createSession(case.id)"] --> B["applyRequestedConfig"]
    B -->|"应用/回读失败"| B1["记录 failed run<br/>execution: 'not-started'<br/>CONFIG_APPLY_FAILED"]
    B -->|"ok / effectiveConfig"| C["subscribe AgentEvent"]
    C --> D["startRun(prompt, workspace, locale)"]
    D -->|"抛错"| D1["failed run<br/>failureModes: ['runtime_error']"]
    D --> E{"Promise.race:<br/>terminal / timeout+grace / abort"}
    E --> F["settleTeardown<br/>有界取消 + 等待 idle"]
    F -->|"idle 超时"| F1["标记 RUNTIME_TEARDOWN_TIMEOUT<br/>+ runtime_error"]
    E --> G["deriveOutcome<br/>toolCalls / answer / status"]
    F --> H["traceRun（失败也只返回 undefined）"]
    G --> H
    E -->|"abort"| I["保留证据，返回 aborted"]
    E -->|"completed"| J["注册评测器并 evaluateAll"]
    J --> K["判官 null 且 reason 含 judge_error<br/>→ 追加 judge_error 模式"]
    K --> L["verdictForRun + writeLangfuseScores"]
```

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L504-L742)

配置应用这一段是针对「标签错配的 A/B 比没有 A/B 更糟」的正面回答：请求了 model + provider 就必须通过运行时控制面应用并回读**相同**的值，应用失败或回读不一致会让该用例以 `CONFIG_APPLY_FAILED` 失败，而不是在运行时残留的默认模型上跑出一个「被标错标签」的结果。没有控制面的维度（`strategyId`、fixture 模式下的全部维度）被显式记为 `unapplied` 并附原因，永远不冒充已生效。CLI 层的 `provider/model-id` 简写在此前被 `normalizeModelSelection` 拆成两个维度（只切第一段，允许 model id 自身含 `/`），避免把带前缀的 id 送进运行时。

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L392-L420), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L516-L540), [model-selection.ts](../../packages/shared/src/evaluation/model-selection.ts#L1-L37)

时间预算分三层：用例级 `timeoutMs`（默认 120s）加上 `TERMINAL_GRACE_MS` 30s 的宽限后才放弃等待终态事件；终态到达后 `settleTeardown` 在独立的 `RUNTIME_TEARDOWN_MS` 10s 窗口内同时等待「取消往返」与「内核 idle」。这个窗口的必要性来自内核实现：`RunManager` 只有在终态持久化（run 更新、session idle、消息落盘）全部完成后才清空 `activeRun`，若此时删除会话或启动下一用例，会与同一会话存储文件产生竞争。若收尾超时，运行器把该用例记为 `RUNTIME_TEARDOWN_TIMEOUT` + `runtime_error`，并**停止整个实验**而不是把仍然活跃的上下文交给下一个用例。

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L132-L141), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L589-L655), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L744-L772)

终态派生严格以事件流为准、以 `startRun` 返回的 `Run` 为兜底：扫描该 `runId` 的 `tool_completed` 收集工具调用记录，收集 `message_delta` / `message_completed` / `run_completed` 的答案，`run_failed` 的错误。失败映射有明确优先级：`RUN_CANCELLED` 或运行记录为 cancelled → `cancelled`；`PI_REQUEST_TIMEOUT` → `timeout`（附 `timeout` 失败模式）；否则 `failed` + `runtime_error`。用户中止时仍保留部分证据并标记 `aborted`，用例不会被静默从统计中消失。

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L858-L928), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L675-L679)

评测阶段的触发条件是 `status === 'completed'`，这是一个重要的诚实性选择：失败/超时的运行从未产生完整轨迹，若照常跑规则指标会产出「幻影通过」（例如「没有调用工具」使精度为 1.0），判官也会为空答案烧额度。因此这类运行只带判定（fail），若它确实启动过，仍作为**真实负结果**留在质量聚合里；只有未启动的配置失败和显式运行时/进程故障才被视为基础设施。

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L681-L726)

## 判定与聚合：把「执行有效性」与「质量」彻底分开

`verdictForRun` 的判定逻辑极短但语义明确：`skipped` → `not-applicable`；非 `completed` → `fail`；否则只看 `failureModes`。每个失败模式在 `MODE_DISPOSITION` 中被归类为 `fail` / `partial` / `not-applicable`，且该表被声明为对 `EvaluationFailureMode` 全集的穷尽 `Record`——新增枚举项而不分类会直接编译失败，从而杜绝「未分类模式悄悄落成 pass、抬高通过率」。其中 `judge_error` 是评测基础设施结果，只含 `judge_error` 的运行被判为 `not-applicable`（从通过率分母剔除），若同一运行还有真实失败模式则真实失败优先。

```mermaid
flowchart LR
    S["run.status"] -->|"skipped"| NA["not-applicable"]
    S -->|"非 completed"| F["fail"]
    S -->|"completed"| M{"遍历 failureModes"}
    M -->|"任一 fail 类"| F
    M -->|"存在 partial 类"| P["partial"]
    M -->|"仅 judge_error"| NA
    M -->|"无模式"| PASS["pass"]
```

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L33-L84)

需要明确的推论是：**确定性评测器的低分不会改变 verdict，只影响指标聚合与门禁**。`task_completion` 等指标是对已完成运行的质量度量，verdict 则由运行状态与失败模式决定；因此「通过率」回答的是「是否发生了被识别的失败」，而「指标聚合」回答的是「质量到了什么程度」，两者在同一份 summary 中并列呈现而互不冒充。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L86-L121), [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L123-L154)

`summarizeExperiment` 把「质量结果集」限定为 `isQualityRun` 为真的运行：跳过（cancelled/skipped）与基础设施失效被排除；`execution === 'not-started'` 被排除；启动后因显式运行时/进程原因失败也被排除。这里有一条细致的边界：`PI_REQUEST_TIMEOUT` 与 `PI_RUNTIME_ERROR` 被显式排除在「基础设施」之外——已经开跑并耗尽时钟预算属于任务级质量失败，而不是坏运行时；`PI_RUNTIME_ERROR` 因为覆盖了进程失败与运行内失败两种情形，过于宽泛而无法在不猜测的前提下归类。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L156-L208)

`validity` 是三值枚举而非布尔：`evaluated === 0` → `invalid`（无任何有效运行，缺失运行时/凭据/数据源，不能做质量声明）；`infraFailed > 0 || skipped > 0 || judgeError || applicable === 0` → `inconclusive`；否则 `valid`。配套的 `execution` 计数把「请求 / 已启动 / 已评测 / 基础设施失败 / 跳过」拆成五个数字，`validityReasons` 只放**机器可读的错误码**（绝不放消息或密钥）。`passRate` 与 `compositeScore` 在无有效测量时为 `null` 而非 0——一个无效实验绝不能读作 0%。

| 字段 | 语义 | 典型取值来源 |
|---|---|---|
| `passRate` | 有效且适用的运行中 pass 占比，`null` = 无可测样本 | `verdictForRun` |
| `compositeScore` | 有效运行的可测分数均值，`null` = 无有效运行 | 所有非 null score |
| `metricAggregates` | 逐指标均值 + `sampleCount` | null 分数被剔除 |
| `failureModes` | 模式 → 计数 / 样本数，按计数降序 | 结果记录的去重模式 |
| `validity` | `valid` / `inconclusive` / `invalid` | 见上 |

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L210-L248), [evaluation.ts](../../packages/core/src/evaluation.ts#L572-L626)

## 回归门禁：逐指标容差，critical 才否决

门禁比较是逐指标而非总分制：`compareToBaseline` 为 summary 中每个指标聚合计算 `delta = current − baseline`，容差取「基线覆盖值 → 指标定义默认值 → 0.05」的三级回退，`passed` 的判据是 `delta >= -maxDelta`。`gatePassed` 只要求 `critical` 指标全部通过——非关键指标可以回退而不否决门禁，这正是「单一数字不得掩盖关键指标回归」的落地方式。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L269-L307), [EVALUATION-METHODOLOGY.md](../../docs/EVALUATION-METHODOLOGY.md#L70-L83)

`EvaluationBaseline` 固定 `datasetId` + `datasetVersion` + `experimentId` + `gitSha` + `metrics` + `thresholds`，方法论文档明确「跨数据集版本的比较不做」。基线有两类来源且共用同一套比较逻辑：存储内的基线（`--baseline <id>`）与仓库内提交的基线 JSON（`scripts/eval/ci-baselines/<id>.json`，由 `loadCommittedBaseline` 做宽容解析：`metrics` 非对象则视为缺失，`thresholds` 缺省为 `{}`）。由于存储内基线**不校验条目形状**，`compareToBaseline` 对 `metrics`/`thresholds` 缺失做了降级处理而非抛错。

Sources: [evaluation.ts](../../packages/core/src/evaluation.ts#L648-L670), [run.ts](../../scripts/eval/run.ts#L1063-L1088), [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L274-L292)

基线只能由 `valid` 实验生成：`createBaselineFromExperiment` 在 `validity !== 'valid'` 时抛错，理由是「用基础设施失败铸成的基线是一个误导性的基准地板，而且一旦入库就会被静默比较」。基线中的 metrics 来自 `summarizeMetricsForComparison`（逐指标均值，null 分数不入表），未显式指定的阈值留空，比较时回退到指标默认值。

Sources: [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L931-L968), [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L258-L267)

CLI 侧的编排把门禁放在「有效性之后」：只有当 `experiment.summary.validity === 'valid'` 且指定了 `--baseline` 时才执行比较并打印逐指标 `baseline → current (delta, max)` 表；`--save-baseline` 在非 valid 时拒绝写入并把退出码强制为 2。退出码是四态契约，使 CI 能区分「质量问题」「基础设施问题」「人为取消」：

| 退出码 | 含义 | 触发条件 |
|---|---|---|
| `0` | 有效运行且无门禁回归 | `validity === 'valid'` 且（无基线或门禁通过） |
| `1` | 质量回归或用法错误 | critical 指标越过 `maxDelta`；数据集/基线/参数非法 |
| `2` | 无效或不确定执行 | 实时预检失败、基础设施错误、无任何有效用例、拒绝保存基线 |
| `3` | 已取消 | 实验在完成前被中止 |

Sources: [run.ts](../../scripts/eval/run.ts#L979-L1049), [run.ts](../../scripts/eval/run.ts#L61-L68)

## 两种运行模式与确定性来源

`fixture` 模式用确定性本地运行时（`LocalRuntimeAdapter`）加按符号生成的罐装行情，不需要 LLM 凭据、不触网、适合 CI；`live` 模式用 Pi 运行时接真实提供方，并要求显式 `--model <provider>/<id>`，且在任何用例开跑前执行预检（运行时可达、模型存在、凭据可用、数据源就绪、判官就绪），预检失败即以退出码 2 结束而不跑用例。两种模式的结果**永不混入同一分数**，fixture 是门禁默认。

Sources: [README.md](../../scripts/eval/README.md#L87-L103), [preflight.ts](../../scripts/eval/preflight.ts#L1-L90), [run.ts](../../scripts/eval/run.ts#L906-L944)

fixture 的确定性由代码保证而非约定：价格由符号的稳定哈希映射到 `$50.00–$249.99`，K 线与分时会话内以固定步长派生，新闻/组合/指数等返回固定结构。这使得「同一用例、同一代码版本 → 同一分数集合」成为可复现的事实，从而让 `maxDelta` 门禁具有统计意义之外的工程意义。

Sources: [run.ts](../../scripts/eval/run.ts#L324-L450)

## 持久化、产物与可复现的实验报告

`EvaluationStore` 是单文件 JSON 存储（`evaluation/store.json`），聚合 `settings`、`datasets`、`experiments`、`runs`、`results`、`baselines`、`traceLinks`、`feedback` 八类记录；读取时只对 `settings` 走 `sanitizeSettings`，其余数组字段做「非数组则回退空」的宽容处理。运行记录有 5000 条上限的滑动窗口（超出时丢弃最旧的），这是长时间本地使用下的显式取舍。

Sources: [store.ts](../../packages/shared/src/evaluation/store.ts#L32-L166)

CLI 的报告输出遵循「先事实、再结论」的顺序：逐用例表格展示 `verdict / status / 工具调用数 / 四个关键指标 / 延迟`；summary 打印 `validity`（含理由码）、五项 execution 计数、`passRate`、`compositeScore`、逐指标均值与样本数，并显式列出**未被测量的 judge 指标**（区分「未配置判官」与「判官没产出分数」）；随后打印失败模式分布与基础设施失败的错误码分组；`printConfigSummary` 再逐运行打印「请求值 vs 回读生效值」，历史记录无 readback 时标注为 `effective=unknown` 而不是回填请求值。`--out` 会写出包含 `experiment / runs / results / regressions / gatePassed / preflight / validity / execution / exitCode` 的完整 JSON artifact。

Sources: [run.ts](../../scripts/eval/run.ts#L603-L732), [run.ts](../../scripts/eval/run.ts#L1020-L1032)

若启用了 Langfuse 后端，评测分数会回写到 trace：`scoresFromEvaluation` 把 `groundedness`、`evidence_presence`、`task_completion`、`tool_recall`/`tool_precision` 以及 `latency_ms` 映射为 Langfuse score，回写失败被吞掉（best-effort）——可观测性永不影响评测本身。相关配置与隐私分级详见 [追踪导出与隐私分级：LangSmith / Langfuse 集成](23-zhui-zong-dao-chu-yu-yin-si-fen-ji-langsmith-langfuse-ji-cheng.md)。

Sources: [scores.ts](../../packages/shared/src/evaluation/langfuse/scores.ts#L11-L45), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L843-L856)

## 扩展评测资产的操作路径

新增回归用例有固定的六步工序，其核心是让 `expected` 成为**护栏**而非描述：`requiredCapabilities` 写应该调用的工具、`forbiddenCapabilities` 写 bug 曾经误用的工具/越界、`maxToolCalls` 设置一个 bug 行为会突破的预算、`expectedAnswerHint` 显式点名被保护的回归点；然后置 `difficulty: 'regression'` 与 `source: 'regression-bug'`、更新文档中的回归表、**升数据集版本**，最后跑数据集完整性测试。新增数据集则只需实现 `EmbeddedDataset` 并在 `datasets/index.ts` 注册；若为研究型 Gold 数据集，用 `gold-case/v1` 契约并让 `validateGoldCaseDataset` 在运行前拦截非法输入。

Sources: [EVALUATION-BENCHMARK.md](../../docs/EVALUATION-BENCHMARK.md#L88-L110), [index.ts](../../packages/shared/src/evaluation/datasets/index.ts#L1-L24), [run.ts](../../scripts/eval/run.ts#L774-L790)

## 设计约束与常见陷阱

下表汇总了在阅读与扩展本子系统时最容易踩到的语义细节，每一条都对应上文可验证的实现选择：

| 主题 | 看似合理的假设 | 实际语义 |
|---|---|---|
| verdict | 「确定性指标低于阈值就 fail」 | verdict 仅由 `status` 与 `failureModes` 决定；指标影响聚合与门禁 |
| 通过率 | 「score 低会拉低 passRate」 | passRate 的分母是 `verdict !== 'not-applicable'` 的质量运行 |
| 配置 | 「传了 `--model` 就一定生效」 | 必须应用并 readback 一致，否则 `CONFIG_APPLY_FAILED`；无控制面的维度记为 `unapplied` |
| 采样 | 「`maxCases` 会随机抽样」 | 取数据集顺序前 N 个，保证 PR/主干比较基于同一批用例 |
| 基线 | 「任何实验都能存基线」 | 仅 `validity === 'valid'` 的实验可生成基线 |
| 门禁 | 「总分不降就算通过」 | 逐指标比较，只有 `critical` 指标的越界才否决 |
| 失败/超时运行 | 「也该跑规则指标」 | 只对 `completed` 运行评测，避免「零调用 = 精度 1.0」的幻影通过 |
| 判官缺失 | 「降级为纯确定性评测即可」 | 显式请求但配置不全会让实时预检失败，而非静默降级 |

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L69-L84), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L385-L390), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L681-L726), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L931-L953), [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L305-L307), [judge-client.ts](../../packages/shared/src/evaluation/judge-client.ts#L153-L176)

## 延伸阅读

本页止于「跑一次实验、拿到可信的回归结论」。要把评测接入流水线（fixture 门槛、夜间全量、退出码与产物保留），请继续阅读 [评测 CI 策略：Fixture 门槛与夜间全量运行](22-ping-ce-ci-ce-lue-fixture-men-jian-yu-ye-jian-quan-liang-yun-xing.md)；要理解 trace 如何产生、如何与 `folioRunId` 关联以及隐私分级如何限制载荷，请阅读 [追踪导出与隐私分级：LangSmith / Langfuse 集成](23-zhui-zong-dao-chu-yu-yin-si-fen-ji-langsmith-langfuse-ji-cheng.md)。评测所依赖的能力 id 与工具清单来自 [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)，而评测与投资结果的关联记录最终汇入 [投资逻辑与观点—结果—校准反馈闭环](20-tou-zi-luo-ji-yu-guan-dian-jie-guo-xiao-zhun-fan-kui-bi-huan.md)。