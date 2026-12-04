本页解剖 Folio 中唯一的"事后真相"链路：一份研究报告如何被同时投影成**定性的投资逻辑**（`InvestmentThesis`）与**定量的研究观点**（`ResearchOpinion`），之后分别被"重估"与"评测"两条并行测量通道消费，最终折叠成技能/策略成绩单与**有界校准权重**。重点不在于列出字段，而在于说明这个闭环的每一段由谁触发、以什么为不可回溯的基准，以及闭环在何处**诚实地没有合拢**。

Sources: [thesis.ts](../../packages/core/src/thesis.ts#L1-L6), [outcome.ts](../../packages/core/src/outcome.ts#L1-L8), [calibration.ts](../../packages/core/src/calibration.ts#L1-L10)

## 一、闭环全景：三条记录、两个时间尺度

整个反馈回路围绕三类持久化记录展开：信念（thesis / opinion）、测量结果（impact / outcome）、以及派生的统计视图（performance / calibration）。前三者都落在磁盘上并带版本号，后两者是**纯函数产物**——`aggregate.ts` 与 `compute.ts` 明确声明自己是 read-only，"评测是 OutcomeEngine 的事，这里只度量已经记录的东西"。

Sources: [compute.ts](../../packages/shared/src/calibration/compute.ts#L13-L31), [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L10-L29)

```mermaid
flowchart TD
    R[ResearchReport 研究报告] -->|reportToThesis 纯映射| T[InvestmentThesis<br/>定性·可编辑]
    R -->|createOpinion 快照| O[ResearchOpinion<br/>定量·写一次]
    R -->|onReport 钩子| H[(ResearchReportRepository)]

    T -->|reEvaluate 取 7 项实时能力| E{ThesisImpactEvaluator}
    A[AlertTriggerEvent] -->|symbol 命中已有 thesis| E
    E -->|agent 或本地启发式| I[ThesisImpact<br/>unchanged/strengthened/<br/>weakened/invalidated]
    I --> T2[thesis 快照<br/>updatedAt=lastReviewedAt]

    O -->|到期 listDueOpinions| G[OutcomeEngine<br/>对比 K 线历史]
    G --> X[ResearchOutcome<br/>returnPercent/directionCorrect]

    X --> P[Performance 聚合<br/>技能·策略成绩单]
    X --> C[Calibration 有界权重<br/>0.75–1.25]
    P --> U[Settings › Performance]
    C --> U
    C -.权重不回灌.-> Z[Research Planner]
```

这张图的左右两半是同一个闭环的两个时间尺度：右半边（thesis 重估）由**事件驱动**，秒级或用户点击即时发生，产出叙述性判断；左半边（opinion 评测）由**期限驱动**，必须在 horizon 到期后才允许测量，产出可统计的数字。两者的分界线是：只有携带 `skillIds`/`strategyId` 血统的 `ResearchOpinion` 才可能进入成绩单与校准，`InvestmentThesis` 在类型上就没有这两个字段。

Sources: [thesis.ts](../../packages/core/src/thesis.ts#L10-L26), [outcome.ts](../../packages/core/src/outcome.ts#L14-L31), [compute.ts](../../packages/shared/src/calibration/compute.ts#L136-L158)

| 维度 | `InvestmentThesis` | `ResearchOpinion` |
|---|---|---|
| 语义 | "我此前相信什么"（durable belief） | "我们在某个时点断言什么"（timestamped claim） |
| 创建时机 | 用户显式"存为投资逻辑" | 报告落盘时自动快照 |
| 可变性 | 可编辑、可被重估快照覆盖 | 写一次，永不回填 |
| 归属分组 | 无（只有 symbol） | `skillIds` + 可选 `strategyId` |
| 测量方式 | Agent/启发式定性重估 | 确定性价格对比 |
| 结果记录 | `ThesisImpact`（按 thesis 追加） | `ResearchOutcome`（每 opinion 唯一） |

Sources: [thesis.ts](../../packages/core/src/thesis.ts#L10-L52), [outcome.ts](../../packages/core/src/outcome.ts#L14-L54), [opinions.ts](../../packages/shared/src/outcome/opinions.ts#L74-L100)

## 二、信念捕获：同一份报告的两个投影

两个投影都来自同一份 `ResearchReport`，但调用路径完全不同。观点是**隐式副作用**：`ResearchService` 的 `onReport` 钩子在报告完成后立刻调用 `outcomeService.createOpinionFromReport(report)`，再顺带保存 diff；投资逻辑则是**显式动作**，由 `thesis:saveFromReport` IPC 取出该 symbol 最新报告后交给 `ThesisService.saveFromReport`。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L404-L409), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L795-L812), [service.ts](../../packages/shared/src/thesis/service.ts#L63-L67)

`reportToThesis` 是一个纯函数：stance、summary、bull/bear、catalysts、risks 直接照搬报告，`evidenceRefs` 取**所有 section 证据的并集**，三个时间戳同置为 now——因此新建的 thesis 立即满足 `lastReviewedAt === updatedAt`，不会被"待复核"判定命中。这条纯映射没有任何推断成分，也没有把 `confidence` 带过去：投资逻辑是给人看的立场文档，不是概率断言。

Sources: [converter.ts](../../packages/shared/src/thesis/converter.ts#L31-L57), [todayAtoms.ts](../../packages/ui/src/atoms/todayAtoms.ts#L56-L60)

`createOpinion` 则刻意做了三件"可统计"的事：其一，`id` 由 `opinion-${report.id}` 确定性推导，重复落盘天然幂等；其二，从策略预设表反查技能血统（未知策略得到空数组，绝不猜测）；其三，抓取 entry 快照与数据时点。`extractEntryPrice` 的注释是全链路最诚实的一段文字——它承认报告里没有原始数值，只能从 `market.quote` 证据的 summary（形如 `[up] AAPL.US: $150.00`）里正则提取，而当下的 synthesizer 通常不按 capability 键命名 section，所以**大多数情况下返回 undefined**，后续由引擎回退到首根 K 线收盘价。

Sources: [opinions.ts](../../packages/shared/src/outcome/opinions.ts#L21-L46), [opinions.ts](../../packages/shared/src/outcome/opinions.ts#L74-L100)

## 三、不可回溯契约：为什么历史判断不能被改写

`ResearchOpinion` 被设计为写一次（write-once）：horizon 默认 `1m`，`entryPrice`/`provider`/`dataTimestamp` 在创建瞬间固化。`OutcomeEngine` 的注释把理由写死："后续评测读取 opinion，绝不读取（可能已变化的）报告"。这条契约是整条统计链路可信的前提——如果 entry 可以在评测时回填，任何历史成绩都能被事后修饰成正确。

Sources: [opinions.ts](../../packages/shared/src/outcome/opinions.ts#L4-L8), [outcome.ts](../../packages/core/src/outcome.ts#L25-L29), [opinions.ts](../../packages/shared/src/outcome/opinions.ts#L19-L19)

`ThesisImpact` 采用同样的思路但形式不同：它不修改历史，而是**追加**一条含"重估后 thesis 完整快照"的记录，同时把新快照写回 thesis 主体。因此 impact 历史本身就是一条可回放的判断演化时间线，旧 impact 中的 `thesis` 字段永远是当时的样子；而主体 thesis 只保留最新状态，通过 `updatedAt` 与索引排序暴露"最新"语义。

Sources: [thesis.ts](../../packages/core/src/thesis.ts#L35-L52), [service.ts](../../packages/shared/src/thesis/service.ts#L95-L118)

## 四、结果测量之一：OutcomeEngine 的确定性评测

`OutcomeEngine.evaluate` 是纯函数式的单条评测：输入 opinion 与 K 线数组，输出 `ResearchOutcome`。它处理了三处容易出错的边界。第一是时间单位——opinion 时间戳是 epoch ms，而 capability 层 K 线带 epoch **秒**，`barMs` 统一归一化，且对乱序 bar 防御性排序。第二是入场价解析顺序：优先 opinion 快照价，否则退到首根收盘价；若两者都不合法则记 `entry-unknown`。第三是出场价定义：horizon 结束时刻**或之前**的最后一根 bar 收盘价；如果一根 bar 都没到达 horizon 终点，说明数据窗口不覆盖承诺区间，直接记 `delisted` 而不是编造一个出场价。

Sources: [engine.ts](../../packages/shared/src/outcome/engine.ts#L107-L108), [engine.ts](../../packages/shared/src/outcome/engine.ts#L128-L200)

| `unable` 原因 | 触发条件 | 语义 |
|---|---|---|
| `entry-unknown` | 无历史数据且 opinion 无 entryPrice；或 entryPrice 非有限正数 | 连起点都无法确定 |
| `no-price-data` | 历史为空但存在 entryPrice | 有起点、无观测 |
| `delisted` | 历史非空但无任何 bar 落在 horizon 终点之前 | 数据窗口与承诺区间不相交 |

Sources: [engine.ts](../../packages/shared/src/outcome/engine.ts#L109-L126), [engine.ts](../../packages/shared/src/outcome/engine.ts#L148-L179)

方向正确性由版本化的期望模型决定：bullish 要求正收益、bearish 要求负收益，neutral 则"有界即正确"（`|returnPercent| ≤ 2.0%`），并在 horizon 内额外计算峰值回撤。每条 outcome 打上 `outcomeEngineVersion`，注释明确其目的——规则演进不得重写历史。`benchmarkReturn` 只在调用方真正拿到指数数据时附加，绝不伪造。

Sources: [engine.ts](../../packages/shared/src/outcome/engine.ts#L33-L34), [engine.ts](../../packages/shared/src/outcome/engine.ts#L55-L105), [outcome.ts](../../packages/core/src/outcome.ts#L46-L59)

编排层 `OutcomeService.evaluateDue` 有三条显式约定：没有注入 `historyFetcher` 时是**有文档声明的空操作**（"没有数据源就没有可评测的东西"）；一次调用内同一 symbol 的行情只取一次并缓存；逐条评测后立即落盘。生产环境注入的 fetcher 走 `market.kline` 能力（`period: '1d'`、`limit: 200`、20s 超时），失败或非 success 状态一律返回 `null`，交由引擎归入 `unable`。

Sources: [service.ts](../../packages/shared/src/outcome/service.ts#L42-L66), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2250-L2261)

到期判定在仓储层完成：`listDueOpinions` 过滤掉已有 outcome 的 opinion，并要求 `createdAt + horizonMs < now` **严格早于**当前时刻，结果按新到旧返回。这意味着评测天然幂等——已评测的 opinion 不会再进入待评测集合。

Sources: [repository.ts](../../packages/shared/src/outcome/repository.ts#L97-L108), [engine.ts](../../packages/shared/src/outcome/engine.ts#L26-L31)

## 五、结果测量之二：投资逻辑重估（ThesisImpact）

`ThesisService.reEvaluate` 是闭环中唯一同时接触"实时数据"与"历史判断"的方法。它的流水线是：取该 symbol 最新 thesis（索引按 `updatedAt` 降序，`[0]` 即最新）→ 并发抓取 7 项能力 → 组数据包与运行状态 → 交评估器判定 → 只用 `success` 运行构造证据 → 组装带新快照的 impact → **先追加 impact，再写回 thesis 主体**。

Sources: [service.ts](../../packages/shared/src/thesis/service.ts#L73-L119), [repository.ts](../../packages/shared/src/thesis/repository.ts#L85-L93)

```mermaid
sequenceDiagram
    participant UI as ThesisPanel / AlertEngine
    participant S as ThesisService
    participant E as CapabilityExecutor
    participant V as Evaluator
    participant R as ThesisRepository
    UI->>S: reEvaluate(symbol, trigger?)
    S->>R: getBySymbol(symbol) → [0]
    alt 无 thesis
        S-->>UI: THESIS_NOT_FOUND
    end
    S->>E: runAll(7 caps, concurrency=4, timeout=20s)
    Note over S: 未注册的能力补一条 unavailable 运行记录
    E-->>S: RunOutcome[]
    S->>V: evaluate({thesis, trigger, dataBundle, runs})
    V-->>S: {kind, summary, updatedThesis}
    S->>R: impactRepository.append(impact)
    S->>R: repository.save(snapshot)
    S-->>UI: ThesisImpact
```

抓取集合是硬编码的：`market.quote`、`research.news`、`company.ratings`、`company.earnings`、`company.financials`、`company.valuation`、`market.kline`，并发上限 4、单次超时 20s。关键设计是**缺席不静默**：注册表中缺失的能力会被补成一条 `status: 'unavailable'` 的运行记录并带上错误说明，因此 `runs` 永远完整反映"计划抓了什么、结果如何"。但它不会进入 `evidenceRefs`——证据只由成功运行生成，`claim` 统一写成 `Fresh <capabilityId> data`，`fetchedAt` 取 provider provenance。

Sources: [service.ts](../../packages/shared/src/thesis/service.ts#L19-L30), [service.ts](../../packages/shared/src/thesis/service.ts#L141-L199)

两个评估器实现共享同一契约 `ThesisImpactEvaluator`。生产装配按 provider 二选一：`local` 用确定性启发式，否则用 `createAgentEvaluator(this.runThesisImpact)`——后者把 `buildImpactPrompt` 拼成"旧 thesis JSON + 实时数据包 JSON + 严格输出形状"的提示词，再用 `impactResultSchema` 严格校验（`kind` 必须落在四值枚举、`summary` 非空、`updatedThesis` 必须是完整合法 thesis），任何不匹配抛 `THESIS_PARSE_ERROR`。提示词同样复用了注入防御规则，因为数据包里的新闻标题属于不可信文本。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L438-L447), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L960-L966), [agent-eval.ts](../../packages/shared/src/thesis/agent-eval.ts#L24-L47), [research-prompts.ts](../../apps/electron/src/main/research-prompts.ts#L46-L73)

本地评估器的优先级规则值得逐条记住，因为它是无 LLM 模式下唯一的行为定义：硬负面关键词（bankruptcy / chapter 11 / layoffs / delisting / liquidation）→ `invalidated`；行情涨跌幅绝对值超过 5% 且与立场相反，或分析师共识与立场相反 → `weakened`；方向一致 → `strengthened`；其余（含数据缺失）→ `unchanged`。注释强调两条原则："负面事实优先于正面"，以及"数据缺失从不被当作信号"；neutral 立场既不算支持也不算反对价格变动。

Sources: [evaluator-local.ts](../../packages/shared/src/thesis/evaluator-local.ts#L9-L22), [evaluator-local.ts](../../packages/shared/src/thesis/evaluator-local.ts#L62-L100)

| `kind` | 本地判定条件 | UI 徽章语义 |
|---|---|---|
| `invalidated` | 新闻文本命中硬负面关键词 | 失效 |
| `weakened` | \|涨跌幅\| > 5% 且逆立场；或共识评级逆立场 | 减弱 |
| `strengthened` | \|涨跌幅\| > 5% 且顺立场；或共识评级顺立场 | 增强 |
| `unchanged` | 无信号 / 数据缺失 / neutral 立场 | 未变化 |

Sources: [evaluator-local.ts](../../packages/shared/src/thesis/evaluator-local.ts#L24-L46), [evaluator-local.ts](../../packages/shared/src/thesis/evaluator-local.ts#L138-L166), [thesis.ts](../../packages/i18n/src/locales/zh-CN/thesis.ts#L44-L50)

除了用户手动点击"重新评估"，重估还有一条**事件驱动入口**：告警触发时 `handleAlertTrigger` 先推 renderer 事件与系统通知，再检查该 symbol 是否已有 thesis；有则调用 `reEvaluate` 并把 `ruleId/ruleType/eventId` 写进 `trigger` 字段，最后通过 `thesis:impact` 频道推送给渲染进程。异常被显式吞掉并记录——"一次告警绝不能弄崩引擎 tick"。这条路径让"投资逻辑"与告警规则（`price_above`/`new_news`/`rating_change` 等）自然耦合，而不需要在 thesis 侧轮询行情。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L976-L999), [alert-rules.ts](../../packages/core/src/alert-rules.ts#L24-L66)

## 六、持久化边界：索引锁、追加日志与单文件队列

两套记录用了两种截然不同的存储几何。thesis 域是"索引 + 每实体一文件"：`<userData>/thesis/index.json` 存 `id → { symbol, updatedAt }`，正文在 `<userData>/thesis/<id>.json`，impact 追加在被重估 thesis 名下的 `impacts/<thesisId>.json`。`save`/`delete` 共用**索引文件的写锁**，理由写在注释里：正文与索引条目必须原子成对，否则并发删除会在索引发布前抹掉正文（或反之）。文件名先过白名单正则，杜绝 `../x` 逃逸出 `<storageDir>`。

Sources: [repository.ts](../../packages/shared/src/thesis/repository.ts#L15-L31), [repository.ts](../../packages/shared/src/thesis/repository.ts#L44-L113), [repository.ts](../../packages/shared/src/thesis/repository.ts#L131-L156)

outcome 域则把 opinion 与 outcome 塞进**同一个** `outcomes.json`，理由同样是"一次读就能交叉校验已评测状态"。由于是整文件读改写，仓储在进程内维护了按文件路径的 Promise 队列，注释直白："原子 rename 本身无法保护读改写遇到陈旧快照"。保存语义都是 upsert：opinion 按 `id` 去重，outcome 按 `opinionId` 去重——这就是"每个 opinion 至多一条 outcome"的实现级保证。

Sources: [repository.ts](../../packages/shared/src/outcome/repository.ts#L6-L16), [repository.ts](../../packages/shared/src/outcome/repository.ts#L42-L82)

锁与原子写的通用机制（`JsonFileStore`、`withWriteLock`）不在本页展开，参见 [原子化持久化：JSON 仓储抽象与写锁机制](10-yuan-zi-hua-chi-jiu-hua-json-cang-chu-chou-xiang-yu-xie-suo-ji-zhi.md)。需要强调的是这里的一致性目标是**进程内**而非跨进程：同一 `<userData>` 被两个 app 实例同时打开时，队列是各自独立的。

Sources: [repository.ts](../../packages/shared/src/thesis/repository.ts#L10-L13), [repository.ts](../../packages/shared/src/outcome/repository.ts#L18-L20)

## 七、把结果折叠成成绩单：聚合语义

聚合只有一个输入形状：`(opinions[], outcomes[], horizon)`。`pairByOpinion` 先做 join，且**丢弃孤儿与跨 horizon 配对**——这是"不同期限的历史绝不串台"的实现点。分组键对技能取 `opinion.skillIds`（先 Set 去重，故多技能 opinion 对每个技能各贡献一次），对策略取 `opinion.strategyId`（缺失则跳过，没有可归的组）。

Sources: [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L55-L69), [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L115-L158)

指标语义有明确分工：`samples` 只计 `evaluated`，`unable` 只贡献 `unableRate` 的分子而绝不进入命中率或平均收益；零样本组不会出现（组由结果催生），但**零评测组会出现**——此时比率保持 `undefined` 而不是 NaN。技能侧输出 `directionHitRate` / `avgReturn` / `unableRate`，策略侧输出 `hitRate` / `medianExcessReturn`（中位数相对于基准的差值），排序统一为"样本多者在前，其次 id 升序"，保证确定性。

Sources: [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L71-L109), [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L128-L170), [performance.ts](../../packages/core/src/performance.ts#L8-L31)

低于 `MIN_EVALUATED_SAMPLES`（30）的组被标记 `insufficientData: true`，UI 侧统一呈现为"仅观察"。注释把产品判断写得很清楚："绝不用少量样本调参"。`PerformanceService` 只是把仓储读两次再交给纯函数，本身零写入、零缓存。

Sources: [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L22-L29), [service.ts](../../packages/shared/src/performance/service.ts#L5-L36), [outcome.ts](../../packages/core/src/outcome.ts#L58-L59)

## 八、有界校准：一个被刻意限制住权重的公式

校准把历史命中率折算成权重，公式在 `compute.ts` 顶部完整公开：

```
reliability        = correct / evaluated            # 0..1
sampleConfidence   = min(1, samples / 100)
unablePenalty      = min(0.05, unableRate × 0.05)
raw                = 1 + (reliability − 0.5) × 0.5 − unablePenalty
finalBoundedWeight = clamp(raw, 0.75, 1.25)
```

Sources: [compute.ts](../../packages/shared/src/calibration/compute.ts#L22-L40), [calibration.ts](../../packages/core/src/calibration.ts#L13-L28)

| 常量 | 值 | 作用 |
|---|---|---|
| `BASE_WEIGHT` | 1 | 所有技能/策略从平价出发 |
| `WEIGHT_BOUNDS` | 0.75 – 1.25 | 硬边界，权重永不放任 |
| `RELIABILITY_SENSITIVITY` | 0.5 | 命中率偏离 0.5 的放大系数 |
| `SAMPLE_CONFIDENCE_FULL_SAMPLES` | 100 | 样本信心的满值点 |
| `UNABLE_PENALTY_MAX_RATE` | 0.05 | 无法评测率最多扣 5% |
| `MIN_CALIBRATION_SAMPLES` | `MIN_EVALUATED_SAMPLES` = 30 | 低于此值只观察不推导 |

Sources: [calibration.ts](../../packages/core/src/calibration.ts#L19-L28), [compute.ts](../../packages/shared/src/calibration/compute.ts#L33-L40)

三个值得注意的实现细节。第一，`WEIGHT_BOUNDS` 与 `RELIABILITY_SENSITIVITY` 精确对齐：命中率满值 1.0 时 `raw = 1.25`，命中率 0 时 `raw = 0.75−penalty`，也就是说 clamp 在无 `unable` 惩罚时恰好不生效，边界只是保险丝。第二，`sampleConfidence` 被计算并暴露在 `SkillCalibration` 上，但**没有进入公式**——它是给 UI 的透明度字段，不是权重因子。第三，样本不足 30 时所有派生数字（含 reliability）一律返回 `null` 而只留 `samples` 与 `insufficientData`，用类型层面强迫调用方处理"仅观察"分支。

Sources: [compute.ts](../../packages/shared/src/calibration/compute.ts#L94-L128), [calibration.ts](../../packages/core/src/calibration.ts#L30-L59)

分组逻辑与成绩单**完全镜像**（同一套 `pairByOpinion` + `accumulate` 语义在本模块内重新实现了一遍，而非从 `aggregate.ts` 导入），因此两处的"去重、丢弃孤儿、horizon 过滤"规则必须同步演进——这是当前代码里真实存在的重复，也是未来重构的首要收敛点。

Sources: [compute.ts](../../packages/shared/src/calibration/compute.ts#L55-L84), [aggregate.ts](../../packages/shared/src/performance/aggregate.ts#L55-L96)

## 九、闭环在何处没有合拢

本页最重要的一节：代码用注释反复声明了"回路到此为止"。`core/calibration.ts` 与 `compute.ts` 的头部都写着 **INFORMATIONAL ONLY** ——权重被计算并展示，但 `research planner` 不读它们，"运行时加权"是明确的未来工作；同时保证不改写任何技能文件、不重写任何策略。同理，成绩单只是"度量已经记录的东西"。

Sources: [calibration.ts](../../packages/core/src/calibration.ts#L1-L10), [compute.ts](../../packages/shared/src/calibration/compute.ts#L13-L21)

| 环节 | 状态 | 依据 |
|---|---|---|
| 报告 → 观点快照 | 已闭合（自动） | `onReport` 钩子 |
| 观点 → 结果 | 已闭合（确定性） | `OutcomeEngine` + `evaluateDue` |
| 结果 → 成绩单 | 已闭合（只读派生） | `PerformanceService` |
| 成绩单 → 有界权重 | 已闭合（展示） | `computeSkillCalibrations` |
| 权重 → 研究规划 | **未闭合** | planner 不读取权重 |
| thesis → 成绩单/校准 | **未闭合** | `InvestmentThesis` 无 skill/strategy 血统 |
| thesis 重估 → 定量结果 | **未闭合** | `reEvaluate` 不产生 opinion/outcome |
| 到期评测调度 | 半闭合 | 仅启动时一次 + 手动 IPC，无定时器 |
| impact 推送 → 界面 | 半闭合 | 频道已接线，面板未订阅 |

Sources: [compute.ts](../../packages/shared/src/calibration/compute.ts#L19-L20), [thesis.ts](../../packages/core/src/thesis.ts#L10-L26), [service.ts](../../packages/shared/src/thesis/service.ts#L73-L119), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L496-L496)

到期评测的触发面比想象中窄：构造末尾发起一次 `evaluateDue`，之后只能靠 `outcome:evaluateDue` IPC 手动触发；每分钟运行的自动化调度器只负责**研究规则**（`runDue` → `executeAutomation`），与结果评测无关。所以"到期即评测"在语义上成立，在时机上依赖启动或用户动作。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L495-L497), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2451-L2476), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2182-L2184)

界面侧的分层也很清楚：`Settings › Performance` 是唯一被挂载的成绩单入口，它把四类数据（技能/策略成绩、技能/策略校准）放进同一个 atom 以支持 horizon 切换同步刷新；校准表格明确渲染"基础权重 + 历史调整 → 最终（有界）"，并在样本不足时打上"仅观察"徽章。相对地，观点与结果只有 atom 与 loader（`outcomeAtoms.ts`）和已定义但**未被任何组件引用**的 `OpinionBadge`——这条定量链路目前没有专属面板。投资逻辑面板则在重估后自行把 impact 前插并替换本地 thesis，走的是 `listImpacts` 主动刷新，而非订阅 `thesis:impact` 推送。

Sources: [PerformanceView.tsx](../../packages/ui/src/components/performance/PerformanceView.tsx#L13-L23), [PerformanceView.tsx](../../packages/ui/src/components/performance/PerformanceView.tsx#L82-L102), [CalibrationCard.tsx](../../packages/ui/src/components/performance/CalibrationCard.tsx#L103-L111), [outcomeAtoms.ts](../../packages/ui/src/atoms/outcomeAtoms.ts#L5-L59), [ThesisPanel.tsx](../../packages/ui/src/components/thesis/ThesisPanel.tsx#L167-L176)

最后一点与证据体系有关：`ThesisImpact.evidence` 用的是研究报告时代的 `EvidenceRef`（capabilityId/runId/claim/fetchedAt），而不是统一证据契约的 `EvidenceBundle`；换言之 impact 的每条证据只指向"哪个能力运行产出的事实"，没有 `sourceId`/`evidenceId`/`verifiedBy` 这类确定性身份。这不影响重估本身，但若要让 thesis 判断与引用校验共用一套身份体系，这里就是投影缺口。参见 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md) 与 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)。

Sources: [thesis.ts](../../packages/core/src/thesis.ts#L21-L22), [research.ts](../../packages/core/src/research.ts#L25-L40), [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L1-L13)

## 延伸阅读

- 信念的上游来源与能力计划：[深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md)
- 重估依赖的能力执行器与失败隔离：[能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)、[提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)
- 表格/atoms 在渲染进程的投影规则：[渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)
- 与"评测产品质量"的另一条评测线做区分：[Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md)