本页位于「评测与可观测性」分组，专注于评测系统在 CI 中的**接线方式与门禁判定**：哪条流水线在什么触发条件下跑哪个命令、退出码如何传到 GitHub Actions、fixture 门禁如何与提交的基线比较、以及夜间 live 全量运行为什么被设计成"可失败的报告"。指标定义与评测器语义属于 [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md)，追踪导出属于 [追踪导出与隐私分级：LangSmith / Langfuse 集成](23-zhui-zong-dao-chu-yu-yin-si-fen-ji-langsmith-langfuse-ji-cheng.md)，本页不重复。

Sources: [eval-smoke.yml](../../.github/workflows/eval-smoke.yml#L1-L7), [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L1-L10)

## 双轨制：为什么成本、确定性与"真实信号"必须分开

评测 CI 被拆成两条互不重叠的轨道，根本原因是这三种约束互相冲突：逐 commit 运行必须零成本且确定性，而真实市场数据与 LLM 判定既花钱又天然抖动。CLI 把这种差异固化为两种运行模式——`fixture` 使用确定性本地运行时与预置行情数据（无凭据、无网络），`live` 通过 Pi 运行时访问真实提供方并先跑 preflight。工作流的选择只是把模式与节奏绑定起来：快而便宜的模式放在门槛位，慢而真实的模式放在夜间位。

Sources: [run.ts](../../scripts/eval/run.ts#L1-L22), [EVALUATION-CI.md](../../docs/EVALUATION-CI.md#L18-L33)

| 维度 | Fixture 门槛（`eval-smoke.yml`） | 夜间全量（`eval-nightly.yml`） |
|---|---|---|
| 触发条件 | 仅 `workflow_dispatch`（手动） | `schedule` `17 3 * * *` UTC + `workflow_dispatch` |
| CLI 入口 | `bun run eval:smoke` → `run.ts --smoke` | `bun run eval:full` → `run.ts` |
| 运行模式 | `--mode fixture`（默认值） | `--mode live`（显式 `--model` 必需） |
| 用例范围 | regression + golden 子集（目标 15 个） | 整个数据集（86 个用例） |
| 凭据依赖 | 无（`permissions: contents: read`） | 三个 secret 经 env 注入 |
| 单作业超时 | 20 分钟 | 180 分钟 |
| 判定产物 | 与提交基线比较的门禁结论（决定 job 成败） | 报告 + 摘要，退出码决定 job 成败 |
| 并发策略 | `cancel-in-progress: true` | `cancel-in-progress: false`（夜间永不打断） |

Sources: [eval-smoke.yml](../../.github/workflows/eval-smoke.yml#L9-L20), [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L12-L24)

## 全景：从触发到退出码

下图把两条轨道的控制流合并展示。关键点在于：**门禁结论只在 `validity === 'valid'` 时才被计算**，因此"跑完但不可测"的实验不会产出通过了的假象，而是以退出码 2 收场。

```mermaid
flowchart TD
    subgraph TRIGGER["触发面"]
        M["手动 workflow_dispatch"]
        C["cron: 每日 03:17 UTC"]
    end

    M --> SMOKE["eval-smoke.yml<br/>timeout 20m · cancel-in-progress"]
    C --> NIGHT["eval-nightly.yml<br/>timeout 180m · 不取消"]
    M --> NIGHT

    SMOKE --> SCMD["run.ts --smoke --mode fixture<br/>--baseline folio-agent-v1 --out artifacts/…"]
    NIGHT --> NCMD["run.ts --mode live --model … --judge-*<br/>set -o pipefail + tee"]

    NCMD --> PF{"live preflight<br/>全部检查非 failed?"}
    PF -- "否" --> E2A["exit 2 · 无 headline score<br/>运行为 invalid"]
    PF -- "是" --> RUN["逐用例执行（live 提供方 + judge）"]

    SCMD --> VAL{"summary.validity === 'valid'?"}
    RUN --> VAL
    VAL -- "否（invalid/inconclusive）" --> E2B["exit 2"]
    VAL -- "是" --> GATE["compareToBaseline + gatePassed<br/>仅 critical 指标决定结论"]
    GATE -- "关键指标跌幅超过 maxDelta" --> E1["exit 1 · job 失败"]
    GATE -- "通过" --> E0["exit 0 · job 成功"]
```

Sources: [run.ts](../../scripts/eval/run.ts#L906-L944), [run.ts](../../scripts/eval/run.ts#L979-L1005)

## Fixture 门槛工作流：三步接入，零凭据

`eval-smoke.yml` 的结构刻意保持极简：checkout → Bun → `bun install --frozen-lockfile` → i18n 一致性检查 → fixture 评测门禁 → 上传 JSON 产物。她声明的 `permissions` 只有 `contents: read`，作业中不引用任何 secret，因此即使在来自 fork 的提交上被手动派发，也没有可泄露的凭据。

Sources: [eval-smoke.yml](../../.github/workflows/eval-smoke.yml#L14-L36)

| 步骤 | 命令 | 失败语义 |
|---|---|---|
| i18n 一致性 | `bun run i18n:check` | 非零退出即阻断（键/插值双语对齐） |
| Fixture 门禁 | `bun run eval:smoke -- --mode fixture --baseline folio-agent-v1 --out artifacts/eval-smoke.json` | 非零退出即失败：`1` = 指标回归或用法错误，`2` = 执行不可测 |
| 产物上传 | `actions/upload-artifact@v4` | `if-no-files-found: error`，产物缺失本身就是失败 |

值得注意的考古细节是**这条流水线已不再是 PR 门禁**。工作流头部注释明确说明：旧的自动 PR/推送门禁持续产生失败通知，因此改为仅在手动派发时运行；对应的提交 `d4d439d ci: make eval smoke manual only` 把 `pull_request`/`push` 触发器整段删除，只留下 `workflow_dispatch`。也就是说，今天真正阻塞普通 PR 的仍是 `pr.yml` 中的类型检查、变更工作区测试与 secret 扫描。

Sources: [eval-smoke.yml](../../.github/workflows/eval-smoke.yml#L3-L7), [pr.yml](../../.github/workflows/pr.yml#L3-L5)

## Smoke 子集：15 个用例是"回归优先"选出来的

`--smoke` 不是随机抽样，而是一个确定性的两段式选例算法：先取全部 `difficulty === 'regression'` 用例（它们编码了真实历史缺陷，门禁权重最高），再用 `difficulty === 'golden'` 的用例补足到目标 15 个。以 `folio-agent-v1` 的 86 个用例（含 8 个 regression、24 个 golden）代入，实际组合是 **8 个回归 + 7 个黄金路径 = 15**。这个顺序是稳定的，因此同一 commit 反复运行会得到同一集合。

Sources: [select-cases.ts](../../scripts/eval/select-cases.ts#L38-L44), [folio-agent-v1.ts](../../packages/shared/src/evaluation/datasets/marketlens-agent-v1.ts#L1-L31)

过滤器的优先级在实现中被显式排序：`--case` 与 `--tag` 先收窄数据集，并且一旦显式给出就**完全绕过** smoke 子集逻辑（否则"我只想跑这一个用例"会被 15 个的预算覆盖）；`--max-cases` 最后应用，因此它仍能约束一个已过滤的运行。测试把一个具体例子钉死下来：给定 2 个 regression + 3 个其他用例，smoke 结果为 `c4, c5, c1, c2`——回归用例整体前置。

Sources: [select-cases.ts](../../scripts/eval/select-cases.ts#L10-L50), [select-cases.test.ts](../../scripts/eval/select-cases.test.ts#L73-L86)

| 输入 | 结果集合 | 说明 |
|---|---|---|
| 无过滤器 + `--smoke` | regression 全集 + golden 补齐至 15 | 默认门槛路径 |
| `--case x` | 仅 `x` | 显式 id 覆盖 smoke 预算 |
| `--tag t` | 携带 `t` 的用例 | 多 tag 之间是"任一命中" |
| `--case x --tag t` | 交集 | 两个过滤器同时生效 |
| 任意上述 + `--max-cases n` | 取前 n 个 | 最后兜底截断，确定性顺序 |

Sources: [select-cases.ts](../../scripts/eval/select-cases.ts#L25-L49)

## 夜间全量：一个"允许变红"的报告作业

`eval-nightly.yml` 的设计目标不是把主分支变红，而是让 live 评测的**真实状态可见**。三个机制共同保证这点。第一，live 步骤不包裹 `continue-on-error`，退出码就是作业结论；第二，步骤以 `set -o pipefail` + `| tee artifacts/eval-full.log` 运行——没有 `pipefail` 时管道的状态是 `tee` 的 0，历史上正是这个包裹把一次彻底失败的 live 运行变成了绿色的 Actions 作业，`pipefail.test.ts` 用一个最小 shell 实验把这个差异固定成回归测试；第三，摘要与产物步骤都带 `if: always()`，所以即使评测失败，诊断信息仍会出现在 `$GITHUB_STEP_SUMMARY` 与 artifacts 中。

Sources: [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L36-L48), [pipefail.test.ts](../../scripts/eval/pipefail.test.ts#L1-L42), [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L67-L95)

凭据只通过 `env` 传递：`LANGSMITH_PI_API_KEY`、`ANTHROPIC_API_KEY`，并把同一个 `ANTHROPIC_API_KEY` secret 复制到 `FINAGENT_JUDGE_API_KEY`，从而同时满足 CLI 可能检查的两种命名约定；`FINAGENT_ENV_FILE_CONTENT` 是可选项，secret 缺失时解析为空字符串。模型不依赖运行时默认值：`FINAGENT_EVAL_MODEL` / `FINAGENT_JUDGE_MODEL` 仓库变量可以覆盖，否则回落到 `anthropic/claude-sonnet-4-5` / `claude-sonnet-4-5`。

Sources: [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L49-L65)

live 运行在**任何用例执行之前**先过一道 preflight，这是"不得伪装成基准"原则的落地：模型是否显式给出、Pi 运行时的 `get_state` 往返、模型是否在运行时目录中、一次单 token 的凭据探针、LongBridge 数据源状态、judge 配置是否完整。所有检查相互独立且全部执行（失败后也继续跑完），任何一个 `failed` 都会让 `ok` 为 false；错误详情经 `redact()` 清理并截断到 300 字符，报告只带状态不带密钥。运行时冷启动被单独放宽到 60 秒健康超时，避免 CI 冷缓存被误判为运行时死亡。

Sources: [preflight.ts](../../scripts/eval/preflight.ts#L1-L8), [preflight.ts](../../scripts/eval/preflight.ts#L68-L180), [run.ts](../../scripts/eval/run.ts#L868-L884)

| Preflight 检查 | 失败时的语义 | 被跳过（skipped）的条件 |
|---|---|---|
| `model` | 未传 `--model`：拒绝依赖环境默认模型 | — |
| `pi` | `get_state` 无响应 → 无法执行 live 套件 | — |
| `model-available` | 模型不在运行时目录，并列出可用 provider | 运行时或模型未就绪 |
| `credentials` | 单 token 探针失败（消息已脱敏） | 运行时或模型未就绪 |
| `data-source` | LongBridge 未安装/未认证/报价探针失败 | 未注入数据源探针 |
| `judge` | 请求了 judge 但配置缺失（列出缺失项） | 未请求 judge → judged 指标显式标记为未测量 |

Sources: [preflight.ts](../../scripts/eval/preflight.ts#L77-L241)

## 退出码契约：四种状态，四种运维动作

CLI 把"结果好坏"与"能不能测"彻底分开，这一点是整个 CI 策略的语义核心。`0` 表示有效运行且无门禁回归；`1` 表示质量回归（门禁失败）或用法错误（数据集/基线/参数）；`2` 表示无效或无法定论（preflight 失败、基础设施错误、没有任何有效用例）；`3` 表示被取消。工作流消费这些码的方式很简单：非零即失败，因为"不可测"同样需要人介入。

Sources: [run.ts](../../scripts/eval/run.ts#L61-L68), [run.ts](../../scripts/eval/run.ts#L96-L133)

| 退出码 | 触发条件（实现顺序） | 产物影响 |
|---|---|---|
| `3` | `experiment.status === 'cancelled'` | 保留已产生的 runs/results，门禁不参与 |
| `2` | live preflight 未通过（用例 0 个被执行） | artifact 只含 `preflight` + `exitCode: 2` |
| `2` | `summary.validity !== 'valid'` | 保留每用例诊断，不输出 headline，不允许落基线 |
| `1` | 有 `--baseline` 且 `gatePassed === false` | artifact 含 `regressions` 与 `gatePassed: false` |
| `0` | 有效运行且（无基线或门禁通过） | artifact 含 `validity`/`execution`/`exitCode: 0` |

Sources: [run.ts](../../scripts/eval/run.ts#L920-L932), [run.ts](../../scripts/eval/run.ts#L998-L1049)

这里有一个容易踩的细节：`--save-baseline` 与门禁是**独立分支**。如果实验有效性不是 `valid`，CLI 会打印拒绝原因（含 `validityReasons`）并把退出码强制提升为 `2`，即使此前的质量判定是通过的——无效运行不能成为未来的期望值。

Sources: [run.ts](../../scripts/eval/run.ts#L1007-L1018)

## 门禁数学：baseline × maxDelta × critical

门禁输入是一个基线对象：`metrics`（`{ metricId: score }`，均值分数）与 `thresholds`（`{ metricId: maxDelta }`，允许的绝对跌幅）。比较时逐指标计算 `delta = current - baseline`，阈值优先取基线文件的 `thresholds[metric]`，缺失时回落到指标定义里的 `defaultMaxDelta`（多数为 0.05，`max_tool_calls` 为 0.1，`latency` 为 0.2），再缺失则硬兜底 0.05。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L269-L302), [core/evaluation.ts](../../packages/core/src/evaluation.ts#L258-L270)

判定只有一条规则：`passed = delta >= -maxDelta`。任何一端为 `null`（指标未测量、基线未提供该指标）都被视为 `passed: true`——"测不到"不算回归。这直接解释了为什么 fixture 门槛在无 judge 时依然有意义：`groundedness`、`research_completeness`、`financial_reasoning`、`decision_usefulness` 是 `llm-judge` 类指标，fixture 运行中为 `null`，因此它们不会阻塞门禁；真正把关的是确定性指标。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L284-L302), [run.ts](../../scripts/eval/run.ts#L814-L820)

而最终结论 `gatePassed()` 只对所有 `critical: true` 的指标取交集，非关键指标的回归只被打印、不改变退出码。指标表里 `critical` 的分布是门禁的性格：任务完成、必需工具覆盖、工具精确率、参数合法性、证据存在、失败恢复、groundedness 是关键；工具错误率、最大工具调用数、来源存在、时效合规、部分失败诚实度、时延、研究完整性、金融推理质量、决策可用性、轨迹质量不是。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L305-L307), [core/evaluation.ts](../../packages/core/src/evaluation.ts#L273-L427)

| 指标 | 类别 | `critical` | `defaultMaxDelta` |
|---|---|---|---|
| `task_completion` | deterministic | ✅ | 0.05 |
| `tool_recall` | deterministic | ✅ | 0.05 |
| `tool_precision` | deterministic | ✅ | 0.05 |
| `argument_validity` | deterministic | ✅ | 0.05 |
| `evidence_presence` | deterministic | ✅ | 0.05 |
| `failure_recovery` | deterministic | ✅ | 0.05 |
| `groundedness` | llm-judge | ✅ | 0.05 |
| `tool_error_rate` | deterministic | — | 0.05 |
| `max_tool_calls` | deterministic | — | 0.1 |
| `provenance_presence` / `freshness_compliance` / `partial_failure_honesty` | deterministic | — | 0.05 |
| `latency` | deterministic | — | 0.2 |
| `research_completeness` / `financial_reasoning` / `decision_usefulness` | llm-judge | — | 0.05 |
| `trajectory_quality` | trajectory | — | 0.05 |

Sources: [core/evaluation.ts](../../packages/core/src/evaluation.ts#L273-L427)

一个值得在评审时注意的实现事实：指标定义里的 `higherIsBetter` 字段**不参与**门禁计算。`compareToBaseline` 只做 `delta >= -maxDelta`，对 `higherIsBetter: false` 的 `latency` 与 `tool_error_rate` 没有做方向反转；当前这不造成误判的唯一原因是这两个指标都标记为 `critical: false`，永远不会单独让门禁失败。若未来把某个"越小越好"的指标纳入关键集合，比较逻辑需要同步修改。

Sources: [aggregate.ts](../../packages/shared/src/evaluation/aggregate.ts#L284-L302), [core/evaluation.ts](../../packages/core/src/evaluation.ts#L302-L309)

## 提交基线文件与晋升流程

基线解析有两级：先查本地 eval store（`~/.finagent/eval` 的 baselines 列表），再回落到仓库内的 `scripts/eval/ci-baselines/<id>.json`。回落路径是相对 `process.cwd()` 拼出的，所以门槛在干净 runner 上可复现——不依赖任何机器本地的 userData 状态。`loadCommittedBaseline` 对缺损字段宽容：`metrics` 不是对象就返回 `undefined`（等同"找不到基线"），缺失的 `datasetId`/`datasetVersion`/`gitSha`/`createdAt` 各自回落到默认值，`thresholds` 缺失则为 `{}`。

Sources: [run.ts](../../scripts/eval/run.ts#L946-L960), [run.ts](../../scripts/eval/run.ts#L1063-L1088)

当前提交的 `folio-agent-v1.json` 已经不是占位符：`metrics` 覆盖 10 个确定性指标（如 `task_completion: 1`、`tool_recall: 0.2`、`tool_precision: 0.867`、`freshness_compliance: 0.182`），`thresholds` 为 9 个指标给出阈值（`max_tool_calls: 0.1`、`latency: 0.2`，其余 0.05），`gitSha` 为 `null`、`createdAt` 是毫秒时间戳数字。注意它只覆盖确定性指标——这与 fixture 门槛的可测量范围一致。

Sources: [folio-agent-v1.json](../../scripts/eval/ci-baselines/marketlens-agent-v1.json#L1-L29)

晋升（更新期望值）的流程是四步，且第一步被"仅 valid 可落基线"规则守住：

| 步骤 | 操作 | 校验点 |
|---|---|---|
| 1 | `bun run eval:full -- --mode live --judge-provider anthropic --save-baseline <name>` | 有效性非 `valid` 会被拒绝并退出 2 |
| 2 | 把生成的 JSON 复制为 `scripts/eval/ci-baselines/<datasetVersion>.json` | 文件名必须与 `--baseline <id>` 一致 |
| 3 | 复核 `thresholds` | 紧到能抓真实回归，松到能吸收小样本评估噪声 |
| 4 | 提交并说明期望为何改变 | 数据集版本、评估器修复、新增回归用例等 |

Sources: [README.md](../../scripts/eval/ci-baselines/README.md#L51-L62), [EVALUATION-CI.md](../../docs/EVALUATION-CI.md#L76-L94)

## CI 接线本身也被测试固定

流水线的约定不是写在文档里的君子协定，而是被仓库内的单元测试断言。`workflow.test.ts` 直接读取 `eval-nightly.yml` 的文本并断言四件事：不含 `continue-on-error`、含 `set -o pipefail` 与 `| tee artifacts/eval-full.log`、含 `--model` 与 `--judge-model`、含 `if: always()` 与两个产物文件名。`pipefail.test.ts` 在真实 shell 中对比有无 `pipefail` 的退出码差异。`preflight.test.ts` 要求每个就绪维度都能显式失败且不泄露凭据。`select-cases.test.ts` 与 `config-chain.test.ts` 分别锁定选例顺序与"CLI 参数 → 运行时回读"的链路。

Sources: [workflow.test.ts](../../scripts/eval/workflow.test.ts#L1-L32), [pipefail.test.ts](../../scripts/eval/pipefail.test.ts#L26-L42), [preflight.test.ts](../../scripts/eval/preflight.test.ts#L1-L3), [config-chain.test.ts](../../scripts/eval/config-chain.test.ts#L1-L6)

一个流程层面的现实差异值得知道：`pr.yml` 的 `focused-tests` 用 `awk` 只把 `packages/*` 与 `apps/electron` 映射成测试目标，`scripts/` 不在其中，因此 `scripts/eval/*.test.ts` 这些"守护 CI 的测试"不会在 PR 的聚焦测试里运行，只会在全量单测中跑到（PR 上是 `continue-on-error: true` 的提示性作业，`main` 上是硬门禁）。

Sources: [pr.yml](../../.github/workflows/pr.yml#L43-L105), [pr.yml](../../.github/workflows/pr.yml#L69-L74)

## 已知偏差与运维注意

代码与文档/配置之间存在若干可验证的偏差，改这条流水线前应先确认以代码为准：

| 偏差 | 文档/配置的说法 | 代码现状 |
|---|---|---|
| Smoke 触发方式 | `docs/EVALUATION-CI.md` 与 `docs/EVALUATION.md` 仍写"每个 PR + push 到 main"，README 也称"PR 使用 eval:smoke" | 工作流只有 `workflow_dispatch`（提交 `d4d439d`） |
| 基线内容 | `ci-baselines/README.md` 称 `metrics`/`thresholds` 为空占位 | 已填入 10 个指标与 9 个阈值 |
| 基线条目形态 | README 示例用 `datasetVersion: "folio-agent-v1"`、`createdAt` 为 ISO-8601、`tool_accuracy` 指标 | 实际文件 `datasetVersion: "1.0.0"`、`createdAt` 为毫秒数字、指标 id 为 `tool_recall`/`tool_precision` |
| Bun 版本 | `pr.yml` 固定 `BUN_VERSION: '1.4.2'` 以避免漂移 | 两条 eval 工作流仍用 `bun-version: latest` |
| `--out` 父目录 | 工作流传 `artifacts/…` 并以上传产物为必需 | `writeArtifact` 直接 `writeFile`，代码路径中没有对该目录做 `mkdir`；`artifacts/` 又被 `.gitignore` 忽略，干净 runner 上需自行确认目录存在 |

Sources: [EVALUATION-CI.md](../../docs/EVALUATION-CI.md#L9-L45), [EVALUATION.md](../../docs/EVALUATION.md#L156-L162), [README.md](../../README.md#L278-L282), [README.md](../../scripts/eval/ci-baselines/README.md#L9-L49), [folio-agent-v1.json](../../scripts/eval/ci-baselines/marketlens-agent-v1.json#L1-L29), [pr.yml](../../.github/workflows/pr.yml#L24-L27), [run.ts](../../scripts/eval/run.ts#L1056-L1061), [.gitignore](../../.gitignore#L38-L41)

另一个运维层面的当前事实：runner 并不会安装或认证 LongBridge CLI，因此夜间 live 的 preflight 会如实地把 `data-source` 判为 `failed` 并以退出码 2 结束；这是被设计好的失败形态——宁可红，也不给出一个建立在零工具调用之上的综合分。派发手动运行时若要获得 `valid` 结果，需要先让数据源在 CI 中可用。

Sources: [EVALUATION-CI.md](../../docs/EVALUATION-CI.md#L68-L74), [preflight.ts](../../scripts/eval/preflight.ts#L182-L215)

## 下一步阅读

想理解门禁所依据的指标与评估器如何定义、小样本如何呈现，请继续 [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md)；想知道这些实验如何导出到 LangSmith/Langfuse 并受隐私分级约束，读 [追踪导出与隐私分级：LangSmith / Langfuse 集成](23-zhui-zong-dao-chu-yu-yin-si-fen-ji-langsmith-langfuse-ji-cheng.md)；想了解本页未展开的其余质量关卡（类型检查、单元测试、E2E、`release:check`），见 [开发、测试与发布门槛：类型检查、单元测试、E2E 与 release:check](4-kai-fa-ce-shi-yu-fa-bu-men-jian-lei-xing-jian-cha-dan-yuan-ce-shi-e2e-yu-release-check.md)。