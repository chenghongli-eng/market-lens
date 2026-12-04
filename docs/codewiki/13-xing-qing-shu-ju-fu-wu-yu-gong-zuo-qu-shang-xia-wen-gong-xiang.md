本页讲的是 Folio 中两个**横向共享层**：一是让 UI、Agent 工具、热力图、组合估值共用同一份行情读取路径与缓存的 `MarketDataService`；二是让渲染进程把"用户此刻正看着哪个标的、哪个视图"这一瞬态焦点，随每次 Agent run 传递给运行时内核的 `WorkspaceContext`。前者解决"同一份数据不要重复打供应商"，后者解决"用户说'这只票'时，Agent 知道指谁"。两者都不承担编排职责——它们是被内核、IPC 边界和运行时适配层调用/透传的**哑基础设施**，也正因如此，它们的边界最容易在扩展时被误用。

Sources: [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L129-L149) · [index.ts](../../packages/core/src/index.ts#L425-L449)

## 两层共享的整体位置

理解本页的关键是分清两条互不相交的流向：**数据流**从供应商网关经 `MarketDataService` 进入 UI 与能力注册表；**上下文流**从 Jotai 派生 atom 经 IPC 归一化、`RunManager`，最终落在运行时适配层的提示词或意图路由上。二者只在 `AgentKernel` 与 `AgentKernelHost` 两个组合根处相遇，除此之外没有任何耦合。

```mermaid
flowchart LR
  subgraph Provider["供应商网关（见《提供方路由》）"]
    R[ProviderRouter]
    RF[createRouterFetchers]
    DF[demo fallback]
  end
  subgraph DataLayer["数据共享层"]
    MDS[MarketDataService<br/>TTL 缓存 + 单飞 + 引用计数]
  end
  subgraph Consumers["数据消费方"]
    IPC[IPC market:* 读通道]
    HT[HeatmapService]
    REG[能力注册表 / Agent 工具]
  end
  subgraph ContextLayer["上下文共享层"]
    ATOM[workspaceContextAtom<br/>派生 Jotai]
    PANEL[AgentPanel.startRun]
    NORM[kernelHost 归一化校验]
    RM[RunManager]
    PI[Pi buildPrompt 段落]
    LOCAL[Local 意图路由偏置]
  end
  R --> RF --> DF --> MDS
  MDS --> IPC
  MDS --> HT
  REG --> MDS
  ATOM --> PANEL --> NORM --> RM
  RM --> PI
  RM --> LOCAL
```

上图的两条链路在本页后续分别展开；供应商路由与熔断重试的细节属于[提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)，此处只关注"服务如何被装配与共享"。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L369-L384) · [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L60-L91)

## MarketDataService 的职责面

`MarketDataService` 是一个**方法级缓存代理**：它把 21 个供应商读方法包装成同名的实例方法，为每种数据族赋予独立的 TTL，并在缓存未命中时对同一个键做请求合并。构造参数全部可选，意味着测试、离线演示与生产可以注入不同的 fetcher 集合而与调用方解耦。

| 构造选项 | 默认值 | 作用 |
|---|---|---|
| `quoteTTL` | 30 000 ms | 实时性最强的一档：报价、分时、新闻、盘口、逐笔、资金流 |
| `klineTTL` | 300 000 ms | K 线序列（按周期/条数分键） |
| `portfolioTTL` | 60 000 ms | 组合、持仓、资产、资金流水 |
| `statusTTL` | 15 000 ms | 市场状态、CLI 状态、市场温度 |
| `referenceTTL` | 600 000 ms | 静态信息、计算指标、财报、评级、分红、EPS 预测、日历 |
| `fetchers` | `defaultFetchers` | 覆盖任一读方法，测试与演示的注入点 |
| `now` | `Date.now` | 时钟注入，使 TTL 过期在测试中可确定 |

`fetchers` 的形状刻意保留两个**可选富结果方法**：`getQuoteResult` 与 `getStaticInfoResult` 返回 `{ data, provenance }`，让需要溯源的能力拿到"实际应答的供应商"，而普通调用方仍只看到干净载荷。这种"载荷默认纯净、溯源按需开启"的取舍，是由 `CapabilityFetchers` 接口在契约层定义的。

Sources: [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L54-L92) · [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L141-L149) · [fetchers.ts](../../packages/shared/src/capabilities/fetchers.ts#L50-L97)

方法到 TTL 的映射并非随意分配，而是按"数据变化速度 × 误判代价"划分：报价 30 秒与 K 线 5 分钟之间隔着整整一个量级，参考数据族的 10 分钟则基本等于"一个研究会话内不变"。新增读方法时必须显式选择档位，否则缓存语义会静默退化为未声明状态。

| TTL 档位 | 覆盖方法 |
|---|---|
| `quoteTTL` (30s) | `getQuoteResult`/`getQuote`、`getIntraday`、`getNews`、`getDepth`、`getTrades`、`getCapitalFlow` |
| `klineTTL` (5m) | `getKline`（键含 `period` 与 `limit`） |
| `portfolioTTL` (60s) | `getPortfolio`、`getAccountPositions`、`getAssets`、`getCashFlow` |
| `statusTTL` (15s) | `getLongBridgeStatus`、`getMarketStatus`、`getMarketTemperature` |
| `referenceTTL` (10m) | `getStaticInfo`、`getCalcIndex`、`getFinancialReport`、`getInstitutionRating`、`getDividends`、`getEpsForecasts`、`getCalendarEvents` |

Sources: [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L151-L270)

## 两条缓存路径：单飞与引用计数中止

同一个类内部存在两种缓存实现，区别不在缓存，而在**取消语义**。`cached()` 是"值缓存 + 单飞"：命中即返回，未命中则查 `inFlight` 表，若已有同键请求就复用其 Promise，因此并发读只会触发一次供应商调用。这条路径不感知调用方是否还想要结果——它服务于"读一次就完事"的 UI 侧查询。

`shared()` 则引入了 `SharedRequest.consumers` 引用计数与一个 `AbortController`：第一个订阅者创建请求并计数为 1，后续订阅者只增计数；任一订阅者取消只减计数并让它自己的 Promise 以 `aborted` 拒绝；**只有当计数归零时才真正中止供应商请求**。写入缓存也有附加条件——被中止的请求不会污染缓存。这使"用户快速切换标的/反复刷新热力图"不会演变成供应商侧的请求风暴，也不会让一次提前放弃的读取把半成品数据写进 30 秒窗口。

```mermaid
stateDiagram-v2
  [*] --> 命中缓存: 未过期
  命中缓存 --> [*]: 立即返回
  [*] --> 无在途请求: 未命中
  无在途请求 --> 订阅中: 创建 controller, consumers=1
  [*] --> 订阅中: 已有在途请求, consumers+=1
  订阅中 --> 订阅中: 新订阅者加入
  订阅中 --> 订阅中: 某订阅者取消, consumers-=1
  订阅中 --> 中止供应商: consumers 归零
  中止供应商 --> [*]: 不写缓存
  订阅中 --> 写缓存: 请求成功且未被中止
  写缓存 --> [*]: 返回数据
```

Sources: [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L278-L345) · [market-data-service.test.ts](../../packages/shared/src/agent/market-data-service.test.ts#L9-L53)

行为差异值得用一张表来固化，因为"该用哪个"是后续扩展最易出错的决策点：

| 维度 | `cached()` 路径 | `shared()` 路径 |
|---|---|---|
| 使用者 | K 线、组合、新闻、盘口等绝大多数方法 | `getQuoteResult`、`getStaticInfo`、`getMarketStatus` |
| 并发合并 | 有（`inFlight` 表） | 有（`sharedRequests` 表） |
| 取消传播 | 不传播，生产者继续执行 | 传播，最后一个订阅者离开才中止 |
| 缓存写入条件 | 请求成功即写入 | 成功且未被中止才写入 |
| 键格式示例 | `kline:NVDA.US:1d:100`、`portfolio` | `quote-result:NVDA.US`、`market-status` |

`getQuote` 与 `getQuoteResult` 共享同一个键 `quote-result:${symbol}`，这是有意的：普通读与溯源读不会各自打一次供应商，测试断言了一次 `getQuoteResult` 调用即可同时满足两种读法。当 fetcher 集合里没有 `getQuoteResult` 时，服务会就地合成一份**标记为 `stale: true`、`providerId: 'unknown'`** 的溯源信息，而不是假装数据新鲜——缺失溯源被显式降级，而非静默伪造。

Sources: [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L155-L167) · [market-data-service.test.ts](../../packages/shared/src/agent/market-data-service.test.ts#L9-L18)

## 装配：谁持有这唯一实例

生产环境的装配发生在主进程组合根。`AgentKernelHost` 先构建 `ProviderRouter` 并注册 Longbridge（数据+券商）、Massive、Yahoo 三个提供方，再用 `createRouterFetchers` 把路由能力投影成 fetcher 形状；`FINAGENT_DEMO_DATA=1` 时用 `withDemoDataFallback` 包裹成"真实请求失败才回落到确定性样本"。最终只有**一个** `MarketDataService` 实例被创建。

```ts
this.marketData = new MarketDataService({ fetchers: capabilityFetchers });
this.registry = createFullRegistry(capabilityFetchers);
```

这段相邻的两行说明了该实例的共享范围：`marketData` 服务于 IPC 读通道、热力图与组合类流程；而能力注册表直接消费 `capabilityFetchers`，因此 **Agent 工具走的是同一条供应商网关，但不经过服务的 TTL 缓存**。这是一个容易被误读的细节——"同一网关"不等于"同一缓存"。若下游需要缓存语义，应显式注入 `MarketDataService`，正如热力图与本地运行时后端所做的那样。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L360-L384) · [demo-market-data.ts](../../packages/shared/src/agent/demo-market-data.ts#L144-L160)

服务实例的下行共享由 `AgentKernel` 负责：它在构造时创建或接收 `marketData`，再通过 `createDefaultRuntime` 传给本地或 Pi 适配器，后者用 `createPhaseOneRegistry(marketData)` 构建工具注册表。也就是说，内核的**工具层**与 IPC 的**读接口**可以指向同一个服务对象——测试中这正是注入固定时钟与桩 fetcher 的手段。演示回落的溯源标识 `providerId: 'demo'` / `providerName: 'Built-in demo data'` 会一路传到渲染层，成为样本数据徽标的判据。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L60-L91) · [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L126-L141) · [demo-market-data.ts](../../packages/shared/src/agent/demo-market-data.ts#L63-L75)

## 渲染进程的读取面与二次缓存

行情读取在 IPC 上是一条**白名单直通链路**：`ipcMain.handle` 只做参数取字符串与大写归一化，不做业务判断，然后把调用转发给服务的同名方法。渲染进程侧则是 `preload` 的 `ipcRenderer.invoke` 与 `FinagentClient.market.*` 的薄封装。

| 通道 | 主进程转发 | UI 消费点示例 |
|---|---|---|
| `market:getQuote` | `marketData.getQuote(symbol.toUpperCase())` | `SecurityHeader`、`OverviewView`、`fetchQuoteAtom` |
| `market:getKline` | 校验 `period`/`limit` 形状后转发 | `ChartView` |
| `market:getPortfolio` | `marketData.getPortfolio()` | `portfolioAtoms` |
| `market:getStaticInfo` / `getCalcIndex` | 大写归一化后转发 | 标的详情 |
| `market:getMarketStatus` / `getNews` | 直接转发 | 市场状态条、新闻列表 |
| `market:getHeatmap` / `cancelHeatmap` | 按 `owner:requestId` 持有 `AbortController` | 热力图视图 |

Sources: [index.ts](../../apps/electron/src/main/index.ts#L145-L180) · [index.ts](../../apps/electron/src/preload/index.ts#L235-L245) · [finagentClient.ts](../../apps/electron/src/renderer/marketlensClient.ts#L50-L60) · [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L619-L700)

渲染层还叠加了一层**与 `quoteTTL` 同为 30 秒的视图缓存**：`quoteCacheAtomFamily` 维护 `data/timestamp/loading/error/isDemo`，`isQuoteStaleAtom` 据此判断是否过期。这里有一条明确的产品取舍：**请求失败会清空旧值**，注释写明"失败的市场数据是 unavailable，绝不隐式降级成 demo，清空旧值使一次失败的刷新不可能看起来像最新行情"。因此"新鲜度"在 UI 上是三元状态：有数据、样本数据、不可用。

Sources: [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L5-L20) · [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L83-L130)

溯源信息以 `Marketsource` 的形式贴在载荷上（`Quote.source`、`Kline.source`），而非走旁路参数。这让所有已存在的消费方无需改动就获得"这条数据是谁给的"，也让 UI 能汇总出 watchlist 级别的 `providerName` + `delayed` 新鲜度提示。

Sources: [index.ts](../../packages/core/src/index.ts#L13-L57) · [market-data.ts](../../packages/core/src/market-data.ts#L1-L11) · [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L32-L38)

## 工作区上下文：类型契约与单一真相源

`WorkspaceContext` 被刻意定义为**与 Session 正交**的临态对象：Session 是对话作用域，WorkspaceContext 是"用户当前正在看的证券与视图"，每次 run 重新采集，**永不持久化**。字段全部可选，因为任何单一维度都可能没有值（例如用户停在组合视图而未选中标的）。

| 字段 | 类型 | 语义 | 典型来源 |
|---|---|---|---|
| `activeSymbol` | `string?` | 工作区聚焦的标的 | `activeSymbolAtom` |
| `activeView` | `'overview' \| 'chart' \| 'financials' \| 'news' \| 'portfolio'?` | 当前可见的证券视图 | `activeViewAtom` |
| `selectedPosition` | `string?` | 组合视图中选中的持仓 | `selectedPositionAtom` |
| `comparisonSymbols` | `string[]?` | Compare 工作区的显式对比集 | `compareSymbolsAtom` |

在渲染进程，它不是手工拼装的状态，而是由四个 atom 派生的**投影**：

```ts
export const workspaceContextAtom = atom<WorkspaceContext>((get) => {
  const activeSymbol = get(activeSymbolAtom);
  const activeView = get(activeViewAtom);
  const selectedPosition = get(selectedPositionAtom);
  const comparisonSymbols = get(compareSymbolsAtom);
  return { ...(activeSymbol ? { activeSymbol } : {}), /* … */ };
});
```

空值用条件展开剔除，而不是写入 `undefined` 键——这样序列化过 IPC 后不会产生"存在但为空"的字段，`buildPrompt` 也只需做真值判断。`comparisonSymbols` 的真相源是 Compare 工作区的 `compareSymbolsAtom`，其更新函数 `withComparisonSymbols` 把 2–4 个符号的约束固化在 UI 侧。

Sources: [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L14-L21) · [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L65-L77) · [compareAtoms.ts](../../packages/ui/src/atoms/compareAtoms.ts#L8-L38)

## 上下文如何抵达运行时：完整链路

一次带上下文的 run 会穿过五层边界。值得强调的两个设计点在链路的头尾：**捕获发生在发起时刻**（而不是在 run 结束时用当前 atom 反推），**降级发生在末端**（无上下文时提示词里连 "Workspace context" 标题都不出现）。

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as workspaceContextAtom
  participant P as AgentPanel
  participant K as kernelHost.startRun
  participant R as RunManager
  participant T as AgentRuntime
  U->>P: 输入"最近走势怎么样？"
  P->>A: useAtomValue 派生
  P->>P: 写入 lastRunSummary（live 快照）
  P->>K: client.kernel.startRun(sid, text, ctx)
  K->>K: 字段级归一化 + 枚举校验
  K->>R: startRun(sid, text, ctx, locale)
  R->>R: 持久化 run/用户消息, 发 run_started
  R->>T: runtime.run({ sessionId, runId, content, workspaceContext })
  alt Pi 运行时
    T->>T: buildPrompt 拼 Workspace context 段
  else 本地运行时
    T->>T: 注入 intent 路由的 recentSymbols 偏置
  end
```

`AgentPanel` 在调用 `startRun` 之前先把当前 `workspaceContext` 写进 `lastRunSummaryAtom`，注释明确其意图：trace 抽屉要展示"这一 run 真正带着什么上下文启动"，而**不能事后从 atom 猜**。`run_started` 事件的 reducer 也遵守同一约束，保留已捕获的快照而非覆盖。

Sources: [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L100-L167) · [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L27-L46) · [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L157-L165)

IPC 边界是这条链路上唯一的**不可信输入哨卡**。`startRun` 不信任渲染进程传来的对象：它重建一个干净的 `WorkspaceContext`，逐字段校验类型，对符号做大写归一化，对 `activeView` 做枚举白名单匹配，非法的 `comparisonSymbols`（含非字符串元素）整组丢弃。未知字段因此自然消失，这也解释了为什么上下文对象从不携带额外载荷——它必须在边界上可被穷举校验。

| 字段 | 边界校验规则 | 不合规时的行为 |
|---|---|---|
| `activeSymbol` | 必须 `typeof === 'string'`，转为大写 | 丢弃该字段 |
| `activeView` | 必须命中五个视图名的枚举 | 丢弃该字段 |
| `selectedPosition` | 必须 `typeof === 'string'` | 丢弃该字段 |
| `comparisonSymbols` | `Array.isArray` 且每个元素为字符串，逐项大写 | 丢弃该字段 |
| 其他任意键 | 无白名单 | 丢弃（重建对象） |

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L543-L583)

注意长度约束的分层：`startRun` 只校验**形状**，不校验 `comparisonSymbols` 的数量；2–4 的上下界由 UI 的 `withComparisonSymbols` 保证，而独立于上下文的 Compare 能力路径则用常量 `COMPARE_MAX_SYMBOLS = 4` 在能力入口抛出 `INVALID_ARGUMENT`。理解这一点可以避免"以为 IPC 已经挡住超长对比集"的错误假设。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L252-L257) · [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L838-L854) · [compareAtoms.ts](../../packages/ui/src/atoms/compareAtoms.ts#L30-L38)

`RunManager` 对上下文保持**纯透传**：`startRun` 把它一路带到 `prepareRun`，再在 `execute` 里随 `runtime.run({…, workspaceContext, locale})` 交给适配器。它不读、不写、不落库——上下文不进入 `Run` 记录，也不进入持久化的 `Message`，因此重启后不会"复活"一个过期的焦点；这也与运行时契约中"ephemeral, never persisted"的声明一致。评测服务复用同一签名，使数据集用例可以携带上下文启动 run。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L187-L222) · [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L302-L331) · [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L81-L93)

## 两种运行时的不同落点

`PiRuntimeAdapter` 把上下文渲染成**提示词中的一个结构化段落**：逐字段成行列出，再追加一段指代消解指令——用户说"这只票"时用 `Active symbol`，要求对比时用 `Comparison symbols` 作为显式对比集。所有行都为真值时该段才出现，因此无上下文的 run 与旧行为完全一致。

```ts
const workspaceSection = workspaceLines.length > 0
  ? `\nWorkspace context:\n${workspaceLines.join('\n')}\nWhen the user refers to "this"…`
  : '';
```

同一函数还按序拼入类型化回答块指令、外部内容安全规则、引用契约、语言指令与技能索引，上下文段落的位置在"技能提示"之后、"最近符号"之前——即随 run 变化的动态信息，而不是静态人格设定。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L472-L528) · [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L240-L243)

`LocalRuntimeAdapter` 走的是**另一条更窄的通道**：它把 `workspaceContext` 原样塞进 `AgentRequest.context`，本地后端只取 `context.activeSymbol`，把它前插到会话的 `recentSymbols` 上形成一个**路由用的临时会话视图**，供意图路由在用户未点名标的时补全符号。上下文不改变提示词（本地后端没有 LLM 提示词），只影响符号解析。

| 维度 | Pi 运行时 | 本地运行时 |
|---|---|---|
| 传递载体 | `buildPrompt(...)` 的第 3 个参数 | `AgentRequest.context` |
| 消费方式 | 提示词段落 + 指代消解指令 | `recentSymbols` 前插（意图路由偏置） |
| 作用范围 | 全部四个字段 | 实际只用 `activeSymbol` |
| 无上下文时 | 段落整体省略 | 路由视图保持原会话 |

这一差异有测试直接固化：`WorkspaceContext → prompt` 用例断言提示词包含 `Active symbol: NVDA.US`、`Active workspace view: chart`、`Comparison symbols: NVDA.US, AMD.US` 以及两句指代/对比指令；另一用例断言无上下文时提示词**不含** `Workspace context`。本地路径的同类断言由 `workspace-local.test.ts` 覆盖。

Sources: [local-runtime-adapter.ts](../../packages/shared/src/agent/local-runtime-adapter.ts#L55-L63) · [local-finance-agent-backend.ts](../../packages/shared/src/agent/local-market-lens-backend.ts#L56-L66) · [workspace-context.test.ts](../../packages/shared/src/agent/workspace-context.test.ts#L82-L124)

## 设计约束与易错点

把两层共享的隐式契约摊开成表，比散落在代码注释里更有助于后续扩展：

| 约束 | 具体表现 | 违反后果 |
|---|---|---|
| 上下文永不持久化 | `Run` / `Message` 中无该字段，重启后不恢复 | 若加入持久化，历史 run 的 trace 会展示"当时不存在"的焦点 |
| 上下文由 UI 派生而非手写 | `workspaceContextAtom` 只读聚合四个 atom | 手写状态会与视图真相源漂移 |
| IPC 边界重建对象 | 未知字段一律丢弃 | 新增字段若忘加校验，会静默消失 |
| `clear()` 不清 `sharedRequests` | 只清 `cache` 与 `inFlight` | 手动清理缓存后，在途共享请求的最后一个订阅者仍可写回一条新缓存 |
| 缓存键必须包含全部判别参数 | K 线含 `period`/`limit`，日历含 `eventType`/`symbols`/区间 | 漏参数会让不同查询互相污染 |
| 失败不降级为 demo | demo 回落仅在供应商不可用且显式开启时生效 | 混淆"样本"与"真实"会污染研究证据 |

其中 `clear()` 的行为值得单独留意：它重置了 `cache` 与 `inFlight`，但没有清空 `sharedRequests`。这是浅层实现与"引用计数中止"机制叠加后的自然结果，而非刻意设计——排查"清理后仍读到期盼之外的数据"时，应从这里切入。

Sources: [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L272-L275) · [market-data-service.ts](../../packages/shared/src/agent/market-data-service.ts#L323-L345) · [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L110-L123)

最后，一个跨层视角可以解释这两个共享层为何被安排在一起：它们都是**为 Agent 与 UI 提供一致世界观的适配器**。行情服务保证"同一标的在同一时间窗内看到同一个数字"，工作区上下文保证"Agent 与用户看到的是同一个标的"。二者都不引入新状态，只对齐已有状态的可见性——这正是 Folio「本地优先、单一真相源」在数据与焦点两个维度上的具体体现。

Sources: [architecture.md](../../docs/architecture.md#L324-L348) · [index.ts](../../packages/core/src/index.ts#L425-L449)

## 延伸阅读

继续往下，供应商选择、熔断与缓存类型化的细节见[提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)；热力图与组合如何消费报价与溯源校验见[投资组合、风险指标与热力图估值路径](14-tou-zi-zu-he-feng-xian-zhi-biao-yu-re-li-tu-gu-zhi-lu-jing.md)；上下文在渲染进程的状态投影与 IPC 上行策略见[渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)；运行生命周期与事件流见[内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)与[Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)。