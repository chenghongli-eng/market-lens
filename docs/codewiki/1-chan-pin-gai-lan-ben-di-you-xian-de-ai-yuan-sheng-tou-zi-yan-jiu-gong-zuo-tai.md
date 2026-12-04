这一页是整份文档的入口。它回答三个问题：**Folio 是什么**、**它由哪些部分组成**、**这些部分如何协作**。读完之后，你应该能看懂仓库里每个包大致负责什么，并能判断自己接下来该深入哪一页。本页只讲产品形状与总体架构，不展开任何单一模块的实现细节——那些留给「深入解析」部分的对应页面。

Sources: [README.zh-CN.md](../../README.zh-CN.md#L11-L32)

## 定位：从「发生了什么」到「这对我意味着什么」

仓库 README 用一个对照句定义了这个产品：行情终端告诉你 **What happened**；Folio 的 Agent 用来回答 **Why does this matter to you**，记下 **What did you believe before**，并继续追踪 **What changed**。这句话不是营销文案，而是整个代码库的约束条件——数据只是原料，产品真正的产出是**有证据的判断**，以及判断随新数据发生的位移。

Sources: [README.zh-CN.md](../../README.zh-CN.md#L22-L22)

具体形态是一个桌面研究环境：左侧是导航，中间是金融工作区（自选、K 线、财报、新闻、研究报告），右侧常驻一个能看见当前页面和标的的 Agent 副驾驶。选中哪只股票，K 线、概览、研究和 Agent 上下文一起切换。同一段话还给出两条产品红线：**本地优先**（会话、凭证和研究状态默认留在本机，行情与模型是显式接入的提供方，密钥放在主进程的凭证库里）与**只读**（能力注册表里没有下单或交易能力）。

Sources: [README.zh-CN.md](../../README.zh-CN.md#L26-L32)

下表把这三句抽象定位翻译成你可以在代码里验证的证据。对初学者来说，这张表最有用的地方是：它告诉你「产品主张」落在哪个目录。

| 产品主张 | 在代码中的落点 | 可验证证据 |
|---|---|---|
| 判断要留痕，而不是只给答案 | 深度研究产出 `ResearchReport`，可保存为投资逻辑并复核 | [README.zh-CN.md](../../README.zh-CN.md#L210-L224) |
| 一个焦点贯穿整个工作台 | `activeSymbolAtom` 作为唯一事实来源 | [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L9-L24) |
| 本地优先 | `<userData>/store` 与 `<userData>/pi-sessions` 落盘；凭证用 `safeStorage` 加密 | [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L187-L198) |
| 只读 | 所有能力清单声明 `riskLevel: 'read'` | [market-quote.ts](../../packages/shared/src/capabilities/manifests/market-quote.ts#L21-L35) |
| Agent 可观测 | 会话 / 运行 / 事件是主进程持有的一等实体 | [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L75-L104) |

## 三栏工作台：一个焦点贯穿三块面板

桌面外壳由三个可拖拽面板组成，默认宽度比例为 240 / 640 / 400；窗口过窄或关闭副驾驶时，第三栏会自动收起。这一层是纯粹的布局，不含业务逻辑。

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L12-L20), [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L60-L78)

```mermaid
flowchart LR
  S["左栏 Sidebar<br/>产品导航 + 会话列表"] --- W["中栏 FinanceWorkspace<br/>金融工作区"] --- A["右栏 AgentPanel<br/>上下文感知副驾驶"]
```

三栏之间的关系不是「页面 + 聊天框」，而是**共享一个焦点对象**。用户在自选里点中 `NVDA.US` 时，`activeSymbolAtom` 被更新，随后证券头部、K 线、概览、财务报表、新闻以及 Agent 面板的上下文芯片同时跟随。工作区上下文（当前标的、当前视图、选中持仓、对比标的集合）由 `workspaceContextAtom` 派生，并在发起提问时一并传给运行时——它被刻意排除在会话持久化之外，因为它描述「你现在在看什么」，而不是「你曾经说过什么」。

Sources: [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L9-L70)

```mermaid
flowchart LR
  A["点击自选 NVDA.US"] --> B["activeSymbolAtom<br/>唯一焦点"]
  B --> C["SecurityHeader / Chart<br/>Overview / Financials / News"]
  B --> D["AgentPanel 上下文芯片"]
  C --> E["workspaceContextAtom"]
  D --> E
  E --> F["runs:start<br/>随提问传入，不落盘"]
```

## 导航即产品地图

想知道产品一共能做多少事，最经济的办法是读侧边栏的导航项清单和中间栏的路由开关。两者合起来就是一张完整的功能地图：导航定义「有哪些页面」，路由把每个页面映射到一个视图组件，组件再决定这个页面要回答什么问题。

Sources: [Sidebar.tsx](../../packages/ui/src/components/layout/Sidebar.tsx#L32-L45), [FinanceWorkspace.tsx](../../packages/ui/src/components/workspace/FinanceWorkspace.tsx#L31-L77)

| 导航项 | 视图组件 | 这个页面回答什么 |
|---|---|---|
| 今日 `today` | `TodayView` | 组合关注事项、自选异动、提醒、即将到来的事件、近期研究、待复核逻辑 |
| 机会发现 `discover` | `DiscoverView` | 17 个确定性筛选任务命中了什么（规则筛选，不是模型扫描） |
| 工作区 `watchlist` | `SecurityWorkspace` | 个股的概览 / K 线 / 财务报表 / 新闻 |
| 投资组合 `portfolio` | `PortfolioSection` | 总资产、配置、集中度、盈亏与风险 |
| 对比 `compare` | `CompareWorkspace` | 2–4 只标的在估值、成长、回报等维度上的对齐 |
| 提醒 `alerts` | `AlertsSection` | 价格、新闻、财报、评级、股息、权重、回撤规则 |
| 深度研究 `research` | `ResearchPanel` | 结构化研究报告：立场、置信度、证据、多空论点 |
| 投资逻辑 `thesis` | `ThesisPanel` | 论点、关键假设、复核状态 |
| 技能 `skills` | `SkillsView` | 技能就绪度（ready / partial / disabled）与能力依赖 |
| 评测 `evaluation` | `EvaluationCenter` | 实验、基线、失败模式、案例详情、人工反馈 |
| 事件 `events` | `EventsView` | 财报、宏观数据、央行日历 |

中间栏内部还有第二层页签，只在「工作区」下生效，用于在概览、K 线、财务报表和新闻之间切换同一只标的的不同视角。

Sources: [FinanceWorkspace.tsx](../../packages/ui/src/components/workspace/FinanceWorkspace.tsx#L24-L29)

## 从行情到观点的闭环

Folio 与普通行情软件的关键差异在流程：它不停在「看到数据」，而是把一次研究沉淀成可复核的投资逻辑，再用新数据回头校准。这条闭环由四个可观察的产出物串起来——研究报告、证据表、投资逻辑、待复核提醒。

Sources: [README.zh-CN.md](../../README.zh-CN.md#L210-L228)

```mermaid
flowchart LR
  P1["1 选标的"] --> P2["2 工作区<br/>看图 / 财报 / 新闻"]
  P2 --> P3["3 深度研究<br/>规划 → 有界并发取数 → 综合"]
  P3 --> P4["4 报告<br/>立场 / 置信度 / 证据表"]
  P4 --> P5["5 保存为投资逻辑"]
  P5 --> P6["6 新数据重评<br/>今日页列出待复核"]
  P6 --> P2
```

流程上有三个对初学者很容易误解的约束，值得先记住。第一，**研究计划是固定的**：`RESEARCH_CAPABILITY_PLAN` 为每只标的给出同一套有序能力清单，缺哪个就标为不可用，绝不悄悄丢掉一个维度——这样不同标的、不同时间的报告才可比。第二，**部分失败不是失败**：部分能力取不到数据时报告仍然生成，状态标记为「部分运行」，置信度随之保守。第三，**执行有检查点**：检查点在研究恢复中是权威来源，`runs.json` 只是它的界面投影。

Sources: [planner.ts](../../packages/shared/src/research/planner.ts#L9-L40), [README.zh-CN.md](../../README.zh-CN.md#L210-L219), [checkpoint.ts](../../packages/shared/src/research/checkpoint.ts#L12-L26)

研究之上还叠了一层「策略」，用来决定这次研究激活哪些技能、抓取哪些能力。当前有八种预置策略：综合、价值、成长、技术、财报、事件驱动、风险复盘、收益。策略只是编排层，不重复技能提示词，其能力列表始终是综合清单的子序列。

Sources: [presets.ts](../../packages/shared/src/strategies/presets.ts#L3-L60)

## 只读能力层：产品能做什么，由注册表决定

这是理解整个仓库最重要的一层。每个能力都是一个**清单**（manifest），声明 `id`、`name`、`toolName`、`category`、`riskLevel`、`auth`、一个 TypeBox 输入 schema，以及一个返回 `{ data, provenance, summary }` 的 `execute`。`defineCapability` 会用输入校验包住 `execute`；注册表在构造时强制校验 id 格式（`<namespace>.<name>`）、id 唯一和 `toolName` 唯一，违规直接抛错。

Sources: [market-quote.ts](../../packages/shared/src/capabilities/manifests/market-quote.ts#L21-L40), [registry.ts](../../packages/shared/src/capabilities/registry.ts#L11-L42)

当前清单总量为 20 项：第一批 8 项，第二批 12 项。

Sources: [index.ts](../../packages/shared/src/capabilities/manifests/index.ts#L11-L38), [phase-two.ts](../../packages/shared/src/capabilities/manifests/phase-two.ts#L442-L461)

| 命名空间 | 能力 | 数量 | 举例 |
|---|---|---|---|
| `market.*` | quote, kline, intraday, status, depth, trades, capitalFlow, sentiment | 8 | `market.quote` → 工具名 `get_quote` |
| `company.*` | profile, valuation, financials, ratings, dividends, earnings | 6 | `company.financials` |
| `research.*` | news, events | 2 | `research.news` |
| `portfolio.*` | summary, positions, assets, cashFlow | 4 | `portfolio.positions` |

注册表是**单一事实来源**，一份清单同时驱动三件不同的事：生成给 Agent 的 Pi 工具、决定界面上的功能是否可用、以及计算技能的就绪度。技能声明自己必需与可选的能力，就绪度只有三档——全部满足为 `ready`，部分满足为 `partial`，全不满足为 `unavailable`；缺失的能力进入 `missing` 列表，而不是被说成可用。

Sources: [index.ts](../../packages/pi-extension/src/index.ts#L111-L128), [readiness.ts](../../packages/shared/src/capabilities/readiness.ts#L6-L40)

## 本地优先与安全边界

进程边界是这个架构的地基。内核跑在 Electron **主进程**里，渲染进程从不直接写入会话、运行或消息，它只做两件事：从内核水合数据，以及把事件流投影成视图状态。窗口配置保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，IPC 在预加载桥里逐通道白名单化。

Sources: [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L50-L73), [preload/index.ts](../../apps/electron/src/preload/index.ts#L202-L234)

| 边界 | 实现方式 | 用户可见的结果 |
|---|---|---|
| 渲染进程隔离 | 沙箱 + 白名单 `contextBridge` API | 界面无法触达 `fs`、数据库、Pi 进程或 Longbridge CLI |
| 凭据机密性 | 主进程 `safeStorage` 加密后落 `credentials.json` | 只需写入一次，界面不回显明文 |
| 命令注入 | Longbridge 走 argv 数组参数 + 标的校验 | 命令不经过字符串拼接 |
| 技能资源 | 路径安全加载器 | 绝对路径、`..` 穿越、符号链接逃逸被拒绝 |
| 追踪隐私 | 默认关闭，按级别脱敏 | 完整追踪需要显式打开 |

Sources: [README.zh-CN.md](../../README.zh-CN.md#L385-L394), [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L1-L15), [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L227-L237)

## 架构全景

把上面的碎片拼起来，可以得到一张自底向上的依赖图。注意每一层都只依赖下一层的**契约**，不依赖具体提供方：业务层（研究、Agent、UI、组合、对比）从不导入供应商适配器，它们消费能力结果，并用 `provenance` 标明这条数据实际由谁回答。

Sources: [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L291-L313), [router.ts](../../packages/shared/src/providers/router.ts#L114-L126)

```mermaid
flowchart TB
  subgraph prov["提供方（显式接入）"]
    Y["Yahoo Finance<br/>免密钥美股延迟"]
    L["Longbridge CLI<br/>用户自安装"]
    M["Massive<br/>美股后备"]
  end
  Y --> RT["ProviderRouter<br/>主源 + 备用 + 类型化缓存"]
  L --> RT
  M --> RT
  RT --> REG["Capability Registry<br/>20 项只读能力"]
  REG --> T1["Pi 工具<br/>由清单生成"]
  REG --> T2["深度研究 / 投资逻辑<br/>提醒 / 对比 / 组合风险"]
  REG --> T3["UI 可用性<br/>+ 技能就绪度"]
  T2 --> REP["基于证据的报告"]
  T1 --> KER
  subgraph MAIN["Electron 主进程"]
    KER["AgentKernel<br/>SessionManager → RunManager → Runtime"]
  end
  KER --> UI["渲染进程<br/>Jotai 视图缓存"]
```

内核这一层的职责划分可以一句话概括：`SessionManager` 管持久化与生命周期，`RunManager` 管运行生命周期与事件广播，`AgentRuntime` 管与具体运行时对接。运行时有两条实现——`PiRuntimeAdapter` 通过 JSONL / stdio RPC 驱动真实 Agent，`LocalRuntimeAdapter` 提供确定性路径与测试用路径。`RunManager` 守三条不变量：同一时间只有一个运行、取消一定收敛、超时 / 崩溃 / 工具失败都会结束运行，没有任何运行能永远停在 `running`。

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L46-L59), [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L105-L137)

一次完整提问的数据流因此是单向的：预加载桥暴露的 `runs:start` → `RunManager.startRun()` → 运行时构造提示词（工作区上下文 + 技能索引）→ 工具与消息事件 → `agent:event` 推送 → 渲染进程 reducer → `run_completed` 后答案落盘到对话记录。

Sources: [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L314-L340)

## 技术栈与仓库形态

对初学者而言，先认清「哪些包是纯类型、哪些包有副作用」比记住版本号更有用。

| 层级 | 技术方案 | 说明 |
|---|---|---|
| 桌面框架 | Electron + electron-builder | 主进程持有内核，渲染进程只做投影 |
| 前端框架 | React + Vite | 开发态 HMR |
| 状态管理 | Jotai（`atomFamily`） | 视图缓存 + 会话隔离 |
| 样式方案 | Tailwind CSS + OKLCH 令牌 | 语义化主题令牌 |
| AI 运行时 | Pi Agent Framework（JSONL / stdio） | 也可切换为确定性本地运行时 |
| 数据源 | Longbridge CLI / Yahoo Finance / Massive | 全部为用户侧或显式配置，不硬编码 |
| 扩展机制 | SkillHub（`SKILL.md` 包） | 渐进式资源加载 |

Sources: [PRD.md](../../docs/PRD.md#L29-L40), [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L11-L48)

```
packages/
  core/             # 纯类型契约：kernel、capability、research、thesis、screening…
  shared/
    providers/      # 供应商适配器 + ProviderRouter（主备切换）
    capabilities/   # 能力清单、注册表、执行器、技能就绪
    research/       # 规划、并发取数、检查点、综合、证据
    thesis/         # 投资逻辑仓储、转换、影响评估
    compare/ · alerts/ · portfolio-risk/ · screening/
    evidence/ · retrieval/ · calibration/ · research-diff/
    agent/          # PiRpcClient、适配器、MarketDataService
    kernel/         # SessionManager、RunManager、AgentKernel
    storage/        # 原子 JSON 仓储
  ui/               # React 应用：布局、工作区、研究、评测、设置
  pi-extension/     # 由能力清单生成的 Pi 工具 + 技能资源工具
  longbridge-tools/ # CLI 包装：取数、解析、类型化结果
  skill-hub/        # SKILL.md 包、路径安全、启用状态、能力映射
skills/             # 随仓库提供的 Longbridge 技能包
apps/electron/
  src/main/         # IPC 路由、kernelHost 装配、凭证库
  src/preload/      # 白名单 contextBridge
  src/renderer/     # React 入口 + client
  e2e/              # 黄金路径 E2E 与打包冒烟
```

Sources: [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L238-L290)

## 当前状态与阅读时要注意的假设

Folio 处于测试版，当前包通道为 `0.4.0-beta.2`，仓库已包含研究工作区、深度研究、投资逻辑、对比、机会发现、组合与风险、提醒与事件、技能、命令面板，以及设置里的评测中心。

Sources: [package.json](../../package.json#L3-L3), [README.zh-CN.md](../../README.zh-CN.md#L395-L400)

阅读截图和文档时有几点容易被误读，提前说明可以省下不少时间：投资组合和事件页展示的是**内置示例数据**，页面上带「示例数据」标记，示例不会冒充已连接账户；未安装 Longbridge CLI 时，财报、新闻、盘口和券商持仓显示为「不可用」并写明原因，而不是空白；界面上的「Yahoo Finance · Delayed」标注来自 `provenance`，是真实的数据来源声明。开发态还可以用 `FINAGENT_AGENT_PROVIDER=local` 走确定性运行时，或用 `FINAGENT_DEMO_DATA=1` 走离线示例数据。

Sources: [README.zh-CN.md](../../README.zh-CN.md#L36-L36), [README.zh-CN.md](../../README.zh-CN.md#L347-L366), [README.zh-CN.md](../../README.zh-CN.md#L430-L441)

## 接下来读什么

本页只给了形状。按照依赖顺序往下读，理解成本最低：

1. 先跑起来： [快速开始：安装依赖并启动桌面应用](2-kuai-su-kai-shi-an-zhuang-yi-lai-bing-qi-dong-zhuo-mian-ying-yong.md) —— 用 `bun install` 与 `bun run dev` 看到三栏界面。
2. 再认清边界： [仓库结构与包边界：core、shared、ui 与 Electron 的分层职责](3-cang-ku-jie-gou-yu-bao-bian-jie-core-shared-ui-yu-electron-de-fen-ceng-zhi-ze.md) —— 为什么业务层不能导入供应商包。
3. 接入数据与模型： [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md)。
4. 理解 Agent 主干： [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md) 与 [Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)。
5. 深入产品核心： [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md) → [检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md) → [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)。
6. 想改界面： [设计系统与工作台外壳：三栏布局与语义令牌](25-she-ji-xi-tong-yu-gong-zuo-tai-wai-ke-san-lan-bu-ju-yu-yu-yi-ling-pai.md) 与 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)。