本页解剖 Folio 的**数据提供方路由层**——`ProviderRouter` 与它依赖的 `resilience` 原语集。它回答的是"一次能力调用究竟打给谁、失败之后凭什么决定切或不切、切不了时凭什么还能给出数据"这三个问题。边界很明确：这里只讨论**路由编排与韧性策略**，不涉及能力清单的声明语义（见 [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)），也不涉及行情服务的业务聚合（见 [行情数据服务与工作区上下文共享](13-xing-qing-shu-ju-fu-wu-yu-gong-zuo-qu-shang-xia-wen-gong-xiang.md)）。

路由层的设计重心不是"智能选源"，而是**可解释的降级**：每一次备用切换、每一次缓存命中、每一次熔断跳过，都必须在返回值里留下可被上游读取的证据。这个约束贯穿全篇。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L100-L114), [resilience.ts](../../packages/shared/src/providers/resilience.ts#L1-L29)

## 定位：能力层与适配器之间的唯一编排点

在分层上，路由层是"承上启下"的一跳：向下它面对的是供应商适配器（Longbridge CLI、Massive、Yahoo），向上它被 `createRouterFetchers` 包装成一组朴素的 `Promise` 风格 fetcher，供能力注册表使用。因此能力清单、深度研究、告警、对比等业务代码**完全不知道是哪个供应商回答了请求**——它们只看到数据本身，或者带上溯源的 `CapabilityFetchResult`。

Sources: [router-fetchers.ts](../../packages/shared/src/providers/router-fetchers.ts#L60-L100), [router-fetchers.ts](../../packages/shared/src/providers/router-fetchers.ts#L189-L199)

```mermaid
graph TD
    A["能力清单 / 研究工作流 / UI"] --> B["CapabilityFetchers<br/>getQuote · getKline · getPortfolio …"]
    B --> C["createRouterFetchers<br/>capabilityId + input 绑定"]
    C --> D["ProviderRouter.execute(capabilityId, input, signal)"]
    D --> E["候选链构造"]
    E --> F["ProviderRegistry<br/>id → 适配器实例"]
    F --> G1["LongbridgeFinancialDataProvider<br/>kind = financial-data"]
    F --> G2["LongbridgeBrokerAccountProvider<br/>kind = broker-account"]
    F --> G3["MassiveFinancialDataProvider"]
    F --> G4["YahooChartFinancialDataProvider"]
    D --> H["ProviderResult&lt;T&gt;<br/>data + provenance + failoverTrail"]
    H --> B
```

路由层遵守一条来自核心契约的硬性划分：**智能（LLM）、行情（financial-data）、券商账户（broker-account）是三个独立域**，即使同一家厂商（Longbridge）同时实现后两者，也是两个接口、两套生命周期状态。`AnyProvider` 类型只包含后两者，`ProviderRegistry` 也只接受它们——LLM 供应商不会也不能出现在这条链里。

Sources: [provider.ts](../../packages/core/src/provider.ts#L1-L33), [registry.ts](../../packages/shared/src/providers/registry.ts#L1-L27)

注册表本身刻意做得极薄：一个以 id 为键的 `Map`，保留注册顺序（`list()` 的稳定性被后续候选链逻辑依赖），重复 id 直接抛错——把配置错误暴露在启动期而不是运行期。

Sources: [registry.ts](../../packages/shared/src/providers/registry.ts#L6-L27)

## 候选链：三级解析与注册表兜底

一次 `execute` 的候选集不是简单读一个配置，而是**三级优先解析 + 一层补齐**。优先级依次是：按能力单独设置的偏好（`setCapabilityRouting`）→ 异步解析器（`resolveRouting`，生产环境读 `connections.json`）→ 静态 `setRouting` 值。这样"全局主备"与"某类数据单独指定供应商"可以共存，且能力级设置永远赢。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L173-L184), [router.ts](../../packages/shared/src/providers/router.ts#L204-L214)

解析出的 `primary`/`fallback` 只是起点。路由随后把**所有声明支持该能力、但不在链上的已注册供应商**按注册顺序追加到链尾。这条补齐规则带来两个实际后果：其一，券商能力（`portfolio.*`）不在任何主备配置中，却依然能被券商适配器正确回答；其二，Yahoo 这种"无需密钥的美股备份"无需被用户显式配置成 fallback，也会在链尾参与尝试。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L216-L231), [providers.test.ts](../../packages/shared/src/providers/providers.test.ts#L530-L547)

能力匹配用了一个双分支判定：`financial-data` 适配器自报 `capabilities()`，而 `broker-account` 适配器没有通用能力查询方法，路由直接用 `BROKER_CAPABILITY_IDS` 合成四项能力（`portfolio.summary/positions/assets/cashFlow`）。这解释了为什么券商能力永远不会因为"没在主备链里"而失败。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L44-L50), [coverage.ts](../../packages/shared/src/providers/coverage.ts#L7-L17)

```mermaid
flowchart TD
    A["execute(capabilityId, input, signal)"] --> B{"signal 已 abort？"}
    B -- 是 --> B1["返回 ABORTED 错误"]
    B -- 否 --> C{"该能力有单独路由偏好？"}
    C -- 是 --> C1["使用 capabilityRouting"]
    C -- 否 --> D{"注入了 resolveRouting？"}
    D -- 是 --> D1["await 异步解析（如读 connections.json）"]
    D -- 否 --> D2["使用 setRouting 静态值"]
    C1 --> E["order = [primary, fallback] 去空"]
    D1 --> E
    D2 --> E
    E --> F["追加全部支持该能力的已注册供应商"]
    F --> G["同步过滤：provider 存在且 supports(capabilityId)"]
    G --> H["candidates（有序）"]
```

候选链的"静态视图"还能以纯函数形式取得：`capabilityMapping(routing, coverage)` 不触碰注册表、不做 I/O，只按 coverage 矩阵把能力映射到有序供应商列表。测试与 Connections UI 的能力矩阵都依赖这份纯计算，因此它没有内联进 `ProviderRouter`。

Sources: [coverage.ts](../../packages/shared/src/providers/coverage.ts#L19-L49), [router.ts](../../packages/shared/src/providers/router.ts#L191-L193)

## 执行主循环：四道闸门的固定次序

`execute` 的主循环对每个候选依次施加四道判断，**次序不可交换**：启用门（异步）→ 熔断器放行判定 → 有界重试内的单次调用（内含超时）→ 结果记账。次序本身就是策略：熔断在重试之外，意味着被熔断的供应商一次都不会被打到；超时在重试之内，意味着每次重试都重新计时。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L243-L301)

```mermaid
flowchart TD
    A["candidates 有序列表"] --> B{"启用了网关缓存？"}
    B -- 是 --> B1["按路由顺序查 fresh 条目"]
    B1 -- 命中且该供应商仍启用 --> B2["直接返回缓存数据<br/>provenance 原样复制"]
    B1 -- 未命中 --> C
    B -- 否 --> C["遍历每个候选"]
    C --> D{"isEnabled(id) 为 false？"}
    D -- 是 --> C
    D -- 否 --> E{"熔断器 allowRequest()？"}
    E -- 否 --> E1["trail.push(CIRCUIT_OPEN, attempts=0)<br/>lastError = CIRCUIT_OPEN"]
    E1 --> C
    E -- 是 --> F["runWithRetry → invokeWithTimeout"]
    F --> G{"结果 ok？"}
    G -- 是 --> G1["breaker.recordSuccess()<br/>attachTrail + 写入缓存 → 返回"]
    G -- 否 --> G2["breaker.recordFailure()<br/>trail.push(code, kind, attempts, at)"]
    G2 --> H{"code 是 ABORTED？"}
    H -- 是 --> H1["立刻返回错误（不再尝试下一个候选）"]
    H -- 否 --> C
    C -- 全部失败 --> I{"缓存里有 stale 条目？"}
    I -- 是 --> I1["返回 stale 数据<br/>stale=true + 保留原始 providerId + 失败 trail"]
    I -- 否 --> J{"有 lastError？"}
    J -- 是 --> J1["返回最后一个错误（附带完整 trail）"]
    J -- 否 --> J2["返回 UNSUPPORTED_CAPABILITY"]
```

三条不变量值得单独记住。第一，**`ABORTED` 是唯一中断性错误**：它不触发备用切换，因为用户取消不是供应商故障，继续打下一个供应商既浪费预算又违背取消语义；这条规则在入口检查、异步解析中途、启用门中途、适配器内部四个位置都成立。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L25-L25), [router.ts](../../packages/shared/src/providers/router.ts#L298-L300), [router.ts](../../packages/shared/src/providers/router.ts#L407-L420), [providers.test.ts](../../packages/shared/src/providers/providers.test.ts#L262-L306)

第二，**熔断器记账粒度是"候选"而非"尝试"**：重试两次后仍失败，熔断器只记一次失败。这样做避免了"重试次数 × 阈值"导致的放大效应——否则一个 `maxAttempts=3` 的配置会把三倍流量折算成熔断计数，让阈值语义失真。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L265-L296)

第三，**全链失败时返回最后一个错误，而不是第一个**。测试把这个行为写成了契约：主供应商 `AUTH_EXPIRED`、备供应商 `RATE_LIMITED`，最终错误码是 `RATE_LIMITED`。理由是"最近一次尝试"更能描述当前系统状态；完整的历史则通过 `failoverTrail` 承载，不会丢失。

Sources: [providers.test.ts](../../packages/shared/src/providers/providers.test.ts#L482-L495), [router.ts](../../packages/shared/src/providers/router.ts#L310-L313)

每次候选调用结束，路由还会往 `recentResults` 里写一条观测快照（能力、供应商、成败、是否备用、时间、错误码），Connections UI 直接通过 `lastResultFor(providerId)` 读取，用于在界面上解释"这个供应商最近一次表现如何"，而无需引入额外的遥测管道。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L27-L35), [router.ts](../../packages/shared/src/providers/router.ts#L270-L278), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1840-L1850)

## 超时与取消：三方竞争与监听器回收

`invokeWithTimeout` 是路由层最容易出错的一处，它用**三方竞争**实现严格的外部契约：适配器工作实际完成的 Promise、超时定时器、外部取消的 Promise。三者谁先落定谁赢，`settled` 标志与统一 `cleanup()` 保证定时器被清除、外部 signal 上的 `abort` 监听被移除——在共享 signal 的批量调用场景里，监听器泄漏会随调用次数线性累积（测试用例连续发起 12 次调用后断言听众列表为空）。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L402-L476), [providers.test.ts](../../packages/shared/src/providers/providers.test.ts#L387-L480)

两处细节体现了"契约优先于便利"。其一，方法入口再次检查 `externalSignal.aborted`：`execute` 开头虽然查过一次，但取消可能发生在异步路由解析或启用门等待期间，而**已 abort 的 signal 不会为后注册的监听器补发事件**，若不复查，取消会被静默吞掉。其二，超时产生的 `TIMEOUT` 错误显式带 `retryable: true`，使"超时应重试"成为数据属性而非散落在调用点的判断。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L413-L424), [router.ts](../../packages/shared/src/providers/router.ts#L459-L473), [providers.test.ts](../../packages/shared/src/providers/providers.test.ts#L307-L385)

未配置 `timeoutMs` 时直接透传调用，不建 `AbortController`——这保证了"零韧性配置"路径的字节级行为一致，也让外部取消契约不依赖于超时路径是否启用。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L422-L424)

## 失败类型学：把自由字符串收敛为闭合分类

供应商错误码在历史上是自由字符串（`AUTH_EXPIRED`、`RATE_LIMITED`、`HTTP_503`…），策略若直接字符串匹配，会迅速腐化成散落各处的 if 链。`classifyFailure` 把任意码归一化到 11 个 `FailureKind`：先查精确映射表，再按关键词嗅探（大小写不敏感），最后落到 `unknown`。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L39-L148)

| FailureKind | 同供应商重试 | 典型原始码 | 判定理由 |
|---|---|---|---|
| `timeout` | ✅ | `TIMEOUT`、`DEADLINE_EXCEEDED` | 瞬时，重试可能恢复 |
| `network` | ✅ | `NETWORK_ERROR`、`CONNECTION_RESET`、`DNS_ERROR` | 瞬时传输故障 |
| `rate_limited` | ✅ | `RATE_LIMITED`、`QUOTA_EXHAUSTED`、`TOO_MANY_REQUESTS` | 配额压力，退避后可能通过 |
| `upstream` | ✅ | `UPSTREAM_ERROR`、`BAD_GATEWAY`、`SERVICE_UNAVAILABLE` | 上游 5xx |
| `auth` | ❌ | `AUTH_EXPIRED`、`FORBIDDEN`、`ACCESS_DENIED`、`AUTH_CONFIG` | 确定性失败，重试只会烧预算 |
| `unsupported` | ❌ | `UNSUPPORTED_CAPABILITY`、`UNSUPPORTED_MARKET` | 能力/市场不覆盖，换源才有效 |
| `not_found` | ❌ | `NOT_FOUND` | 数据不存在，重试无意义 |
| `empty` | ❌ | `EMPTY_RESULT`、`NO_DATA` | 空结果是有效答案 |
| `malformed` | ❌ | `PARSE_FAILURE`、`MALFORMED_RESULT`、`STALE_RESULT` | 载荷问题，重试大概率重现 |
| `aborted` | ❌ | `ABORTED`、`CANCELLED` | 用户取消，绝对不重试 |
| `unknown` | ❌ | 其他 | 未知即安全：默认不重试 |

这张表的政策含义是"**只对瞬时类失败花时间**"。值得注意的是 `ACCESS_DENIED` 被明确归入 `auth` 而非 `unknown`——Massive 适配器用它表达"套餐不含该数据"，这类失败重试无益、切源有效，因此正确的动作是备用切换而不是重试。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L63-L111), [resilience.ts](../../packages/shared/src/providers/resilience.ts#L150-L166)

分类之上还有一层**显式覆盖**：`error.retryable === false` 永远赢（适配器可能知道某个看似瞬时的码其实是终态），`error.retryable === true` 可以把通常不重试的类别提升为可重试一次——唯一例外是 `aborted`，即使显式标 `true` 也不会被重试。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L168-L179), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L118-L137)

## 有界重试与预算闸门

重试是纯函数风格实现的：`backoffDelayMs(attempt, options)` 只依赖失败尝试序号与配置，`raw = base × factor^(attempt-1)`，再被 `maxDelayMs` 截断；开启 jitter 时乘以 `0.5 + random() × 0.5`，即**抖动是"缩短而非延长"**且永不为零，这样既避免惊群又能保证下一次尝试确实发生了等待。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L215-L237), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L138-L153)

| 选项 | 默认值 | 作用 |
|---|---|---|
| `maxAttempts` | 2（路由层不传时强制为 1） | 对**同一供应商**的总尝试次数，含首次 |
| `baseDelayMs` | 200 | 第二次尝试前的基准等待 |
| `factor` | 2 | 每次失败后的指数增长因子 |
| `maxDelayMs` | 5000 | 退避上限 |
| `jitter` | false | 是否施加 0.5–1.0 的随机缩短 |
| `sleep` / `random` | 真实实现 | 可注入，用于确定性测试 |
| `budget` | 无 | 接入上层运行预算的闸门 |

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L189-L213), [router.ts](../../packages/shared/src/providers/router.ts#L136-L138)

`runWithRetry` 的停止规则按顺序短路：成功即返回；不可重试错误立即返回；最后一次尝试返回；`ABORTED` 返回；预算耗尽返回；否则退避后继续。预算检查做了**两次**——退避前一次、退避后一次——因为"退避期间墙钟预算可能已经耗尽"，若沿用退避前的判断就会多打一次请求。返回值里同时带 `attempts` 与 `stoppedByBudget`，让上游能区分"重试到上限"与"被预算截停"。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L247-L289), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L753-L797)

延迟叠加关系必须明确：超时在重试内层，所以单候选的最坏耗时近似 `maxAttempts × (timeoutMs + 退避等待)`。这条公式决定了 `timeoutMs` 不能按"单次请求预算"的直觉随意设置，否则整条链会突破上层能力的超时上限（外层约束见 [运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)）。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L265-L268), [router.ts](../../packages/shared/src/providers/router.ts#L459-L475)

## 熔断器：三态模型与单探针

熔断器是"不要在必然超时的供应商上浪费超时"的装置。经典三态：`closed` 正常放行并累计连续失败；`open` 立即拒绝直到冷却期结束；`half_open` 只放行**恰好一个**探针，成功则闭合，失败则重新打开并重置冷却计时。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L291-L370)

```mermaid
stateDiagram-v2
    [*] --> closed
    closed --> open: 连续失败 ≥ failureThreshold
    open --> half_open: now - openedAt ≥ cooldownMs
    half_open --> closed: 探针成功
    half_open --> open: 探针失败（冷却重置）
    open --> open: 拒绝请求（不发往供应商）
```

单个 `CircuitBreaker` 用 `probing` 布尔量实现"单探针"约束：进入 `half_open` 时先把 `probing` 置真，后续并发请求在 `probing` 为真期间一律拒绝。这避免了冷却刚结束时一波并发把刚恢复的供应商再次打垮。`failureThreshold === Infinity` 是官方的"禁用"开关，而非特例分支。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L328-L365)

`CircuitBreakerRegistry` 按 id 惰性创建熔断器，并把同一个可注入时钟下发给所有实例，因此测试可以用假时钟精确推进冷却期而不真实等待。被熔断跳过时，路由会往降级轨迹里写一条 `CIRCUIT_OPEN` 步骤且 `attempts: 0`——这个 0 是重要信号：它说明该供应商**根本没有被调用**，与"调用了但失败"在审计上完全不同。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L372-L399), [router.ts](../../packages/shared/src/providers/router.ts#L252-L263), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L513-L560)

## 类型化缓存：类 TTL、键维度与 fresh/stale 二分

缓存的核心主张是"**TTL 由数据类别决定，而不是一个全局常量**"。`classifyCapability` 把能力 id 映射到 `quote / history / fundamental / portfolio / default` 五类：`portfolio.*` 归入近实时类，`market.kline` 与 `market.intraday` 归入历史类（分页与周期使重取成本更高），`company.*`、`research.*` 与 `market.sentiment` 归入基本面类。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L403-L425)

| 数据类 | 默认 TTL | 覆盖能力示例 | 依据 |
|---|---|---|---|
| `quote` | 15 s | `market.quote`、`market.depth`、`market.trades`、`market.capitalFlow` | 报价需接近实时 |
| `portfolio` | 15 s | `portfolio.summary/positions/assets/cashFlow` | 账户快照，短窗口复用足够 |
| `history` | 60 s | `market.kline`、`market.intraday` | 周期/分页参数使重取昂贵 |
| `fundamental` | 30 min | `company.profile`、`company.financials`、`research.news`、`research.events`、`market.sentiment` | 变化缓慢 |
| `default` | 30 s | 未分类能力 | 保守兜底 |

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L410-L434), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L300-L310)

缓存键形如 `capabilityId|providerId|stableStringify(白名单字段)`。三个设计点：**供应商入键**（备用供应商的结果绝不会覆盖主供应商的条目）；**白名单而非黑名单**（瞬时字段如 signal、options 包、请求元数据永不入键）；**递归排序的稳定序列化**（`{symbol, period}` 与 `{period, symbol}` 视为同一请求）。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L506-L526), [resilience.ts](../../packages/shared/src/providers/resilience.ts#L579-L594), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L330-L348)

| 入键字段 | 覆盖的请求维度 |
|---|---|
| `symbol` / `symbols` / `ticker` | 标的 |
| `instrument` / `instrumentId` | 规范化后的标的身份 |
| `period` / `interval` | K 线周期、盘中粒度 |
| `adjustment` / `adjust` | 复权方式 |
| `eventType` / `start` / `end` / `count` | 日历类查询的筛选与分页 |
| `accountId` / `market` / `limit` | 账户、市场、结果上限 |

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L436-L461), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L350-L380)

需要显式注意的一处**键维度缺口**：fetcher 层把 `portfolio.assets` 的 `currency` 与 `portfolio.cashFlow` 的 `options` 作为输入传入，但白名单里既无 `currency` 也无 `options`。也就是说，不同报表币种的资产请求在缓存键上会塌缩为同一条。当前之所以未造成可见错误，是因为生产环境尚未启用网关缓存；一旦启用，`currency`/`options` 必须在白名单补齐后才能保证正确性。

Sources: [router-fetchers.ts](../../packages/shared/src/providers/router-fetchers.ts#L236-L238), [resilience.ts](../../packages/shared/src/providers/resilience.ts#L443-L461)

查询结果是**三态**而非布尔命中：`fresh`（未过期）、`stale`（过期但仍在保留窗口内）、`miss`（不存在或超出窗口）。保留窗口用 `maxStaleMs` 表达，默认 `Infinity`——即过期条目一直保留到被新值覆盖或被显式清理，因为路由只有在**所有活体候选都失败后**才会动用它。超出窗口的条目在读取时被删除，实现惰性回收。

Sources: [resilience.ts](../../packages/shared/src/providers/resilience.ts#L473-L490), [resilience.ts](../../packages/shared/src/providers/resilience.ts#L528-L543), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L311-L329)

## 降级必须"说出来"：溯源与 failoverTrail

`ProviderProvenance` 与 `ProviderError` 都携带可选的 `failoverTrail: ProviderFailoverStep[]`，每步记录失败的供应商、稳定错误码、分类后的 kind、实际尝试次数与放弃时间。轨迹**只在非空时附加**：首选供应商一次成功，轨迹字段根本不出现，因此"有没有轨迹"本身就是"是否发生过降级"的判据。

Sources: [provider.ts](../../packages/core/src/provider.ts#L121-L183), [router.ts](../../packages/shared/src/providers/router.ts#L350-L358)

最关键的一条规则是 **`providerId` 永不被改写**。备用供应商回答时，`provenance.providerId/providerName` 是备用方的真实身份；缓存降级时，保留的仍是**原始产出方**的身份，只额外置 `stale: true` 并附上活体失败轨迹。因此在消费端，一份数据"来自谁、有多旧、经过了哪些失败"三件事都能被独立读出，历史缓存值无法伪装成实时报价。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L377-L399), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L694-L740)

| 结果形态 | `provenance.providerId` | `stale` | `failoverTrail` | 数据来源 |
|---|---|---|---|---|
| 首选成功 | 首选供应商 | `false` | 缺省 | 活体请求 |
| 主备切换成功 | **备用供应商** | 视数据本身 | 含失败步骤 | 活体请求 |
| 缓存 fresh 命中 | 当初产出该值的供应商 | 当初的值 | 当初写入时的轨迹（若有） | 缓存 |
| 缓存 stale 降级 | **原始产出供应商** | **`true`** | 本次活体失败的全链 | 缓存 |
| 全链失败 | —（返回错误） | — | 挂在 error 上 | 无 |

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L280-L300), [router.ts](../../packages/shared/src/providers/router.ts#L360-L396), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L430-L486)

写入缓存的时机也值得注意：缓存条目保存的是**已经附加过轨迹的 provenance**，所以一次"主备切换成功后写入"的条目在后续 fresh 命中时，仍然如实携带当初的切换记录。这两层证据不会互相覆盖。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L280-L285), [router.ts](../../packages/shared/src/providers/router.ts#L360-L375)

`executeAll` 是同一路由上的**另一条执行路径**：按链序对每个支持该能力的供应商各执行一次，返回结果数组，用于对账/审计场景下的多源比对（fetcher 层以 `getFinancialReportCandidates` 暴露）。它刻意只复用超时与重试，不使用熔断器、不读写缓存、也不附加轨迹——因为它要的不是"选出一个赢家"，而是"尽可能多地收集样本"。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L316-L346), [router-fetchers.ts](../../packages/shared/src/providers/router-fetchers.ts#L225-L228), [providers.test.ts](../../packages/shared/src/providers/providers.test.ts#L167-L188)

## 生产接线现状：韧性的"开关位置"与两层缓存分工

当前仓库里 `ProviderRouter` 只有一处生产构造点，且只注入了两个运行时钩子：`resolveRouting`（读持久化的主备配置）与 `isEnabled`（读供应商的启用开关）。`timeoutMs`、`retry`、`breaker`、`cache` 全部未传入——因此**生产路径是单次尝试、无熔断、无网关级缓存**，这与"零配置时行为不变"的设计目标一致，也说明韧性层目前是通过测试来固定其语义的。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L352-L356), [router.ts](../../packages/shared/src/providers/router.ts#L131-L145)

| 构造方式 | 每供应商尝试次数 | 超时 | 熔断 | 网关缓存 | 典型用途 |
|---|---|---|---|---|---|
| `new ProviderRouter()` | 1（强制） | 无 | 无 | 无 | 默认/历史行为，测试基线 |
| 仅注入 `resolveRouting`/`isEnabled` | 1 | 无 | 无 | 无 | **当前生产接线** |
| 显式配置 `retry`/`timeoutMs`/`breaker`/`cache` | 按配置 | 有 | 有 | 有 | 韧性全开路径 |

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L131-L145), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L798-L813)

主备角色会在用户于 Connections 界面调整时被**原子地重写**：将某供应商提升为 `primary` 时，原 primary 顺势降为 fallback；设为 `fallback` 时，若它原本是 primary 则用原 fallback 顶替，避免出现 `primary === fallback` 的自环。同时写回两份状态——持久化的 `connections.json` 与内存中的路由实例——并对 Massive/Yahoo 调用 `clearCache()`，防止角色切换后仍命中旧角色的供应商级缓存。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2040-L2070), [connection.ts](../../packages/shared/src/providers/connection.ts#L135-L146)

缓存实际存在**两层**，职责不同，不可混为一谈：适配器内部的 `TtlCache` 是为通过供应商自身的配额限制（Massive 免费档 5 次/分钟、Yahoo 抓取易被限流），条目仅保存解析后的结果、按调用方给的键做过期与容量淘汰；而 `TypedProviderCache` 是网关级、跨供应商共享的、按数据类 TTL、且带 fresh/stale 语义与溯源能力。前者是"守配额"，后者是"守延迟与可用性"。

Sources: [cache.ts](../../packages/shared/src/providers/massive/cache.ts#L1-L30), [adapter.ts](../../packages/shared/src/providers/massive/adapter.ts#L20-L40), [resilience.ts](../../packages/shared/src/providers/resilience.ts#L490-L504)

启用门与缓存之间还有一条容易忽略的耦合：**fresh 与 stale 两条缓存路径都要重新过启用门**。被用户停用的供应商,其缓存条目既不会被当作 fresh 命中，也不会被当作 stale 兜底——测试分别覆盖了"停用者的 fresh/stale 缓存被拒绝"以及"转而使用启用中的另一个供应商的缓存"。这让"停用"成为一个真正的硬开关，而非仅影响网络请求的软偏好。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L366-L398), [resilience.test.ts](../../packages/shared/src/providers/resilience.test.ts#L590-L692)

## 覆盖矩阵与配置速查

路由链的行为最终取决于"链上谁声明了什么能力"。内置供应商的能力面差异很直接：Longbridge 行情适配器声明 16 项（覆盖报价、K 线、盘口、成交、资金流、基本面、评级、分红、日历等），Massive 声明 4 项（`market.quote`、`market.kline`、`company.profile`、`company.financials`，仅美股），Yahoo 声明 3 项（同为美股、延迟、无需密钥），券商适配器由路由合成 4 项 `portfolio.*`。

Sources: [adapter.ts](../../packages/shared/src/providers/longbridge/adapter.ts#L301-L306), [adapter.ts](../../packages/shared/src/providers/massive/adapter.ts#L44-L49), [adapter.ts](../../packages/shared/src/providers/yahoo/adapter.ts#L29-L29), [coverage.ts](../../packages/shared/src/providers/coverage.ts#L12-L17)

`coverage()` 把这些差异整理成 UI 可直接渲染的矩阵，并且对**访问等级、凭据要求、配额**做了显式标注：`massive` 为 `end-of-day` + `api-key` + 5/min，`yahoo` 为 `delayed` + `none`，其余按 `live` + `device-login` 处理。这让"为什么切到备用源后数据变旧了"在界面上有据可查，而不是靠文档口头保证。

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L478-L497), [provider.ts](../../packages/core/src/provider.ts#L105-L117)

| 想要的行为 | 配置入口 | 需注意 |
|---|---|---|
| 全局主备 | `setRouting({primary, fallback})` 或 `resolveRouting` | fallback 可缺省；缺省时链尾补齐仍会尝试其他支持者 |
| 某能力单独指定供应商 | `setCapabilityRouting(capabilityId, cfg)` | 优先级最高，压过 `resolveRouting` |
| 临时停用供应商 | `isEnabled` 钩子（`connections.json` 的 `enabled`） | 同时屏蔽其 fresh/stale 缓存 |
| 单请求墙钟上限 | `timeoutMs` | 在重试内层，最坏耗时需乘以尝试次数 |
| 同源重试 | `retry.retryOptions`（`maxAttempts`/退避/`budget`） | 不传则强制 `maxAttempts = 1` |
| 快速跳过硬故障源 | `breaker.failureThreshold/cooldownMs` | 记账按候选粒度，重试不放大计数 |
| 结果缓存 | `cache.ttls`/`maxStaleMs` | 键白名单当前缺 `currency`/`options` |
| 强制刷新 | `clearCache()` | 供应商级缓存需各自 `clearCache()` |

Sources: [router.ts](../../packages/shared/src/providers/router.ts#L70-L99), [router.ts](../../packages/shared/src/providers/router.ts#L159-L189), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2060-L2070)

## 延伸阅读

路由之上是能力清单的声明语义（[能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)）；路由之下、面向业务聚合的是行情服务与工作区上下文（[行情数据服务与工作区上下文共享](13-xing-qing-shu-ju-fu-wu-yu-gong-zuo-qu-shang-xia-wen-gong-xiang.md)）；当多源结果需要交叉核对时，`executeAll` 的产物进入对账与证据链（[统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)）；而重试预算最终受上层运行预算约束（[运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)）。供应商的凭据与端点位配置方式见 [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md)。