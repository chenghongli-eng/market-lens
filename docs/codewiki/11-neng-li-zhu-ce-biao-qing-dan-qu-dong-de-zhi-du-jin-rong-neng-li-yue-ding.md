本页聚焦 `packages/core/src/capability.ts` 定义的能力契约、`packages/shared/src/capabilities/` 下的清单（manifest）工厂、注册表构建的不变量校验，以及注册表向下游三个消费者（Agent 工具、UI 可用性、产品工作流）的投影方式。它不展开提供方路由的重试/熔断细节、深度研究管线的编排细节，也不展开技能包的资源加载机制 —— 这些分别在后续页面中讨论。

Sources: [capability.ts](../../packages/core/src/capability.ts#L5-L17), [index.ts](../../packages/shared/src/capabilities/index.ts#L16-L25)

## 为什么需要注册表：一份契约，三个消费者

Folio 的金融功能不是按「页面」或「接口」组织的，而是按**能力（capability）**组织的：一个能力 = 一个具名的、经 schema 校验的、对金融数据提供方的只读操作。能力注册表被明确定义为「Folio 能执行的每一段金融功能的单一事实源」，并同时驱动三类消费者：Pi 扩展中的 Agent 工具（由清单生成）、UI 的可用性元数据（仅元数据，经 IPC）、以及产品工作流（深度研究、提醒、组合风险、对比）。

Sources: [capability.ts](../../packages/core/src/capability.ts#L5-L17)

这个设计的关键收益是**消除三方漂移**：Agent 看到的工具参数、UI 看到的可用能力列表、工作流执行时使用的输入校验，全部来自同一份清单声明。主进程在启动时用 `createFullRegistry(capabilityFetchers)` 一次性构建注册表，随后 `CapabilityExecutor` 成为所有工作流的统一执行入口。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L380-L385), [architecture.md](../../docs/architecture.md#L292-L317)

```mermaid
graph TB
    subgraph Manifests["清单层 packages/shared/src/capabilities/manifests"]
        P1["phase-1 工厂 × 8"]
        P2["phase-2 工厂 × 12"]
    end
    F["CapabilityFetchers<br/>默认真实 Longbridge 实现，<br/>可注入 stub / 缓存 / 路由版"]
    D["defineCapability<br/>TypeBox 校验 → execute → provenance 合并"]
    R["CapabilityRegistry<br/>构造期不变量 + list/get/query"]
    subgraph Consumers["三个消费者"]
        C1["Pi Agent 工具<br/>createCapabilityTools"]
        C2["UI 可用性元数据<br/>IPC capabilities:list"]
        C3["产品工作流<br/>research / screening / alerts / risk"]
    end

    P1 --> D
    P2 --> D
    F --> P1
    F --> P2
    D --> R
    R --> C1
    R --> C2
    R --> C3
    C3 --> E["CapabilityExecutor<br/>超时 / 取消 / 状态折叠"]
```

图中的分层含义是：清单只声明「做什么 + 输入形状」，`defineCapability` 负责把声明包装成可执行对象，注册表负责索引与校验，消费者只接触注册表与执行器，不直接接触 fetch 函数或厂商类型。

Sources: [define.ts](../../packages/shared/src/capabilities/define.ts#L15-L62), [pi-tools.ts](../../packages/shared/src/capabilities/pi-tools.ts#L23-L34), [executor.ts](../../packages/shared/src/capabilities/executor.ts#L64-L78)

## 能力契约：core 中的类型骨架

能力契约集中在 `@finagent/core` 的单一文件里，包含三组互相关联的类型：分类枚举、结果信封、能力接口与注册表接口。分类维度被刻意收敛为三个正交枚举 —— `category`（业务域）、`riskLevel`（读写）、`auth`（凭据要求），三者组合即可支撑 UI 分组与「是否需要账户登录」的判定。

| 字段 | 类型 | 语义 |
|---|---|---|
| `id` | `CapabilityId` | `<namespace>.<name>` 约定，如 `market.quote` |
| `name` | `string` | 展示名，如 `Quote` |
| `description` | `string` | 面向 Agent 的说明：返回什么、何时使用 |
| `category` | `market` / `company` / `research` / `portfolio` / `event` | 业务域 |
| `riskLevel` | `read` / `write` | 本轮所有能力均为 `read` |
| `auth` | `public` / `account` / `trade` | 凭据要求；`portfolio.*` 为 `account` |
| `toolName` | `string` | Agent 工具名，注册表内唯一 |
| `inputSchema` | `TSchema` | TypeBox schema，校验与工具参数同源 |
| `execute` | `(input, ctx?) => Promise<CapabilityResult<TOutput>>` | 恰好一次提供方操作 |

Sources: [capability.ts](../../packages/core/src/capability.ts#L19-L102)

结果信封由 `data`、`provenance`、可选的 `summary` 与可选的 `evidence` 组成。`data` 是结构化真值，`summary` 是人/Agent 可读的短摘要，`evidence` 是适配器提供的原始→规范化血缘（禁止携带密钥与完整原始响应）。`provenance` 是每个结果**必须**携带的来源与新鲜度信息，其中 `provider` 是提供方 id，`providerId`/`providerName` 是**实际应答适配器**（可感知回退），`marketTime` 是数据自身的行情时间戳，`stale` 标记可能过期，`failoverTrail` 记录本次结果产生前失败的提供方尝试。

Sources: [capability.ts](../../packages/core/src/capability.ts#L28-L60), [provider.ts](../../packages/core/src/provider.ts#L145-L164)

运行时可观测性用 `CapabilityRunRecord` 表达：一次执行被记录为 `id`、`capabilityId`、起止时间戳、`durationMs`、`status`，失败时附 `error`，成功时附 `provenance`。`CapabilityRunStatus` 的四个取值 —— `success`、`failed`、`unavailable`、`cancelled` —— 直接决定了上层「该重试（failed）」「该提示配置问题（unavailable）」还是「用户已取消（cancelled）」。

Sources: [capability.ts](../../packages/core/src/capability.ts#L62-L79)

## 清单工厂：从声明到可执行能力

清单（manifest）是纯声明 + 一个 `execute` 实现，由 `defineCapability` 包装成 `FinanceCapability`。包装过程承担两件清单本身不该关心的事：**入参校验**与**来源信息补全**。校验使用 TypeBox 的 `Value.Check`，不匹配时抛出 `CAPABILITY_INPUT_INVALID` 码错误，消息里只暴露第一条错误路径（如 `/symbol`），而不是原始断言文本。

Sources: [define.ts](../../packages/shared/src/capabilities/define.ts#L32-L62), [validate.ts](../../packages/shared/src/capabilities/validate.ts#L12-L28)

来源补全有两条独立通道，理解它们的区别是读懂本模块的关键：

1. **清单自己写 provenance**：绝大多数清单在 `execute` 内直接构造 `{ provider: 'longbridge', fetchedAt: ctx.now(), stale: false }`，`instrumentId` 由 `attachInstrumentIdToProvenance` 从结构化 data 中回读补齐（`readInstrumentId`），因此清单作者可以不重复书写这个字段。
2. **提供方上报 provenance**：`defineCapability` 向清单的 `execute` 注入第三个参数 `reportProvider`，清单在存在 `getXxxResult` 形态的 fetcher 时用它上报 `ProviderProvenance`；包装层随后用 `attachProviderProvenance` 覆盖 `provider`/`providerId`/`providerName`/`fetchedAt`/`marketTime`/`stale`/`failoverTrail`，并把失败轨迹翻译成证据血缘分步（`kind: 'fallback'`）与 `evidence.fallback` 的 `{from, to, reason}` 摘要。

Sources: [define.ts](../../packages/shared/src/capabilities/define.ts#L36-L134), [market-quote.ts](../../packages/shared/src/capabilities/manifests/market-quote.ts#L36-L55)

```mermaid
sequenceDiagram
    participant Caller as 调用方（工具 / 工作流）
    participant Defined as defineCapability.execute
    participant Manifest as 清单 execute
    participant Fetch as CapabilityFetchers

    Caller->>Defined: execute(rawInput, ctx)
    Defined->>Defined: validateInput(inputSchema) → CAPABILITY_INPUT_INVALID
    Defined->>Manifest: execute(validated, ctx, reportProvider)
    Manifest->>Fetch: getQuoteResult / getQuote
    Fetch-->>Manifest: data（+ ProviderProvenance?）
    Manifest-->>Defined: data + provenance + summary
    Defined->>Defined: attachProviderProvenance → attachInstrumentIdToProvenance
    Defined-->>Caller: CapabilityResult
```

之所以需要第二条通道，是因为 fetcher 接口被设计成「按需增强」：`CapabilityFetchers` 的裸方法（`getQuote`、`getKline`、`getStaticInfo`）只返回 payload，以满足 renderer 与历史消费者的既有契约；同时以可选方法（`getQuoteResult`、`getKlineResult`、`getStaticInfoResult`）的形式，让需要可追溯来源的能力拿到路由器的实际应答提供方。清单用 `fetchers.getQuoteResult ? … : …` 的判定同时兼容两种形态。

Sources: [fetchers.ts](../../packages/shared/src/capabilities/fetchers.ts#L59-L97), [market-quote.ts](../../packages/shared/src/capabilities/manifests/market-quote.ts#L38-L42), [market-kline.ts](../../packages/shared/src/capabilities/manifests/market-kline.ts#L46-L50)

清单统一采用 `createXxxCapability(fetchers = defaultCapabilityFetchers)` 的工厂形态。这个默认参数是整个测试策略的支点：不传参即接真实 Longbridge 实现，测试与本地后端传入 stub 或缓存实现（`MarketDataService` 在结构上满足同一接口），因此清单可以在无网络、无 CLI 的环境里被完整验证。

Sources: [manifests/README.md](../../packages/shared/src/capabilities/manifests/README.md#L3-L10), [fetchers.ts](../../packages/shared/src/capabilities/fetchers.ts#L99-L120)

## 注册表构建：构造期不变量

注册表是一个只读索引，暴露 `list()`、`get(id)`、`query(filter)` 三个方法，内部用 `byId` 与 `byToolName` 两张 Map 索引。所有校验都发生在**构造期**，而不是查询期 —— 非法清单在应用启动时立即失败，而不是在某个用户请求路径上才暴露。

| 不变量 | 规则 | 违反时的错误码 |
|---|---|---|
| id 格式 | `/^[a-z]+\.[a-zA-Z]+$/`（小写命名空间 + camelCase 名称） | `CAPABILITY_ID_INVALID` |
| id 唯一 | 同一 id 不得注册两次 | `CAPABILITY_ID_DUPLICATE` |
| toolName 唯一 | 同一个 Agent 工具名不得被两个能力占用 | `CAPABILITY_TOOL_DUPLICATE` |

错误消息会点名出问题的清单（既给能力 `name`，也在重复场景给出冲突双方的 id），使得「谁写错了」在启动日志里一目了然。

Sources: [registry.ts](../../packages/shared/src/capabilities/registry.ts#L9-L42), [registry.test.ts](../../packages/shared/src/capabilities/registry.test.ts#L38-L57)

`query` 支持按 `category`、`auth`、`riskLevel` 三个维度过滤，条件之间是「与」关系，空过滤返回全部；这使 UI 分组与「只看账户类能力」这类视图不需要在渲染进程里再写一遍筛选逻辑。

Sources: [registry.ts](../../packages/shared/src/capabilities/registry.ts#L51-L58), [capability.ts](../../packages/core/src/capability.ts#L104-L115)

三个注册表组合函数分别对应三种装配粒度：`createPhaseOneRegistry`（8 个 wave-1 能力）、`createPhaseTwoRegistry`（12 个 wave-2 能力）、`createFullRegistry`（两者拼接，共 20 个）。模块底部还导出了基于真实 fetcher 的 `fullCapabilities` 常量数组，供 Pi 扩展在模块加载期直接生成工具。

Sources: [index.ts](../../packages/shared/src/capabilities/index.ts#L6-L52)

## 20 个能力的目录

wave-1 是基础行情与基本面底座（8 个），wave-2 是 Longbridge 扩展面（12 个）。两者的聚合函数各自维护一份显式列表，顺序即注册顺序，因此 `registry.list()` 的输出顺序是稳定的。

| # | 能力 id | toolName | 分类 | auth | 波次 |
|---|---|---|---|---|---|
| 1 | `market.quote` | `get_quote` | market | public | 1 |
| 2 | `market.kline` | `get_kline` | market | public | 1 |
| 3 | `market.intraday` | `get_intraday` | market | public | 1 |
| 4 | `market.status` | `get_market_status` | market | public | 1 |
| 5 | `company.profile` | `get_company_profile` | company | public | 1 |
| 6 | `company.valuation` | `get_valuation` | company | public | 1 |
| 7 | `research.news` | `get_news` | research | public | 1 |
| 8 | `portfolio.summary` | `get_portfolio` | portfolio | account | 1 |
| 9 | `market.depth` | `get_market_depth` | market | public | 2 |
| 10 | `market.trades` | `get_trades` | market | public | 2 |
| 11 | `market.capitalFlow` | `get_capital_flow` | market | public | 2 |
| 12 | `market.sentiment` | `get_market_sentiment` | market | public | 2 |
| 13 | `company.financials` | `get_financials` | company | public | 2 |
| 14 | `company.ratings` | `get_ratings` | company | public | 2 |
| 15 | `company.dividends` | `get_dividends` | company | public | 2 |
| 16 | `company.earnings` | `get_earnings` | company | public | 2 |
| 17 | `research.events` | `get_calendar_events` | research | public | 2 |
| 18 | `portfolio.positions` | `get_positions` | portfolio | account | 2 |
| 19 | `portfolio.assets` | `get_assets` | portfolio | account | 2 |
| 20 | `portfolio.cashFlow` | `get_cash_flow` | portfolio | account | 2 |

Sources: [index.ts](../../packages/shared/src/capabilities/manifests/index.ts#L13-L33), [phase-two.ts](../../packages/shared/src/capabilities/manifests/phase-two.ts#L435-L459), [manifests/README.md](../../packages/shared/src/capabilities/manifests/README.md#L12-L36)

`TARGET_CAPABILITY_IDS` 单独维护了一份「V3 目标能力 id」的常量元组，其内容与上述 20 个 id 一致，但用途不同：它是**契约侧的候选集合**，实现只需按这些 id 注册；未实现的 id 不会被伪造覆盖，而是由技能就绪度报告为 `missing`。研究策略预设也被约束为只能引用该常量元组中的 id，从而把「策略声明」与「能力实现」锁在同一词汇表上。

Sources: [capability.ts](../../packages/core/src/capability.ts#L117-L149), [presets.ts](../../packages/shared/src/strategies/presets.ts#L1-L51), [presets.test.ts](../../packages/shared/src/strategies/presets.test.ts#L36-L40)

## 只读契约与「缺失值」语义

所有能力都声明 `riskLevel: 'read'`，系统中不存在下单/交易类能力 —— 这是注册表层面对「只读」的结构性保证：枚举里虽有 `write`，但没有任何清单使用它，注册表也因此可以安全地暴露给 Agent 与 UI 而无需逐能力审阅副作用。

Sources: [architecture.md](../../docs/architecture.md#L313-L317), [capability.ts](../../packages/core/src/capability.ts#L21-L23)

只读并不等于「数据完备」。清单层面还有一条显式的**缺失值不可伪造**约定：`company.financials` 的测试固定了两件事 —— 捕获数据中缺失的期间必须在 JSON 线格式里保留为「没有 `value` 属性」，而显式上报的 `0` 必须保持为 `0`。这条约定让上层（综合、论断校验）能够区分「没有数据」和「数据是零」，而不是把两者都折叠成静默的 0。

Sources: [financial-report-missing.test.ts](../../packages/shared/src/capabilities/financial-report-missing.test.ts#L8-L50), [phase-two.ts](../../packages/shared/src/capabilities/manifests/phase-two.ts#L159-L199)

时间戳的单位约定同样被固化在清单里：payload 自带的秒级时间戳必须在写 `provenance.marketTime` 时乘 1000，因为 `marketTime` 在全仓范围统一是 epoch 毫秒（`market.quote`、`market.kline`、`market.intraday`、`market.trades`、`research.news` 都遵循），空序列则保持 `undefined` 而不是 `0`。这条规则有专门的测试断言，避免出现「新加一个清单时把秒当毫秒写」的静默偏差。

Sources: [manifests.test.ts](../../packages/shared/src/capabilities/manifests.test.ts#L89-L158), [phase-two.ts](../../packages/shared/src/capabilities/manifests/phase-two.ts#L66-L75)

## 执行器：超时、取消与状态折叠

`CapabilityExecutor` 是唯一被产品工作流批量使用的执行入口，它的核心承诺是**失败永不 reject**：任何异常都被折叠进 `CapabilityRunRecord.status`，调用方总是能检查「发生了什么」，而不是让异常沿调用栈上抛打断一整轮编排。

| 状态 | 触发条件 | 调用方应有反应 |
|---|---|---|
| `success` | `execute` 正常返回，记录附 `provenance` | 使用 `result` |
| `cancelled` | 外部 `signal` 已中止，或执行期间被中止 | 停止后续步骤，不重试 |
| `unavailable` | 错误码属于「暂时不可服务」集合 | 提示配置/认证问题 |
| `failed` | 其他错误 | 可重试或降级 |

Sources: [executor.ts](../../packages/shared/src/capabilities/executor.ts#L64-L160), [executor.ts](../../packages/shared/src/capabilities/executor.ts#L187-L199)

`unavailable` 的判定表是这份模块里注释最重的部分，原因值得记下：抵达执行器的错误码有两套词汇 —— 直接使用 `@finagent/longbridge-tools` fetcher 时的厂商错误码，以及经 `toProviderError` 规范化后的 `ProviderError.code`（生产路径上实际到达的就是后者）。只登记厂商码会让 `unavailable` 在真实路径上永远不可达，因此两套码都必须列入；同时「CLI 未安装」仍以过宽的 `PROVIDER_ERROR` 抵达，无法安全归类，所以保持为 `failed`。

Sources: [executor.ts](../../packages/shared/src/capabilities/executor.ts#L9-L37)

超时与取消通过内部 `AbortController` 实现：外部 signal 与计时器都驱动同一个 controller，执行与「中止 Promise」通过 `Promise.race` 竞争，`finally` 里清理计时器与监听器。超时被标记为 `AbortError` + `CAPABILITY_TIMEOUT` 码，便于上层区分「超时」与「用户取消」。`runAll` 则用固定工作池实现受限并发（默认并发数等于任务数），逐个消费索引，结果按输入顺序回填。

Sources: [executor.ts](../../packages/shared/src/capabilities/executor.ts#L97-L184), [executor.ts](../../packages/shared/src/capabilities/executor.ts#L200-L218)

## 消费者投影 A：Agent 工具由清单生成

`createCapabilityTools` 把能力映射为 Pi 运行时期望的工具形状：`name` 取 `toolName`，`label` 取 `name`，`parameters` 直接复用 `inputSchema`，因此**工具参数 schema 与运行时校验 schema 是同一个对象**，不存在两份定义漂移的可能。

Sources: [pi-tools.ts](../../packages/shared/src/capabilities/pi-tools.ts#L5-L34)

工具返回的文本被组织成两段式：可选的自然语言 `summary` + `DATA: <json>`，并在末尾追加 `EVIDENCE: <toolCallId>`，以便模型引用这次读取的确切来源；结构化 `details`、`provenance`、`evidence` 一并透出给运行时。安全上做了一处「深度防御」：新闻形态的 payload 在 LLM 边界再次净化，`summary` 也走不可信文本净化 —— 清单在摄取点已净化过，这层覆盖的是任何未自我净化的提供方。

Sources: [pi-tools.ts](../../packages/shared/src/capabilities/pi-tools.ts#L34-L54), [pi-tools.test.ts](../../packages/shared/src/capabilities/pi-tools.test.ts#L84-L120)

Pi 扩展侧再把这份工具列表按隐私级别包裹后注册给 Agent：`buildCapabilityTools(fullCapabilities)` 生成原生工具，`wrapToolsWithPrivacy` 依据 `FINAGENT_PRIVACY_LEVEL` 对组合持仓类输出做脱敏，最后与两个手写的技能资源工具合并进 `tools` 数组，由 `registerTools` 统一注册。

Sources: [index.ts](../../packages/pi-extension/src/index.ts#L109-L131)

## 消费者投影 B：UI 可用性只传元数据

UI 侧拿到的能力列表是**裁剪过的元数据**：`listCapabilities()` 逐项只投影 `id`、`name`、`description`、`category`、`riskLevel`、`auth`、`toolName`，`inputSchema` 与 `execute` 绝不越过 IPC。这条约束把「可执行的函数」与「可序列化的描述」明确分离，渲染进程因而无法绕过主进程直接调用 fetcher。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L709-L720), [index.ts](../../apps/electron/src/main/index.ts#L184-L190), [index.ts](../../apps/electron/src/preload/index.ts#L262-L264)

## 消费者投影 C：技能就绪度与计划可用性

`computeSkillReadiness` 是一个纯函数：把某技能声明的 `required`/`optional` 能力 id 与注册表实际注册的 id 集合求交，得出 `ready`（全部必需项可用）、`partial`（部分可用）、`unavailable`（必需项全缺）三态，并给出 `missing` 列表与 `availableRequired/total` 的可读摘要。它从不抛错 —— 缺失能力只体现为覆盖率下降。

Sources: [readiness.ts](../../packages/shared/src/capabilities/readiness.ts#L8-L48), [readiness.test.ts](../../packages/shared/src/capabilities/readiness.test.ts#L24-L60)

技能侧的需求映射表把每个 vendored 技能的 CLI 命令流翻译成能力 id，并刻意把**尚未实现**的能力（期权链、筛选排行、公告主题、自选股管理等）以「额外 id」的形式声明出来，让它们在就绪度里如实显示为 `missing`，而不是被伪装成已覆盖。主进程的 `listSkillReadiness()` 遍历这张映射表逐个调用就绪度计算，结果经 `skills:readiness` 通道供设置页渲染徽标。

Sources: [capability-map.ts](../../packages/skill-hub/src/capability-map.ts#L1-L60), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L722-L731)

同样的「查表」模式也出现在研究计划生成里：规划器先取 `registry.list()` 的 id 集合，再据此把固定计划中的每一项标注为 `available: true/false`；缺失的能力保留在计划中并以 `unavailable` 呈现，而不是被静默丢弃。

Sources: [planner.ts](../../packages/shared/src/research/planner.ts#L1-L12), [planner.ts](../../packages/shared/src/research/planner.ts#L54-L61)

## 扩展一个新能力：清单驱动的落地步骤

新增能力时**不要**去改 Agent 侧或 UI 侧的代码 —— 沿清单路径落地的顺序如下，且每一步都有现成的验证手段。

```mermaid
flowchart TD
    A["1. 在 manifests/ 新建 createXxxCapability(fetchers?)"] --> B{"2. id 是否在 TARGET_CAPABILITY_IDS？"}
    B -- 否 --> B1["先扩充契约元组，保持 canonical 顺序"]
    B -- 是 --> C["3. 声明 name/description/category/auth/toolName"]
    B1 --> C
    C --> D["4. 编写 TypeBox inputSchema（含 examples / default）"]
    D --> E["5. execute 内 normalizeSymbol + 调 fetcher"]
    E --> F["6. 返回 data + provenance（marketTime 用毫秒）+ summary"]
    F --> G["7. 加入 createPhaseXCapabilities 列表"]
    G --> H["8. 用 stub fetchers 写测试：校验失败码、id/toolName 注册、缺失值语义"]
    H --> I["9. 若技能依赖它，更新 skillCapabilityMap"]
    I --> J["10. 跑注册表不变量与就绪度测试"]
```

具体约束可以对照一张检查表：

| 检查项 | 期望 | 依据 |
|---|---|---|
| 工厂签名 | `createXxxCapability(fetchers: CapabilityFetchers = defaultCapabilityFetchers)` | 测试可注入 stub |
| id 格式 | 小写命名空间 + camelCase，如 `market.capitalFlow` | 构造期正则校验 |
| toolName | 全局唯一动词短语，如 `get_capital_flow` | 构造期唯一性校验 |
| auth | 账户数据用 `account`，公开行情用 `public` | `portfolio.*` 先例 |
| 时间戳 | payload 秒 × 1000 写入 `provenance.marketTime` | 统一毫秒约定 |
| 摘要 | `summary` 供人/Agent 阅读，结构化事实留在 `data` | 双通道设计 |
| 未实现能力 | 不要注册占位清单，交给就绪度报告 `missing` | 绝不伪造覆盖 |

Sources: [manifests/README.md](../../packages/shared/src/capabilities/manifests/README.md#L3-L10), [phase-two.ts](../../packages/shared/src/capabilities/manifests/phase-two.ts#L19-L46), [portfolio-summary.ts](../../packages/shared/src/capabilities/manifests/portfolio-summary.ts#L26-L48), [readiness.ts](../../packages/shared/src/capabilities/readiness.ts#L17-L47)

## 后续阅读

能力注册表定义了「可读取什么」，但不解释「数据从哪个提供方来、坏了怎么办」，也不解释「这些读取如何被编排成一份研究报告」。建议按以下顺序继续：

- [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md) —— 清单里 `providerId`/`failoverTrail` 的真正来源。
- [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md) —— 注册表如何驱动一次完整研究的计划与执行。
- [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md) —— `result.evidence` 与 `EVIDENCE: toolCallId` 的下游消费方式。
- [技能包体系：SKILL.md 元数据索引与渐进式资源加载](28-ji-neng-bao-ti-xi-skill-md-yuan-shu-ju-suo-yin-yu-jian-jin-shi-zi-yuan-jia-zai.md) —— `skillCapabilityMap` 另一端的数据结构。
- [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md) —— 为什么 schema 不过 IPC、新闻文本为何要二次净化。