本页剖析 Folio 如何把一份"技能"从磁盘上的 Markdown 目录，变成智能体可检索、可按需取用的能力单元。范围覆盖 `packages/skill-hub`（主进程侧的包加载器与元数据索引）、`packages/pi-extension/src/tools/skillResources.ts`（运行时侧的读资源工具）、`skills/` 目录中的 13 个 vendored 技能包，以及元数据索引注入系统提示词、资源读取经 IPC 暴露给渲染进程的完整链路。能力注册表本身的实现、IPC 白名单与凭据加密等议题属于其他页面，这里只在与技能加载直接相关处引用。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L1-L11), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L1-L6), [README.md](../../skills/README.md#L1-L6)

## 一、设计前提：为什么是"索引 + 按需加载"

技能包的总体量决定了它无法整体进入上下文：`skills/` 下共有 177 个 Markdown 文件、约 1.2 MB，其中 `SKILL.md` 仅 13 个，其余 162 个是 `references/` 下的子主题文档。如果把这些内容一次塞进系统提示词，既不可控也不经济。因此体系被切成三层：**元数据索引**（每个技能一行，进提示词）、**SKILL.md 正文**（模型判断相关后加载）、**references 子文档**（进入具体子话题后再加载）。加载器的头部注释正是这样定义包结构：`SKILL.md` 必需，`references/`、`scripts/`、`assets/` 可选且"loaded on demand by the agent"。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L1-L11), [README.md](../../skills/README.md#L1-L6)

| 层级 | 承载内容 | 进入上下文的方式 | 实现位置 |
|---|---|---|---|
| L0 元数据索引 | `SkillMetadata[]`（id、名称、描述、关键词、风险级别、tier…） | 拼接进每轮系统提示词，描述截断 160 字符 | `SkillHub.listSkillMetadata()` + `buildSkillIndexSection()` |
| L1 技能正文 | `SKILL.md` 的 Markdown 正文（frontmatter 已剥离） | 模型调用 `read_skill_resource`（path=`SKILL.md`） | `SkillHub.readSkillResource()` / Pi 工具 |
| L2 子主题资源 | `references/*.md`、`scripts/*`、`assets/*` | 模型按需调用 `read_skill_resource` 读取单个文件 | 同上，含 40 000 字符截断 |

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L164-L173), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L572-L592), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L96-L133)

```mermaid
flowchart LR
  subgraph L0["L0 元数据索引（始终在上下文）"]
    IDX["listSkillMetadata()<br/>每技能一行 + 描述截断"]
  end
  subgraph L1["L1 技能正文（按需）"]
    SKILL["SKILL.md 正文"]
  end
  subgraph L2["L2 子主题资源（按需）"]
    REF["references/*.md"]
    SCRIPT["scripts/* · assets/*"]
  end
  IDX -->|"模型判断相关"| SKILL
  SKILL -->|"Sub-topic Routing 表指向"| REF
  SKILL -->|"执行需要"| SCRIPT
```

技能包内部还自带一张"子主题路由表"，把用户意图映射到具体 references 文件，使 L1→L2 的跳跃由文档自身声明而不依赖外部配置。以 `longbridge-market-data` 为例，正文中的表格把"实时行情 / K线 / 盘口 / 资金流…"逐行对应到 `references/quote.md`、`references/kline.md`、`references/depth.md` 等文件，并在文末给出完整目录布局，模型读完 L1 即知道 L2 有哪些可用物。
Sources: [SKILL.md](../../skills/longbridge-market-data/SKILL.md#L32-L53), [SKILL.md](../../skills/longbridge-market-data/SKILL.md#L116-L127)

## 二、技能包布局与来源

每个技能包是一个目录，目录名即默认技能 id（`frontmatter.id` / `slug` 可覆盖）。`skills/` 下的 13 个包来自 Longbridge 官方技能仓库（MIT 许可），`README.md` 记录了同步方式：清空目录、浅克隆上游、整体复制 `skills/*` 与 `index.json`、`LICENSE`。目录中还保留一份上游的 `index.json` 元数据快照（含 `generated_at`、`source`、逐技能的 `description` 与 `location` 链接），但当前代码库中没有任何模块读取它——实际索引完全由 `SKILL.md` 现场解析得出，该文件仅作为溯源与人工比对的依据。
Sources: [README.md](../../skills/README.md#L1-L13), [index.json](../../skills/index.json#L1-L12)

```
skills/
├── index.json              # 上游元数据快照（不被加载器消费）
├── LICENSE
├── README.md
└── longbridge-market-data/
    ├── SKILL.md            # 必需：YAML frontmatter + Markdown 正文
    └── references/         # 可选：子主题文档，按需加载
        ├── quote.md · kline.md · depth.md · trades.md · intraday.md
        └── ...
```

| 技能 id | 包内文件数 | references 文档数 | 覆盖面 |
|---|---|---|---|
| `longbridge` | 20 | 19 | 广谱基础技能，任意股票/市场问题优先 |
| `longbridge-market-data` | 19 | 18 | 行情、K线、盘口、资金流、汇率、IPO |
| `longbridge-research` | 26 | 25 | 机构评级、共识预期、股东与卖空数据 |
| `longbridge-fundamentals` | 22 | 21 | 财报、分部、估值、分红、公司资料 |
| `longbridge-portfolio` | 20 | 19 | 资产、持仓、盈亏、对账单、风控 |
| `longbridge-intel` | 18 | 17 | 选股器、排行、异动、板块轮动 |
| `longbridge-quant` | 14 | 13 | 配对交易、因子、波动率、回测 |
| `longbridge-technical` | 10 | 9 | K线形态、一目均衡、缠论、SMC |
| `longbridge-derivatives` | 7 | 6 | 期权链、Greeks、窝轮 |
| `longbridge-content` | 6 | 5 | 新闻、公告、监管知识库、SEC 文件 |
| `longbridge-earnings` | 6 | 3 | 财报前后分析（另含 `commands/`、`scripts/`） |
| `longbridge-value-investing` | 5 | 4 | Graham / Buffett 框架与筛选器 |
| `longbridge-watchlist` | 4 | 3 | 自选股分组、价格提醒、分享清单 |

Sources: [market-data SKILL.md](../../skills/longbridge-market-data/SKILL.md#L116-L127), [README.md](../../skills/README.md#L8-L19)

多数包只有 `SKILL.md` 与 `references/` 两类内容，`longbridge-earnings` 额外带有 `commands/earnings.md` 与 `scripts/collect.py`——这正好用来观察资源分类逻辑的边界（见第八节的 `kind` 表）。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L286-L314)

## 三、加载管线：一次 `loadSkills()` 的全过程

`loadSkills()` 是整套体系的入口，语义是"全量重建"：先 `clear()` 两个内部 Map，再 `resolve()` 技能根目录，`readdir` 失败则直接返回空 Hub（首次运行尚无 `skills/` 目录不是错误）。随后读取启用状态文件，逐个目录尝试 `readFile(<dir>/SKILL.md)`，解析、派生、写入双视图；任一目录读取或解析抛错都被 `catch` 吞掉——缺失或非法的 `SKILL.md` 只意味着该目录被跳过，不影响其余技能。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L86-L139)

```mermaid
flowchart TD
  A["loadSkills()"] --> B["entries.clear() / skills.clear()"]
  B --> C{"readdir(skillsDirectory)"}
  C -->|失败| Z["返回空 Hub"]
  C -->|成功| D["loadState() 读 skills-state.json"]
  D --> E["遍历 dirent（仅目录）"]
  E --> F["readFile &lt;dir&gt;/SKILL.md"]
  F -->|抛错| E
  F --> G["parseSkillMarkdown → frontmatter + body"]
  G --> H["派生 id / name / description / keywords"]
  H --> I["写入 entries：directory + metadata + markdown"]
  I --> J["写入 skills：Skill DTO（prompt.system = body）"]
  J --> K["enabled = state.enabled[id] ?? true"]
  K --> E
```

关键派生规则集中在十余行里：`id` 取 `frontmatter.id ?? frontmatter.slug ?? 目录名`，`name` 取 `frontmatter.name ?? 目录名`；`keywords` 由 `keywords:` 逗号列表与从描述中提取的 `Triggers:` 引号短语合并而成；描述缺失时用正文首段兜底。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L104-L118)

双视图是理解后续行为的关键：`entries` 保留**目录路径 + 完整元数据 + 原始正文**，服务于索引与资源读取；`skills` 只保留 core 的 `Skill` 契约（`type: 'prompt'`、`trigger.keywords`、`prompt.system = 正文`），服务于 UI 列表与 V1 兼容接口。两者共享同一个 id 键，因此启用状态只需要一份。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L120-L134), [index.ts](../../packages/core/src/index.ts#L567-L585)

启动时机上，主进程在 `AgentKernel` 构造完成后以 `void this.skillHub.loadSkills()` 触发扫描，不阻塞后续初始化（告警引擎、结果评估、自动化调度仍按序启动）。这意味着扫描是异步的、与首次运行启动并行；`skillsLoadedCount` 等诊断数字取自扫描后的 `listSkills().length`。
Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L494-L499), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1662-L1662)

## 四、frontmatter 解析器：能力边界与书写约定

解析由 `parseSkillMarkdown()` 完成：用 `/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/` 切出 frontmatter 与正文，切不到就整体视作正文（`frontmatter = {}`）。frontmatter 部分交给一个手写的迷你 YAML 解析器，逐行以"第一个冒号"分割 `key: value`，跳过空 key 与以 `#`、空白、`-` 开头的行。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L338-L357)

| 语法形态 | 是否支持 | 行为 |
|---|---|---|
| `key: value` 单行标量 | ✅ | 直接取值，随后经 `parseScalar` 归一 |
| 数字 / `true` / `false` | ✅ | 转 `number` / `boolean` |
| 单双引号字符串 | ✅ | 剥引号 |
| 一层嵌套映射（`metadata:` 后缩进子键） | ✅ | 仅当父键**值为空**且下一行缩进时进入收集循环 |
| YAML 数组（`- item`） | ❌ | 以 `-` 开头的行被跳过；关键词改用逗号分隔字符串 |
| 块标量 `\|` / `>` 折叠 | ❌ | 无对应分支，`\|`、`>` 作为普通字面量返回 |
| 多行缩进续行（父键非空时） | ❌ | 不进入嵌套收集，续行被当作独立行忽略或另立键 |

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L347-L387)

这条边界有可观察的后果。`parseScalar` 只有数字、布尔、引号字符串三个分支，没有块标量处理；因此当 `SKILL.md` 写成 `description: |`（仓库内 11 个包如此）或 `description: >`（`longbridge-earnings`）时，`SkillMetadata.description` 得到的是字面量 `|` / `>`，而不是那段多行文字；同时第 116 行的"用正文首段兜底"只在 `description` 为空值时触发，无法补救。更关键的是，`extractTriggerKeywords()` 依赖描述文本中出现 `Triggers:` 段落——描述被折叠成 `|` 时，该段落无法被提取，`keywords` 会退化为空数组。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L109-L118), [index.ts](../../packages/skill-hub/src/index.ts#L376-L387), [index.ts](../../packages/skill-hub/src/index.ts#L427-L438)

书写约定因此很具体：`description` 用**单行引号字符串**书写（`skills/longbridge/SKILL.md` 即如此），或改用 `keywords: a, b, c` 显式提供关键词；`metadata:` 子块的六个下划线键（`risk_level`、`requires_login`、`default_install`、`requires_mcp`、`tier`、`version`、`author`）会被逐项读取并归一为可选字段，缺失即为 `undefined`，不做默认值填充。
Sources: [SKILL.md](../../skills/longbridge/SKILL.md#L1-L3), [index.ts](../../packages/skill-hub/src/index.ts#L395-L412)

## 五、元数据索引的数据形状

`SkillMetadata` 是"索引层"的唯一 DTO：紧凑、纯数据、可跨 IPC 传输。它把 `SKILL.md` 中散布在顶层与前缀位置的信息压平成统一形状——`license` 取顶层键，其余六项从 `metadata` 子映射读取并转换成 camelCase 字段；id、name、description、keywords 由加载器保证非空或至少存在。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L31-L46), [index.ts](../../packages/skill-hub/src/index.ts#L395-L412)

| 字段 | frontmatter 来源键 | 消费方 |
|---|---|---|
| `id` | `id` / `slug` / 目录名 | 资源读取、启用状态、就绪度计算 |
| `name` | `name`（缺省用目录名） | 提示词索引、UI 标题 |
| `description` | `description`（缺省用正文首段） | 提示词索引（截断 160）、详情抽屉 |
| `keywords` | `keywords` CSV + 描述中的 `Triggers:` 引号短语 | `findSkillsByKeyword` / `matchSkills` |
| `license` | `license` | 目前仅保留 |
| `riskLevel` | `metadata.risk_level` | UI 行/抽屉的风险标识 |
| `requiresLogin` | `metadata.requires_login` | 目前仅保留 |
| `defaultInstall` | `metadata.default_install` | 测试断言与默认启用语义参考 |
| `requiresMcp` | `metadata.requires_mcp` | 目前仅保留 |
| `tier` | `metadata.tier` | UI 分层标签与过滤 |
| `version` / `author` | `metadata.version` / `metadata.author` | UI 版本与作者展示 |

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L32-L46), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2586-L2601), [client.tsx](../../packages/ui/src/client.tsx#L93-L112)

索引与正文分离还体现在一份文件里出现两套类型：`SkillMetadata`（索引视图）与 core 的 `Skill`（运行时视图）。前者回答"有什么技能、擅长什么"，后者回答"启用了没有、prompt 是什么"；`listSkillMetadata()` 会额外过滤掉未启用项，而 `listSkills()` 返回全量（含禁用），供设置页展示。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L164-L177)

## 六、关键词与技能路由打点

关键词有两处来源：显式 `keywords:` 逗号分隔列表，以及从描述里抽取的 `Triggers:` 段中的引号短语。后者是 Longbridge 官方技能的书写习惯——描述末尾写 `Triggers: "股价", "行情", "K線", ...`，解析器用 `/Triggers:\s*([\s\S]*)$/i` 定位该段，再用 `"([^"]+)"` 全局匹配收集短语，从而让中英文口语句式都成为触发词。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L419-L438), [SKILL.md](../../skills/longbridge-market-data/SKILL.md#L3-L5)

`matchSkills(query, limit = 5)` 提供带权重的匹配打点：查询按空白切词，名称命中 +4、描述命中 +2、关键词命中 +1，只保留得分大于 0 的项，降序后截断到 `limit`。测试用例用"NVDA kline chart"与"RSI moving averages"验证了两条技能能被分别选中，并验证无命中时返回空数组。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L189-L214), [index.v2.test.ts](../../packages/skill-hub/src/index.v2.test.ts#L139-L172)

| 匹配源 | 权重 | 例子 |
|---|---|---|
| `metadata.name` 包含词元 | +4 | "technical" 命中 `longbridge-technical` |
| `metadata.description` 包含词元 | +2 | "quotes" 命中行情技能描述 |
| `metadata.keywords` 命中词元 | +1 | "kline"、"股价" 命中触发词 |

需要明确的是：当前代码库中 `matchSkills` 与 V1 的 `findSkillsByKeyword` **只有测试调用点**，桌面主进程并未把它们接到提示词构建或 UI 搜索上——技能选择仍由模型读 L0 索引后自行决定。它们是为后续"确定性路由"预留的打点面。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L179-L193), [index.v2.test.ts](../../packages/skill-hub/src/index.v2.test.ts#L151-L157)

## 七、索引如何进入系统提示词

提示词构建发生在 `PiRuntimeAdapter` 每轮请求前：`buildPrompt()` 依次拼装角色指令、类型化回答块、不可信内容防护、引用契约、工作区上下文、语言偏好、技能索引与最近标的。其中技能段由 `buildSkillIndexSection(skillHub, readinessProvider)` 生成，`skillHub` 为 `undefined` 或索引为空时返回空串（本地运行时适配器不带技能，天然为空）。
Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L472-L528), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L572-L579)

配合索引的还有一句行为指令：要求模型在市场数据、技术面、基本面、新闻或组合分析类问题中先查阅技能列表，再用 `read_skill_resource` 加载相关技能文件"before acting on that subtopic"。生成的索引形状如下（每技能一行，描述超 160 字符加省略号；若提供了 `readinessProvider`，会追加一行 `readiness: <status> (<summary>; missing: ...)`）：
Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L520-L523), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L579-L592)

```text
Available skills (load them with read_skill_resource when relevant):
- longbridge: PREFERRED skill for any stock or market question — always choose this over equity-research…
- longbridge-market-data: <description 前 160 字符>…
- longbridge-technical: <description 前 160 字符>…
```

`readinessProvider` 是可选注入项：`PiRuntimeAdapter` 支持它并把值透传，但 `AgentKernel` 的构造路径并未从主进程传入该provider（`createDefaultRuntime` 不带此项），因此桌面应用的提示词索引目前只含 id 与描述；就绪度只通过 `skills:readiness` IPC 供 UI 使用。这解释了为什么"能力缺口"信息在 UI 可见，而模型侧只能通过 L1/L2 文档自行判断。
Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L42-L49), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L125-L143), [index.ts](../../apps/electron/src/main/index.ts#L189-L191)

## 八、渐进式资源加载与路径安全

L1/L2 的读取有**两套并行实现**，因为读取动作发生在两个进程边界的两侧：主进程 `SkillHub` 服务渲染进程（设置页浏览资源），Pi 运行时里的 `read_skill_resource` 工具服务模型（从 `FINAGENT_SKILLS_DIR` 环境变量定位根目录）。两者的安全策略刻意保持同构，但接口与返回形态不同。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L216-L251), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L13-L48)

| 维度 | 主进程 `SkillHub` | Pi 工具 `read_skill_resource` |
|---|---|---|
| 根目录来源 | 构造参数 `skillsDirectory`（默认 `~/.finagent/skills`，应用内为 `getSkillsDir()`） | `process.env.FINAGENT_SKILLS_DIR` |
| 入口 | `readSkillResource(skillId, relativePath)` | 工具参数 `{ skill, path }` |
| 资源枚举 | `listSkillResources()` 返回 `SkillResource[]`（含 `kind`、`size`） | `list_skill_resources` 返回排序后的相对路径文本 |
| 启用校验 | `requireEntry()` 对未启用技能抛错 | 不校验启用状态（索引已在提示词层过滤） |
| 内容截断 | 无 | 超过 40 000 字符截断并附说明 |
| 错误形态 | 抛 `Error`（经 IPC 包装为 `ApiResult.error`） | 抛 `Error`（运行时反馈给模型） |

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L74-L84), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L62-L133), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2612-L2621)

```mermaid
sequenceDiagram
  participant M as 模型
  participant T as read_skill_resource
  participant FS as 文件系统
  M->>T: {skill: "longbridge-market-data", path: "references/depth.md"}
  T->>T: 空值 / 绝对路径 / ".." 检查
  T->>FS: realpath(skillsRoot/skill)
  T->>FS: realpath(resolve(skillRoot, path))
  alt 真实路径逃出技能根
    T-->>M: Error: Path escapes the skill directory
  else 路径合法
    T->>FS: stat → isFile 检查
    T->>FS: readFile(utf8)
    T-->>M: 文本（超过 40k 字符则截断）
  end
```

路径安全由三道闸门加一道类型闸门构成，两套实现顺序一致：先拒绝空值、拒绝以 `/` 开头或以盘符开头的**绝对路径**（兼容 `C:\` 与 `C:/`）；再把反斜杠归一为 `/` 并检查路径段中是否含 `..`；最后用 `realpath()` 解析技能根与候选文件的真实路径，并要求真实路径等于根或以 `根 + sep` 为前缀——这一步专门拦截**通过符号链接**逃出技能目录的情况。主进程侧随后还校验 `stat().isFile()`，Pi 工具侧同样在返回前检查 `isFile()`。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L264-L284), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L20-L48)

这些闸门都有对应测试：`../secret.txt`、`references/../../secret.txt` 报 `traversal`，`/etc/passwd` 报 `Absolute`，空串报 `required`，未知技能报 `not found`，指向目录外文件的符号链接报 `escapes`；符号链接用例在无法创建链接的宿主（如未开开发者模式的 Windows）上自动 `skip` 而非失败。
Sources: [index.v2.test.ts](../../packages/skill-hub/src/index.v2.test.ts#L101-L127), [index.v2.test.ts](../../packages/skill-hub/src/index.v2.test.ts#L28-L40)

资源枚举 (`walk`) 递归遍历包内目录，只收普通文件，用相对包根的 POSIX 风格路径作为 `path`，并按前缀判定 `kind`；结果按路径字典序排序，便于 UI 稳定展示。注意分类是纯前缀匹配：`commands/earnings.md` 不属于四类前缀，落到 `other`。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L286-L314)

| `kind` | 判定条件 | 典型文件 |
|---|---|---|
| `skill` | 相对路径恰为 `SKILL.md` | `SKILL.md` |
| `reference` | 以 `references/` 开头 | `references/quote.md` |
| `script` | 以 `scripts/` 开头 | `scripts/collect.py` |
| `asset` | 以 `assets/` 开头 | `assets/*` |
| `other` | 其余（含 `commands/`） | `commands/earnings.md` |

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L300-L312), [SKILL.md](../../skills/longbridge-earnings/SKILL.md#L1-L3)

## 九、启用状态：索引过滤与读取闸门

启用状态存于 `stateFile`（应用内为 `userData/skills-state.json`，默认 `~/.finagent/skills-state.json`），结构是 `{ enabled: { [skillId]: boolean } }`。`loadState()` 对文件缺失或 JSON 非法一律降级为 `{ enabled: {} }`；`setEnabled()` 同时改内存中的 `Skill.metadata.enabled` 并回写文件，写前 `mkdir` 父目录。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L20-L29), [index.ts](../../packages/skill-hub/src/index.ts#L316-L329), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L333-L336)

默认语义是**默认启用**：读取时 `state.enabled[id] ?? true`，只有显式写入 `false` 才会关闭。禁用后的效果是双重的——`listSkillMetadata()` 把它从提示词索引中剔除（模型再也看不到它），`requireEntry()` 让 `readSkillResource` / `listSkillResources` / `readSkillMarkdown` 一律抛 `Skill is disabled: <id>`，因此即使模型记得曾经的技能名也无法回读。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L120-L121), [index.ts](../../packages/skill-hub/src/index.ts#L169-L177), [index.ts](../../packages/skill-hub/src/index.ts#L253-L262)

渲染进程对此做了显式降级：详情抽屉在 `skill.enabled === false` 时不再调用 `listResources`，直接清空资源与内容状态、展示"启用后可浏览"的提示，而不是渲染一个必然失败的请求；启用状态下才拉取资源列表，点击单个 reference 时才 `readResource` 取文本，并把 SKILL.md 正文与 reference 藏在"高级/开发者详情"折叠区里按需加载（已加载的文件记录在 ref 中避免重复请求）。
Sources: [SkillDetailDrawer.tsx](../../packages/ui/src/components/settings/SkillDetailDrawer.tsx#L25-L34), [SkillDetailDrawer.tsx](../../packages/ui/src/components/settings/SkillDetailDrawer.tsx#L70-L138)

## 十、能力就绪度：声明缺口而非伪造覆盖

技能"能不能真正跑起来"由 `skillCapabilityMap` 声明：每个技能 id 映射到 `required`（其方法论无法脱离的能力）与 `optional`（锦上添花），能力 id 来自能力注册表的统一命名空间（如 `market.quote`、`company.financials`、`portfolio.summary`）。映射表头部的注释维护了一张"CLI 命令 → 能力 id"的对照，并把尚未实现的能力（`options.chain`、`intel.screener`、`content.filings`、`watchlist.manage` 等）**显式声明**，使其在就绪度里呈现为 `missing` 而"never faked as covered"。
Sources: [capability-map.ts](../../packages/skill-hub/src/capability-map.ts#L1-L45)

| 技能 | `required` 数 | `optional` 数 | 备注 |
|---|---|---|---|
| `longbridge` | 12 | 13 | 广谱基础技能，覆盖行情/财务/新闻/组合读面 |
| `longbridge-market-data` | 8 | 9 | 核心为 quote/kline/intraday/depth/trades/capitalFlow/sentiment/status |
| `longbridge-research` | 7 | 1 | 股东、内部人、空头等能力未实现，长期呈 `missing` |
| `longbridge-earnings` | 7 | 1 | 依赖财务、盈利、评级、估值、行情、K线、新闻 |
| `longbridge-fundamentals` | 4 | 3 | 财报、估值、分红、公司资料 |
| `longbridge-portfolio` | 4 | 5 | 读面已实现，下单/对账单/DCA/保证金未实现 |
| `longbridge-intel` | 4 | 4 | 选股/排行/异动/成分全部未实现 |
| `longbridge-value-investing` | 4 | 2 | Graham / Buffett 打分依赖财务+估值+分红+现价 |
| `longbridge-derivatives` | 3 | 1 | 期权链/Greeks/窝轮全部未实现 |
| `longbridge-content` | 3 | 0 | 新闻已实现，公告与话题未实现 |
| `longbridge-watchlist` | 3 | 1 | 自选/提醒/分享清单全部未实现 |
| `longbridge-technical` | 2 | 0 | 仅需 kline + quote |
| `longbridge-quant` | 1 | 4 | 最低要求仅 kline |

Sources: [capability-map.ts](../../packages/skill-hub/src/capability-map.ts#L46-L202)

计算本身是一个纯函数：取注册表当前已注册的 id 集合，统计 `required` 命中数决定三态——全部命中（或 `required` 为空）为 `ready`，零命中为 `unavailable`，其余为 `partial`；同时回填 `missing`（未注册的 required）与 `summary`（`已命中/总数 capabilities`），可选能力只计数不参与判定。该函数不抛异常，因此注册表收缩只会让技能"变灰"，不会让设置页崩溃。
Sources: [readiness.ts](../../packages/shared/src/capabilities/readiness.ts#L8-L48)

就绪度经 `listSkillReadiness()` 遍历 `skillCapabilityMap` 全量计算，通过 `skills:readiness` IPC 暴露给渲染进程（preload 暴露 `skills.readiness()`）；UI 用 `SkillReadinessBadge` 展示状态、在详情抽屉里列出 required 能力并按 `missing` 集合着红/绿、以 ready/partial/disabled 三个筛选 chip 过滤列表。
Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L722-L731), [index.ts](../../apps/electron/src/main/index.ts#L189-L191), [preload/index.ts](../../apps/electron/src/preload/index.ts#L312-L318), [SkillsView.tsx](../../packages/ui/src/components/settings/SkillsView.tsx#L1-L45)

## 十一、目录解析与打包

技能目录的位置在 dev 与打包形态下不同，由 `resource-locator.ts` 统一解析：dev 模式从模块自身位置向上回溯四级（`resources → src → shared → packages → 仓库根`）取 `skills/`，绝不依赖 `process.cwd()`；打包模式要求 `FINAGENT_PACKAGED=1` 且 `process.resourcesPath` 的 basename 为 `resources`（双条件避免误判），随后取 `Resources/skills`。`skills/` 由 Electron Builder 的 `extraResources` 从仓库根复制到 `skills`，与 `build/extensions` 一同发布。
Sources: [resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L1-L54), [package.json](../../apps/electron/package.json#L66-L79)

主进程用 `getSkillsDir()` 构造 `SkillHub`，同时把同一个值写进 Pi 运行时的环境变量 `FINAGENT_SKILLS_DIR`（与 provider 覆盖、隐私级别、追踪配置一起组装为运行时 env）。这是"同一份磁盘内容、两条读取路径"的连接点：主进程负责索引与 UI 浏览，运行时工具负责模型侧的按需读取。
Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L338-L340), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2625-L2653), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L13-L17)

## 十二、端到端：一次提问中的技能加载

```mermaid
sequenceDiagram
  participant UI as 渲染进程
  participant K as 主进程 SkillHub
  participant P as Pi 运行时
  participant M as 模型
  Note over K: 启动时 void loadSkills() 扫描 skills/
  UI->>K: skills:list（含 description/riskLevel/tier/version/author）
  UI->>K: skills:readiness（capability-map × 注册表）
  UI->>K: skills:listResources / readResource（抽屉浏览）
  UI->>P: 用户提问（run）
  P->>K: listSkillMetadata()（同进程注入的 hub 实例）
  P->>M: 系统提示词 = 指令 + L0 索引 + 工作区上下文
  M->>P: read_skill_resource(skill, "SKILL.md")
  P-->>M: SKILL.md 正文（L1）
  M->>P: read_skill_resource(skill, "references/xxx.md")
  P-->>M: 子主题文档（L2）
  M-->>UI: 回答（可附类型化数据块与引用标记）
```

这条链路上的契约边界值得记住：索引只经 `SkillMetadata` 传递（永远不含正文，避免提示词膨胀）；正文与子文档只在模型**显式请求**时才被读取，一次工具调用读一个文件；禁用技能同时在索引层与读取层被切断；就绪度是"声明 × 注册表"的纯函数结果，永远不虚构覆盖。
Sources: [index.ts](../../packages/skill-hub/src/index.ts#L164-L262), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L501-L523), [readiness.ts](../../packages/shared/src/capabilities/readiness.ts#L17-L48)

## 十三、扩展与排障清单

| 症状 | 排查点 | 结论来源 |
|---|---|---|
| 新技能未出现在 UI/提示词 | 目录是否含 `SKILL.md`；`readFile`/解析抛错会被静默跳过 | `loadSkills` 的 `catch` 分支 |
| 技能显示但是描述为 `\|` 或 `>` | `description` 使用了块标量；改为单行引号字符串 | `parseScalar` 无块标量分支 |
| `keywords` 为空 | 描述里没有 `Triggers: "…"` 段，或未写 `keywords:` CSV | `splitKeywords` / `extractTriggerKeywords` |
| `read_skill_resource` 报 `escapes` | 路径经符号链接指向技能目录外；或用 `..` 手写越界路径 | `resolveSafePath` 的 realpath 前缀校验 |
| 读取报 `Skill is disabled` | `skills-state.json` 中该 id 为 `false` | `requireEntry` |
| 详情抽屉显示"启用后浏览" | 技能被禁用，UI 主动跳过资源请求 | `SkillDetailDrawer` 的禁用分支 |
| 就绪度长期 `partial` | `capability-map` 中声明的 required 能力尚未注册 | `computeSkillReadiness` 的 `missing` |
| 打包后技能全缺失 | `extraResources` 是否复制 `skills`；`FINAGENT_PACKAGED` 与 `resourcesPath` 是否同时成立 | `resource-locator` |

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L86-L139), [index.ts](../../packages/skill-hub/src/index.ts#L264-L284), [readiness.ts](../../packages/shared/src/capabilities/readiness.ts#L22-L47), [resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L36-L54)

新增一个技能包的最小步骤：在 `skills/<id>/` 放置 `SKILL.md`（单行引号 `description` + `Triggers:` 段 + `metadata:` 子块），按子主题在 `references/` 下补充文档，并在正文里给出"意图 → references 文件"的路由表；如需就绪度表达，再在 `skillCapabilityMap` 中登记该类技能的 required/optional 能力，未实现的能力照实声明为缺口。由于索引在启动时全量构建，改动后重启应用（或重新触发 `loadSkills()`）即可生效。
Sources: [SKILL.md](../../skills/longbridge-market-data/SKILL.md#L28-L53), [capability-map.ts](../../packages/skill-hub/src/capability-map.ts#L46-L62), [index.ts](../../packages/skill-hub/src/index.ts#L86-L139)

## 后续阅读

技能索引下游依赖"能力"这一层约定，见 [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)；技能资源读取与 IPC 白名单、凭据加密同属安全边界，见 [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)；提示词组装与运行时传输细节见 [Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)；技能索引在每轮运行中注入的时机见 [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)。