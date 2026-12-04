Folio 的界面并不是"很多页面拼在一起"，而是**一套令牌层 + 一套工作台外壳 + 一组可复用的基础组件**共同约束出来的产物。本页聚焦三个问题：语义令牌（颜色、字体、圆角、动效、层级）如何定义与消费；三栏外壳（侧边栏 / 金融工作区 / Agent 面板）如何用 Allotment 表达尺寸与折叠语义；以及共享基础组件与"外壳 CSS 契约"如何防止界面风格漂移。至于渲染进程的状态投影、类型化回答块、国际化资源等内容，属于相邻页面，本页只在必要处引用。

Sources: [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L1-L6), [index.css](../../apps/electron/src/renderer/styles/index.css#L1-L6)

## 设计哲学：安静的金融工作区

Folio 的自我定位是一条"UI 契约"而非一份视觉灵感集：**密度足以支撑实时行情工作，又足够平静，让注意力始终停留在决策上**。这条定位直接翻译成可检查的规则：优先使用不透明表面（`bg-background`、`bg-surface`、`bg-surface-muted`）而不是模糊、渐变与半透明玻璃；控件 8–10px 圆角、面板 10–12px 圆角、统一 1px `border-border`；文字只用 `text-foreground` / `text-foreground/52` / `text-foreground/38` 三档，不允许"页面专属灰"。语义色（`text-positive`、`text-negative`、`text-warning`、`text-info`）只能表达数据含义或状态，不能当装饰。

Sources: [UI-SYSTEM.md](../../docs/UI-SYSTEM.md#L1-L20), [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L8-L18)

同一条契约还规定了数据的"诚实性"底线：数值必须使用 `tnum`/表格数字；价格与百分比在数据缺失时必须退化为破折号（em dash），而不是渲染 `NaN`、`undefined` 或空标签；绝不虚构时间戳、行情、估值、投资组合总值或 Agent 回答，也不把原始提供方错误文案带进渲染进程。这条规则在外壳代码里有具体落点——比如 `DataFreshness` 组件在拿到时间戳之前直接返回 `null`，而不是显示一个假时间。

Sources: [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L16-L18), [DataFreshness.tsx](../../packages/ui/src/components/primitives/DataFreshness.tsx#L3-L17)

## 令牌层：单一文件、双层结构

整个应用的令牌只在一个文件里定义：`apps/electron/src/renderer/styles/index.css`。它被渲染进程入口 `main.tsx` 直接引入，是关键的唯一入口点；同时通过 `@source "../../../../../packages/ui/src"` 让 Tailwind 把 `packages/ui` 里的类名也纳入扫描，从而保证"UI 包写类名、Electron 提供令牌"这一分工成立。

Sources: [main.tsx](../../apps/electron/src/renderer/main.tsx#L1-L4), [index.css](../../apps/electron/src/renderer/styles/index.css#L1-L3)

令牌层本身是双层结构：第一层是 `:root` / `.dark` 里的**原始 CSS 变量**（实际色值、动效时长、RGB 分量）；第二层是 `@theme inline` 里的**Tailwind 主题映射**，把 `--background` 映射成 `--color-background`，把 `--foreground-muted` 映射成 `--color-text-muted`，于是组件侧可以直接写 `bg-surface`、`text-text-muted`、`border-border`。这种"变量定义值、@theme 定义名字"的分工，使得切换主题只需替换 `.dark` 作用域下的同名变量，而无需触碰任何组件。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L7-L60), [index.css](../../apps/electron/src/renderer/styles/index.css#L85-L140)

| 令牌类别 | 代表变量 | 消费方式 | 约束含义 |
|---|---|---|---|
| 表面与文字 | `--background`、`--surface`、`--surface-muted`、`--surface-hover` | `bg-surface`、`bg-surface-muted` | 不透明优先，禁用玻璃拟态 |
| 前景层级 | `--foreground`、`--foreground-muted`、`--foreground-subtle` | `text-foreground`、`text-text-muted` | 只允许三档文字灰度 |
| 语义色 | `--positive`、`--negative`、`--warning`、`--info` | `text-positive`、`bg-negative/10` | 仅表达数据含义/状态 |
| 交互色 | `--primary`、`--accent`、`--ring` | `bg-primary`、`ring-ring` | 蓝色保留给交互与焦点 |
| 圆角 | `--radius: 4px` | `rounded-[4px]`、`var(--radius)` | 控件紧凑、面板略大 |
| 动效 | `--motion-fast/base/content/slow/ambient` | `var(--motion-base)` | 160ms 微交互节奏 |
| 字体 | `--font-sans-stack`、`--font-display-stack`、`--font-numeric-stack` | `font-sans`、`font-mono` | 正文/标题/数字三套字体栈 |
| 层级 | `--z-index-titlebar/panel/dropdown/tooltip/modal` | `z-titlebar`、`z-(--z-index-tooltip)` | 弹层顺序集中管理 |

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L7-L50), [index.css](../../apps/electron/src/renderer/styles/index.css#L85-L140), [TitleBar.tsx](../../packages/ui/src/components/layout/TitleBar.tsx#L14)

字体栈的设计意图值得单独点出：`--font-global-stack` 以 Inter 打头并级联 PingFang SC / Hiragino Sans GB / Noto Sans CJK SC / Microsoft YaHei，因此中英文在同一节奏下排布；`--font-display-stack`（Geist 打头）只给标题；`--font-numeric-stack`（JetBrains Mono / SF Mono）用于行情与表格数字。`h1..h6` 在全局被绑定到 display 栈，`body` 绑定到 sans 栈，从而"标题用哪套字体"不需要每个组件各自决定。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L7-L13), [index.css](../../apps/electron/src/renderer/styles/index.css#L152-L157)

### 主题切换：三类模式与 DOM 类

主题不是令牌层自己感知的，而是由 `ThemeProvider` 决定：它把 `'light' | 'dark' | 'system'` 三种模式持久化到 `localStorage` 的 `folio.theme`，在 effect 中对 `<html>` 增删 `dark` 类，并在 `system` 模式下监听 `prefers-color-scheme` 变化。令牌层的 `.dark { ... }` 块正是接收这个类名并覆盖同名变量的地方，因此"主题切换 = 覆盖变量"这一闭环是完整的。

Sources: [ThemeProvider.tsx](../../packages/ui/src/components/layout/ThemeProvider.tsx#L1-L29), [index.css](../../apps/electron/src/renderer/styles/index.css#L68-L83)

在设置页里，这个模式通过 Radix `Select` 暴露给用户（浅色/深色/跟随系统），挂在"常规"标签下——也就是说主题是**偏好**而非**页面状态**，与 `persistedAtom` 只持久化真实偏好的原则一致。

Sources: [GeneralTab.tsx](../../packages/ui/src/components/settings/GeneralTab.tsx#L8-L14), [GeneralTab.tsx](../../packages/ui/src/components/settings/GeneralTab.tsx#L69-L70), [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L1-L12)

### 兼容层：`mac-*` 与 `folio-*` 的过渡语义

令牌文件里保留了一大段 `--mac-*` 别名（`--mac-window`、`--mac-sidebar`、`--mac-blue`、`--mac-green` 等），它们全部指向新的语义令牌（例如 `--mac-blue: var(--accent)`、`--mac-red: var(--negative)`）。这是一条明确的迁移策略：老界面的类名不必一次性重写，但其最终色值已经被新令牌接管，所以不会出现"老页面还是旧蓝色"的裂缝。文档对此的表述很直接：`mac-*` 仅为兼容保留，新组件应直接使用语义令牌。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L44-L62), [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L18)

同一文件末尾还有一段"Conan 式"的**兼容归一层**：以属性选择器批量改写遗留工具类，例如把 `[class*='bg-white']` 强制改为 `var(--surface)`、把 `[class*='border-[#']` 改为 `var(--border)`、把任何 `[class*='shadow-']` 压平为 1px 阴影。它的注释说明了立意——"这些规则故意放在最后，任何遗留的页面专属工具类都不能重新引入旧调色板或旧几何"。这是设计系统里罕见但务实的一招：**用 CSS 层叠顺序杀毒，而不是靠人工逐个清理**。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L1041-L1070), [index.css](../../apps/electron/src/renderer/styles/index.css#L1129-L1140), [index.css](../../apps/electron/src/renderer/styles/index.css#L1196-L1206)

## 三栏外壳：Allotment 作为尺寸权威

工作台外壳由 `WorkbenchShell` 实现，核心决策只有一条：**`Allotment` 是面板尺寸的唯一权威**，应用自身只在需要时记录与恢复尺寸数组。默认三栏宽度是 `[240, 640, 400]`，即"侧边栏 / 金融工作区 / Agent 面板"；尺寸以 `allotmentSizes` 为键写入持久化偏好，启动时通过 `readPersisted` 同步读回。

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L10-L20), [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L44-L58)

```mermaid
flowchart TD
  A["AppShell<br/>mac-app-window + bg-background"] --> B["TitleBar<br/>mac-titlebar · z-titlebar"]
  A --> C["LongBridgeBanner<br/>条件渲染 · folio-banner"]
  A --> D["WorkbenchShell<br/>Allotment 三栏"]
  D --> E["Pane 1: Sidebar<br/>minSize 200 / narrow 56"]
  D --> F["Pane 2: Workspace 列"]
  D --> G["Pane 3: AgentPanel<br/>showAgent 时挂载"]
  F --> F1["WorkspaceTopbar<br/>folio-workspace-topbar"]
  F --> F2["FinanceWorkspace<br/>folio-finance-workspace"]
  A --> H["OnboardingOverlay / CommandPalette / Toaster"]
```

Sources: [AppShell.tsx](../../packages/ui/src/components/layout/AppShell.tsx#L27-L45), [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L56-L77)

### 三种几何状态：带 Agent、无 Agent、窄屏

外壳并不是"永远三栏"，而是根据两个布尔量组合出三种布局，并用 `key` 让 Allotment 在切换时重建而不是"猜"尺寸：

| 状态 | 触发条件 | `defaultSizes` | 第一栏 `minSize` | 第三栏 |
|---|---|---|---|---|
| `workbench-with-agent` | `agentPanelVisible && !isNarrow` | `[240, 640, 400]`（归一化后） | 200 | 存在，`minSize=320`、`snap` |
| `workbench-without-agent` | `!agentPanelVisible && !isNarrow` | `[360, max(720, w2+w3)]` | 200 | 不渲染 |
| `workbench-narrow` | `isNarrow`（`window.innerWidth < 900`） | `[56, max(320, w2)]` | 56 | 不渲染 |

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L20-L30), [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L56-L75)

"无 Agent"状态下的宽度分配逻辑体现了一个细节取舍：关闭第三栏时，Allotment 会把它的宽度让给中间栏，但代码仍然在 `handleDragEnd` 里区分 `next.length === 2` 的情况，**只更新第一栏、保留 `current[1]` 与 `current[2]`**，从而既尊重用户对侧边栏的新偏好，又记住上次 Agent 面板的宽度，下次打开时可以直接复原。这类"隐藏面板的宽度记忆"是分栏布局里最容易丢的那一项，代码显式把它保住了。

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L31-L45)

窄屏判定不走 CSS 媒体查询，而是走 JS 的 `resize` 监听（阈值 900px），原因也很清楚：`isNarrow` 同时影响「是否挂载 Agent 面板」与「`minSize` 取值」，这属于结构决策，CSS 做不到。相应地，媒体查询只负责同一断点下的**外观降级**——例如 `max-width: 899px` 时隐藏侧边栏的品牌名、导航文字与上下文区，`max-width: 900px` 时压缩标题栏高度。

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L19-L22), [index.css](../../apps/electron/src/renderer/styles/index.css#L1017-L1033), [index.css](../../apps/electron/src/renderer/styles/index.css#L200)

### 第一栏：侧边栏即"导航 + 上下文"

`Sidebar` 承担两个职责：全局导航与上下文区。导航项由 `SIDEBAR_ITEMS` 数组声明（今日、发现、工作区、投资组合、对比、提醒、研究、投资逻辑、技能、评测、事件），加上独立的"我的"与底部的"设置"，每个按钮都以 `aria-label` + `aria-pressed` 表达可访问状态，并用 `folio-sidebar-nav-item--active` 呈现激活态（右侧 2px `--primary` 边框、`bg-surface-muted`、加粗）。提醒项额外渲染一个 `folio-sidebar-alert-dot` 红点。

Sources: [Sidebar.tsx](../../packages/ui/src/components/layout/Sidebar.tsx#L37-L60), [Sidebar.tsx](../../packages/ui/src/components/layout/Sidebar.tsx#L61-L77), [index.css](../../apps/electron/src/renderer/styles/index.css#L976-L984)

上下文区只在 `navSection` 为 `sessions` 或 `watchlist` 时出现，内部列出会话（可切换、可删除，删除按钮 `opacity-0 group-hover:opacity-100` 悬停显形）以及内嵌的 `Watchlist`（`showHeader={false}`）。这解释了文档里"上下文相关的次级面板"那句话在代码里的真实形态：它不是第二个 64px 图标栏，而是**同一栏内部的条件区块**，其高度上限由 `folio-sidebar-context { max-height: 11rem }` 约束，避免挤占导航。

Sources: [Sidebar.tsx](../../packages/ui/src/components/layout/Sidebar.tsx#L82-L86), [Sidebar.tsx](../../packages/ui/src/components/layout/Sidebar.tsx#L120-L152), [index.css](../../apps/electron/src/renderer/styles/index.css#L984-L985)

需要留意的是文档与实现之间的措辞差异：UI 契约描述外壳为"64px 全局图标栏 + 上下文次级面板"，而实现是**单一 200–240px 侧边栏，在窄屏折叠为 56px**（`minSize` 与 `defaultSizes` 都取 56），CSS 里残留的 `.folio-sidebar-rail`、`.folio-sidebar-pane` 类在 TSX 中已无消费者。当文档与代码不一致时，代码是事实来源；这也提示后续如果要引入真正的图标栏，需要同时修改 `WorkbenchShell` 的尺寸表与侧边栏结构。

Sources: [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L36-L44), [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L57-L62), [index.css](../../apps/electron/src/renderer/styles/index.css#L962-L966)

### 第二栏：顶栏 + 内容区，内容区由 `navSection` 分发

中间栏由两层组成：上方是固定的 `WorkspaceTopbar`，下方是 `FinanceWorkspace`。顶栏高度 64px、`bg-surface`、底部分隔线；左侧是 "Folio Research" 标题，右侧是状态指示。它内部的资产标签页（K 线 / 报表 / 新闻 / 报告）会被映射为 `activeViewAtom` 的写入，且仅在 `navSection` 不属于 `today`、`alerts`、`events`、`profile`、`settings` 时显示——换句话说，顶栏是**视图选择的第二入口**，但真正的入口仍然是 `navSectionAtom`。

Sources: [WorkspaceTopbar.tsx](../../packages/ui/src/components/layout/WorkspaceTopbar.tsx#L9-L32), [WorkspaceTopbar.tsx](../../packages/ui/src/components/layout/WorkspaceTopbar.tsx#L40-L52), [index.css](../../apps/electron/src/renderer/styles/index.css#L988-L993)

内容区的分发逻辑集中在 `FinanceWorkspace` 的一个 `switch (navSection)` 里：`discover` → `DiscoverView`、`today` → `TodayView`、`portfolio` → `PortfolioSection`、`alerts` → `AlertsSection`、`events` → `EventsView`、`profile` → `ProfileSecurityView`、`skills` → `SkillsView`、`settings` → `SettingsView`、`research` → `ResearchPanel`、`thesis` → `ThesisPanel`、`compare` → `CompareWorkspace`、`evaluation` → `EvaluationCenter`，而 `sessions` / `watchlist` / 默认分支落到 `SecurityWorkspace`。这种"单点 switch"让外壳不需要知道任何页面细节，只需要知道映射表。

Sources: [FinanceWorkspace.tsx](../../packages/ui/src/components/workspace/FinanceWorkspace.tsx#L36-L90)

`SecurityWorkspace` 又体现了"证券工作区"的页面模式：无选中标的时渲染空状态卡片（`security.workspace.emptyTitle` / `emptySubtitle`），有标的时先渲染 `SecurityHeader`，再渲染 Overview/Chart/Financials/News 的 Radix `Tabs`，最后由 `ActiveView` 按 `activeView` 分发并给 `FinancialsView` / `OverviewView` 传入 `key={symbol}` 以便切换标的时重置内部状态。

Sources: [FinanceWorkspace.tsx](../../packages/ui/src/components/workspace/FinanceWorkspace.tsx#L92-L139)

### 第三栏：Agent 面板的结构分层

`AgentPanel` 是一个自底向上的固定结构：头部（标题 + `ModelSelector` + `ThinkingSelector` + 折叠按钮）→ 上下文徽标区（`ContextChip`）→ 可滚动主体（运行中活动面板、工具活动、结构化卡片、消息列表、流式回答、运行页脚）→ 底部输入区。折叠按钮直接把 `agentPanelVisibleAtom` 置为 `false`，而外壳据此卸载第三栏——这与前面"三种几何状态"的 `key` 重建是同一个机制的两端。

Sources: [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L250-L300), [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L262-L278)

`ContextChip` 是"工作区上下文可见"这条契约的载体：它把 `navSection` 翻译成区块标签（Research / Portfolio / Compare / …），再与 `activeSymbolAtom` 组合成 `NVDA.US · Research` 这样的徽标；在 `compare` 区块且存在对比标的时优先显示 `Compare · NVDA / AMD`；完全无上下文时渲染虚线边框的"无上下文"占位。点击行内清除按钮会把 `activeSymbolAtom` 置空——这说明**标的的唯一真相源是一个全局原子**，视图、行情头、图表、Agent 上下文都读它，而不各自持有副本。

Sources: [ContextChip.tsx](../../packages/ui/src/components/agent/ContextChip.tsx#L37-L52), [ContextChip.tsx](../../packages/ui/src/components/agent/ContextChip.tsx#L78-L100), [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L44)

上下文并非只用于显示：`workspaceContextAtom` 是一个派生原子，把 `activeSymbol`、`activeView`、`selectedPosition`、`comparisonSymbols` 组装成 `WorkspaceContext`（空值会被剔除字段），而 `AgentPanel` 在发起运行时把该对象一并传给 `client.kernel.startRun`。于是"界面在看什么"与"Agent 在被问什么"共享同一份数据，这是外壳设计里最关键的耦合点，也是最容易被误认为纯视觉的地方。

Sources: [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L59-L78), [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L190-L205)

## 外壳偏好如何持久化

外壳的三个"可记忆"维度全部落在同一套轻量机制上：`persistedAtom` 与 `readPersisted` / `writePersisted`。它们统一挂在 `folio.prefs.` 前缀下，同步读取（localStorage 在首帧前可用），并在写入时静默失败（沙箱或测试环境不应因偏好持久化而崩溃）。被持久化的只有真实偏好：`navSection`（默认 `sessions`）、`agentPanelVisible`（默认 `true`）、以及面板尺寸 `allotmentSizes`。

Sources: [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L1-L42), [workspaceAtoms.ts](../../packages/ui/src/atoms/workspaceAtoms.ts#L46-L49), [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L10-L14)

```mermaid
flowchart LR
  A["用户拖拽分隔条"] --> B["Allotment onDragEnd"]
  B --> C{"next.length === 3 ?"}
  C -->|是| D["writePersisted('allotmentSizes', next)"]
  C -->|否| E["仅更新第一栏，保留中/右宽度"]
  D --> F["重启后 readPersisted 同步读回"]
  E --> F
  G["切换 navSection / 折叠 Agent"] --> H["persistedAtom set"]
  H --> I["localStorage folio.prefs.*"]
```

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L31-L48), [persistedPrefs.ts](../../packages/ui/src/lib/persistedPrefs.ts#L60-L78)

还有一个防御性细节：从 localStorage 读回的尺寸数组可能被篡改或不完整，因此外壳在使用前会做一次归一化——长度必须为 3、每项必须是有限正数，否则整体回退到 `DEFAULT_SIZES`。这类"持久化数据不可信"的假设，是外壳健壮性的一部分。

Sources: [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L24-L28)

## 基础组件层：先复用，再造轮子

组件的选择顺序被写进契约：动作与表单用 `Button` / `Input` / `Dialog`；需要键盘行为与无障碍角色时用基于 Radix 的 `Tabs` / `Select` / `DropdownMenu` / `Tooltip` / `Switch`；状态呈现用 `EmptyState` / `ErrorState` / `StatusDot` / `Skeleton`；图标用 Lucide 14–18px，纯图标控件必须有可访问标签，含义不明显时补 tooltip；全局临时反馈走 Sonner，但重要错误同时要在失败操作附近保留行内提示。契约还专门反对"为了给标题分组而加卡片"——卡片只留给有意义的对象、决策界面或高信息量摘要。

Sources: [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L20-L34)

`packages/ui` 把这一层显式导出为公共 API：`index.ts` 先导出 `primitives/Button`、`primitives/Input`、`primitives/Dialog`、整套 `components/ui`，再导出外壳与各业务视图。`components/ui/index.ts` 又把 `tooltip`、`tabs`、`switch`、`skeleton`、`status`、`select`、`dropdown-menu` 汇总，形成"一次性拿到全部 Radix 封装"的入口。

Sources: [index.ts](../../packages/ui/src/index.ts#L1-L12), [index.ts](../../packages/ui/src/components/ui/index.ts#L1-L7)

| 组件 | 实现要点 | 令牌消费 |
|---|---|---|
| `Button` | `cva` 定义 6 种 variant × 4 种 size，`forwardRef` 透传 | `bg-primary`、`border-input`、`ring-ring`、`rounded-[4px]` |
| `Input` | 内置 label/error 布局与焦点环 | `border-input`、`bg-surface`、`ring-ring`、`text-foreground/38` |
| `StatusDot` | `tone` 枚举映射语义色 | `bg-positive/negative/warning/info` |
| `EmptyState` / `ErrorState` | 标题 + 描述 + 单个动作槽 | `text-foreground/72`、`text-negative` |
| `Skeleton` | 脉冲占位 | `bg-foreground/8` |
| `Tabs` | Radix 封装，激活态底部 2px 边框 | `data-[state=active]:border-accent` |
| `Tooltip` | Portal + 反色气泡 | `bg-foreground`、`text-background`、`z-(--z-index-tooltip)` |

Sources: [Button.tsx](../../packages/ui/src/components/primitives/Button.tsx#L6-L39), [Input.tsx](../../packages/ui/src/components/primitives/Input.tsx#L10-L35), [status.tsx](../../packages/ui/src/components/ui/status.tsx#L4-L14), [skeleton.tsx](../../packages/ui/src/components/ui/skeleton.tsx#L4-L7), [tabs.tsx](../../packages/ui/src/components/ui/tabs.tsx#L15-L25), [tooltip.tsx](../../packages/ui/src/components/ui/tooltip.tsx#L16-L27)

`z-index` 的处理是一个容易被忽略但影响显著的设计系统决策：层级不用 `z-50` 之魔鬼数字散落各处，而是在 `@theme inline` 中登记为 `--z-index-titlebar: 40`、`--z-index-panel: 50`、`--z-index-dropdown: 100`、`--z-index-tooltip: 150`、`--z-index-modal: 200`。组件侧既可用 Tailwind 生成的 `z-titlebar`（`TitleBar` 就是这么写的），也可用任意值引用 `z-(--z-index-tooltip)`（`Tooltip` 就是这么写的）。两种写法共享同一张序列表，因此弹层顺序可以集中调整。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L134-L140), [TitleBar.tsx](../../packages/ui/src/components/layout/TitleBar.tsx#L14), [tooltip.tsx](../../packages/ui/src/components/ui/tooltip.tsx#L23)

## 外壳的局部样式契约：`folio-*` 类族群

除了语义令牌，外壳还有一层**命名稳定的 BEM 风格类**（`folio-sidebar-*`、`folio-workspace-topbar-*`、`folio-agent-*`），它们把外壳的几何与层级从 JSX 的 utility 泥潭中提取出来。例如侧边栏导航项的最小高度、字重、圆角与激活态边框都在 CSS 里统一定义；顶栏标签的相对定位与激活下划线也在此定义；Agent 面板的头部高度、上下文区背景、主体背景、输入区圆角同理。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L970-L998), [index.css](../../apps/electron/src/renderer/styles/index.css#L1502-L1589)

这些规则存在的原因是"外壳的排布是全局唯一事实"：一旦侧边栏导航项由每个页面自行决定内边距，三栏的视觉节奏就会分叉。值得注意的是 `folio-agent-panel .folio-agent-header > button:nth-child(2)` 这类位置选择器——它依赖头部子元素的**顺序**（标题、模型选择、思考级别、spacer、折叠按钮）来压缩按钮宽度。这是一个可读性上的负债：若头部元素顺序变化，样式会静默错位。阅读代码时应当把"头部子元素顺序"视为与 CSS 联动的隐式契约。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L1502-L1534), [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L259-L278)

同族的还有一批页面级"安静原语"：`.folio-page-section`（带边框与 8px 圆角的表面）、`.folio-section-heading`、`.folio-count-badge`（胶囊计数、tabular-nums）、`.folio-empty-state`（虚线边框的诚实空态）、`.folio-skeleton-line`（渐变扫光的加载占位）、`.folio-icon-action`（1.9rem 圆形图标按钮，悬停转为 `--accent`）。它们共同构成"不新造控件"的落地工具集。

Sources: [index.css](../../apps/electron/src/renderer/styles/index.css#L836-L844)

## 状态契约：五种状态，一种顺序

外壳内每个数据驱动界面都必须按固定顺序呈现状态：加载中用小型骨架或一行低调的 `Loading…`；成功时渲染数据并附来源与新鲜度；空态说明缺什么、什么操作能填满它；错误解释用户可安全理解的失败原因并提供重试或配置入口；部分成功时展示可用数据并标明不可用的能力类别。契约的收尾一句是整段的核心：**绝不虚构时间戳、行情、估值、投资组合总值或 Agent 回答**。

Sources: [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L72-L80)

这条契约在外壳层有两个可见落点。其一是 `LongBridgeBanner`：它只在"有错误"或"状态不可用"时挂载，把 `rate_limited` / `timeout` 单独解释为"暂停"而非"需要配置"，并用 `folio-banner`（基于 `--info` 混合出的浅色底）呈现——即错误与暂停是两种语义，不能混为一谈。其二是 `ErrorBoundary` 的包裹位置：中间栏与 Agent 栏各自被独立边界包住，因此某一栏的渲染崩溃不会拖垮整条外壳。

Sources: [AppShell.tsx](../../packages/ui/src/components/layout/AppShell.tsx#L50-L84), [WorkbenchShell.tsx](../../packages/ui/src/components/layout/WorkbenchShell.tsx#L63-L74), [index.css](../../apps/electron/src/renderer/styles/index.css#L1178-L1184)

## 外壳的入口装配顺序

把外壳放回它的容器里看，顺序也是一条契约：`FinagentClientProvider` → `I18nProvider` → `ThemeProvider` → `TooltipProvider`，然后才是 `KernelBridge`、`mac-app-window` 容器（`TitleBar` + `LongBridgeBanner` + `WorkbenchShell`），最后挂载三个"叠加层"：`OnboardingOverlay`、`CommandPalette`、Sonner 的 `Toaster`。这个顺序决定了工具提示能读到主题、命令面板能同时读客户端与 i18n、而外壳能读主题令牌。

Sources: [AppShell.tsx](../../packages/ui/src/components/layout/AppShell.tsx#L27-L45)

渲染进程入口极薄：`main.tsx` 只做三件事——引入全局 CSS、创建 root、以 `StrictMode` 渲染 `App`。因此"设计系统生效"的路径是唯一的：`main.tsx` → `styles/index.css`（令牌 + 外壳类）→ `AppShell` → `WorkbenchShell`。理解这条链路后，排查任何"某处颜色不对"的问题都可以从同一个入口往下追。

Sources: [main.tsx](../../apps/electron/src/renderer/main.tsx#L1-L17)

## 视觉 QA：外壳也要有回归护栏

契约给出了可视化的验证方式：在 `apps/electron` 下运行 `node e2e/visual.mjs`，产物落在 `apps/electron/e2e/artifacts/ui/`；冒烟检查则依次跑 `bun test`、`bun run typecheck`、`bun run build`，以及 `FINAGENT_AGENT_PROVIDER=local bun run test:e2e`。发布新页面前需要在 1440×900、1280×800 及更大视口下检查溢出、被裁切的焦点环、难读的弱化文字，以及侧栏/次级面板是否会在金融工作区不可用之前折叠。

Sources: [UI-SYSTEM.zh-CN.md](../../docs/UI-SYSTEM.zh-CN.md#L84-L92)

视觉测试台确实按这些尺寸落盘：`capture('today', 1440, 900)`、`capture('discover', 1280, 800)`、`capture('security-workbench', 1440, 900)`、`capture('settings', 1280, 800)` 等，每张截图以 `${name}-${width}x${height}.png` 命名并回报实际视口尺寸。这使"三栏在 1280 宽下是否还能用"从主观判断变成可比对的产物。

Sources: [visual.mjs](../../apps/electron/e2e/visual.mjs#L98-L109), [visual.mjs](../../apps/electron/e2e/visual.mjs#L113-L168)

## 延伸阅读

如果你已经理解外壳与令牌，下一步最自然的两个方向是：其一，查看渲染进程如何把内核事件投影为界面状态（`activeSymbolAtom`、`agentPanelVisibleAtom` 等原子的上游来源），见 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)；其二，查看外壳里渲染的"回答块"如何安全地渲染流式 Markdown 与结构化卡片，见 [类型化回答块与流式 Markdown 的安全渲染](26-lei-xing-hua-hui-da-kuai-yu-liu-shi-markdown-de-an-quan-xuan-ran.md)。若你更关心外壳中的文案如何双语化（侧边栏标签、顶栏标签、空态文案都走 `navigation.*` 与 `security.workspace.*` 命名空间），可从 [国际化架构：双语资源、命名空间与键一致性校验](27-guo-ji-hua-jia-gou-shuang-yu-zi-yuan-ming-ming-kong-jian-yu-jian-zhi-xing-xiao-yan.md) 继续。