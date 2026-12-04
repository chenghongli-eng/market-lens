# Folio 候选库审计 + 双项目简历结构（IncidentAgent 主线 / Folio 辅线）


> **归档说明**：本文是 2026-12-01 对 `folio-main`（commit `e42e9279`）与简历候选库的原始审计，原样保留未改。
> 文中出现的 `portfolio-resume-skill-balanced/`、`folio-main/` 等路径是**当时本机的相对目录**，
> 不在本仓库内；`Folio` 是本项目改名前的名字（现为 MarketLens，见 [`PROJECT-HISTORY.md`](PROJECT-HISTORY.md)）。
> 与本项目相关的结论已整理进 [`KNOWN-DEBTS.md`](KNOWN-DEBTS.md) 与 [`PROJECT-HISTORY.md`](PROJECT-HISTORY.md)。

审计日期：2026-12-01。审计对象：`portfolio-resume-skill-balanced/`（维护库 + Claim 台账）、
`folio-main/`（2026-11-30 快照，commit `e42e9279`）。

---

## 第一部分 · Folio 候选库审计

### 1.1 校验结果（全部实跑）

| 校验 | 命令 | 结果 |
|---|---|---|
| 候选库结构与证据路径 | `python3 scripts/validate_candidate_library.py references/folio-candidate-library.md references/folio-candidate-review.md --repo-root ../folio-main --strict-paths` | **passed (51 candidates)** |
| Claim 台账 | `python3 scripts/validate_claim_ledger.py assets/folio-claim-ledger.json` | **passed (13 claims)** |
| Agent 项目模型 | `python3 scripts/validate_agent_project_model.py assets/folio-agent-project-model.json` | **passed** |
| 行为测试 | `python3 -m unittest discover -s tests -p 'test_flexible_generation.py'` | **12 tests OK** |
| 历史稿兼容 | `python3 tests/test_acceptance.py` | **passed** |

> ⚠️ **README 里的 `--repo-root ../` 在当前目录布局下指错了**。skill 与 `folio-main/` 是兄弟目录，
> 正确参数是 `--repo-root ../folio-main`；用 `../` 会把 90 条证据路径全判 FAIL。
> 建议改 README 这一行，否则下次复核会误判成"证据全失效"。

### 1.2 关键候选逐条回源码抽查（对照 folio-main 2026-11-30 快照）

| 候选 | 库里的说法 | 源码核对 | 结论 |
|---|---|---|---|
| DR2 | 默认 4 worker，单项超时 | `packages/shared/src/research/runner.ts:32-33` `CONCURRENCY = 4`、`TIMEOUT_MS = 20000` | ✅ 吻合 |
| E1 | 86 条数据集 | `datasets/folio-agent-v1.ts:9` 注释「Distribution (86 cases…)」 | ✅ 吻合 |
| G3 | 仅 `workflow_dispatch` | `.github/workflows/eval-smoke.yml:6-7` `on: workflow_dispatch:` | ✅ 吻合 |
| E4 | baseline 非空且有 metrics/thresholds | `scripts/eval/ci-baselines/folio-agent-v1.json` 含 `metrics` + `thresholds` | ✅ 吻合 |
| H5 | 预算/失控检测已接入 | `kernel/run-manager.ts` 引入 `runaway-detector` + `runawayStop`、`applyBudget` | ✅ 吻合 |
| Q3 | partial / failed 显式区分 | `core/research.ts:12-20` `ResearchRunStatus` 含 `'partial'` / `'failed'` | ✅ 吻合 |
| U2 | `runId + sequence` 幂等、游标补放 | `core/stream-events.ts:52-68` 明写幂等键与「sequence 为 run 内单调递增；reconnect 以它为游标」 | ✅ 吻合 |
| DR4 | 外部文本多层 sanitize | `research/sanitize.ts` 导出 `sanitizeUntrustedText / sanitizeNewsItem(s) / hasInjectionFlags / scrubInjectedPhrases` | ✅ 吻合 |
| C1/C2 | 20 个 capability、单一注册表 | `capabilities/manifests/*.ts` 计数 = 20，与 `docs/architecture.md` 一致 | ✅ 吻合 |

**结论：51 条候选的证据路径全部存在，被抽查的 9 条事实描述与源码逐字吻合。库可信。**

### 1.3 审计中发现的问题（4 条，按优先级）

#### P0 · 已提交 baseline 的数值很低，不要在简历里暗示"质量达标"
`scripts/eval/ci-baselines/folio-agent-v1.json`（createdAt 2026-09-25）里的 metrics：

```
tool_recall            0.2      ← 工具召回仅 20%
tool_precision         0.867
tool_error_rate        1        ← 全部用例都触发了工具错误
freshness_compliance   0.182
evidence_presence      0.333
max_tool_calls         1
```

库里的表述"baseline 非空"成立，但**这组数字意味着 Folio 当前的 Agent 行为基线很弱**。
→ 简历可以写"版本化数据集 + 确定性 evaluator + 基线比较机制"，**绝不能**写"质量达标 / 回归通过 / 提升 X%"。
另外该 baseline 的 `gitSha: null`——**没记源码版本**，说明它与 2026-11-30 的源码可能已经不同步，
面试若问"这个基线什么时候跑过、对应哪版代码"，目前无法回答。这是一个真实欠债，建议在面试答案里主动说明。

#### P1 · 候选库未覆盖 2026-09-29 之后新增的模块（扩库机会，非错误）
`packages/shared/src/` 下已有但**没有对应候选**的模块：

| 模块 | LOC | 潜在价值 |
|---|---|---|
| `screening/` | 2,304 | 策略筛选器——"从候选池到入选"的 Agent 决策链，与 incident 的"假设→排除"结构高度同构，**双项目之间可以串成一条方法论线索** |
| `automation/` | 2,372 | 自动化任务调度——长任务与触发式执行的另一面 |
| `pulse/` | 925 | 主动巡检式信息推送（与 incident 的"事件驱动巡检"同构） |
| `strategies/` | 380 | 策略 ID → 能力清单映射（注意：**这才是"策略"的真实含义**，不是 LLM 自主规划） |
| `heatmap/`、`calibration/`、`outcome/`、`portfolio-import/` | ~1,500 | 归因/校准/绩效 |

若要把 Folio 升到"与主线同等严谨"，最值得补的是 **screening 的决策链**和 **automation 的触发式长任务**两条。

#### P1 · 库头日期与源码快照差两个月
库头写"2026-09-29 对关键表述、调用路径和易变配置复核"，而 `folio-main` 是 2026-11-30 快照。
抽查的 9 条都还成立，但**易变配置类条目（G3 的触发器、E4 的 baseline）已确认发生过语义变化**。
→ 建议：把库头的复核日期更新为本次审计日期，并注明"抽查 9 条易变/关键条目全部吻合"。

#### P2 · 13 条 Claim 的 `attribution_scope` 全部是 `project`
`assets/folio-claim-ledger.json` 里 13 条 claim 的 `attribution_scope` 均为 `project`、
`responsibility_level` 为 `not_applicable`。→ **技术事实已确认，但"个人主导"仍未确认**。
按 skill 规则，正式版每条还需要一条用户确认的个人 Ownership Claim。
本结构下面的所有 Folio 正文都按**项目级**写，面试时才补个人归属。

---

## 第二部分 · 双项目简历结构

### 2.1 为什么这样分

| | IncidentAgent（主线） | Folio（辅线） |
|---|---|---|
| 证明的维度 | **结论可辩护性**：负对照、预注册、冻结判据、闸门、污染审计 | **工程完整性**：内核、协议、安全边界、产品化 |
| 最强证据 | 10 个独立样本，根因 10/10、发布归因 10/10；Q2 7/10 主动披露 | 51 条候选事实全部回源码核过；233 个测试文件 / 41.6k 行测试 |
| 稀缺性 | 极高（几乎无人在简历里能讲清"自己的尺子怎么证明没坏"） | 高（能把 Agent 做成完整桌面产品的人不多） |
| 风险 | 自评循环性 → 用"谁验证你的尺子"这一问的答案化解 | 无真实用户/真实数据 → 不写效果，只写机制 |

两者**不重叠**：一个证明"你怎么知道结论是对的"，一个证明"你能不能把东西做成"。

### 2.2 选点矩阵

| Claim | 内容 | 决定 | 理由 |
|---|---|---|---|
| claim-folio-001 | Agent Product Full-stack（Main 持有 Kernel/凭据/持久化，Preload 白名单 IPC） | ✅ 入选 | 证明产品化能力，与主线互补；讲清"为什么 Renderer 不能是事实源" |
| claim-folio-011 | Stream Event Protocol（runId/sequence/typed payload，按 runId 去重、正确处理取消） | ✅ 入选 | 主线完全没有分布式事件语义，零重叠 |
| claim-folio-013 | Prompt Injection Defense（外部文本在 capability/prompt/报告输出三边界分别 sanitize + trust label + output screening） | ✅ 入选 | 主线是"观测通道纪律"，这是"输入不可信"，不同轴；且纵深防御稀缺 |
| claim-folio-012 | Checkpoint Recovery | ⚠️ 备选 | 主线有"恢复/轮次重跑"，同题不同面；放面试里更好，简历上会稀释 |
| claim-folio-006 | Agent Eval | ❌ 排除 | 与主线（评测方法论）高度重叠，放辅线会稀释主线定位 |
| claim-folio-002/005/008 | Capability Registry / Deep Research / Provider Router | ❌ 排除 | 金融域最强，但 AI Eval 岗不需要，且会让人误判方向 |
| claim-folio-003/004/007/009/010 | Harness / Runtime / SkillHub / Control Plane / Context | ❌ 排除 | 与 IncidentAgent 的"Prompt+Skills+只读CLI+工作区"主题重叠面大，且都能作为面试弹药而非简历条目 |

### 2.3 成稿草稿（辅线 Folio，3 条）

> 规则遵循 `references/resume-bullet-writing.md`：每条以能力摘要标签开头、
> 采用"金融研究约束 → Agent 工程机制 → 关键实现 → 工程结果"句式、保留金融双锚、50–100 字。
> **个人归属未确认，以下按项目级写。**

- **跨进程能力边界：** 针对金融工作台需在桌面端调用行情与研究能力、同时不能让渲染进程直接触碰文件系统与子进程的问题，构建 Electron Main 持有 Agent Kernel、凭据与持久化的分层，Preload 只暴露白名单 typed IPC 并统一封装结果与错误，使 Renderer 仅作视图投影、密钥用 safeStorage 加密后只读元数据。

- **事件流补放边界：** 针对 Agent 回答流在桌面端短时断连后界面漏事件的问题，为流事件定义 runId + sequence + protocolVersion 的身份与幂等键，按游标补放连续区间并在发现缺段时明确报告不可恢复、不伪造完整流，使重连后的执行记录可与持久 Run 历史对齐。

- **不可信输入的纵深防御：** 针对财经新闻等外部文本会携带伪造角色与分隔指令进入研究链路的问题，在能力入口、提示词组装与报告输出三处边界分别做清洗、可信标签与输出筛查，并用对抗性用例把这一行为固化为回归检查，使报告结论只来自结构化数据而非外部文本指令。

### 2.4 完整版面建议

```
项目经历

■ IncidentAgent — 线上故障诊断 Agent（个人项目）        ← 主线，占 70% 版面
  简介 1–2 句：八步方法论固化为可复用能力 + 自注入对照实验验证根因定位
  6 条 bullet：直接用 paste-ready-当前可贴.md（P0 改述之后的那版）

■ Folio — 本地优先的 AI 原生投资研究工作台（个人项目）    ← 辅线，占 30% 版面
  简介 1 句：evidence-backed research workbench，输入是带 provenance 的多源数据，
            输出是带证据与缺口标注的研究报告
  3 条 bullet：上面 2.3 节
```

**为什么辅线只给 3 条**：辅线的作用是"证明你也能把东西做成"，不是"证明你懂金融"。
条目越多，读者越会把你归到金融岗，反而稀释主线的稀缺性。

### 2.5 如果投的不是 AI Eval 岗（备用结构）

| 目标岗 | 主线 | 辅线 |
|---|---|---|
| AI 应用 / 桌面客户端 | Folio 5–6 条（claim 001/003/004/011/012/013） | IncidentAgent 3 条（保留 10/10 那条 + 只读通道那条 + 审计那条） |
| AI 平台 / 基础设施 | MiniClaw 平台（导入的上游，**必须说清是导入**）+ IncidentAgent 审计体系 | Folio 2 条 |
| 金融科技 | Folio 5–6 条（claim 001/002/005/008 + DR1/DR3） | IncidentAgent 2 条（强调"证据分级 / 来源权威度"与投研同构） |

---

## 第三部分 · 面试准备（三问，附答案骨架）

### Q1（主线必问）"你的尺子谁验证的？"
1. 每个解析类函数配负对照：证明它**认得出也认不得**（`runs/*-control.mjs`，量具层 18/18、发布归因 26/26、沙箱放行 30/30、默认真值 5/5）；
2. 真实发生过"量具坏了但长得像台子没炸"：比例量具把 Prometheus 返回形状认错，C 臂真实 43.6% 5xx 峰值被读成 **0**——此后每个解析函数必须有负对照；
3. 三张独立证据面交叉验（通道日志 / 运行实例日志 / 源码快照），量不到的面记 `unknown`、不当干净；
4. 两把尺子**故意打架**（冻结判据 Q2 量"词"、分层实质审计量"词+内容+证据"），哪天两把一致说明后者退化；
5. 闸门必须真跑：`verify-default-truth` 曾**静默坏 13 天**才发现——"上次跑过"不等于"现在还能跑"。

### Q2（辅线可能问）"Folio 的 Agent 效果怎么样？"
诚实答法：**没有效果数据，只有机制与基线**。
- 机制面：能力注册表单一事实源、事件协议、checkpoint 恢复、双层注入防护，都可现场演示；
- 评测面：86 条版本化数据集 + 确定性 evaluator + 已提交 baseline，**但 baseline 的 tool_recall 0.2 / freshness_compliance 0.182 很低**，且 baseline 没记 gitSha、smoke 只手动触发；
- 结论句："这个项目我交付的是可验证的机制和诚实的基线，不是调优后的分数。"

### Q3（跨项目）"两个项目的方法论是同一套吗？"
是，且这正是可以主动讲的主线：
- IncidentAgent：把"样本独立"从推理改成**可量化的闸门**（先跑闸门，再谈命中率）；
- Folio：把"证据可信"从模型输出改成**结构化契约**（Source → Evidence ↔ Claim → Report，provenance 必填）；
- 共同点：**不把"模型说了"当证据，把"能回查的记录"当证据**。
- 差异：IncidentAgent 量的是**实验本身可不可信**，Folio 管的是**产品输出可不可信**。

---

## 附：本次审计的执行摘要

| 项目 | 结果 |
|---|---|
| Folio 候选库 51 条证据路径 | 全部存在（strict-paths 通过），抽查 9 条事实与源码逐字吻合 |
| Folio Claim 台账 13 条 | 校验通过，全部 `resume_final` 放行、`confirmed`，但 `attribution_scope=project` |
| Folio 发现的真实欠债 | ① baseline 数值低且 `gitSha: null`；② README 的 `--repo-root ../` 指错；③ 库头日期落后源码快照两个月；④ screening/automation/pulse 等新模块未进库 |
| IncidentAgent 数字 | 全部站得住，无需改动（详见 `incident-claim-audit.md`） |
| IncidentAgent 需改 | 1 处表述精度（"五张证据面"）；2 处建议补披露；1 处建议补加分素材 |

---

## 第四部分 · 两个项目的定调句

定调句放在项目简介的第一句之后，作用是**决定读者用哪个框架读你后面所有条目**。

### IncidentAgent（主线）

> 交付主体是故障诊断 Agent（八步排查方法论 + 只读取证通道）；量具不是为评测而评测，是为了证明这个 Agent 的能力真实可信而建的。

**防的误读**：三条量具条目连刷会让读者判定"这人适合做测试"。
这句把 **本体 : 量具 = 1:1** 的关系先说清，量具就从"测试脚本"变成"工程判断力"。
配套：顺序必须"先结果、后方法"（已重排，见 `incident-main-line-reordered.md`，23/23 通过）。

### Folio（辅线）

> 产品形态是桌面研究环境，但它的难点不在界面：Agent 内核、流事件协议与不可信输入边界都在主进程一侧。

**防的误读**：桌面端项目容易被读成"前端/Electron 开发"。
这句把读者注意力直接推到**主进程与协议层**，再往下读那 3 条才不会被当成 UI 工作。

**配套纪律（三条）**：

1. 辅线**不出现** Jotai / Tailwind / 组件数 / klinecharts / i18n / 打包 —— 写了就是前端简历。
2. 金融名词只用来解释"为什么难"（财经新闻会带伪造指令、研究链路长、数据源覆盖不齐），
   不用来证明"我懂金融"。这是 skill 里的"金融 × 技术双锚"。
3. 辅线**不写任何效果或分数**。baseline 是 `tool_recall 0.2`、`freshness 0.182` 且 `gitSha: null`，
   唯一合法表述是"机制 + 版本化基线"，一个百分点都不能提。

### 两句话之间的关系（面试可以主动讲）

- IncidentAgent 那句回答的是"**你怎么知道自己的结论是对的**"；
- Folio 那句回答的是"**你怎么把对的东西做成产品**"。

两句合起来就是一条完整的工程主张：**先能自证，再能交付。**
这是双项目简历唯一值得讲的叙事线，也是它不会变成"两个项目拼盘"的原因。
