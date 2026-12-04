在 Folio 中，渲染进程从不"拥有"业务数据：会话、运行、消息与行情快照全部由主进程的 Agent 内核产生并持久化，渲染进程只把内核的输出投影成可渲染的 React 状态。本页聚焦这条投影链路的三个环节——**Jotai 原子如何分层建模、内核事件如何被裁剪成视图状态、以及渲染进程能向上发送什么**。事件协议本身的序号与回放语义、内核实体模型、IPC 白名单的安全设计分属其他页面，此处只在与投影边界直接相关时引用。

Sources: [architecture.md](../../docs/architecture.md#L44), [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L6-L8)

## 状态所有权：三层进程与一份真相

系统架构文档把整体数据流描述为一条单向链：Workbench Shell → 渲染进程 atoms（仅作 view cache）→ 白名单 IPC → `AgentKernelHost` → `AgentKernel` → 事件流 → `agent:event` 推送 → React UI。文档对渲染进程的约束是一句明确的话：渲染进程从不直接写会话、运行或消息，它从内核水合（hydrate）状态并把事件流投影进 Jotai。

Sources: [architecture.md](../../docs/architecture.md#L11-L44)

这种分层让"状态"可以按**归属**而非按**界面**切分。下表是三个进程各自持有、且彼此不可替代的状态类型：

| 状态类别 | 权威持有者 | 渲染进程中的形态 | 失效/丢失后的后果 |
|---|---|---|---|
| 会话、运行、消息（持久化） | 主进程内核，落盘到 `<userData>/store` | `sessionsAtom`、`messagesAtomFamily(id)`、`runViewAtom` | 可从内核重新水合 |
| 流式运行中的瞬时视图 | 主进程 RunManager（内存） + 事件推送 | `runViewAtom`、`streamLogAtom` | 需重新订阅或回放补齐 |
| 行情/组合快照（外部数据） | 主进程 MarketDataService | `quoteCacheAtomFamily`、`portfolioCacheAtom` | 缓存标记过期后重取 |
| 用户偏好与导航上下文 | 渲染进程 localStorage | `persistedAtom(...)`（`navSectionAtom` 等） | 退回默认值，不影响业务数据 |

Sources: [architecture.md](../../docs/architecture.md#L198), [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L18-L26), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L21-L28), [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L46-L49)

一个经常被忽略的细节是**存储作用域**：渲染进程入口只挂载 `React.StrictMode` 与 `App`，而 `App` 只把 `finagentClient` 交给 `AppShell`；`AppShell` 内部虽有 `FinagentClientProvider`、`I18nProvider`、`ThemeProvider` 等 Provider，却**没有 Jotai `Provider`**。因此全部原子实际共享 jotai 的模块级默认 store，是渲染进程内的事实单例——这也解释了为什么原子测试必须显式 `createStore()` 才能彼此隔离。

Sources: [main.tsx](../../apps/electron/src/renderer/main.tsx#L11-L16), [App.tsx](../../apps/electron/src/renderer/App.tsx#L1-L8), [AppShell.tsx](../../packages/ui/src/components/layout/AppShell.tsx#L23-L43), [runAtoms.test.ts](../../packages/ui/src/atoms/runAtoms.test.ts#L36-L45)

```mermaid
flowchart LR
  subgraph Main["主进程（唯一真相）"]
    K["AgentKernel<br/>sessions / runs / messages"]
    H["AgentKernelHost<br/>入参校验 + toIpcResult 信封"]
    K --> H
  end
  subgraph Pre["preload（contextBridge）"]
    API["window.electronAPI"]
  end
  subgraph Ren["渲染进程（投影缓存）"]
    ATOMS["Jotai atoms（模块级默认 store）"]
    UI["React 组件"]
    ATOMS --> UI
    UI -- "调用写态 atom / client 方法" --> ATOMS
  end
  H -- "invoke 返回 {ok,data | ok:false,error}" --> API
  H -- "webContents.send：agent:event / agent:stream" --> API
  API -- "await 结果 → 水合原子" --> ATOMS
  API -- "订阅回调 → 投影原子" --> ATOMS
  UI -- "上行 invoke" --> API
```

## 三条数据路径：拉取、推送与持久化

渲染进程与主进程之间只有三种交互形态，它们的状态更新语义完全不同。**拉取（pull）** 走 `ipcRenderer.invoke`，返回统一的 `ApiResult<T>` 信封，由写态原子写入缓存；**推送（push）** 走 `ipcRenderer.on`，主进程 `attach(window)` 时把内核 `runs.subscribe` 的事件逐条 `webContents.send('agent:event', event)`，同时把流协议通道以 `agent:stream` 并行投递；**持久化（persist）** 完全绕过 IPC，直接读写 localStorage。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L500-L521), [preload/index.ts](../../apps/electron/src/preload/index.ts#L202-L231)

| 维度 | 拉取（invoke） | 推送（on） | 持久化（localStorage） |
|---|---|---|---|
| 触发者 | 渲染进程（用户动作或挂载） | 主进程（内核事件） | 渲染进程（原子 set） |
| 返回形态 | `{ ok: true, data }` / `{ ok: false, error }` | 无返回值，纯回调 | 无返回值 |
| 失败语义 | 信封内 `error.code` / `error.message` | 事件丢失 = 投影缺失，需回放或重水合 | 静默忽略，永不抛错 |
| 幂等来源 | 由调用方保证（重新水合覆盖） | 由 reducer 保证（runId + sequence 去重） | 由读写键唯一性保证 |
| 代码入口 | `client.*` → `finagentClient.ts` 适配 | `KernelBridge` 的 effect | `persistedAtom` / 存储标志 |

Sources: [client.tsx](../../packages/ui/src/client.tsx#L179-L196), [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L28-L50), [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L58-L77)

持久化被刻意限制在"真正的偏好与工作上下文"上：`persistedAtom` 在模块初始化时同步读取 localStorage、每次 set 时写回，并在读取异常或无 `window` 时退回初始值。模块注释明确排除瞬时加载态与错误态——这与下文缓存原子的 `loading`/`error` 字段形成互补：**瞬时状态只在内存里，跨重启的只有偏好**。

Sources: [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L1-L7), [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L26-L46)

## 原子形态学：五种投影原语

`packages/ui/src/atoms/` 下的原子并非同一类对象，而是五种职责清晰的投影原语。理解这一分类是读懂投影逻辑的前提，因为"该把状态放哪一层"几乎总能由此推出。

Sources: [index.ts](../../packages/ui/src/atoms/index.ts#L1-L9)

| 形态 | 结构特征 | 典型实例 | 关注点 |
|---|---|---|---|
| 原始缓存态 | `atom<T>(initial)`，被整体替换 | `sessionsAtom`、`runViewAtom`、`lastRunSummaryAtom`、`llmStateAtom` | 只存快照，不存推导 |
| 派生态 | `atom((get) => ...)`，无副作用 | `activeSessionAtom`、`activeMessagesAtom`、`workspaceContextAtom`、`portfolioViewAtom` | 由其他原子纯函数推出，不重复存储 |
| 写态（action） | `atom(null, async (get, set, ...) => ...)` | `hydrateSessionsAtom`、`fetchQuoteAtom`、`cancelRunAtom`、`applyAgentEventAtom` | 唯一允许调用 client / 修改缓存的入口 |
| 家族缓存 | `atomFamily((key) => atom(...))` | `messagesAtomFamily`、`quoteCacheAtomFamily` | 按键惰性分配，支持 `remove(key)` 回收 |
| 持久化态 | `persistedAtom(key, initial)` | `navSectionAtom`、`agentPanelVisibleAtom` | 写入即落 localStorage |

Sources: [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L9-L28), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L46-L48), [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L14-L18), [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L65-L77), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L136-L193), [llmAtoms.ts](../../packages/ui/src/atoms/llmAtoms.ts#L25-L32)

派生态是"投影"二字最直接的体现。`workspaceContextAtom` 把 `activeSymbolAtom`、`activeViewAtom`、`selectedPositionAtom`、`compareSymbolsAtom` 组合成 `WorkspaceContext`，并刻意省略空字段；`portfolioViewAtom` 把"选中账户"这一 UI 概念映射成持仓切片，且对 `manual:` 前缀的账户改走手动组合数据，绝不与券商快照合并。这两处说明：**派生层负责业务语义，原始层只负责保存内核/用户的原始输入**。

Sources: [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L6-L12), [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L66-L77), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L97-L108), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L170-L192)

写态原子的签名统一把 `client` 作为参数传入，而不是在原子模块内直接访问 `window.electronAPI`（研究模块的旧式函数是例外，它们通过 `window.electronAPI` 检测通道并在缺失时返回空）。参数注入让写态原子在测试与不同宿主环境（Electron、纯 Web demo）中都能装配同一个实现。

Sources: [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L35-L38), [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L83-L86), [researchAtoms.ts](../../packages/ui/src/atoms/researchAtoms.ts#L27-L42)

## 内核事件的投影：三道守卫与四个落点

`applyAgentEventAtom` 是渲染进程中唯一的 Agent 事件入口，也是整个投影链路的枢纽。它把 8 类 `AgentEvent` 映射到四种视图状态：**transcript（`messagesAtomFamily`）**、**live run（`runViewAtom`）**、**run 摘要（`lastRunSummaryAtom`）**、**会话状态（`sessionsAtom[].status`）**。原子文件的注释直接给出了设计基调：内核是真相来源，这些原子只是 `agent:event` 流的纯投影。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L127-L140), [core/index.ts](../../packages/core/src/index.ts#L210-L237)

第一道守卫是**会话过滤**：若事件的 `sessionId` 不等于 `activeSessionIdAtom`，整个事件被丢弃。原因写在注释里——深度研究、投资逻辑、组合合成的内部会话与可见 copilot 共用同一条内核事件总线，这些"一次性会话"不能在聊天区冒泡。第二道守卫是**运行身份匹配**：处理增量与工具事件前要求 `runView` 存在且 `runId` 与 `sessionId` 双重匹配，从而隔离陈旧运行残留的事件。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L135-L141), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L169-L170), [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L30-L33)

第三道守卫在**终态事件**上分叉。`run_completed` 把 `runView.answer` 固化为一条 `assistant-${runId}` 消息、把会话状态改回 `idle`、写入 `lastRunSummary`，然后清空 `runView`。`run_failed` 则先判断错误码是否属于运行时基础设施失败（`isRuntimeInfraCode`）：如果是，**不生成 assistant 消息**，而是保留 `runView` 并挂上 `infraError`，让面板渲染运行时横幅与重试入口；否则按普通失败或取消生成消息，并保留 `stopReason`/`stopDetail` 供运行页脚展示。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L204-L237), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L239-L307), [core/index.ts](../../packages/core/src/index.ts#L341-L358)

下表把事件类型与原子落点对齐，可作为新增事件时的对照清单：

| 事件类型 | `runViewAtom` | `messagesAtomFamily` | `sessionsAtom` | `lastRunSummaryAtom` |
|---|---|---|---|---|
| `run_started` | 置为新 `RunView`（answer 空） | 追加 `payload.userMessage` | `status='running'`，`messageCount+1` | `status='running'`，保留已捕获的 `workspaceContext` |
| `message_started` | 不变（显式 no-op） | 不变 | 不变 | 不变 |
| `message_delta` | `answer` 整体替换为 `payload.answer` | 不变 | 不变 | 不变 |
| `message_completed` | `answer` 整体替换 | 不变 | 不变 | 不变 |
| `tool_started` | 按 `toolCall.id` 去重后追加 | 不变 | 不变 | 不变 |
| `tool_completed` | 按 id 替换对应工具调用 | 不变 | 不变 | 不变 |
| `run_completed` | 置 `null` | 追加 assistant 消息（含全部 toolCalls） | `status='idle'`，计数 +1 | `status='completed'`，`toolCount` |
| `run_failed`（基础设施） | 保留并写 `infraError` | 不追加 | `status='idle'` | `status='failed'` |
| `run_failed`（普通/取消） | 置 `null` | 追加失败或取消消息 | `status='idle'`，计数 +1 | `status='cancelled' \| 'failed'` |

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L144-L307)

值得强调的是 `message_delta` 的语义：`payload.answer` 是**累积答案**而非增量片段，投影因此写成整体替换 `answer: event.payload.answer`。这带来一个重要的健壮性属性——同一事件重复投递不会造成文本重复，投影天然对至少一次投递（at-least-once）安全。同理，`tool_started` 在追加前按 `toolCall.id` 过滤旧项，避免同一工具被投影两次。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L172-L193)

```mermaid
flowchart TD
  E["AgentEvent（agent:event 推送）"] --> G1{"sessionId === activeSessionIdAtom ?"}
  G1 -- "否" --> D1["丢弃：内部综合会话保持静默"]
  G1 -- "是" --> T{"event.type"}
  T -- "run_started" --> R1["messages += userMessage<br/>sessions.status = running<br/>runView = 新 RunView<br/>lastRunSummary.status = running"]
  T -- "增量 / 工具事件" --> G2{"runView 存在且 runId、sessionId 匹配 ?"}
  G2 -- "否" --> D2["忽略：陈旧 run 的残留事件"]
  G2 -- "是" --> R2["替换 runView.answer<br/>或按 toolCall.id 更新 toolCalls"]
  T -- "run_completed" --> R3["messages += assistant 消息<br/>sessions.status = idle<br/>runView = null"]
  T -- "run_failed" --> G3{"isRuntimeInfraCode(error.code) ?"}
  G3 -- "是" --> R4["保留 runView + infraError<br/>面板渲染运行时横幅"]
  G3 -- "否" --> R5["messages += 失败/取消消息<br/>runView = null"]
```

## 并行缓冲：流事件协议的幂等日志

除 `agent:event` 外，`KernelBridge` 还订阅了 Stream Event Protocol v1 的 `agent:stream` 通道，并把每条事件喂进 `applyStreamEventAtom`。这条路径的设计目标写在文件头注释里：在不改动现有渲染路径的前提下，按 run 有序缓存并按 `sequence` 幂等去重，为后续的 `text_delta` 增量渲染与显式 `cancelled` 状态做准备——也就是说，**这是一条"先接线、后消费"的并行通道**。

Sources: [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L1-L13), [KernelBridge.tsx](../../packages/ui/src/components/kernel/KernelBridge.tsx#L38-L42)

`reduceStreamLog` 是一个纯函数 reducer，状态包含四个字段：按 `runId` 分组的有序事件数组、被幂等丢弃的计数 `drops`、序号出现 gap 或乱序的次数 `anomalies`、以及最近一条输入 `last`。幂等判断刻意做了复杂度优化：只有当 `sequence <= lastSeq`（即可能落在已见区间内）时才扫描数组去重，避免长 run 下每条事件都全量遍历导致的 O(n²)；发生乱序时才对数组排序并累加 `anomalies`。

Sources: [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L15-L50)

| 字段 | 含义 | 观测价值 |
|---|---|---|
| `byRun` | `runId → 该 run 的有序事件数组` | 渐进渲染的数据源 |
| `drops` | 重复 `sequence` 被丢弃的次数 | 重放/重连是否重复投递 |
| `anomalies` | 序号乱序或缺口次数 | 协议健康度指标 |
| `last` | 最近一条 `{ sessionId, event }` | 调试与断点排查 |

Sources: [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L15-L24)

当前代码库中，`streamLogAtom` 仅被 `applyStreamEventAtom` 写入、尚无组件读取，`applyStreamEventAtom` 也仅由 `KernelBridge` 调用。因此它是**只写不读的观察缓冲区**，其正确性由单测而非 UI 保证：测试覆盖了顺序累积、重复丢弃、乱序重排 + anomaly 计数、中间位置重复、跨 run 隔离与 `last` 保留六种情形。协议本身（单调序号、取消语义、`runs:stream-replay` 的断线补发）属于 [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)。

Sources: [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L52-L58), [streamAtoms.test.ts](../../packages/ui/src/atoms/streamAtoms.test.ts#L21-L71), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L601-L613)

## 同步时机：水合、懒加载与运行后回填

投影的时序由 `KernelBridge` 的三个 effect 决定，它被渲染在 Provider 之下、业务树之外的 `null` 组件。第一个 effect 做两件事：调用 `hydrateSessionsAtom` 水合会话列表，并注册 `onAgentEvent` 监听；其 cleanup 直接返回 `onAgentEvent` 给的退订函数，因此监听器生命周期严格绑定 React effect，避免热更新或重复挂载造成重复投递。第二个 effect 以同样方式订阅 `agent:stream`。第三个 effect 实现**消息懒加载**：仅当当前会话未出现在 `loadedSessionIdsAtom` 中时才拉取消息，从而在切换会话时不重复请求。

Sources: [KernelBridge.tsx](../../packages/ui/src/components/kernel/KernelBridge.tsx#L13-L51), [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L48-L60)

水合本身也带投影裁剪：`hydrateSessionsAtom` 从 `kernel:hydrate` 拿到会话列表后，过滤掉标题为 `Research` 或以 `__folio_internal_` 开头的内部会话，只在没有活动会话时选中第一条。这与事件侧的第一道守卫是同一策略在两个方向上的实现——**内部会话既不可见、也不接收事件**。

Sources: [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L35-L46)

运行时还有一个关键的**回填**动作。`run_completed` 事件的载荷不携带金融证据（证据信封在 run 结算时才构建），因此 AgentPanel 用 `wasRunningRef` 记录"刚才是否在运行"，一旦从 running 变为非 running 就重新 `loadMessages`，用持久化后的、带可解析引用的消息替换实时合成的那一条。这解释了为什么投影层对 transcript 采取"追加 + 事后覆盖"而非"逐帧构建"的策略：**实时态服务交互，持久态服务正确性**。

Sources: [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L110-L123), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L204-L222)

启动运行时，AgentPanel 还做了一次"上下文捕获"：在调用 `kernel.startRun` 之前，先把当前 `workspaceContextAtom` 的值写进 `lastRunSummaryAtom`。原因是这份上下文属于**发起时刻的事实**，事后无法从原子重建；`run_started` 与 `run_completed` 的投影都用 `previous?.workspaceContext` 透传它，只有实时运行才会在 Trace 面板中被标记为 Live。

Sources: [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L146-L167), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L157-L165), [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L226-L234)

```mermaid
sequenceDiagram
  participant UI as AgentPanel
  participant CL as client（渲染侧适配）
  participant PL as preload
  participant MN as AgentKernelHost
  participant BR as KernelBridge
  participant AT as Jotai atoms
  AT-->>UI: workspaceContextAtom 当前值
  UI->>AT: setLastRun({status:'running', workspaceContext})
  UI->>CL: kernel.startRun(sessionId, text, ctx)
  CL->>PL: ipcRenderer.invoke('runs:start')
  PL->>MN: handle → toIpcResult(...)
  MN-->>PL: {ok:true,data:Run} 或 {ok:false,error}
  PL-->>UI: Promise 结果（失败则回显错误、恢复输入）
  MN-->>PL: webContents.send('agent:event')
  PL-->>BR: onAgentEvent 回调
  BR->>AT: applyAgentEventAtom(event)
  AT-->>UI: runViewAtoman / lastRunSummaryAtom 更新
  Note over UI,AT: run 结束后重新 loadMessages 回填带证据的消息
```

Sources: [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L146-L167), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L504-L516), [KernelBridge.tsx](../../packages/ui/src/components/kernel/KernelBridge.tsx#L30-L36)

## IPC 上行边界：白名单、信封与二次校验

渲染进程能对主进程说什么，由 preload 的 `contextBridge.exposeInMainWorld('electronAPI', ...)` 一处决定。暴露的对象是手写的嵌套 API 表面——`kernel`、`market`、`llm`、`research`、`evaluation` 等命名空间，每个方法只是对固定频道名的一次 `ipcRenderer.invoke`。`ipcRenderer` 本身、频道名字符串以及 Node 能力都不出现在暴露对象里，因此渲染进程无法拼装任意频道调用。

Sources: [preload/index.ts](../../apps/electron/src/preload/index.ts#L195-L231), [preload/index.ts](../../apps/electron/src/preload/index.ts#L421-L427)

渲染侧的适配层 `finagentClient.ts` 把 `window.electronAPI` 包装成 `FinagentClient` 接口；若 `window.electronAPI` 不存在（浏览器预览、测试或降级宿主），直接返回 `fallbackClient`。这里的 `ipcResult<T>` 只是一个类型断言而非运行时校验——这是有意的取舍：**上行边界的类型安全由主进程的入参校验承担，而非渲染侧的乐观断言**。

Sources: [finagentClient.ts](../../apps/electron/src/renderer/marketlensClient.ts#L12-L29), [client.tsx](../../packages/ui/src/client.tsx#L179-L196)

主进程一侧，每个 `ipcMain.handle` 都把处理器包进 `toIpcResult`：成功返回 `{ ok: true, data }`，失败则先经 `toIpcError` 归一化（错误信息脱敏后）再返回 `{ ok: false, error }`，同时把已脱敏的条目压入主进程错误环形缓冲区，供诊断导出使用——渲染侧错误刻意不进入该缓冲区。

Sources: [main/index.ts](../../apps/electron/src/main/index.ts#L110-L139), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2729-L2750), [core/index.ts](../../packages/core/src/index.ts#L360-L362)

载荷校验是上行边界的实质内容。`requireString` / `requireObject` 把 `unknown` 收窄成受控类型并以 `INVALID_ARGUMENT` 拒绝非法输入；`startRun` 把 `workspaceContext` 逐字段重建为一份**白名单投影**——`activeSymbol` 强制大写，`activeView` 只接受五个枚举值，`comparisonSymbols` 要求字符串数组，其余字段一律丢弃；`streamReplay` 则要求 `lastSequence` 是非负整数，把"负数/小数/NaN"明确视为非法客户端状态。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2783-L2793), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L543-L570), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L601-L613)

下表归纳了渲染进程最常触碰的上行通道及其边界处理：

| 上行通道 | 载荷来源 | 主进程校验 | 返回信封 |
|---|---|---|---|
| `kernel:hydrate` | 无参数（挂载时触发） | 无入参 | `{ sessions }` |
| `sessions:create` / `sessions:delete` | 会话标题、会话 id | `typeof title === 'string'`、`requireString` | `SessionMeta` / `void` |
| `sessions:getMessages` / `sessions:listRuns` | 会话 id | `requireString` | `Message[]` / `Run[]` |
| `runs:start` | 会话 id、文本、`workspaceContext` | `requireObject` + 字段级白名单 + 符号大写化 | `Run` |
| `runs:cancel` | 会话 id、运行 id | 双 `requireString` | `void` |
| `runs:stream-replay` | `runId` + `lastSequence` | 游标非负整数校验 | 回放结果或"不可恢复" |
| `openExternal` / `connections:*` / `evaluation:*` | 各频道自定义 | 各 handler 内部校验 | 各自 DTO |

Sources: [preload/index.ts](../../apps/electron/src/preload/index.ts#L202-L231), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L527-L613), [main/index.ts](../../apps/electron/src/main/index.ts#L110-L139)

这条边界同时也是**信息裁剪线**。渲染侧的能力类型 `CapabilityMetadata` 注释写着"schemas never cross IPC"——能力清单只传 id、名称、描述、类别、风险等级、认证方式与工具名，JSON Schema 留在主进程；凭据类接口只暴露 `setCredential` / `listCredentials` 这类动作与脱敏后的 `CredentialInfo`，密钥本身不进入渲染进程内存。关于白名单、凭据加密与命令注入防护的完整设计，见 [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)。

Sources: [client.tsx](../../packages/ui/src/client.tsx#L65-L74), [preload/index.ts](../../apps/electron/src/preload/index.ts#L87-L100)

## 边界失效时的降级策略

当 IPC 通道不可用或返回失败时，渲染进程有两种**截然不同**的应对方式，选择取决于"该数据缺失是否会让界面误导用户"。第一种是**静默降级为空**：`unwrapIpcResult` 把非信封值、`ok: false` 一律折叠为 `null`；`client/alerts.ts` 的三个加载器在方法缺失、抛错或 `ok: false` 时返回空数组，注释明确写着"通道未接线时 UI 不应崩溃"。

Sources: [unwrap.ts](../../packages/ui/src/client/unwrap.ts#L3-L13), [alerts.ts](../../packages/ui/src/client/alerts.ts#L4-L62)

第二种是**诚实报错**：行情与组合缓存不只存数据，还存 `loading` / `error` / `timestamp` / `isDemo`，失败时会把旧数据清空（`quoteAtoms` 明确注释"失败的行情请求是"不可用"，绝不是隐式 demo"，且一并清空旧值以免过期刷新看起来像最新）；组合缓存则用 `portfolioFailureFromError` / `portfolioFailureFromSnapshot` 对失败分类，只有在"未连接"或"无账户权限"这类引导性场景下才回退到带 `isDemo` 标记的样例持仓。

Sources: [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L94-L124), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L30-L84), [portfolioFailure.ts](../../packages/ui/src/lib/portfolioFailure.ts#L1-L20)

| 失效情形 | 降级行为 | 用户可见后果 |
|---|---|---|
| `window.electronAPI` 不存在 | 返回 `fallbackClient`，每个方法回 `CLIENT_UNAVAILABLE` | 界面可渲染，但动作显式失败 |
| 通道方法未接线 | 防守型加载器返回空数组/`false` | 列表为空，不崩溃 |
| 行情请求失败 | 清空 `data`，置 `error`，`isDemo=false` | 展示错误/不可用，不伪装最新 |
| 组合未连接/无权限 | 回退样例持仓并标 `isDemo` | 有未接数据徽标 |
| 组合超时/其它失败 | `data=null`，保留分类后的 `failure` | 展示失败原因 |
| 事件推送丢失 | 投影缺帧；可经 `runs:stream-replay` 或重水合补齐 | 需重连/重放恢复 |

Sources: [finagentClient.ts](../../apps/electron/src/renderer/marketlensClient.ts#L16-L19), [client.tsx](../../packages/ui/src/client.tsx#L311-L329), [alerts.ts](../../packages/ui/src/client/alerts.ts#L28-L61), [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L110-L123), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L68-L82)

## 新鲜度：TTL 与派生新鲜度信号

缓存原子的"过期"不是自动重取，而是一个**显式的派生态信号**。行情缓存 TTL 为 30 秒、组合缓存 TTL 为 2 分钟，各自配一个 `isQuoteStaleAtom(symbol)` / `isPortfolioStaleAtom` 派生态供组件决定是否刷新；`timestamp` 由写态原子在成功时写入，失败时清零，因此"过期"和"缺数据"被统一成同一个可渲染条件。

Sources: [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L6-L6), [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L126-L133), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L8-L8), [portfolioAtoms.ts](../../packages/ui/src/atoms/portfolioAtoms.ts#L86-L90)

自选列表还展示了另一种"投影再投影"：`watchlistMarketSourceAtom` 遍历每个 symbol 的缓存，汇总实际打戳的提供方名称与是否延迟；`watchlistLatestTimestampAtom` 取其中最新时间戳；`watchlistQuotesAreDemoAtom` 判断是否全员样例数据。这些派生态不发起任何 IPC，只是把家族缓存折叠成界面可直接消费的新鲜度文案——**数据获取与新鲜度表达被彻底解耦**。

Sources: [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L31-L61), [quoteAtoms.ts](../../packages/ui/src/atoms/quoteAtoms.ts#L140-L147)

## 可测试性：纯 reducer 与独立 store

投影层的可测性来自两个设计决定。其一，所有复杂判断都被抽成**纯函数**：`reduceStreamLog` 是纯 reducer，`buildAlertRule`、`ruleSummary`、`withComparisonSymbols`、`describeGuardStop` 等同样可在无 React、无 IPC 的前提下直接断言。其二，写态原子通过 `createStore().set(atom, payload)` 驱动，测试可精确构造"活动会话是 A、内核推送的是 B"这类守卫场景，并断言 `runViewAtom` 保持为 `null`、内部会话的消息数组为空。

Sources: [streamAtoms.ts](../../packages/ui/src/atoms/streamAtoms.ts#L28-L50), [streamAtoms.test.ts](../../packages/ui/src/atoms/streamAtoms.test.ts#L21-L28), [runAtoms.test.ts](../../packages/ui/src/atoms/runAtoms.test.ts#L36-L56), [alertAtoms.ts](../../packages/ui/src/atoms/alertAtoms.ts#L59-L63)

同一手法也用于组件级验证：测试可直接 `store.set(quoteCacheAtomFamily(symbol), {...})` 或 `store.set(portfolioCacheAtom, {...})` 把缓存置于特定状态，再断言视图渲染，而不必模拟整条 IPC 链路。

Sources: [ResearchMarketWorkspace.test.tsx](../../packages/ui/src/components/research/ResearchMarketWorkspace.test.tsx#L74-L80), [TodayView.test.tsx](../../packages/ui/src/components/today/TodayView.test.tsx#L114-L114)

## 边界小结与阅读路径

把这条链路压缩成一句话：**内核写、渲染读；事件裁剪进缓存，动作封装成写态原子；上行只走白名单频道，载荷在主进程重新校验，失败按"会否误导用户"选择静默降级或诚实报错**。任何新增界面状态时，先判断它属于"内核真相的投影"（放缓存原子 + 水合）、"偏好"（放 `persistedAtom`）、还是"纯派生"（放派生态），通常就不需要新的同步逻辑。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L127-L140), [sessionAtoms.ts](../../packages/ui/src/atoms/sessionAtoms.ts#L6-L8), [preload/index.ts](../../apps/electron/src/preload/index.ts#L195-L231)

继续深入时有几条自然延伸：事件序号、取消语义与断线回放的具体协议见 [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)；内核侧的会话/运行/事件实体模型见 [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)；三栏外壳与语义令牌如何使用这些原子见 [设计系统与工作台外壳：三栏布局与语义令牌](25-she-ji-xi-tong-yu-gong-zuo-tai-wai-ke-san-lan-bu-ju-yu-yu-yi-ling-pai.md)；类型化回答块的安全渲染见 [类型化回答块与流式 Markdown 的安全渲染](26-lei-xing-hua-hui-da-kuai-yu-liu-shi-markdown-de-an-quan-xuan-ran.md)；上行边界的完整安全模型见 [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)。