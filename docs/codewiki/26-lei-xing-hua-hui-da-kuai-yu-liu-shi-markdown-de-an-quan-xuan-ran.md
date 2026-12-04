Copilot 面板里的"回答"不只是一段 Markdown 文本，而是一份可能同时包含普通叙述、结构化金融数据块和行内引用标记的复合文档。本页聚焦渲染侧的三个问题：**如何把一条回答字符串切分成文本段与类型化块**、**如何在校验后确定性地渲染四类金融块**、以及**如何让 Markdown 与块在流式输出与重载两条路径上既安全又一致**。这一层完全位于渲染进程的 UI 包内，不涉及事件传输或服务端逻辑——它消费的是已经到达的 `content` 字符串。

Sources: [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L11-L31), [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L1-L14)

## 设计目标：文本、块与引用共用一条渲染管线

核心设计约束是**零新持久化格式**。类型化块不被存成独立记录，而是以 ```folio-block 围栏（fence）内嵌在回答字符串里，因此"流式输出"与"从磁盘重载历史消息"走的是同一份字节、同一套解析逻辑——块与引用标记天然可重建。这个决定把复杂度从"持久化模式演进"转移到了"渲染时刻的解析与校验"。

Sources: [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L1-L14), [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L11-L22)

下表概括了三个关注点各自的入口模块与职责边界：

| 关注点 | 所在位置 | 职责 | 安全/正确性边界 |
| --- | --- | --- | --- |
| 分段 | `parseAnswerSegments` | 把字符串切成文本段与 `folio-block` 段 | 普通代码围栏保持不透明，不被误判为块 |
| 块契约 | `@finagent/core/answer-blocks` | 版本、类型、单位语义、手写校验器 | 手写守卫即"模型输出 JSON 的安全边界" |
| 块渲染 | `AnswerBlockView` + 四个 View | 分派、降级、格式化 | 渲染器只读类型化字段 |
| Markdown 硬化 | `MarkdownContent` | GFM + URL 白名单 + 禁原始 HTML | 不启用 `rehypeRaw` |
| 引用编号 | `citations.ts` + `CitationsContext` | 行内标记与块证据共享 `[n]` | 未知 id 渲染为不可点击的灰态 |

Sources: [parseAnswerSegments.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.ts#L3-L30), [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L97-L112), [AnswerBlockView.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockView.tsx#L10-L38), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L77-L82), [citations.ts](../../packages/ui/src/lib/citations.ts#L4-L14)

下面的流程图展示了从一条消息字符串到最终 DOM 的完整分派路径（先看节点再读箭头：`content` 先分段，文本段再按引用标记二次切分，块段则进入校验-渲染分支）：

```mermaid
flowchart TD
  A["助手消息 content 字符串"] --> B["parseAnswerSegments"]
  B --> C{"segment.kind"}
  C -->|text| D["parseCitationSegments"]
  D --> E["MarkdownContent"]
  D --> F["CitationChip"]
  C -->|block| G["AnswerBlockView"]
  G --> H["parseAnswerBlock"]
  H -->|ok| I["四类 BlockView"]
  H -->|"invalid_json 且围栏未闭合"| J["AnswerBlockLoading 占位"]
  H -->|"已闭合但校验失败"| K["AnswerBlockInvalid 降级为文本"]
  E --> L["ReactMarkdown + remarkGfm"]
  L --> M["safeUrl urlTransform"]
```

Sources: [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L69-L99), [AnswerBlockView.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockView.tsx#L18-L38), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L160-L174)

## 回答分段：让普通代码围栏对类型化块"绝缘"

`parseAnswerSegments` 逐行扫描，把内容分成 `{kind:'text'}` 与 `{kind:'block', body, closed}` 两种片段。关键判断在于"一个围栏何时才被视作类型化块"：只有当信息串（info string）经 `trim` 后恰好等于 `folio-block` 时才激活块解析，其余围栏全部按原样留在文本段里，交给 Markdown 管线渲染为普通代码块。这样模型若在示例代码块里演示 `folio-block` 语法，不会被误当作真实数据。

Sources: [parseAnswerSegments.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.ts#L30-L81), [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L13-L14)

围栏匹配遵循三条硬规则，直接对应 CommonMark 的围栏语义：开围栏允许最多三个前导空格；反引号围栏的信息串中不得再含反引号（否则该行是散文而非围栏）；闭合围栏必须与开围栏标记字符相同、且长度不小于开围栏。此外 CRLF 的 `\r` 只在定界符检测时剥离，正文与 JSON 字节保持不变。

Sources: [parseAnswerSegments.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.ts#L12-L18), [parseAnswerSegments.fences.test.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.fences.test.ts#L20-L52)

这些规则并非理论推演，而是被测试逐一钉死的边界。下表列出几个容易踩坑的场景与期望行为：

| 场景 | 输入特征 | 期望结果 |
| --- | --- | --- |
| 示例被包裹 | ```json 中包含 ```folio-block | 整段仍是文本 |
| 嵌套围栏 | 反引号代码围栏内含 `~~~folio-block` | 不激活块 |
| 闭合长度 | 开 ````folio-block 后出现 ``` 与 ~~~ | 均不算闭合，继续吞行 |
| 更长闭合 | 开 ```folio-block 后出现 ```` | 视为闭合 |
| 缩进边界 | 三空格前缀可激活，四空格不可 | 四空格视为缩进代码 |
| 未闭合普通围栏 | ```ts 打开后出现 ```folio-block | 后续内容仍属普通围栏内文本 |

Sources: [parseAnswerSegments.fences.test.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.fences.test.ts#L8-L94)

`closed` 标志是整个流式体验的枢纽：普通围栏未闭合时仍是文本，而 `folio-block` 未闭合时会产出一个 `closed:false` 的块片段——这既让流式中的半截 JSON 不会破坏消息，也让渲染层有机会显示"正在构建"的占位。

Sources: [parseAnswerSegments.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.ts#L20-L29), [parseAnswerSegments.test.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.test.ts#L31-L42)

## 块契约：版本化类型与手写校验器作为安全边界

`@finagent/core` 定义了四种块：`metric_grid`（KPI 卡片）、`data_table`（带列单位/货币的表格）、`time_series_chart`（严格升序的时序点）、`comparison_table`（列 + 带标签行的对比表）。所有块共享一个基类，携带 `version`、可选 `title`、`source` 数据源标识，以及指向工具调用/证据记录的 `evidenceIds`。

Sources: [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L26-L93)

单位是"显式字段而非自由文本后缀"这一设计尤其重要：`price` 是某 ISO 4217 货币的金额，`percent` 已是 ×100 的百分点（1.23 表示 1.23%），`ratio` 是 0–1 的小数（0.0123 表示 1.23%），`count` 是裸数字。渲染层据此调用仓库统一的格式化函数，避免"模型写了 +1.5% 又被加一次符号"这类展示错误。

Sources: [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L16-L24), [blockFormat.ts](../../packages/ui/src/components/chat/blocks/blockFormat.ts#L27-L43)

校验器是**手写的**而非引入依赖，注释明确其双重身份：形状足够小，且这些守卫本身就是"模型生成 JSON 的安全边界"。校验带一组硬上限——最多 12 个指标、12 列、50 行、400 个点、单串 160 字符——防止恶意或失控输出把渲染拖垮。

Sources: [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L97-L105)

`validateAnswerBlock` 返回一个带 `reason` 的判别式结果而非抛异常，失败原因分为 `invalid_json`、`invalid_schema`、`unsupported_version`、`unknown_type` 四类，每一种都可安全降级为文本。下表对比四类块各自的校验要点：

| 块类型 | 必填与约束 | 额外校验 |
| --- | --- | --- |
| `metric_grid` | `metrics` 非空、≤12 | 每项 `label/value/unit`；`price` 必须有三位大写货币码 |
| `data_table` | `columns` 非空、`rows` 非空 ≤50 | 列 `key` 唯一；单元可空、可数、可短串 |
| `time_series_chart` | `points` ≥2 且 ≤400 | 时间严格升序（`point.t > previous`） |
| `comparison_table` | 列数 ≥2、行非空 | 每行 `values.length === columns.length` |

Sources: [answer-blocks.ts](../../packages/core/src/answer-blocks.ts#L155-L265)

## 块的确定性渲染：框架 + 四个专用视图

`AnswerBlockView` 是分派中枢，它体现三段式流式语义：合法载荷立即确定性渲染（即使围栏尚未闭合）；载荷不可解析且围栏仍未闭合则显示占位；围栏已闭合但校验失败则降级为静音文本。它只把 `block.type` 转交给对应视图，保证"没有任何非法载荷能进入会抛错的渲染路径"。

Sources: [AnswerBlockView.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockView.tsx#L10-L38)

所有块共用 `AnswerBlockFrame` 提供统一外壳：可选标题行、右对齐的头部动作（如表格复制按钮）、以及底部的溯源行（as-of 时间、来源标签、证据 chip）。当流式中会显示一个脉动圆点，`data-block-type` 与 `data-block-streaming` 属性则成为测试与样式钩子。

Sources: [AnswerBlockFrame.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockFrame.tsx#L15-L91)

四个视图各自承担一种信息密度。`metric_grid` 渲染 2 列 KPI 卡，按 `change`/`changePercent` 正负着色；`data_table` 支持表头点击排序、横向滚动与 TSV 复制，且缺失值在任何方向都沉底；`time_series_chart` 用纯 SVG 手绘几何，无第三方图表依赖、无模型可控代码；`comparison_table` 做列对比。

Sources: [MetricGridBlockView.tsx](../../packages/ui/src/components/chat/blocks/MetricGridBlockView.tsx#L7-L51), [DataTableBlockView.tsx](../../packages/ui/src/components/chat/blocks/DataTableBlockView.tsx#L11-L137), [TimeSeriesChartBlockView.tsx](../../packages/ui/src/components/chat/blocks/TimeSeriesChartBlockView.tsx#L12-L119), [ComparisonTableBlockView.tsx](../../packages/ui/src/components/chat/blocks/ComparisonTableBlockView.tsx#L6-L51)

排序实现里有一个值得记住的约束：降序时不能简单反转整个数组，否则缺失值会被"翻"到顶部；正确做法是先把缺失行固定在底部，再对有效值排序。该行为被专门的测试覆盖（升序/降序/多缺失三种）。

Sources: [DataTableBlockView.tsx](../../packages/ui/src/components/chat/blocks/DataTableBlockView.tsx#L101-L126), [DataTableBlockView.test.tsx](../../packages/ui/src/components/chat/blocks/DataTableBlockView.test.tsx#L79-L120)

## 流式语义：三态降级与"不崩溃"承诺

把块在流式下的表现画成状态机，可以更清楚地区分"等待"与"失败"：

```mermaid
stateDiagram-v2
  [*] --> Streaming: 收到未闭合 folio-block
  Streaming --> Streaming: JSON 仍不可解析
  Streaming --> Rendered: 载荷合法（围栏可仍开着）
  Streaming --> Invalid: 围栏闭合但校验失败
  Streaming --> Rendered: 围栏闭合且合法
  Invalid --> [*]: 静音文本面板
  Rendered --> [*]: 确定性 DOM
```

Sources: [AnswerBlockView.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockView.tsx#L18-L38), [AnswerBlockFrame.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockFrame.tsx#L105-L137)

两条降级路径在视觉上刻意区分：`AnswerBlockLoading` 是虚线边框 + 脉动点的"正在构建"占位，仅在 `invalid_json` 且未闭合时出现；`AnswerBlockInvalid` 则是已闭合却校验失败时的静音面板，避免原始载荷以"意外代码块"的形式闪出。两者的共同承诺是：**消息本身永不因单个块而崩溃**。

Sources: [AnswerBlockFrame.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockFrame.tsx#L105-L137), [AnswerContent.test.tsx](../../packages/ui/src/components/chat/AnswerContent.test.tsx#L91-L104)

这一承诺在测试中被显式验证：闭合的畸形块渲染出 `answer-block-invalid` 且不影响后续 "Outro" 文本；未完成的流式块渲染 `answer-block-loading` 而非 invalid；同一内容两次渲染得到完全相同的 `innerHTML`（重载重建的确定性）。

Sources: [AnswerContent.test.tsx](../../packages/ui/src/components/chat/AnswerContent.test.tsx#L73-L126)

## 安全渲染：Markdown 硬化与 URL 白名单

回答文本来自运行时（模型 + 外部工具结果），因此必须按**数据**而非 HTML 对待。`MarkdownContent` 用 `react-markdown` + `remark-gfm`，并刻意**不启用 `rehypeRaw`**——这是防止原始 HTML 进入 DOM 的核心开关。GFM 插件带来的表格、任务列表、删除线与自动链接正是研究型回答的常见需求。

Sources: [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L77-L82), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L160-L174)

链接安全由 `safeUrl` 统一把关，并同时作为 `components.a` 的 `href` 处理与 `ReactMarkdown` 的 `urlTransform`。它接受两类目标：以 `#`、`/`、`./`、`../` 开头的应用内相对链接；以及协议落在 `http:`、`https:`、`mailto:`、`tel:` 白名单内的绝对链接。其余一律返回空串，链接退化为纯文本。

Sources: [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L8-L33), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L122-L135)

特别需要注意的是**协议相对 URL**（`//host/path`）被单独拦截：它会绕过上面的相对前缀判断，被 `new URL` 解析成攻击者控制的主机，这正是来自不可信来源的链接注入向量。下表总结了常见攻击面与防线：

| 攻击面 | 示例 | 防线 | 结果 |
| --- | --- | --- | --- |
| 原始 HTML/事件 | `<script>`、`<img onerror>` | 不启用 `rehypeRaw` | 转义为文本，无活节点 |
| `javascript:` | `[x](javascript:alert(1))` | 协议白名单 | `href` 清空，仅显示文字 |
| `data:` | `[x](data:text/html,...)` | 协议白名单 | 同上 |
| 协议相对 | `[x](//evil.example)` | `startsWith('//')` 直接拒绝 | 不可点击 |
| 内联代码样式混淆 | 围栏代码 vs 行内代码 | `CodeBlockContext` + `language-` 判定 | 样式区分正确 |

Sources: [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L13-L33), [MarkdownContent.test.tsx](../../packages/ui/src/components/chat/MarkdownContent.test.tsx#L50-L99), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L83-L97)

代码块还有一个易被忽视的细节：`pre` 通过 `CodeBlockContext.Provider` 标记"此处是块级代码"，`code` 组件再结合 `className` 是否含 `language-` 来判定是块级还是行内，从而给出不同的内边距与圆角——避免围栏代码被错误地渲染成行内小标签。

Sources: [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L83-L97), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L136-L143)

## 引用编号：行内标记与块证据共享一个 [n] 空间

引用标记使用不易与普通方括号冲突的字形 `⟦cite:<tool-call-id>⟧`。`parseCitationSegments` 只应作用于**文本段**——块内的证据通过 `evidenceIds` 引用，而不是行内标记，这一点在核心注释里被明确约定。每个 marker 自带 id，因此编号不依赖标记在文本中的位置，天然流式安全。

Sources: [citations.ts](../../packages/core/src/citations.ts#L1-L20), [citations.ts](../../packages/core/src/citations.ts#L69-L93)

编号分配由 `buildCitationNumbering` 完成：行内标记按首次出现顺序先编号，块独有的证据 id 追加其后，从而让行内上标与块底部 chip 落在同一编号空间、不会重号。UI 层的 `assignCitationNumbers` 复用同一块证据收集器，保证两侧口径一致。

Sources: [citations.ts](../../packages/core/src/citations.ts#L95-L114), [citations.ts](../../packages/ui/src/lib/citations.ts#L42-L75)

`AnswerContent` 在消息携带证据记录时计算这套编号，并通过 `CitationsContext` 向下共享 `numbers`、可解析的 `sourceIds` 集合，以及可选的 `onOpenSource` 深链回调。当 `sourceIds` 为 `null`（如流式阶段尚无消息上下文）时，任何 id 都不可解析。

Sources: [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L32-L67), [citationsContext.ts](../../packages/ui/src/components/chat/citationsContext.ts#L3-L27)

"绝不编造溯源"体现在两个渲染点上。行内 `CitationChip` 只有在其 id 命中 `sourceIds` 且能取到编号与回调时才渲染为可点击按钮，否则退化为灰态 `?` 或纯数字上标，`title` 提示"来源待定或不可用"。块底部的证据 chip 同理：可解析时显示 `[n]` 并深链检查器，否则回落到原始 id 文本并附 tooltip。

Sources: [CitationChip.tsx](../../packages/ui/src/components/chat/CitationChip.tsx#L11-L47), [AnswerBlockFrame.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockFrame.tsx#L52-L86)

块内未知证据 id 还会在进入编号前被 `filterBlockEvidenceIds` 过滤掉（针对 `metric_grid` 还下钻到每个指标的 `evidenceIds`），确保失效 id 不会挤占编号或产生死链。

Sources: [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L52-L58), [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L107-L121)

## 令牌突发合并：流式渲染的性能边界

一个快速的流可能在一帧内送来多个 delta，而每次内容变化都会触发一次完整 Markdown 解析。`useStreamingContent` 把突发合并为每约 16ms 一次解析：它把最新内容写进 `pendingContent` ref，若已有待执行的定时器就直接返回；定时器触发时提交当前最新值。关键是"始终保留最新内容"，即使流在调度帧运行前就结束，最终答案也不会丢失。

Sources: [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L35-L75)

`streaming` 为 false 时该 Hook 立即同步返回调用方传入的 `content`，并取消任何挂起的帧——所以静态/重载渲染永远用最新值，缓冲只是流式性能的细节。组件卸载时同样清理定时器，避免悬挂回调。AgentPanel 的实时块以 `<AnswerContent content={answer} streaming />` 挂载，正是这条缓冲路径的典型使用方。

Sources: [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L45-L74), [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L483-L499)

流式增量本身来自运行视图的 `answer` 字段：收到 `message_delta` 或 `message_completed` 事件时整体替换 `answer` 字符串。渲染层因此只面对"越来越长的字符串"，分段与合并都在这层完成。若想理解这些事件如何生成、如何保证单调序号与回放，可阅读 [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)；若想理解 `answer` 如何被投影进 Jotai 视图缓存，可阅读 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)。

Sources: [runAtoms.ts](../../packages/ui/src/atoms/runAtoms.ts#L169-L202), [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L483-L499)

## 生成侧契约：两条后端共享同一围栏格式

渲染层的解析规则之所以稳定，是因为生成侧被同一份提示词与同一套确定性构造器约束。Pi 运行时路径通过系统提示词要求模型：块是语言为 `folio-block` 的围栏、正文恰好是一个 JSON 对象、最多两个块、`version` 恒为 1、单位只能是四者之一、`price` 必须带 ISO 4217 货币码，并明确禁止在围栏内写引用标记。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L530-L570)

本地确定性后端则用 `answer-block-emitter` 直接从工具结果构造块并序列化回围栏：`renderBlockFence` 负责 ```` ```folio-block\n<JSON>\n``` ````，`appendBlocksToAnswer` 把块追加在 Markdown 正文之后以保持文本顺序稳定。报价回答会生成 KPI 网格与 30 日收盘序列，组合回答生成持仓表，风险回答生成仓位对比表。

Sources: [answer-block-emitter.ts](../../packages/shared/src/agent/answer-block-emitter.ts#L28-L37), [answer-block-emitter.ts](../../packages/shared/src/agent/answer-block-emitter.ts#L47-L111), [answer-block-emitter.ts](../../packages/shared/src/agent/answer-block-emitter.ts#L113-L196)

值得注意的是单位语义在两端保持一致：发射端把 `quote.changePercent` 直接以 `unit:'percent'` 写入（已是 ×100 的值），渲染端则用统一的格式化函数还原展示，避免二次换算。这正是"单位是显式字段"带来的端到端一致性收益。

Sources: [answer-block-emitter.ts](../../packages/shared/src/agent/answer-block-emitter.ts#L57-L81), [blockFormat.ts](../../packages/ui/src/components/chat/blocks/blockFormat.ts#L10-L43)

## 验证矩阵：从 Fixture 到降级断言

渲染层的正确性由一组分层测试守住。下表把测试目标与对应文件对齐，便于定位回归：

| 测试目标 | 文件 | 关键断言 |
| --- | --- | --- |
| 分段边界 | `parseAnswerSegments*.test.ts` | 嵌套/缩进/CRLF/未闭合/多块 |
| Markdown 硬化 | `MarkdownContent.test.tsx` | 协议白名单、原始 HTML 惰性、代码块样式 |
| 流式稳定性 | `MarkdownContent.streaming.test.tsx` | 半开代码块/表格/列表/链接可渲染，完成后与静态一致 |
| 块渲染与降级 | `AnswerContent.test.tsx` | 确定性 DOM、loading/invalid、DemoBadge、重载一致 |
| 表格排序 | `DataTableBlockView.test.tsx` | 缺失值在升/降序都沉底 |

Sources: [parseAnswerSegments.fences.test.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.fences.test.ts#L1-L101), [MarkdownContent.test.tsx](../../packages/ui/src/components/chat/MarkdownContent.test.tsx#L1-L122), [MarkdownContent.streaming.test.tsx](../../packages/ui/src/components/chat/MarkdownContent.streaming.test.tsx#L63-L164), [AnswerContent.test.tsx](../../packages/ui/src/components/chat/AnswerContent.test.tsx#L65-L127), [DataTableBlockView.test.tsx](../../packages/ui/src/components/chat/blocks/DataTableBlockView.test.tsx#L79-L120)

流式 fixture 的设计思路值得借鉴：每个用例同时给出 `partial`、`complete`、`stableText`（partial 帧必须已可见的文字），以及可选的 `partialSelector`（partial 帧必须已命中的选择器）。这组 fixture 覆盖未闭合代码块、GFM 表格、有序列表、未闭合链接、半开引用标记与尾随引用行——都是真实流中可能出现的"半开状态"。

Sources: [streamingMarkdownFixtures.ts](../../packages/ui/src/test/streamingMarkdownFixtures.ts#L1-L60)

此外还有一份"长答案"整测用例，混合标题、表格、列表、引用块、JSON 代码、正常链接，以及**敌意片段**（`<script>`、`<img onerror>`、`javascript:`、协议相对 `//evil.example`）。测试要求：危险节点绝不进入 DOM、安全链接可用、流式与静态输出语义完全一致。

Sources: [streamingMarkdownFixtures.ts](../../packages/ui/src/test/streamingMarkdownFixtures.ts#L62-L128), [MarkdownContent.streaming.test.tsx](../../packages/ui/src/components/chat/MarkdownContent.streaming.test.tsx#L121-L163)

## 展示文案与本地化衔接

块的框架级文案全部走 `agent.blocks.*` 命名空间：`loading`/`invalid` 文案、`evidence`/`evidenceTip`、`asOf`、`copy`/`copied`、`sortHint`，以及按块类型回落的默认标题 `titles.{type}`。行内引用与来源检查器的文案则在 `agent.citation.*` 与 `agent.sources.*` 下，未解析标记统一使用"来源待定或不可用"这一诚实措辞。

Sources: [agent.ts](../../packages/i18n/src/locales/en-US/agent.ts#L77-L102), [AnswerBlockFrame.tsx](../../packages/ui/src/components/chat/blocks/AnswerBlockFrame.tsx#L37-L61), [CitationChip.tsx](../../packages/ui/src/components/chat/CitationChip.tsx#L14-L27)

块渲染器的测试通过一个仅注册 `agent`/`demo` 命名空间的隔离 i18next 实例来保证不依赖全局 i18n，这与仓库整体的命名空间隔离模式一致。若想理解键一致性校验与双语资源的完整策略，可阅读 [国际化架构：双语资源、命名空间与键一致性校验](27-guo-ji-hua-jia-gou-shuang-yu-zi-yuan-ming-ming-kong-jian-yu-jian-zhi-xing-xiao-yan.md)。

Sources: [answerBlockI18nTest.ts](../../packages/ui/src/test/answerBlockI18nTest.ts#L1-L40)

## 小结与延伸阅读

这一层的本质是**把不可信的模型输出当作数据**：字符串先被结构性切分（文本 vs 块），文本段再按引用标记切分，块段经版本化校验器过滤，Markdown 侧关闭原始 HTML 并用协议白名单约束链接，最终所有渲染器只读类型化字段。流式路径通过 `closed` 标志与 16ms 合并缓冲，把"半开状态"变成可预测的占位而非崩溃。

Sources: [AnswerContent.tsx](../../packages/ui/src/components/chat/AnswerContent.tsx#L11-L31), [parseAnswerSegments.ts](../../packages/ui/src/components/chat/blocks/parseAnswerSegments.ts#L20-L81), [MarkdownContent.tsx](../../packages/ui/src/components/chat/MarkdownContent.tsx#L35-L82)

想继续深入，可以按依赖方向阅读相邻主题：证据与论点的确定性身份见 [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)；引用追溯与注入防御的完整策略见 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)；块的视觉令牌与外壳布局见 [设计系统与工作台外壳：三栏布局与语义令牌](25-she-ji-xi-tong-yu-gong-zuo-tai-wai-ke-san-lan-bu-ju-yu-yu-yi-ling-pai.md)。