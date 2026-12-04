本页拆解 Folio 中两条共享同一份持仓事实、却服务于完全不同消费端的处理路径：**风险分析路径**把持仓换算为权重、集中度与风险信号，产出一份可被 LLM 或确定性写出器总结的 `PortfolioRiskReport`；**热力图路径**把持仓或自选清单投影为 `HeatmapSourceSnapshot`，经主进程估值与行情合并后产出一份带权重、行业分组和染色状态的 `HeatmapSnapshot`。两条路径都在主进程完成计算，渲染进程只做展示，并且都遵循同一条硬性不变量——**金额只在本机换算，未知的基准货币绝不猜测**。

Sources: [portfolio-risk.ts](../../packages/core/src/portfolio-risk.ts#L1-L58), [heatmap.ts](../../packages/core/src/heatmap.ts#L6-L45), [heatmap.md](../../docs/heatmap.md#L8-L26)

## 全景：两条路径的共享前提与分野

下图给出两条路径的骨架。左侧 `portfolio.summary` / `portfolio.positions` 提供持仓事实；右侧的 `PortfolioView` 已经是渲染进程状态投影的结果，既可能来自券商快照，也可能来自手工导入的组合或自选清单。**两条路径的交汇点只有领域类型**：`Holding`、`PortfolioSnapshot` 是所有上游适配器的唯一输出形状，下游 UI、研究、Agent 只消费这些形状。

```mermaid
flowchart LR
  subgraph 事实来源
    C1["portfolio.summary<br/>→ PortfolioSnapshot"]
    C2["portfolio.positions<br/>→ Holding[]"]
    V["PortfolioView / 自选符号列表<br/>(渲染进程状态)"]
  end
  subgraph 风险路径
    PRS["PortfolioRiskService.analyze()<br/>registry × executor"]
    PRR["PortfolioRiskReport<br/>allocation / concentration / signals"]
  end
  subgraph 热力路径
    HSS["HeatmapSourceSnapshot<br/>schemaVersion 1 + revision"]
    HMS["HeatmapService.load()<br/>估值 + 报价 + 行业"]
    HSN["HeatmapSnapshot<br/>tiles / unresolved / weightedAvailable"]
  end
  C1 --> PRS
  C2 --> PRS
  PRS --> PRR
  V --> HSS --> HMS --> HSN
```

两条路径的目标差异直接决定了它们的失败策略。风险路径走**能力注册表**，因此任何缺失的能力都会被显式记录为 `unavailable` 运行项，而不是静默降级；热力路径走**逐标的的行情与静态信息读取**，因此缺失报价只让单个瓦片变为 `unknown` 灰色，不污染整张图。下表归纳两路径的对照维度。

| 维度 | 风险分析路径 | 热力图路径 |
| --- | --- | --- |
| 输入 | 能力注册表 + 执行器（主进程自行取数） | 渲染进程显式提交的 `HeatmapSourceSnapshot` |
| 取数方式 | `CapabilityExecutor.run` / `runAll`（并发 4） | `HeatmapService` 内部临时能力 + 行情服务缓存 |
| 货币处理 | `marketValueBase` 优先，其次同币种原值，再次报价推算 | `heatmapHoldingValue` 四类排除语义 |
| 输出粒度 | 组合级（权重、HHI、信号列表） | 标的级（瓦片、日涨跌、行业、权重） |
| 降级表现 | 报告仍成立，`capabilityRuns` 记录残缺，摘要声明部分数据 | `weightedAvailable=false`，自动退回等面积模式 |
| 传输 | 单一 IPC 通道 `portfolioRisk:analyze` | `getHeatmap` / `cancelHeatmap`（按请求 ID 可取消） |

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L62-L213), [service.ts](../../packages/shared/src/heatmap/service.ts#L54-L148), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L623-L644)

## 持仓事实的领域形状：`undefined` 即未知

在进入任何计算之前必须先理解 `Holding` 的约定：**每个数值字段都是 `number | undefined`，`undefined` 表示未知而非 0**，消费端渲染为「—」，既不允许出现 `NaN`，也不允许出现 `[object Object]`。`currency` 逐持仓携带，`marketValueBase` 只在供应商已经换算出组合基准货币时才存在——这个字段是后续所有权重计算的关键分水岭。

Sources: [account.ts](../../packages/core/src/account.ts#L17-L35)

`PortfolioSnapshot` 在同一约定下补齐组合级总量：`baseCurrency`、`totalAssets`、`marketValue`、`cash`、`holdings`、`fetchedAt`。`portfolio.summary` 能力负责把这份快照同时交给结构化 `data` 和一段给 Agent 阅读的 `summary` 文本，其中金额格式化只对 USD/HKD/CNY/SGD 走 `Intl.NumberFormat`，未知货币退回「数字 + 代码」。

Sources: [account.ts](../../packages/core/src/account.ts#L59-L76), [portfolio-summary.ts](../../packages/shared/src/capabilities/manifests/portfolio-summary.ts#L7-L48)

## 风险路径的第一段：组合数据的双源读取

`PortfolioRiskService.analyze()` 是一段显式的五段流水线，且段与段之间存在数据依赖，因此不能用一次性 `runAll` 展开。第一步同时读取 `portfolio.summary` 与 `portfolio.positions`，两者都可能缺失，缺失时立刻写入一条 `unavailable` 运行项，错误信息固定为 `capability not registered`。

```mermaid
flowchart TD
  S1["① portfolio.summary + portfolio.positions"] --> R["resolvePositions()<br/>summary.holdings 优先，否则 positions 结果"]
  R --> S2["② market.quote × N（并发 4）<br/>市值回退 + 证据"]
  S2 --> A["buildAllocation()<br/>权重 + allocationCoverage"]
  A --> S3["③ market.kline / company.profile /<br/>research.events(每批 10) / research.news(前 3 大持仓)"]
  S3 --> S4["④ 按规范顺序构建信号"]
  S4 --> S5["⑤ synthesizer 生成 summary"]
  S5 --> OUT["PortfolioRiskReport<br/>id = risk-&lt;nowMs&gt;"]
```

`resolvePositions` 的优先级值得注意：只有当摘要快照中确实存在持仓时才使用它，否则回落到 `portfolio.positions` 的裸数组结果。这样避免了一个常见陷阱——摘要接口返回空 `holdings` 数组时把「组合为空」误判成「组合没有持仓能力」。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L75-L98), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L217-L226)

第二步为每个持仓并发拉取 `market.quote`（并发上限 `QUOTE_CONCURRENCY = 4`），结果既用于市值回退，也作为后续信号证据链的一部分。第三步是四条旁路读取：日线（`limit: 30`）、公司简介、财经日历与新闻。日历读取有一个约束来自能力本身——`research.events` 单次 `symbols` 过滤不宜过大，因此服务把持仓符号按 `CALENDAR_BATCH = 10` 切批，再把各批的裸 `CalendarEvent[]` 扁平化成一个列表。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L100-L173), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L588-L603), [phase-two.ts](../../packages/shared/src/capabilities/manifests/phase-two.ts#L317-L345)

下表列出风险路径消费的全部能力与各自的缺失语义，便于排查「报告里少了某条信号」这类问题。

| 能力 ID | 用途 | 并发/批量 | 缺失时表现 |
| --- | --- | --- | --- |
| `portfolio.summary` | 组合快照、总市值、基准货币 | 单次 | `unavailable` 运行项；仍可回落到持仓接口 |
| `portfolio.positions` | 裸持仓数组 | 单次 | 同上 |
| `market.quote` | 市值回退（`quantity × lastPrice`） | 4 | 无市值持仓被排除，符号记入 `excludedSymbols` |
| `market.kline` | 20 根日线窗口的最大回撤 | 4 | 该标的无回撤信号 |
| `company.profile` | 行业/板块归因 | 4 | 计入 `unknown` 持仓数，板块信号可能不成立 |
| `research.events` | 未来 7 天财报日历 | 每批 10，批间并发 4 | 无「即将财报」信号 |
| `research.news` | 前 3 大持仓的近 7 天新闻计数 | 4 | 无新闻暴露信号 |

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L16-L26), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L109-L173), [executor.ts](../../packages/shared/src/capabilities/executor.ts#L162-L184)

## 权重与集中度：货币基准是唯一的分母来源

`buildAllocation` 决定这份报告是否「诚实」的核心逻辑集中在 `resolveMarketValue`，其判定顺序是严格的三级阶梯：**`marketValueBase` 若为有限非负数则直接采信（包含真实的 0）；否则仅当持仓币种等于已知基准货币时才接受原值 `marketValue`；再否则用报价 `lastPrice × quantity` 推算；全部失败则返回 `undefined` 表示不可比**。基准货币的来源也随之收紧——只有在没有摘要快照、且所有持仓币种唯一时，才允许从持仓自身推断基准货币，绝不从一个基准未知的快照里假设一个。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L228-L289)

分母的选择产生 `allocationCoverage.basis` 这一关键字段：若存在被排除的持仓且组合总市值未知，`basis` 为 `available-positions`，此时权重只能描述「可比子集」；否则为 `portfolio`，可使用摘要快照的 `marketValue` 作为整体分母。集中度由 `computeConcentration` 产出三项指标：`top1Weight`、`top5Weight` 与 **HHI（赫芬达尔—赫希曼指数，即权重平方和）**。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L246-L297)

下表把货币处理的各种组合与预期行为并列，这些用例全部有对应单元测试覆盖，可直接作为行为契约阅读。

| 持仓数据 | 基准货币 | 结果 |
| --- | --- | --- |
| `marketValueBase = 70`，币种 HKD，估值币种 USD | USD | 计入，值 70 |
| 币种 HKD，`marketValue = 780000`，无 `marketValueBase` | USD | 排除（`currency`），符号入 `excludedSymbols` |
| 币种 HKD，`marketValueBase = 0` | USD | 计入为 0，但权重为 0，不进入分配列表 |
| `marketValue = 0` + `quantity = 100`，同币种报价存在 | USD | 用报价推算市值 |
| 币种 HKD，`marketValue = 0`，报价为 HKD 价 | USD | 排除（不拿外币报价充作基准货币回退） |
| 被排除持仓存在，且摘要 `marketValue` 缺失 | 可推断 | `basis = 'available-positions'`，权重仅覆盖子集 |

Sources: [service.test.ts](../../packages/shared/src/portfolio-risk/service.test.ts#L196-L260), [heatmap.test.ts](../../packages/core/src/heatmap.test.ts#L5-L11)

## 信号构建器：阈值、门槛与降级条件

第四段是所有阈值逻辑的集中地，并且执行顺序就是规范中定义的顺序：集中度 → 单一大持仓 → 即将财报 → 新闻暴露 → 回撤 → 板块暴露。注意其中三个构建器受 `hasWholePortfolioWeights` 门槛保护——只有当 `basis === 'portfolio'` 时才允许评估组合级集中度、单一大持仓与板块集中，否则这些百分比会被错误地表述为「全组合」结论。

```mermaid
flowchart LR
  W{"basis == 'portfolio'?"} -- 是 --> G1["concentration<br/>large_position<br/>sector_exposure"]
  W -- 否 --> X["跳过组合级信号"]
  D["drawdown（逐标的）"] --> OUT
  E["upcoming_earnings（逐标的）"] --> OUT
  N["news_exposure（组合级计数）"] --> OUT
  G1 --> OUT["signals"]
```

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L175-L194)

各信号的触发阈值与证据来源如下表。所有阈值都是「计算结果直接映射严重度」，没有加权打分模型，因此行为可完全预测。

| 信号 `kind` | 触发条件 | 严重度 | 数据来源 |
| --- | --- | --- | --- |
| `concentration` | `top1Weight > 0.30` / `> 0.20` | high / medium | 权重表 |
| `large_position` | 单标的权重 `> 0.25` / `> 0.15` | high / medium | 权重表（每个命中标的各一条） |
| `upcoming_earnings` | 事件类型为 `financial` 或 `report`，日期落在 `[now, now+7d]`，且符号在持仓内 | medium | `research.events` |
| `news_exposure` | 前 3 大持仓近 7 天新闻条数 ≥ 4 / 其它非零 | medium / low | `research.news` |
| `drawdown` | 近 20 根日线 `(峰值最高价 − 最后收盘价)/峰值` `> 0.35` / `> 0.20` | high / medium | `market.kline` |
| `sector_exposure` | 单一板块权重 `> 0.50` / `> 0.30` | high / medium | `company.profile` 的 `sector` 字段 |

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L301-L343), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L345-L396), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L398-L483)

两个实现细节值得单独指出。第一，日历事件的类型判定显式接受 `financial` 与 `report`，代码注释记录了先前的 `/earn/i` 正则既不匹配财报日也不匹配报告侧事件、导致该信号「永远不会触发」的历史缺陷。第二，回撤计算前会按 `timestamp` 重新排序再取窗口末尾 20 根，因此即便行情返回乱序也不会用错 K 线。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L605-L613), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L409-L415)

## 摘要合成与失败隔离：证据链就是 `capabilityRuns`

第五段把结构化事实交给 `PortfolioRiskSynthesizer`。默认实现是确定性的本地写出器：按 `basis` 选择「组合级」或「子集级」句式，列出高/中严重度的信号标题，并在有非 `success` 运行项时追加一句「部分数据：N 个能力运行不可用（ID 列表）」。当组合为空时，摘要会区分「无法计算分配（无可比基准货币市值）」与「无持仓数据」两种原因，而不是笼统报错。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L487-L524)

集成时该合成器被替换为 Agent 版本：主进程按 provider 选择本地写出器或 `runRiskSummary`，后者把 `buildRiskSummaryPrompt` 生成的提示词送入 Agent，并明确约束「覆盖率不完整时必须点名，且不得把子集百分比表述为组合级结论」，提示词中同时注入防注入规则。无论哪种实现，`capabilityRuns` 都是报告的一部分，构成这条路径的证据留痕。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L459-L463), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L968-L974), [research-prompts.ts](../../apps/electron/src/main/research-prompts.ts#L75-L93)

失败隔离由执行器保证：每个能力独立捕获异常并归类为 `failed` / `unavailable` / `cancelled`，`runAll` 只等待全部工作线程落定，不会因单次失败中断整批。因此「某个行情接口异常」不会让报告整体失败，只会让对应信号缺席，并在摘要中留下部分数据声明。

Sources: [executor.ts](../../packages/shared/src/capabilities/executor.ts#L162-L204)

## 热力路径的输入：版本化快照与渲染进程的请求所有权

热力图路径的输入不是能力结果，而是渲染进程显式构造的 `HeatmapSourceSnapshot`：包含 `schemaVersion: 1`、来源标识 `id`、内容修订号 `revision`、捕获时间 `capturedAt`、`kind`（`watchlist` 或 `portfolio`）、以及可选的 `baseCurrency` 与 `valuationCurrency`。`revision` 由本地哈希函数对序列化内容计算（双哈希拼成短串），用途是让「快照身份」在传输前后可比，从而识别过期响应。

Sources: [heatmap.ts](../../packages/core/src/heatmap.ts#L6-L21), [heatmapSource.ts](../../packages/ui/src/components/heatmap/heatmapSource.ts#L4-L35)

自选清单与组合的构造差异只在语义：自选清单把去重后的符号作为条目，`revision` 只取决于符号集合；组合把每个持仓整体纳入条目，`revision` 同时包含 `fetchedAt`、`accountId`、`baseCurrency` 与快照自身的 `baseCurrency`。因此同一账户下的行情刷新不会让修订号变化，而账户切换或币种切换一定会变化。

Sources: [heatmapSource.ts](../../packages/ui/src/components/heatmap/heatmapSource.ts#L16-L35)

主进程收到载荷后先经过 `parseHeatmapSource` 校验并**只复制用于本地估值的字段**：条目上限 1000、`id`/`revision` 长度上限 256、货币必须匹配 `^[A-Z]{3}$`、组合条目必须携带持仓对象、`quantity`/`marketValue`/`marketValueBase` 必须是有限数。这一步同时是安全边界——渲染进程无法借此注入额外字段。

Sources: [service.ts](../../packages/shared/src/heatmap/service.ts#L14-L52)

请求所有权在宿主层解决：以 `${owner}:${requestId}` 为键登记 `AbortController`，同键新请求会先中止旧请求，`finally` 中仅当仍是当前控制器才清理，窗口销毁时统一中止全部登记项。这样「一个窗口的刷新」不会误杀另一个窗口仍在等待的请求。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L623-L644), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2678-L2679)

## 估值核心：别名聚合、四类排除与权重可行性

`HeatmapService.load` 的第一阶段是身份解析与本地估值。每个条目先经 `InstrumentResolver` 解析为规范化上市（`status !== 'resolved'` 则进入 `unresolved`，并原样保留符号而不替换成别的上市），然后按 `instrumentId` 聚合：同一上市的多条别名条目会合并市值；只要任一别名是空头，整个上市就被标记为 `short`（不表示毛暴露）；合并后总和为 0 则标记为 `zero`。`workspaceSymbol` 取该上市在 longbridge 别名下的符号，用于后续行情查询与工作区选择绑定。

Sources: [service.ts](../../packages/shared/src/heatmap/service.ts#L61-L91), [instrument.ts](../../packages/core/src/instrument.ts#L262-L287)

排除语义由纯函数 `heatmapHoldingValue` 定义，四种取值各有明确成因，且都在 UI 中以文案解释：

| 排除值 | 触发条件 | 含义 |
| --- | --- | --- |
| `short` | `quantity`、`marketValue` 或 `marketValueBase` 为负 | 空头持仓：入表但排除出面积与权重分母 |
| `currency` | 无基准货币；或 `marketValueBase` 不可用且持仓币种 ≠ 基准货币 | 缺少基准货币估值 |
| `missing-value` | 同币种但 `marketValue` 不可用 | 缺少市值 |
| `zero` | 解析出的值为 0 | 零暴露：入表但不占面积 |

Sources: [heatmap.ts](../../packages/core/src/heatmap.ts#L47-L66)

权重可行性有一整条合取条件：`kind === 'portfolio'`、无 `unresolved` 条目、存在至少一个多头、且每个多头都无排除标记、总额有限且为正。只要任一条件不成立，`weightedAvailable` 为 `false`，渲染层会把面积模式强制回退为 `equal`。自选清单则对所有条目赋等权 `1 / n`。

Sources: [service.ts](../../packages/shared/src/heatmap/service.ts#L133-L146)

值得强调的边界：**手工导入组合走的是同一条热力图路径，但天然无法进入加权模式**。导入管线只把符号、名称、币种、数量与成本价写入 `Holding`，不产生 `marketValue`/`marketValueBase`，因此在币种匹配时会落为 `missing-value` 排除。这解释了为什么手工组合的热力图仍可使用等面积模式与日涨跌染色，但「按市值」选项不可用。

Sources: [draft.ts](../../packages/shared/src/portfolio-import/draft.ts#L94-L119), [heatmap.ts](../../packages/core/src/heatmap.ts#L47-L66)

## 行情合并：并发调度、身份校验与状态分级

第二阶段用一个临时拼装的能力模板包住每个瓦片，通过 `CapabilityExecutor.runAll` 以 4 并发、20 秒单任务超时、可传播取消的方式执行；每个任务内部先取报价再取静态信息，两者失败都只影响当前瓦片。行情读取走 `MarketDataService.getQuoteResult`，与普通报价共享同一份进行中的请求与缓存，并且取消遵循「消费者计数归零才真正中止」的语义——因此一个订阅者取消不会打断另一个消费者仍需要的供应商请求。

Sources: [service.ts](../../packages/shared/src/heatmap/service.ts#L91-L131), [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L155-L167), [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L278-L320)

写回瓦片前有两道守卫。**身份守卫**：若供应的 `provenance.instrumentId` 或数据自身的 `instrumentId` 与瓦片的规范 ID 不一致，直接抛错，避免把另一上市的涨跌画到这个格子上。**数据质量守卫**：`providerId === 'demo'`、涨跌幅/最新价/昨收非有限或非正、缺少市场时间、市场时间晚于当前时间 60 秒以上的情况都不会被接受为当前数据。

Sources: [service.ts](../../packages/shared/src/heatmap/service.ts#L100-L120)

通过守卫后进入状态分级：如果供应商标记 `stale` 或 `delayed`、市场状态不是开盘/交易/连续交易（用 `/(open|trading|continuous)/i` 判定），或报价时间距今超过 15 分钟，则 `state` 为 `stale`，否则为 `current`；始终未拿到合格报价的瓦片保持 `unknown`。行业归因来自 `getStaticInfo` 的 `industry`，缺失或身份不符时留空，由渲染层归入「未知行业」组。

Sources: [service.ts](../../packages/shared/src/heatmap/service.ts#L112-L126), [service.ts](../../packages/shared/src/heatmap/service.ts#L132-L132)

颜色分档由 core 中的纯函数统一提供，图例与瓦片渲染共用同一实现，因此不会出现「图例与实际配色不一致」。非 `current` 或涨跌幅为 `null` 的瓦片一律灰色，绝不会被误画成 0% 变化。

| 区间 | 颜色 |
| --- | --- |
| ≤ −3% | `#9f2434` |
| (−3%, −1%) | `#c74653` |
| [−1%, 0%) | `#a8646c` |
| 0% | `#575c63` |
| (0%, 1%) | `#428077` |
| [1%, 3%) | `#18786a` |
| ≥ 3% | `#075e50` |
| 非 `current` / 未知 | `#6b7280` |

Sources: [heatmap.ts](../../packages/core/src/heatmap.ts#L68-L79)

## 渲染层：行业分组的树图布局与选择贯通

`heatmapRectangles` 是纯布局函数，便于在无 DOM 环境下确定性测试。它先剔除 `short` 与 `zero` 瓦片，再以 `` `${industry.classification}:${industry.code ?? industry.name}` `` 为分组键（缺失分类归入 `unknown` 组），随后用 D3 的 `treemapSquarify` 铺排，内边距 2，深度 1 的组额外留 18 的顶部空间用于组标签，面积值在 `equal` 模式下恒为 1、在 `weight` 模式下取 `tile.weight`。

Sources: [HeatmapPanel.tsx](../../packages/ui/src/components/heatmap/HeatmapPanel.tsx#L27-L61)

面板本身把「快照身份」当作渲染前提：本地持有的 `loadedSnapshot` 只有在其 `source.id` 与 `source.revision` 都与当前来源一致时才被采用，否则视为空；响应回来若身份不符则直接报「刷新期间清单已变化」。加载副作用在清理时调用 `cancelHeatmap(requestId)`，配合主进程的所有权隔离，实现「快速切换账户/清单不产生串台画面」。

Sources: [HeatmapPanel.tsx](../../packages/ui/src/components/heatmap/HeatmapPanel.tsx#L75-L126)

选择状态有个刻意的双通道设计：当前选中项优先按工作区 `activeSymbolAtom` 匹配，其次才回退到面板内部的 `selectedId`。刷新时若原选中标的仍存在则保留，否则回退到匹配 `activeSymbol` 的瓦片——这保证了「组合页点击持仓 → 热力图高亮 → 点瓦片进入研究」的连续性。面积模式也会被收敛：`effectiveMode = weightedAvailable ? displayMode : 'equal'`，而「按市值」下拉框在选择项非组合或不可加权时直接禁用。

Sources: [HeatmapPanel.tsx](../../packages/ui/src/components/heatmap/HeatmapPanel.tsx#L142-L183)

表格视图与地图视图消费同一份 `tiles`，因此被排除的标的仍然可见，只是带解释文案；未解析的符号在面板底部单列，并明确「无规范上市匹配」。详情区给出上市身份、市场、日涨跌、权重、币种、来源、市场时间与会话/延迟状态，全部来自 `HeatmapTile` 上的既有字段，不做二次推断。

Sources: [HeatmapPanel.tsx](../../packages/ui/src/components/heatmap/HeatmapPanel.tsx#L219-L248), [portfolio.ts](../../packages/i18n/src/locales/en-US/portfolio.ts#L6-L23)

## 界面接入与两条路径的消费方式

组合页把风险分析当作**顶层动作**而非持仓列表的附属：即使持仓请求仍在加载、失败或为空，风险区块依旧渲染，只依赖 `portfolioRiskCacheAtom` 的 `report`/`loading`/`error` 三态。点击按钮触发 `analyzePortfolioRiskAtom`，loader 通过 `window.electronAPI.portfolioRisk.analyze()` 走 IPC，并用 `unwrapIpcResult` 解包 `{ ok, data | error }` 信封；桥不存在或调用失败时返回 `null`，面板退化为空状态而不是崩溃。

Sources: [PortfolioSection.tsx](../../packages/ui/src/components/workspace/PortfolioSection.tsx#L83-L106), [portfolioRiskAtoms.ts](../../packages/ui/src/atoms/portfolioRiskAtoms.ts#L21-L44), [portfolio-risk.ts](../../packages/ui/src/client/portfolio-risk.ts#L18-L27), [index.ts](../../apps/electron/src/main/index.ts#L255-L257)

`PortfolioRiskPanel` 的渲染契约对应报告的字段分组：摘要卡、覆盖提示条（区分「子集」与「组合级但排除若干持仓」两套文案）、三列集中度指标、逐持仓分配条、以及按 `kind` 拆分的信号卡片；严重度到颜色与文案的映射由纯函数 `severityVisual` 提供，使用语义令牌 `--mac-red` / `--mac-yellow` / `--mac-green`。当子集模式或分配为空时，集中度显示为「—」而不是 0，避免把「未评估」读成「不集中」。

Sources: [PortfolioRiskPanel.tsx](../../packages/ui/src/components/portfolio/PortfolioRiskPanel.tsx#L14-L107), [portfolioRiskAtoms.ts](../../packages/ui/src/atoms/portfolioRiskAtoms.ts#L46-L64)

热力图的接入点有两处：组合页在非演示数据（或手工账户）时构造 `portfolioHeatmapSource` 并挂载面板，演示组合数据则显示「此功能不可用」；今日页用 `watchlistHeatmapSource` 渲染自选清单，并通过 `onResearch` 跳转到公司研究。两处的选中都回写工作区 `activeSymbolAtom`，形成跨页一致的选择语义。

Sources: [PortfolioSection.tsx](../../packages/ui/src/components/workspace/PortfolioSection.tsx#L65-L67), [PortfolioSection.tsx](../../packages/ui/src/components/workspace/PortfolioSection.tsx#L223-L237), [TodayView.tsx](../../packages/ui/src/components/today/TodayView.tsx#L381-L389)

## 边界与不变量清单

以下不变量是阅读或修改这两条路径时最容易被破坏的部分，值得在评审中逐条核对：

- **未知不猜**：`undefined` 永远不等价于 0，缺失基准货币不推断汇率，缺失市值不估算。
- **精确分母**：只有 `basis === 'portfolio'` 时才允许组合级集中度、单一大持仓与板块集中结论；否则 UI 必须显示「—」。
- **外币隔离**：风险路径拒绝用外币原值或外币报价充当基准货币回退；热力路径以 `currency` 排除。
- **本地估值**：数量与市值停留在本机估值路径，只有标的查询会走供应商网关，导出载荷与请求中不含持仓数量、金额或账户 ID。
- **身份绑定**：热力图瓦片只接受与规范上市 ID 一致的报价与静态信息，别名不替换上市。
- **可取消且不互相伤害**：请求级 `AbortController` 按 `owner:requestId` 隔离，共享请求在消费者归零前不中止。
- **演示数据不伪装**：演示报价永不进入 `current` 状态，演示组合在热力图与加权模式下显式不可用。

Sources: [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L259-L289), [service.ts](../../packages/shared/src/portfolio-risk/service.ts#L175-L194), [heatmap.md](../../docs/heatmap.md#L8-L60), [service.ts](../../packages/shared/src/heatmap/service.ts#L100-L126), [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L278-L320)

## 下一步阅读

若你想继续深入上游取数机制，`market.quote`、`company.profile` 等能力背后的供应商选择、熔断与缓存策略在 [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md) 中有完整说明；热力图与风险路径共同依赖的报价/静态信息缓存与进行中请求共享，属于 [行情数据服务与工作区上下文共享](13-xing-qing-shu-ju-fu-wu-yu-gong-zuo-qu-shang-xia-wen-gong-xiang.md) 的范围。若关注渲染进程如何维护 `PortfolioView` 这类派生视图与 IPC 上行边界，请对照 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)。能力清单如何声明 `riskLevel` 与 `auth`，见 [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)；风险报告作为「结构化事实 + 文本结论」的产物，与 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md) 的取舍逻辑一致。