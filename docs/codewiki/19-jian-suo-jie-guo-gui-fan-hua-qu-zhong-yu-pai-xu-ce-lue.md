新闻检索的原始输出天然是「同一件事被多家媒体重复报道、附带大量追踪参数、时间戳单位不统一、聚合站与监管备案混排」的噪声集合。如果把这些条目原样塞进深度研究的综合阶段，模型的上下文预算会被同质内容吃光，独立信源的判断也会失真。Folio 用一个**纯确定性的、版本化的排序策略**解决这个问题：实现位于 `packages/shared/src/retrieval`，对外策略版本号固定为 `folio-retrieval-v1`。本页深入该模块的四个阶段——URL 规范化、标题/正文指纹、重复聚类、质量打分与多样性截断——以及它如何把每一个选中/丢弃决策写回研究数据包，供后续审计与评测使用。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L1-L8), [retrieval-ranking.md](../../docs/retrieval-ranking.md#L1-L15)

## 策略的定位：确定性优先，LLM 只是可选的富化信号

这个模块的首要设计约束写在文件头注释里：LLM 之后或许可以补充来源元数据，但**它永远不是唯一的排序信号**；每个决策都必须记录策略版本与可解释的原因。因此整个 `rankRetrievalSources` 是一个同步纯函数——不在内部发起网络请求、不读系统时间（`now` 由调用方注入）、不做正文抓取，只依赖输入条目自带的 `url` / `title` / `excerpt` / `publishedAt` / `available` 字段。同样的输入和同样的 `now` 必然得到同样的输出顺序，这是把排序结果当作可审计证据的前提。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L1-L6), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L320-L335)

下表概括该模块的输入输出契约与版本语义，便于在调用点做正确的假设。

| 维度 | 事实 | 影响 |
|---|---|---|
| 策略版本 | 常量 `folio-retrieval-v1`，随结果一起返回 | 版本变更即排序语义可能变化，消费方应绑定版本 |
| 纯函数性 | 无 I/O、无时钟读取、无随机数 | 可用固定 fixture 做回归断言 |
| 占位符替代 | `source.canonicalUrl ?? source.url` | 提供方若已解析跳转，其权威 URL 优先 |
| 复杂度 | 聚类阶段对每个候选与已有分组的每个成员两两比较 | 最坏 O(n²)，适用于按标的检索返回的数十条量级 |
| 主体 | 仅 `research.news` 数组型结果 | 其他能力只做截断，不进入排序 |

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L8), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L290-L314), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L341-L354), [runner.ts](../../packages/shared/src/research/runner.ts#L312-L335)

## 四阶段流水线总览

下图展示从原始条目到 Top-K 的完整路径。理解它的关键在于：**聚类发生在打分之前，而选择发生在聚类之后**——也就是说，重复条目从来不与它们的原始条目竞争名额，它们先被折叠成一个「独立来源」，再由簇代表参与 Top-K 竞争。

```mermaid
flowchart TD
    A["原始条目 RetrievalSourceInput[]"] --> B["makeRanked：逐条规范化"]
    B --> B1["canonicalizeSourceUrl<br/>去 fragment/追踪参数、排序参数、去尾斜杠"]
    B --> B2["normalizeSourceTitle<br/>NFKC + 小写 + 标点折叠"]
    B --> B3["contentHash = FNV-1a(normalize(excerpt))"]
    B --> B4["classifySource + qualityScore"]
    B1 --> C["增量聚类<br/>same_url / same_title / same_content / near_duplicate"]
    B2 --> C
    B3 --> C
    B4 --> C
    C --> D["分组内按 qualityScore 降序、originalRank 升序<br/>选出簇代表"]
    D --> E["簇 id = cluster- + stableHash(canonicalUrl|normalizedTitle|id)"]
    E --> F["代表跨簇排序<br/>qualityScore 降序 / originalRank 升序"]
    F --> G{"逐代表贪心选择"}
    G -->|"已满 topK"| H1["reason = top_k_limit"]
    G -->|"该 domain 已达 maxPerDomain"| H2["reason = domain_diversity_limit"]
    G -->|"通过"| I["selected<br/>reason = selected_by_quality_and_diversity"]
    H1 --> J["dropped：按 originalRank 还原输入顺序"]
    H2 --> J
    I --> K["RetrievalRankingResult<br/>selected / dropped / clusters / independentSourceCount"]
    J --> K
```

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L316-L439), [retrieval-ranking.md](../../docs/retrieval-ranking.md#L7-L21)

## 阶段一：URL 规范化把「同一篇文章」收敛到唯一字符串

`canonicalizeSourceUrl` 依次做五件事：清空 `#fragment`；hostname 小写并剥离 `www.` 前缀；删除所有 `utm_*` 前缀参数与一组固定追踪参数（`fbclid`、`gclid`、`mc_cid`、`mc_eid`、`ref`、`ref_src`、`source`）；把剩余参数按键名排序后重建查询串；对非根路径去掉尾部斜杠。测试用 `HTTPS://WWW.Example.com/story/?utm_source=x&b=2&a=1#comments` 断言结果为 `https://example.com/story?a=1&b=2`——大小写、`www`、追踪参数、fragment、尾斜杠、参数顺序六种差异在一次调用中被同时抹平。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L78-L86), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L135-L156), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L22-L34)

工程上最值得注意的是**失败路径的行为选择**：`new URL()` 抛错时函数不抛异常，而是返回 `rawUrl.trim()`。这条「降级而非中断」的约定让畸形链接继续留在结果集里并保留其原始身份，而不是让一次坏数据导致整轮排序失败。参数排序使用 `key.localeCompare`，其比较结果取决于运行时的区域设置——这在同一部署环境内稳定，但跨 ICU 版本的比较可比性不宜作为跨环境复现的保证。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L146-L155)

一条容易被忽略的边界来自历史修复：早期实现中「空 URL」与「空白 URL」会被判定为同一个来源（二者规范化后都是空字符串），从而把两家完全不同公司的新闻合并。现在 `duplicateRelation` 的首条判定显式要求 `left.canonicalUrl` 为真值，因此空链接永不参与 URL 级去重；`domainOf` 对畸形 URL 返回空串，`classifySource` 相应回落为 `other`，且空 domain 在多样性计数中被跳过，不占用任何域名配额。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L193-L199), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L245-L250), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L418-L425), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L45-L52)

## 阶段二：标题规范化与内容指纹

标题规范化是一条四步管线：`NFKC` 统一全角/半角（把全角 `ＮＶＩＤＩＡ` 折叠成 `nvidia`）、小写化、用正则把**所有标点与符号类字符**（`\p{P}` / `\p{S}`，含破折号与感叹号）替换为空格、压缩空白并 trim。测试断言 `ＮＶＩＤＩＡ：  Earnings—Beat!` 归一为 `nvidia earnings beat`，说明全角冒号、双空格、em dash、感叹号都被吸收。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L158-L165), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L36-L42)

在规范化文本之上派生出三件工件：`tokens()` 以空格切分并丢弃长度 ≤1 的片段，用于集合比较；`similarity()` 计算 **Jaccard 系数**（交集 / 并集，分母为 `a + b - 交集`），任一侧为空集直接返回 0；`stableHash()` 是 32 位 **FNV-1a** 变体（初始值 `0x811c9dc5`、质数 `0x01000193`、`Math.imul` 保证 32 位乘法、末尾 `>>> 0` 转无符号、补足 8 位十六进制）。`contentHash` 只在 `excerpt` 非空时计算，作用于规范化后的摘要文本，因此「同一段通稿正文」在不同标题、不同域名下仍得到同一指纹。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L167-L191), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L299-L307)

## 阶段三：四级重复关系与桥接合并

`duplicateRelation` 按固定优先级返回四种关系之一，顺序本身有语义：先判最确定的信号，再逐步放宽。判定细节见下表。

| 关系 | 判定条件 | 是否受发布时间窗约束 | 典型场景 |
|---|---|---|---|
| `same_url` | 双方 `canonicalUrl` 均非空且相等 | 否 | 同一链接的 `utm` 变体、`#anchor` 变体 |
| `same_title` | 规范化标题非空且相等 | 是（±7 天） | 通稿被两家媒体以同一标题转载 |
| `same_content` | 双方 `contentHash` 均存在且相等 | **否** | 完全相同的摘要正文挂在两个不同 URL 下 |
| `near_duplicate` | 摘要（缺省用标题）Jaccard ≥ 阈值 | 是（±7 天） | 转载时标题改写、正文词序调整 |

阈值默认为 `0.82`，可由 `nearDuplicateThreshold` 覆盖；测试用 `0.75` 让词序被打乱的转载对成功命中 `near_duplicate`。时间窗函数 `isWithinSyndicationWindow` 在任一侧时间戳缺失或非有限值时**返回 true**——即「不知道时间就不阻止去重」，这是偏向召回的选择；而 `same_title` 的时间窗约束解决了一个真实痛点：同一发行人每季度都发布标题为 `Quarterly earnings release` 的公告，若无时间窗则 Q1 与 Q2 会被错误合并。测试正是用相差三个月的一对同标题公告断言 `independentSourceCount === 2`。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L245-L288), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L328), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L145-L191)

聚类采用**增量分组 + 桥接合并**：对每个候选，扫描所有已有分组，只要与组内任一成员存在关系就记下该组，随后把候选并入第一个匹配组，并把其余匹配组整体并入目标组（成员与关系记录一并搬运，再从 `groups` 中删除被合并的组）。这个「中转来源」情形是历史修复的核心：`original.test/report`（原文）与 `sec.gov/report`（备案）通过 `same_content` 相连，而 `original.test/report?utm_source=feed` 同时与原文 `same_url`、与备案 `same_content`——它把两个分组合并成一个。测试遍历了三种输入的**全部 6 种排列**，断言结果恒为单簇、成员集合为三者、关系集为 `{same_content, same_url}`，这是对「聚类结果与输入顺序无关」的显式证明。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L337-L371), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L84-L143)

```mermaid
flowchart LR
    subgraph 合并前
        G1["组1：original<br/>(original.test/report)"]
        G2["组2：filing<br/>(sec.gov/report)"]
    end
    B["bridge<br/>(original.test/report?utm_source=feed)<br/>same_url → original<br/>same_content → filing"]
    G1 --> B
    G2 --> B
    B --> G3["合并后单簇<br/>代表 = filing（qualityScore 最高）<br/>relations 记录 bridge 的两条关系"]
```

示意图中「代表 = filing」并非随意指定：分组内成员先按 `qualityScore` 降序、再按 `originalRank` 升序排序，`sec.gov` 属于 `regulator` 类，基础分高于普通域名，因此它成为代表，另外两条以 `duplicate_of:filing` 被丢弃。`clusterId` 由 `'cluster-' + stableHash(representative.canonicalUrl || normalizedTitle || source.id)` 生成，经 `||` 链保证永远有非空种子，因此同一条目在多次运行中拿到稳定且可读的簇标识。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L373-L402), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L98-L117)

需要精确理解的一点是：`duplicateRelations` 记录的是**「候选相对某个已存在组」的关系**，而不是簇内全部两两关系。`bridge` 之所以留下两条记录，是因为它同时匹配了两个组；组被合并时其成员与既有关系一并搬运，所以合并后的关系数等于「被并入的桥接关系数 + 原有关系数」（测试断言的正是 4 条）。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L360-L370), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L119-L143)

## 阶段四：质量打分——来源类别、新鲜度、查询相关性与可用性

`qualityScore` 是四项可加信号的线性组合，没有任何学习权重，全部系数硬编码、可被审阅。

| 信号 | 取值 | 代码位置语义 |
|---|---|---|
| 来源类别基线 | regulator 50 / exchange 48 / issuer 45 / established_news 35 / other 20 / aggregator 15 | 监管与交易所高于发行人，发行人高于主流媒体，聚合站最低 |
| 不可用惩罚 | `available === false` 时 −30 | 惩罚而不移除，保留溯源能力 |
| 新鲜度加分 | ≤1 天 +15；≤7 天 +10；≤30 天 +5 | 以 `(now - publishedAt)/86400000` 计算，未来时间被 `Math.max(0, …)` 夹紧 |
| 查询相关性 | 命中数 × 5，上限 +15 | 查询 token 与「标题 + 摘要」token 的交集大小 |

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L122-L129), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L223-L243)

来源类别由域名后缀匹配决定，匹配函数 `isDomain` 允许 `domain === candidate` 或以 `.candidate` 结尾，因此 `www.sec.gov`、`data.sec.gov` 都会归入 `regulator`。判定顺序即优先级：监管（`sec.gov`、`fca.org.uk`、`sfc.hk`、`mas.gov.sg`、`csrc.gov.cn`）→ 交易所（`hkex.com.hk`、`hkexnews.hk`、`nasdaq.com`、`nyse.com`、`sgx.com`、`sse.com.cn`、`szse.cn`）→ 调用方配置的发行人域名 → 主流媒体（`reuters.com`、`bloomberg.com`、`ft.com`、`wsj.com`、`apnews.com`、`cnbc.com`）→ 聚合站（`finance.yahoo.com`、`news.google.com`、`msn.com`、`marketscreener.com`）→ `other`。`issuerDomains` 是唯一的外部注入项，把「这家公司的 IR 站点」这类调用方知识交给策略，而不是让策略内置无穷域名表。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L88-L120), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L131-L133), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L201-L221)

组合效果在测试中被直接钉住：查询 `NVIDIA quarterly results` 下，`sec.gov` 备案、`reuters.com` 报道、随机博客三者的选中顺序为 `filing → news → blog`，且 `selected[0].sourceClass === 'regulator'`。相关性信号也解释了为什么查询词必须传入：没有 `query` 时该项恒为 0，策略退化为「类别 + 新鲜度」的排序。

Sources: [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L193-L220)

## Top-K 与域名多样性：贪心而非硬性配额

代表们先整体排序（`qualityScore` 降序、`originalRank` 升序），然后按顺序贪心扫描：若已选满 `topK` 则标记 `top_k_limit`；若该代表的 domain 已达 `maxPerDomain` 则标记 `domain_diversity_limit`；否则选中并递增该域名计数。这里的关键性质是**跳过不终止**——一个被域名配额挡住的候选不会截断扫描，后续来自其他域名的候选仍可填补剩余名额。测试恰好构造了这种情形：三个 `reuters.com` 条目加一个独立站，`topK: 3`、`maxPerDomain: 2`，选中结果是 `r1, r2, other`，`r3` 的理由为 `domain_diversity_limit`。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L404-L426), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L222-L240)

`dropped` 数组是「所有未被选中的条目（含重复成员与落选代表）」按 `originalRank` 升序还原输入顺序的结果，而 `selected` 保持质量排序。两者的排序键不同是刻意的：`selected` 表达「推荐给综合阶段的顺序」，`dropped` 表达「原始检索轮到它时的位置」，便于回溯是哪一轮的哪些条目被折叠或挤出。`independentSourceCount` 取 `clusters.length`，代表的是**去重后的独立来源总数**，而不是选中数——即使某个簇的代表被 `top_k_limit` 挤出，它依然计入独立来源。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L428-L439), [runner.test.ts](../../packages/shared/src/research/runner.test.ts#L175-L191)

四种 `decisionReason` 构成完整的机器可读决策词表：

| 原因 | 含义 | 附加信息 |
|---|---|---|
| `selected_by_quality_and_diversity` | 通过质量排序与域名配额，进入 Top-K | — |
| `duplicate_of:<代表 id>` | 被判为某簇内重复成员 | `clusterId` 指向代表所在簇 |
| `top_k_limit` | 独立来源数超过 `topK` | 仍保留 `originalRank` |
| `domain_diversity_limit` | 该域名已达 `maxPerDomain` | 让其域名配额被其他来源使用 |

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L390-L392), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L414-L424)

## 与深度研究管线的接线：数据包里的旁路键

`ResearchRunner` 在组装综合输入时对 `research.news` 走特殊分支：先把能力返回的原始数组转换成 `RetrievalSourceInput[]`，再以 `query = 标的符号`、`now = 注入时钟`、`topK: 10`、`maxPerDomain: 2` 调用排序。转换层负责两个务实细节——秒级时间戳（`< 10_000_000_000`）乘以 1000 归一为毫秒，与 `marketTime` 的毫秒语义对齐；缺失 `id` 时用 `provider:index` 合成稳定标识；缺少 `title` 或 `url` 字符串的条目直接跳过。能力清单侧的注释说明了另一个前提：新闻正文在**唯一入口**处已经过 `sanitizeNewsItems`，因此进入排序的文本是已中和的不可信内容。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L306-L335), [runner.ts](../../packages/shared/src/research/runner.ts#L367-L402), [research-news.ts](../../packages/shared/src/capabilities/manifests/research-news.ts#L25-L46)

输出被拆成两个键：`research.news` 存放 `{ trust: 'untrusted', provider, items }`，其中 `items` 是**仅选中条目**并额外附加 `canonicalUrl` / `sourceClass` / `clusterId` / `qualityScore`；`research.news:ranking` 存放 `policyVersion`、`independentSourceCount`、完整 `clusters`，以及 merged 后的 `decisions`（每条含 `sourceId`、`originalRank`、`clusterId`、`selected`、`reason`）。当 provider 返回的不是数组（例如 `{ message: ... }`）时，`research.news:ranking` 键根本不会出现，畸形负载仍留在不可信信封内——这保证了「排序元数据的存在性」本身就是「数据形态正常」的信号。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L316-L356), [runner.test.ts](../../packages/shared/src/research/runner.test.ts#L236-L261)

一次集成测试把整条链路钉得很紧：四条新闻（`wire`、`wire-copy`、`filing`、`wire-bridge`）进入后，综合输入中的条目为 `['filing', 'wire']`，`metadata.independentSourceCount === 2`，`metadata.policyVersion === 'folio-retrieval-v1'`，并且 `decisions` 里同时出现 `wire-copy` 与 `wire-bridge` 两条 `duplicate_of:wire`（附带各自 `originalRank` 1 与 3）。这正是「排序决策进入证据包」的具体形态。

Sources: [runner.test.ts](../../packages/shared/src/research/runner.test.ts#L167-L206)

## 验证策略：单元矩阵 + 显式 live smoke

单元测试覆盖的是语义契约而不是实现细节：URL 规范化的六重差异、畸形输入不抛错、标题的 Unicode/标点归一、空链接不合并、追踪变体合并、跨域同文合并、桥接合并的全排列、已填充组的成员与关系保留、离线近重复、跨期同标题不合并、主源优先、配置发行人域名、域名多样性、不可用惩罚、策略版本与决策词表。这些断言把一个「看起来靠权重拍脑袋」的策略变成了可回归的规格。

Sources: [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L1-L44), [ranking.test.ts](../../packages/shared/src/retrieval/ranking.test.ts#L242-L276)

live smoke 用公开的 Hacker News Algolia 搜索接口拉取 50 条真实结果，喂给与 `ResearchRunner` **完全相同**的排序模块，输出机器可读 JSON（endpoint、`rawCount`、`independentSourceCount`、`clusterCount`、`selected` 及 `dropped` 的理由），并在「返回零来源或零选中」时以非零退出码失败。它是显式的真实数据检查，刻意不纳入普通单元测试或 CI，避免外部网络把发布门槛变脆。入口为根 `package.json` 的 `eval:retrieval-ranking-live`。

Sources: [retrieval-ranking-smoke.ts](../../scripts/eval/retrieval-ranking-smoke.ts#L13-L56), [retrieval-ranking-smoke.ts](../../scripts/eval/retrieval-ranking-smoke.ts#L57-L88), [package.json](../../package.json#L22), [retrieval-ranking.md](../../docs/retrieval-ranking.md#L23-L35)

## 已知边界与设计权衡

以下限制都能从代码直接读出，理解它们可以避免误用排序结果。

**不抓正文、不解析跳转。** v1 只使用条目自带的字段；若提供方已经解析过重定向，可以把权威 URL 放进 `canonicalUrl` 字段（`makeRanked` 优先采用），否则策略只能依赖 URL 形态与摘要文本。**聚类是对称关系的近似。** 关系记录是「相对已存在分组」的增量产物，并且贪心地在第一个匹配组上合并，簇结构因此依赖于成员与组的相遇顺序；测试用全排列证明桥接场景下结果与输入顺序无关，但这不构成对任意输入顺序无关性的普遍保证。**`same_content` 不受时间窗约束。** 完全相同的摘要文本无论相隔多久都合并——这对通稿是正确的，对周期性重复的模板化文本则可能过度合并。**追踪参数名单是硬编码的。** `ref` 与 `source` 这类参数在部分站点承载真实语义，删除它们是一种「宁可多收敛」的取舍；由于行为被 `policyVersion` 固定，任何放宽都应伴随版本号推进。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L78-L86), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L245-L273), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L290-L296), [retrieval-ranking.md](../../docs/retrieval-ranking.md#L37-L42)

**分词对中文语料灵敏度有限。** 规范化只把标点替换为空格，因此中文标题只会被标点切成若干片段，而不产生词级 token；这使查询相关性加分与近重复 Jaccard 在中文标题上的分辨率低于英文标题，`near_duplicate` 更依赖摘要（`excerpt`）是否被提供——注意近重复判定使用的是 `excerpt || title`，只有摘要缺失时才退回标题。**UI 侧尚未展示簇结构。** 排序结果已完整落在数据包中，但簇的可视化与 claim 级引用校验属于独立的集成工作。

Sources: [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L158-L182), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L237-L241), [ranking.ts](../../packages/shared/src/retrieval/ranking.ts#L264-L265), [retrieval-ranking.md](../../docs/retrieval-ranking.md#L37-L42)

## 继续阅读

排序结果的下游消费者是统一的证据契约与引用追溯：簇与决策如何映射成 `source` / `evidence` 的确定性身份，以及 claim 如何被校验，见 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md) 与 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)；数据包在整条管线中的位置与并发取数顺序，见 [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md)；进入排序之前的不可信文本净化与安全边界，见 [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)。