Folio 的深度研究（Deep Research）不是一次内存中的异步任务，而是一个**持久化的、可续跑的工作流实例**。当进程在取数、合成或发布任一阶段被硬杀（SIGKILL、断电、应用重启）之后，系统必须在同一个运行 ID 下继续，且不能把已经花掉的预算、已经取到的证据、已经发布的报告重复计算一次。这一页聚焦该保证的实现机制：检查点作为唯一事实源的确切结构、派发前的预留写序、三个阶段各自的"可重放/不可重放"边界，以及启动时如何把残留运行重建为可恢复状态。深度研究的计划形状与并发取数本身属于 [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md)，证据身份的结构属于 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L1-L33), [runner.ts](../../packages/shared/src/research/runner.ts#L61-L84)

## 权威性排序：检查点 > runs.json > 渲染进程内存

设计上只有一条排序规则：**检查点是权威事实源，`runs.json` 只是它的 UI 投影**。检查点文件位于 `research/checkpoints/<runId>.json`，而 `research/runs.json`、`research/reports/<id>.json`、`research/evidence/<id>.json`、`research/index.json` 全部是可从检查点重建或修复的派生投影。这条排序不是文档约定，而是源码中的显式声明，并在启动重建与报告重放两处被实际使用。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L14), [repository.ts](../../packages/shared/src/research/repository.ts#L11-L21), [service.ts](../../packages/shared/src/research/service.ts#L246-L292)

检查点版本 1 的载荷由 `summary`、`identity`、`plan`、`outcomes`、`synthesis`、`report`、`phase`、`budget`、`retry`、`inFlight`、`events` 十个字段组成。其中三个字段是恢复能力的支点：`plan` 冻结了能力清单与每个能力的具体输入（恢复时不再重新规划），`outcomes` 保存每次能力执行的记录与 provenance（据此判断"这一步是否已经完成"），`inFlight` 记录"已经派发但结果未落盘"的能力 ID 集合。`phase` 只有 `fetching / synthesizing / publishing` 三值，它决定了崩溃点落在哪一段可重放区间。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L15-L33)

持久化格式是一个带摘要的信封：`{checksum, payload}`，`checksum` 为 `payload` 字符串的 SHA-256。解码时先校验摘要，再把 `payload` 交给模式校验与语义校验；任何一步失败都抛出 `RESEARCH_CHECKPOINT_INVALID` 类错误，并且**原始文件保持不动**以便诊断。这让"截断写入""位翻转""手改版本号"三种故障都可区分地失败关闭。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L84-L155)

语义校验是这份契约真正严格的部位。它要求：`summary.id` 与文件名一致；`plan` 的能力 ID 唯一且顺序等于 `summary.plannedCapabilities`；`outcomes` 的能力 ID 唯一且是 `plan` 的子集；`status='success'` 的 outcome 必须带 `result`；`inFlight` 与 `retry.attempts` 的键都属于 `plan`；`budget.limits` 的键只能是 `BUDGET_KEYS`；所有事件的 `runId` 与 `parentRunId` 都必须等于本运行 ID。若存在 `synthesis`，其 section 键集合必须与 `plan` 一一对应；若 `phase='publishing'`，则必须同时存在 `synthesis` 与 `report`；若存在 `report`，其 `id` 必须恰为 `report-<runId>`，每个 section 最多带一条证据，且该证据必须指向一个 `status='success'` 的 outcome 及其匹配的 `runId`/`capabilityId`。换句话说，**"重复证据"和"没有事实支撑的 section"在磁盘层面就是非法的检查点**。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L88-L135)

落盘路径本身也是恢复语义的一部分。`saveCheckpoint` 先同步完成编码与校验（避免入队快照被 worker 后续改动污染），再串行化执行：创建唯一临时文件（`wx`、权限 `0o600`）、写入、`fsync`、原子 `rename`；在 Windows 上对 `EPERM/EACCES/EBUSY` 做指数退避重试，在非 Windows 上额外对目录做 `fsync`。这与 [原子化持久化：JSON 仓储抽象与写锁机制](10-yuan-zi-hua-chi-jiu-hua-json-cang-chu-chou-xiang-yu-xie-suo-ji-zhi.md) 讨论的写锁策略是同一条原则的另一处应用：**永不删除最后一个好文件**。

Sources: [repository.ts](../../packages/shared/src/research/repository.ts#L53-L118)

## 三阶段生命周期与恢复状态机

运行状态机名义上是 `queued → fetching → synthesizing → completed | partial | failed | cancelled`，但恢复能力要求把"未完成"和"已终止"区分成两个不同的终态族。`SETTLED_RESEARCH_STATUSES` 定义已完成结算的四种状态（`completed/partial/failed/cancelled`），只有不在此集合中的运行才允许被重建为 `interrupted` 并接受 `resume`。恢复本身又被显式建模为一个状态 `recovering`，它会先落盘再派发剩余工作——顺序不能反，否则崩溃在"已派发但未记录恢复"的窗口里，`recoveryCount` 会失真。

Sources: [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L12), [service.ts](../../packages/shared/src/research/service.ts#L95-L115)

下面的状态图描述了运行与恢复的完整转移。读图前只需记住两点约定：`interrupted` 不是终态，而是一个"等待用户决策"的挂起点；`recovering` 是 `interrupted` 的唯一后继，且每次进入都把 `recoveryCount` 加一并追加一条 `recovery` 事件。

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> fetching: launch(checkpoint 已落盘)
    fetching --> synthesizing: 全部可派发步骤有 outcome
    synthesizing --> publishing: synthesis 已落盘
    publishing --> completed: report 写入 + 终态提交
    publishing --> partial: 部分能力失败但仍有证据
    fetching --> cancelled: AbortSignal
    synthesizing --> cancelled: AbortSignal
    fetching --> interrupted: 进程崩溃 / 非取消异常
    synthesizing --> interrupted: 进程崩溃 / 合成失败
    publishing --> interrupted: 报告已存但终态未提交
    interrupted --> recovering: resume(同 runId)
    recovering --> fetching: 复用已存 outcome
    recovering --> synthesizing: 已有事实、无 synthesis
    recovering --> publishing: 已有 report，直接重放
    interrupted --> cancelled: discard
    interrupted --> [*]: restart(新 runId)
    completed --> [*]
    partial --> [*]
    failed --> [*]
    cancelled --> [*]
```

Sources: [service.ts](../../packages/shared/src/research/service.ts#L191-L244), [runner.ts](../../packages/shared/src/research/runner.ts#L124-L134), [runner.ts](../../packages/shared/src/research/runner.ts#L174-L187), [runner.ts](../../packages/shared/src/research/runner.ts#L238-L263)

## 派发前预留：外部读取边界的真正定义

"恰好一次的外部读取"在分布式系统中是不可达的：请求可能已经到达提供方，而进程在记录结果之前死亡，此时**没有任何本地信息能区分"未发出"与"已生效但未记录"**。Folio 的处理方式不是假装实现它是，而是把边界移到可判定的位置：**把"已派发"这件事本身先持久化**，从而让恢复时的判定退化为一次集合查询。

Sources: [docs/research-recovery.md](../../docs/research-recovery.md#L19-L22)

具体机制是 `charge()`：在调用 `executor.run` 之前，它先在同一次检查点写入中完成四件事——更新 `wallClockMs`、检查预算并在耗尽时抛出 `RESEARCH_BUDGET_EXHAUSTED`、累加预算计数、把该能力 ID 加入 `inFlight` 并递增 `retry.attempts[stepId]`。这四步在写入链上串行执行，且被 `await` 之后才真正派发请求。因此任何被派发过的读取，必然在磁盘上留下"尝试过"的痕迹；反之，磁盘上没有痕迹的读取一定没有被派发过。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L100-L123), [runner.ts](../../packages/shared/src/research/runner.ts#L148-L166)

调用链如下。注意 `charge` 与 `executor.run` 之间没有其他 `await` 分支，也没有"先跑再记账"的路径，这是该保证成立的唯一原因。

```mermaid
sequenceDiagram
    participant W as worker(≤4)
    participant R as ResearchRunner
    participant C as checkpoint 写链
    participant D as 磁盘
    participant P as 提供方
    W->>R: 取下一个 spec
    R->>R: charge('toolCalls', capId)
    R->>C: checkpoint(mutate)
    C->>C: wallClockMs / checkBudget / addUsage
    C->>C: attempts[capId]++ ; inFlight += capId
    C->>D: 编码+校验+临时文件+fsync+rename
    D-->>C: 完成
    C-->>R: 已持久化
    R->>P: executor.run(cap, input)
    P-->>R: 结果或异常
    R->>C: checkpoint(record)
    C->>D: outcomes += outcome ; inFlight -= capId ; step 事件
```

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L101-L123), [repository.ts](../../packages/shared/src/research/repository.ts#L84-L118), [runner.ts](../../packages/shared/src/research/runner.ts#L150-L163)

恢复时，筛选待办步骤的判据是"该能力是否已有 outcome"，而不是"是否成功"。这意味着**失败的读取同样被复用**：`research.news` 在崩溃前若已写入一条 `status='failed'` 的 outcome，恢复不会静默重试它，报告会诚实地把它标成失败/不可用。相反，只有"在 `inFlight` 中但无 outcome"的步骤会被重新派发——它是唯一存在不确定性的一类。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L136-L145), [docs/research-recovery.md](../../docs/research-recovery.md#L19-L21)

| 步骤状态（崩溃时刻） | 磁盘证据 | 恢复行为 | 典型计数结果 |
| --- | --- | --- | --- |
| 已成功并记录 | `outcomes` 有 success 记录 | 原样复用，不重新取数 | `retry.attempts[id] = 1` |
| 已失败并记录 | `outcomes` 有 failed/unavailable 记录 | 原样复用，报告标为不可用 | `retry.attempts[id] = 1` |
| 已派发但结果丢失 | `inFlight` 含该 id，`outcomes` 无记录 | 重新派发一次 | `retry.attempts[id] = 2` |
| 从未派发 | 两者皆无 | 正常派发 | `retry.attempts[id] = 1` |

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L117-L119), [runner.ts](../../packages/shared/src/research/runner.ts#L155-L162), [hard-kill.test.ts](../../packages/shared/src/research/hard-kill.test.ts#L49-L56)

`hard-kill.test.ts` 用真实 OS 信号验证了这张表：独立 Bun 进程先等 `company.profile` 写入结果、`research.news` 进入 `inFlight`，然后被 `SIGKILL`；新进程先 `reconcile` 得到 `interrupted`，再 `resume` 同一 ID，最终 `company.profile` 的尝试次数为 1、`research.news` 为 2、`recoveryCount` 为 1，且只产生一份报告。这组数字就是"边界"的可执行定义。

Sources: [hard-kill.test.ts](../../packages/shared/src/research/hard-kill.test.ts#L11-L65), [fixtures/crash-worker.ts](../../packages/shared/src/research/fixtures/crash-worker.ts#L11-L37)

## 合成阶段：事实冻结与"已存即不再生成"

合成阶段的可重放性来自一条更强的规则：**事实来自检查点，而不是重新取数；而一旦 synthesis 落盘，就永不重新生成**。运行器在恢复时从 `cp.outcomes` 重建 `runs` 与 `dataBundle`，并把 `recovery: {runId, attempt, onAgentRun}` 注入合成器输入；合成器的原文提示中带有 `[FOLIO_CHECKPOINT_SYNTHESIS_V1]` 哨兵，Pi 扩展据此在本轮内禁用**全部**工具（包括内置 shell/写工具），结束时恢复原工具集。这把"续跑"从"再跑一遍"改造成"对已冻结事实做一次解释"。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L189-L218), [packages/pi-extension/src/index.ts](../../packages/pi-extension/src/index.ts#L139-L160), [research-prompts.ts](../../apps/electron/src/main/research-prompts.ts#L14-L17)

合成的"至多一次"落盘发生在 `synthesis = cp?.synthesis ?? await ...` 之后：只有当检查点中尚无 synthesis 时才调用模型，调用结果立刻写入 `cp.synthesis`。因此未完成的模型请求可能被再发一次（`synthesisAttempts` 递增并保留已花费的计数），而**已保存的 synthesis 与 report 绝不会被重新生成**。崩溃发生在模型流式输出中途时，被杀的请求仍然算作一次尝试，这是有意为之的保守记账。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L193-L218), [runner.test.ts](../../packages/shared/src/research/runner.test.ts#L1-L40), [docs/research-recovery.md](../../docs/research-recovery.md#L23)

身份一致性在这一阶段被第二次检查。`resume` 时比较 `identity`（provider/model/config 指纹）与检查点中的副本，不一致直接抛 `RESEARCH_IDENTITY_CHANGED`；紧接着在合成前由 `beforeSynthesis` 钩子再比一次——因为取数阶段可能耗时很久，用户在期间切换模型是完全可能的。凭据本身不进检查点，`config` 存的是路由、api、endpoint、thinking 的哈希，而不是密钥。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L103-L109), [service.ts](../../packages/shared/src/research/service.ts#L204-L208), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L393-L403)

阻塞式身份检查也必须能被取消。`beforeSynthesis` 被包在 `withCancellation` 里，先注册 abort 监听再触发工作，并用 `Promise.race` 观察迟到的 rejection；否则一个忽略信号的身份查询会让取消永远挂起。合成侧的 `onAgentRun` 钩子在写入前重新检查 `signal.aborted`，保证被退役的合成不会向检查点追加事件——测试显式断言了"late-agent-run"不会出现在持久化事件里。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L195-L211), [runner.ts](../../packages/shared/src/research/runner.ts#L267-L287), [synthesis-cancellation.test.ts](../../packages/shared/src/research/synthesis-cancellation.test.ts#L75-L83)

## 发布阶段：稳定报告 ID 与幂等重放

发布被刻意设计成"对已保存报告的幂等重放，而不是新的合成"。这是整个恢复设计里唯一真正接近"恰好一次"的部分，因为它只涉及本地副作用：报告 ID 固定为 `report-<runId>`，于是在任何进程中重放都命中同一份文件与同一索引条目。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L131-L132), [runner.ts](../../packages/shared/src/research/runner.ts#L480-L482)

如果运行器手上已有 `cp.report`，它直接返回而不做任何其他工作——包括不重算 synthesis、不重新派发能力。服务层随后按 `saveReport → onReport → 提交终态` 的顺序执行：报告文件、派生证据包与索引先落盘，终态（`completed/partial`、`reportId`、`finishedAt`）后提交，并追加 `published` 事件。这个顺序保证了"存在终态报告"这一客户端可见断言永远不会先于报告本身出现。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L238-L256), [service.ts](../../packages/shared/src/research/service.ts#L210-L221)

`onReport` 钩子的契约是"必须按报告 ID 幂等"，因为它会在发布崩溃后被重放。现有实现满足这一点：`createOpinionFromReport` 按报告 ID 快照观点，`saveDiffForReport` 按 diff ID 做 upsert（并以 try/catch 降级为尽力而为）。测试用"写完报告后立刻抛错"的钩子制造发布期崩溃，验证恢复后 `phase='publishing'`、`report` 已存在，且重放不改变 `retry` 计数、不产生第二份报告。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L21-L22), [outcome/service.ts](../../packages/shared/src/outcome/service.ts#L35-L40), [research-diff/repository.ts](../../packages/shared/src/research-diff/repository.ts#L29-L36), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L100-L113)

`onRunComplete`（可观测性导出）被放在终态持久化**之后**，且吞掉自身异常。这解决了两个方向相反的失败：遥测失败不能把已完成的运行改成失败；而运行失败也不能因为遥测成功而被掩盖。测试同时断言"钩子看到的终态是 `partial`"与"磁盘上的终态也是 `partial`"，以及检查点上没有因遥测异常写入 `error`。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L222-L227), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L43-L66)

## 启动重建：reconcile 的三分支

进程启动时，`ResearchService` 构造函数立即发起 `reconcile()` 并把所有公开方法挂在其后（`command()` 用 Promise 链串行化，避免重建与 `start()` 竞争）。重建先读 `runs.json`（失败则忽略，因为检查点可独立发现），再遍历 `research/checkpoints` 目录，逐个解码。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L44-L56), [service.ts](../../packages/shared/src/research/service.ts#L246-L257), [repository.ts](../../packages/shared/src/research/repository.ts#L64-L82)

读图前只需注意一个前提：三个分支的判断顺序是"已结算 → 未结算 → 解码失败"，且第一个分支自身还承担投影修复职责。

```mermaid
flowchart TD
    A[进程启动 / 构造 ResearchService] --> B[listRunSummaries: 失败则忽略]
    B --> C[内存投影写入 runs.json 摘要]
    C --> D{遍历 listCheckpointIds}
    D --> E[decodeCheckpoint]
    E -->|解码或校验失败| F[summary=failed, recoverable=false<br/>原文件保持不动]
    E -->|成功| G{status ∈ SETTLED?}
    G -->|是, 且有 report+reportId| H[重写 report/evidence/index 投影]
    G -->|否| I[status=interrupted, recoverable=true<br/>追加 interrupted 事件并落盘]
    H --> J[内存投影更新]
    I --> J
    F --> J
    J --> K{还有摘要但无检查点?}
    K -->|是| L[interrupted, recoverable=false<br/>error=无持久检查点, 请重启或丢弃]
    K -->|否| M[replaceRunSummaries 重写 runs.json]
    L --> M
```

Sources: [service.ts](../../packages/shared/src/research/service.ts#L257-L292)

分支一的价值在于"检查点能反向修复投影"：如果报告文件或索引在崩溃/外部删除中丢失，只要检查点里的 `report` 与 `reportId` 仍在，启动时就会被重新写回。测试通过删除 `reports/<id>.json` 与 `index.json` 后重启，验证报告内容与列表都可恢复。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L261-L264), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L124-L135)

分支二与分支三区分了"可以诚实续跑"与"不能假装续跑"。解码失败或语义不一致的检查点被标为 `failed` 且 `recoverable=false`，文件字节保持原样，测试对截断、摘要错误、版本号被改、重复证据四种破坏都断言了"文件内容未变、无报告产出、可被 discard 转为 `cancelled`"。而只有 `runs.json` 摘要、没有检查点的历史运行被标为 `interrupted` 但 `recoverable=false`，UI 的 Resume 按钮因此被禁用——这是"不撒谎"的设计选择，而不是能力缺失。

Sources: [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L157-L195), [ResearchPanel.tsx](../../packages/ui/src/components/research/ResearchPanel.tsx#L299-L303)

磁盘故障这一类被单独处理。运行器抛错时，服务层**重新从磁盘加载最后一个已提交检查点**（而不是使用 worker 内存），标成 `interrupted/recoverable` 并写入脱敏错误；如果连这次写入都失败，则只在内存里放一个 `failed`、`recoverable=false` 的诊断，明确表示"该诊断未被持久化"，避免渲染进程永久轮询一个已经死掉的 worker。测试用一个"第二次起拒绝写入"的仓储验证了这条降级路径，并验证重启后仍可从最后的好检查点续跑。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L228-L243), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L137-L155)

## 三个用户决策与它们的持久化后果

挂起的运行暴露三个动作，它们对持久化的影响完全不同：`resume` 复用同一 ID 与同一检查点；`restart` 先 `discard` 旧运行（写为 `cancelled`）再以新 ID 重新开始，因此 `recoveryCount` 归零；`discard` 只改变状态、从不删除文件。

| 动作 | 旧运行 ID | 已存 outcome | 预算计数 | 报告 |
| --- | --- | --- | --- | --- |
| `resume` | 不变 | 全部复用 | 保留（含停机时间） | 已存则直接重放 |
| `restart` | 旧运行 `cancelled`，新 ID | 不复用 | 从零计 | 新报告，新 ID |
| `discard` | 不变，转 `cancelled` | 丢弃（但文件保留） | 丢弃 | 不产生 |

Sources: [service.ts](../../packages/shared/src/research/service.ts#L95-L143), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L197-L216)

并发 `resume` 被两层机制挡住：`command()` 把公开方法串行化，且 `resume` 内部在 `this.active` 中查到同 ID 活跃运行或状态已结算时直接返回摘要。测试同时发起三次 `resume`，断言合成只被调用一次、`recovery` 事件恰好一条、`recoveryCount` 为 1、`outcomes` 与 `retry.attempts` 与恢复前逐字节一致。已终止的 `cancelled` 运行即使再次 `resume` 也不会继续剩余步骤，且不会产生报告。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L52-L56), [service.ts](../../packages/shared/src/research/service.ts#L95-L99), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L68-L98), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L208-L216)

取消的持久化有一个易被忽略的防线：`persist()` 在写入前检查活跃运行的 `AbortSignal`，若已 abort 就**强制把摘要改写为 `cancelled`**。没有这道防线，一个正在收尾的 checkpoint 回调会把已经取消的运行重新写成 `fetching`，让下一个进程误判为可恢复运行。与之配套，页面级别的重启重建还依赖 Electron 的单实例锁（`requestSingleInstanceLock`），保证同一 `userData` 配置文件不会被两个主进程同时重建与写入。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L182-L189), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L24-L25), [docs/research-recovery.md](../../docs/research-recovery.md#L3)

## 预算：恢复不能成为绕过上限的通道

预算计数随检查点一起持久化，这带来两个非直观后果。其一，`wallClockMs` 在每次检查时按 `now() - startedAt` 重算，因此**停机时间被计入运行时长**——一个挂起两天的运行恢复后很可能立刻因 `wallClockMs` 超限而停止。其二，预算耗尽的判定发生在派发**之前**，而耗尽的错误会被服务层记录为 `interrupted`（而非不可恢复的失败），所以恢复后会再次因同一原因停止，且不会额外扣费；测试断言恢复后 `usage.modelCalls` 仍为 1 且没有任何报告产出。

Sources: [runner.ts](../../packages/shared/src/research/runner.ts#L109-L123), [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L173-L184), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L218-L228), [service.ts](../../packages/shared/src/research/service.ts#L220)

这里需要明确区分"预算"与"计费证据"：检查点里的 `inputTokens/outputTokens/costUsd` 是运行预算维度的会计，本实现并未接入提供方 token 计费，因此不能作为账单依据。真实提供方 usage 只存在于验收产物中（如 `model-usage-resume.json` 的 3599 tokens），并且明确排除了被杀掉的那次请求。

Sources: [run-budget.ts](../../packages/shared/src/kernel/run-budget.ts#L19-L44), [research-recovery-test-report.md](../../docs/research-recovery-test-report.md#L53), [model-usage-resume.json](../../docs/acceptance/research-recovery/model-usage-resume.json#L1-L13)

## 只读性校验：恢复路径不放大副作用面

研究流程只允许 `<symbol>.<market>` 形式的合法标的、已知策略 ID，并且在派发前校验能力已注册且 `riskLevel === 'read'`，否则抛 `RESEARCH_CAPABILITY_UNSAFE`。这条校验在**恢复时同样执行**，因为恢复走的是同一个派发回路；测试用 `riskLevel='write'` 的能力验证其 `execute` 从未被调用。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L66-L74), [runner.ts](../../packages/shared/src/research/runner.ts#L136-L145), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L230-L239)

## 可验证证据：从确定性测试到真实硬杀

确定性层覆盖了恢复的全部分支：`recovery.test.ts` 覆盖证据复用、重复 resume、发布重放、投影修复、磁盘故障、四类检查点破坏、历史运行、身份变更、取消、预算保留与只读校验；`synthesis-cancellation.test.ts` 覆盖合成期取消与迟到结果；`hard-kill.test.ts` 覆盖真实 OS 级 SIGKILL 跨进程续跑。

Sources: [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L42-L239), [synthesis-cancellation.test.ts](../../packages/shared/src/research/synthesis-cancellation.test.ts#L46-L94), [hard-kill.test.ts](../../packages/shared/src/research/hard-kill.test.ts#L11-L65), [docs/research-recovery-test-report.md](../../docs/research-recovery-test-report.md#L81)

真实故障注入则留下了可复核的产物。用真实 AgentKernel + DeepSeek 流式运行时 + Longbridge 新闻，在"首个真实模型流式增量之后、synthesis 保存之前"硬杀进程，再由新进程恢复：

| 观测项 | 结果 |
| --- | --- |
| 原/恢复后的 research ID | `research-1de3f102-…`（同一 ID） |
| 启动状态 | `interrupted`，`recoverable` |
| `recoveryCount` | 1 |
| 已存 news 结果 | 1 次尝试，恢复后逐字节一致 |
| 合成尝试 | 2（被中断的一次仍被计入） |
| 报告 / 证据引用 / section | 1 / 1 / 10，无重复 |
| 终态 | `partial`（news 成功，其余九项明确不可用） |

Sources: [verification.json](../../docs/acceptance/research-recovery/verification.json#L1-L21), [before-checkpoint.json](../../docs/acceptance/research-recovery/before-checkpoint.json#L1-L24), [after-checkpoint.json](../../docs/acceptance/research-recovery/after-checkpoint.json#L1-L42), [research-recovery-test-report.md](../../docs/research-recovery-test-report.md#L39-L54)

对照两份检查点可以直接读出边界：`before-checkpoint.json` 的 `status` 是 `synthesizing`、`recoveryCount` 为 0、`completedCapabilities` 只含 `research.news`；`after-checkpoint.json` 的 `status` 是 `partial`、`recoveryCount` 为 1、`reportId` 指向同一份报告。事件的 `runId` 与 `parentRunId` 全程不变，这正是 `validateCheckpoint` 强制校验的那条不变量。

Sources: [before-checkpoint.json](../../docs/acceptance/research-recovery/before-checkpoint.json#L2-L24), [after-checkpoint.json](../../docs/acceptance/research-recovery/after-checkpoint.json#L2-L40)

## 边界与已知局限

这一实现覆盖**进程终止**，而不是对一切硬件或掉电故障的普遍保证；Windows 不支持目录 `fsync`，因此该平台的原子替换保证弱于 POSIX。恢复的语义边界也可以一句话总结：**本地副作用（报告、证据包、索引、状态）按稳定 ID 幂等重放，远端读取则是"记录一次、复用一次，不确定的一次至少重试一次"**——把后者宣传成恰好一次会误导读者的容量规划与限流设计。

Sources: [docs/research-recovery.md](../../docs/research-recovery.md#L15), [docs/research-recovery.md](../../docs/research-recovery.md#L19-L22)

其余局限都是刻意的设计取舍：无检查点的历史运行拒绝恢复（`recoverable=false`）；身份指纹不匹配时拒绝恢复并要求重启；损坏检查点只读保留、从不自我修复；合成中断后的重试会重复消耗一次模型调用。桌面端 Pi/Electron 的实时故障注入在作者环境中未能通过（Mojo IPC 被沙箱拒绝），因此以 headless kernel 版本作为通过证据，两者是不同的集成边界。

Sources: [service.ts](../../packages/shared/src/research/service.ts#L95-L106), [recovery.test.ts](../../packages/shared/src/research/recovery.test.ts#L185-L195), [research-recovery-test-report.md](../../docs/research-recovery-test-report.md#L100-L107), [docs/research-recovery.md](../../docs/research-recovery.md#L67)

## 延伸阅读

要理解被冻结的事实如何变成可追溯的证据身份，继续阅读 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)；要理解检查点在流事件与渲染投影两侧的对应关系，参见 [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md) 与 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)；若关心合成提示中的外部文本处理，则进入 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)。