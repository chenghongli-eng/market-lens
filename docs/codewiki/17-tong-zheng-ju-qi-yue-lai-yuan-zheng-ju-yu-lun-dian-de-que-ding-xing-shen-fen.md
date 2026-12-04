Folio 在演进过程中并行产生了三套互不相通的证据表示：Copilot 的结构化金融事实（`FinancialEvidenceEnvelope`）、深度研究报告的论点引用（`EvidenceRef`）、以及网页/新闻条目（`NewsItem`）。它们各自为政导致的真正问题并不是"缺少类型"，而是**同一事实因来自不同子系统而获得不同的身份与元数据**——引用、溯源、校验都无法跨子系统对齐。统一证据契约引入一条 `Source → Evidence ↔ Claim → Answer/Report` 的关系链，把这些形状投影到一个带版本号、身份可确定性重算的视图上。本页只讨论该契约的**类型分层、身份派生规则、投影不变量、合并语义与持久化边界**；引用渲染与提示注入防御属于 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md) 的范围，报告生产管线属于 [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md)。

Sources: [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L1-L13), [contract.ts](../../packages/shared/src/evidence/contract.ts#L18-L33), [evidence-contract.md](../../docs/evidence-contract.md#L1-L10)

## 双层契约：类型在 core，派生在 shared

契约被刻意切成两层，这是它能够同时被主进程与服务层复用的前提。`packages/core` 只声明**纯类型与 schema 版本常量**（`EVIDENCE_CONTRACT_SCHEMA_VERSION = 'folio-evidence-contract/v1'`），不引入任何 Node 内置模块，因此渲染进程可以安全导入；`packages/shared` 的 `evidence/contract.ts` 才承担投影与哈希职责，并依赖 `node:crypto`。这种切分的直接后果是：**类型是跨进程合同，投影是实现细节**，UI 层可以消费 bundle 结构而不必携带哈希实现。

Sources: [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L13-L22), [contract.ts](../../packages/shared/src/evidence/contract.ts#L1-L16), [index.ts](../../packages/core/src/index.ts#L618), [index.ts](../../packages/shared/src/index.ts#L159)

```mermaid
graph TD
  subgraph core["@finagent/core（纯类型，无 runtime 依赖）"]
    T1["EvidenceSource / EvidenceItem / EvidenceClaim / EvidenceBundle"]
    T2["EVIDENCE_CONTRACT_SCHEMA_VERSION"]
  end
  subgraph shared["packages/shared（投影层，node:crypto）"]
    P1["projectFinancialEvidence"]
    P2["projectEvidenceRefs"]
    P3["projectNewsItems"]
    P4["projectTextEvidence"]
    B1["buildEvidenceBundle / buildReportEvidenceBundle"]
    G1["isEvidenceBundle / serialize / parse"]
    H1["deriveSourceId / deriveEvidenceId / deriveClaimId + stableJson"]
  end
  subgraph producers["既有生产者（仍是权威表示）"]
    A1["FinancialEvidenceEnvelope"]
    A2["EvidenceRef"]
    A3["NewsItem"]
    A4["filing / web 文档"]
  end
  A1 --> P1
  A2 --> P2
  A3 --> P3
  A4 --> P4
  P1 --> B1
  P2 --> B1
  P3 --> B1
  P4 --> B1
  B1 --> G1
  T1 -.-> B1
  T2 -.-> G1
  H1 -.-> P1
  H1 -.-> P2
  H1 -.-> P3
  H1 -.-> P4
```

契约明确声明自己是**整合而非新框架**：既有类型仍然是各生产方的权威表示，领域专属字段不被删除，不要求一次性迁移，投影函数只读输入、从不修改（测试用例对被投影的 `EvidenceRef` 做了冻结快照比对）。这条纪律决定了契约可以随时被重新计算，而不构成一次数据迁移。

Sources: [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L4-L11), [contract.ts](../../packages/shared/src/evidence/contract.ts#L31-L33), [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L220-L232)

## 关系模型：一对多与多对多

四个实体之间存在两类基数关系，且方向被单向固定。一个来源可产出多条证据，**每条证据必须属于恰好一个来源**（`EvidenceItem.sourceId` 是必填单值）；论点与证据是**多对多**——一个论点可引用多条证据，一条证据可支撑多个论点，但引用只由 Claim 单向持有 `evidenceIds[]`，Evidence 永不反向命名 Claim。这种单向性是刻意的：证据不感知自己被谁引用，才能让"同一条证据被新论点复用"不产生写入冲突，也让 bundle 合并只需处理 Claim 一侧。

Sources: [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L97-L142), [evidence-contract.md](../../docs/evidence-contract.md#L12-L22)

```mermaid
graph LR
  S["EvidenceSource<br/>sourceId: src_*"] -->|1 : N| E["EvidenceItem<br/>evidenceId: ev_*"]
  C["EvidenceClaim<br/>claimId: claim_*"] -->|evidenceIds[ ] 单向| E
  E -.->|不反向命名| C
  C --> R["Answer / ResearchReport"]
```

| 实体 | 身份前缀 | 时间维度是否参与身份 | 语义承诺 |
|------|----------|----------------------|----------|
| `EvidenceSource` | `src_` | 否（`retrievedAt` 不入哈希） | 同一文档/同一查询被再次观察仍是同一来源 |
| `EvidenceItem` | `ev_` | 是（`retrievedAt` 入哈希） | 同一事实稍后再次观察是同源**新观察**，保留各自 provenance |
| `EvidenceClaim` | `claim_` | 否（表述 + instrument 作用域入哈希） | 不同 run 产出相同表述共享同一 claimId 并合并证据 |

Sources: [evidence-contract.md](../../docs/evidence-contract.md#L36-L48), [contract.ts](../../packages/shared/src/evidence/contract.ts#L347-L365)

## 确定性身份：把易变维度压到唯一一层

整套契约的核心不变量是**"减去随机性"**：三个 ID 全部由 `sha256` 派生并截断 24 位十六进制，前缀风格与既有的 `fe_` 金融证据信封保持一致。但真正决定语义的是哈希输入的取舍——`sourceId` 只吃 `kind` 与来源身份（publisher / canonicalUrl / query），**不吃检索时间**，因此"同一份文档今天和明天各读一次"仍是同一来源；`evidenceId` 在 `sourceId + kind + 内容` 之外额外吃掉 `retrievedAt`，因此同一事实的第二次观察成为新的证据条目而非静默覆盖；`claimId` 只吃 `statement` 与 `instrumentId` 作用域，因此两次独立 run 说出同一句话会收敛为一个论点。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L347-L365), [evidence-contract.md](../../docs/evidence-contract.md#L36-L48), [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L59-L69)

```mermaid
flowchart TD
  A["投影输入"] --> B{"实体类型"}
  B -->|Source| C["stableJson([kind, origin])"]
  B -->|Evidence| D["stableJson([sourceId, kind, content[], retrievedAt])"]
  B -->|Claim| E["stableJson([statement, instrumentId ?? ''])"]
  C --> F["sha256 → hex → slice(0,24)"]
  D --> F
  E --> F
  F --> G["src_ / ev_ / claim_ 前缀 + 24 hex"]
```

两个容易被低估的实现细节支撑了这套身份。第一，所有哈希输入统一经 `stableJson` 序列化：对象键被排序、`undefined` 值被过滤并序列化为 `null`，因此**身份永不依赖对象键序**——测试直接用 `{symbol, period}` 与 `{period, symbol}` 两种顺序验证 `sourceId` 相等。第二，内容的多个组成部分被放进**数组**而非拼接成字符串再哈希：如果按 `unit + currency` 裸拼接，`unit='a|b', currency='c'` 与 `unit='a', currency='b|c'` 会碰撞成同一 ID；数组 + 结构化序列化消除了分隔符歧义，测试用五组仅在单位/币种切分上不同的取值证明五条证据全部保持独立。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L367-L380), [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L71-L96)

值得注意的是，这套键序无关的实现比契约之前的 `fe_` 信封更严格：`computeEnvelopeId` 使用 `hashText(runId:toolCallId:resultHash)`，而 `resultHash` 来自 `JSON.stringify` 快照（`hashJson`），并未做键排序。契约层选择 `stableJson` 并非重写旧 ID，而是在**新增命名空间里**消除一类潜在的身份漂移——这正是"增量演化"原则的落地方式：旧 ID 保持可读，新 ID 更严。

Sources: [financial-evidence.ts](../../packages/shared/src/evidence/financial-evidence.ts#L97-L103), [financial-evidence.ts](../../packages/shared/src/evidence/financial-evidence.ts#L228-L234)

## 四个投影函数：形状差异如何被吸收

投影层为每个既有形状提供一个适配器，输出统一为"分片"（`{sources, evidence, claims?}`），可直接喂给 `buildEvidenceBundle`。金融信封被拆成"1 个 `structured_finance` 来源 + 每个 value 一条 `structured_value` 证据"，并保留 `metric / value / originalValue / unit / currency / period / asOf` 这些金融语义；`EvidenceRef` 被拆成"1 个 `tool` 来源 + 1 条 `tool_result` 证据 + 1 条 `unverified` 论点"；新闻条目生成"1 个 `news` 来源 + 1 条 `text_excerpt` 证据"；通用文档入口 `projectTextEvidence` 覆盖 filing / web / news / other 四类来源。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L41-L211), [contract.ts](../../packages/shared/src/evidence/contract.ts#L213-L264), [evidence-contract.md](../../docs/evidence-contract.md#L50-L60)

| 投影函数 | 输入 | 来源 kind | 证据 kind | 额外产出 |
|----------|------|-----------|-----------|----------|
| `projectFinancialEvidence` | `FinancialEvidenceEnvelope[]` | `structured_finance` | `structured_value`（每 value 一条） | — |
| `projectEvidenceRefs` | `EvidenceRef[]` | `tool` | `tool_result` | 每条 1 个 `unverified` claim |
| `projectNewsItems` | `NewsItem[]` + 必填 `retrievedAt` | `news` | `text_excerpt` | — |
| `projectTextEvidence` | `TextEvidenceInput`（单条） | `filing` / `news` / `web` / `other` | `text_excerpt` | 可携带 `location` 与 `authority` |

投影过程中有四条**反伪造不变量**，它们比类型定义更能说明契约的意图。其一，结构化金融来源从不合成 `canonicalUrl`——该数据没有公开文档，缺 URL 是**有语义的**，其身份由 publisher + dataset + query 承担。其二，`projectNewsItems` 要求调用方显式传入检索时间（`options.retrievedAt`），因为**投影时刻不是检索时刻**；显式传入 `0` 也会被原样保留。其三，时间单位在边界处被显式换算：`NewsItem.timestamp` 按约定是 epoch **秒**，而契约的 `retrievedAt / publishedAt / asOf` 是毫秒，需要补齐千倍。其四，文本为空的新闻条目被整条跳过，避免留下没有证据的孤儿来源。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L53-L66), [contract.ts](../../packages/shared/src/evidence/contract.ts#L164-L211), [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L165-L201)

`asOf` 的解析体现同一类严谨性：证据的 `financial.asOf` 与 `freshness.asOf` 必须来自同一个解析结果 `resolvedAsOf = value.asOf ?? envelope.asOf`，因此 value 级粒度的行情时间会同时反映在金融语义与新鲜度语义上，不会出现两个字段互相矛盾的观测。`authority` 元数据同样只在调用方**实际已知**时填写（例如监管备案传 `{ primary: true, sourceClass: 'regulator' }`），投影层从不推断来源权威性。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L67-L105), [contract.ts](../../packages/shared/src/evidence/contract.ts#L223-L249), [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L139-L163)

## 合并语义：去重与并集的分界线

`buildEvidenceBundle` 接收可变数量的分片，其合并规则对三类实体并不一致，这条差异是理解 bundle 行为的关键。`sources` 与 `evidence` 按 ID **先到先得**：Map 中已存在的键会被直接丢弃，后出现的同 ID 对象不会做字段级合并，插入顺序被保留。`claims` 是唯一真正"合并"的实体：同 `claimId` 的论点保留首个的 `statement` 与 `verification`，但 `evidenceIds` 会被**并集**（保持既有顺序，新 ID 追加尾部）——这正是多对多映射的落地点。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L285-L320), [evidence-contract.md](../../docs/evidence-contract.md#L56-L58)

| 实体 | 去重键 | 冲突策略 | 可观察后果 |
|------|--------|----------|------------|
| `sources` | `sourceId` | 首个胜出，后者整体丢弃 | 同一来源的 `providerMeta` 以首次投影为准 |
| `evidence` | `evidenceId` | 首个胜出，后者整体丢弃 | 内容与 `retrievedAt` 相同即视为同一次观察 |
| `claims` | `claimId` | 保留首条表述，`evidenceIds` 并集 | 跨 run 的同表述论点收敛为一条，证据横向累积 |

这组规则在测试中被三类场景固定下来：跨 run 的同表述论点合并为 1 条 claim、携带 2 条证据；同一 `evidenceId` 可被多条 claim 同时引用；重复投影同一信封时 sources/evidence 各自归并为 1 条。合并语义与身份规则互为表里——**"什么算同一条"由哈希决定，"同一条如何收敛"由 Map 决定**。

Sources: [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L235-L275)

## 序列化边界：版本守卫是丢弃，不是迁移

bundle 出了进程边界就不再是可信内存对象，因此契约提供了三道闸门：`isEvidenceBundle` 做运行时结构校验（要求 `schemaVersion` **精确等于** `v1` 且三个数组字段齐备），`serializeEvidenceBundle` 产出带尾换行、2 空格缩进的稳定 JSON，`parseEvidenceBundle` 把 JSON 解析错误与版本不匹配统一处理为 `undefined`——**不抛异常、不做版本迁移**。这是一个明确的前向兼容策略：遇到未知版本时，调用方应当重新从权威输入派生，而不是尝试解释一个自己不理解的结构。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L322-L345), [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L98-L116)

往返稳定性在混合来源场景下被端到端验证：一个同时携带结构化金融证据、tool 论点证据、新闻摘录与监管备案摘录的 bundle，在 `serialize → parse` 之后与原始对象深度相等；`buildEvidenceBundle` 输出的 `schemaVersion` 恒为当前常量，因此重载不会再触发版本分歧。这种"重载后完全一致"的性质，是确定性身份最直接的收益——**ID 不需要在持久化层被信任，它们随时可以重算并被比对**。

Sources: [contract.test.ts](../../packages/shared/src/evidence/contract.test.ts#L277-L311)

## 持久化：报告是权威，bundle 是派生视图

深度研究报告的仓储层在 `saveReport` 中**双写**：先写 `research/reports/{id}.json`，再写 `research/evidence/{id}.json`，第二次写入的内容是 `buildReportEvidenceBundle(report)` 的即时投影。代码注释明确承认这两次文件写入不是原子的——因此设计上必须让 bundle **可再派生**：任何残缺或缺失的 bundle 都能从权威报告重新计算出来，不会成为唯一的真相载体。

Sources: [repository.ts](../../packages/shared/src/research/repository.ts#L124-L145), [repository.ts](../../packages/shared/src/research/repository.ts#L25-L31)

读取侧的 `getEvidenceBundle` 把三种失败情形归一到同一个返回值 `undefined`：报告早于 bundle 机制存在（旧布局只有报告文件）、bundle 文件损坏或不是合法 JSON、以及结构校验不通过。唯一的例外是报告 ID 本身不合法时会**抛出错误**而非静默返回——ID 会拼进文件路径，因此这里是路径穿越防护边界，而不是容错分支。仓储测试把这三种情形与"保存即重建完全一致""同一报告二次保存产生相同 bundle"一起固定下来，还包括空证据报告应持久化一个字段齐备的空 bundle 而非省略文件。

Sources: [repository.ts](../../packages/shared/src/research/repository.ts#L147-L164), [evidence-bundle.test.ts](../../packages/shared/src/research/evidence-bundle.test.ts#L71-L142)

```mermaid
sequenceDiagram
  participant P as "深度研究管线"
  participant R as "ResearchReportRepository"
  participant F as "JsonFileStore"
  participant V as "verifyReportClaims"
  P->>R: saveReport(report)
  R->>F: write research/reports/{id}.json
  R->>F: write research/evidence/{id}.json（buildReportEvidenceBundle 投影）
  Note over R,F: 两次写入非原子；bundle 可从 report 重新派生
  V->>R: getReport(reportId)
  R-->>V: ResearchReport（权威输入）
  V->>V: buildReportEvidenceBundle(report) 重算 bundle
  V->>V: 按 claimId 逐条校验 evidenceIds 可解析性
```

## 消费端：身份复用的真实收益

第一个把契约用于身份对齐的消费方是报告级论断校验。`verifyReportClaims` 不再自建 claim 列表，而是从 `buildReportEvidenceBundle(report)` 取 `claims`，用 `claimId` 直接作为校验请求的标识，并先做**可解析性闸门**：若某条 claim 的证据 ID 在 bundle 中找不到、来源 ID 不可解析、`availability !== 'available'`、或摘录文本为空，则不调用验证器，直接产出 `insufficient_evidence`。验证器返回结果后还有一道身份复核——返回的 `claimId` 必须与请求一致，`evidenceIds` 必须是被引用集合的子集，否则同样降级为 `insufficient_evidence`。这是"身份不可伪造"在消费端的直接体现：**验证器无法凭空创造一个 bundle 里不存在的证据关系**。

Sources: [claim-verifier.ts](../../packages/shared/src/research/claim-verifier.ts#L48-L100)

与此相对，UI 侧的 Source Inspector 与内联引用**尚未接入 bundle**。当前的引用装配仍由渲染侧从 `Message.financialEvidence` 与 `Message.toolCalls` 现场构建，且引用 ID 的选型是 **tool-call id**——它在两种后端（本地 emitter 与 Pi 工具结果）于生成期就存在、跨流式与持久化稳定，并通过 `FinancialEvidenceEnvelope.toolCallId` 关联到持久化的 `fe_*` 信封。这意味着目前存在两套并行的命名空间，任何接线动作都必须显式做映射，不能假设 `src_ / ev_ / claim_` 与 tool-call id 可以直接互换。

Sources: [citations.ts](../../packages/ui/src/lib/citations.ts#L10-L49), [SourceInspector.tsx](../../packages/ui/src/components/chat/SourceInspector.tsx#L30), [evidence-contract.md](../../docs/evidence-contract.md#L70-L74)

| 命名空间 | 生产者 | 派生输入 | 当前消费方 |
|----------|--------|----------|------------|
| `fe_*`（金融信封） | `buildFinancialEvidence` | runId + toolCallId + resultHash | 引用检查器、论断校验、UI 装配 |
| tool-call id | Agent 运行时 | 生成期分配 | 内联引用标记与 Source Inspector |
| `src_` / `ev_` / `claim_` | 契约投影 | kind + origin / +内容+retrievedAt / 表述+作用域 | 报告 bundle 持久化、`verifyReportClaims` |

## 显式未映射项：把不确定性写进类型

契约把尚未打通的语义作为**显式状态位**保留，而不是压平成"看起来统一"的字段。`availability` 有三态（`available / conflicted / unavailable`），但当前四个投影函数全部只产出 `available`；金融信封里的 `reconciliation`（多提供方对账）仅被原样塞进 `source.providerMeta`，尚未映射为 `conflicted`。同样，`EvidenceClaim.verification` 首版恒为 `unverified`，且它与 `claim-verifier.ts` 的 `ClaimVerificationStatus` **不是同一个枚举**——后者只有 `supported / contradicted / insufficient_evidence` 三态，缺少 `unverified`，`verifiedBy` 也尚未被写入。这两处是未来接线时必须显式处理映射的地方，而不是可以默认相等的别名。

Sources: [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L66), [evidence-contract.ts](../../packages/core/src/evidence-contract.ts#L122-L142), [contract.ts](../../packages/shared/src/evidence/contract.ts#L96), [claim-verifier.ts](../../packages/shared/src/research/claim-verifier.ts#L9-L11), [evidence-contract.md](../../docs/evidence-contract.md#L62-L68)

投影的透传策略同样是收敛的：`providerMeta` 与 `provenance` 只保留**已显式列举**的字段（`toolName / cacheHit / fallback / reconciliation` 与 `runId / toolCallId / toolName / capabilityId / provider`），未映射的领域字段不会自动透传，也不为此引入图数据库或强制各来源类型字段一致。这解释了为什么 claim 身份以"表述 + instrument 作用域"为界：报告的 `EvidenceRef.claim` 实际取自章节摘要文本，因此**措辞的任何改动都会产生新的 claimId**，只有逐字相同的表述才会跨 run 收敛——这是身份确定性的代价，也是可解释性的来源。

Sources: [contract.ts](../../packages/shared/src/evidence/contract.ts#L60-L65), [contract.ts](../../packages/shared/src/evidence/contract.ts#L97-L103), [runner.ts](../../packages/shared/src/research/runner.ts#L434-L451), [evidence-contract.md](../../docs/evidence-contract.md#L62-L68)

## 阅读路径

若你要继续追踪"证据如何被引用与校验"，下一步是 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)；若关心产生 `EvidenceRef` 的上游计划与取数过程，回到 [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md)；若关心 `fe_*` 信封如何从工具调用中生成，参见 [行情数据服务与工作区上下文共享](13-xing-qing-shu-ju-fu-wu-yu-gong-zuo-qu-shang-xia-wen-gong-xiang.md) 与 [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)；若关心 bundle 与报告"双写非原子"如何被上游检查点机制兜底，参见 [检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md)。