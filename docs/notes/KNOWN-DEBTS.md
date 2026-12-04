# MarketLens 不能说错的四件事

> 这四条不是缺陷清单，是**对外表述的红线**。写简历、面试自述、对外介绍时，每一条都可能被人当场打开对应文件验证。
> 任何一条写错，代价远大于什么都不写。
>
> 首次审计：2026-12-01（见 [`audit-2026-12-01-dual-project-resume-structure.md`](audit-2026-12-01-dual-project-resume-structure.md)）。
> 复核：**2026-12-04 对当前源码逐条重新验证，四条全部仍然成立**，下面的"证据"是本次复核结果。

---

## 1. 已提交 baseline 的分数很低

[`scripts/eval/ci-baselines/marketlens-agent-v1.json`](../../scripts/eval/ci-baselines/marketlens-agent-v1.json) 是仓库里唯一的版本化基线，实测值：

| 指标 | 基线值 |
|---|---|
| `tool_recall` | **0.2** |
| `tool_error_rate` | **1** |
| `freshness_compliance` | **0.182** |
| `evidence_presence` | **0.333** |

`tool_error_rate = 1` 意味着基线运行中**每一次工具调用都是错误**。这不是"某个指标偏低"，是整套基线不可用于宣称质量。

**可以说**：版本化数据集 + 确定性 evaluator + 基线比较机制。
**不能说**：任何具体分数、"质量达标"、"回归通过"、"评测表现良好"。

## 2. baseline 的 `gitSha` 是 `null`

同一个文件里 `"gitSha": null`，`createdAt` 对应 2026-09-25，与当前源码不同步。被问"这个基线对应哪一版代码"时**目前答不上来**。

这是真实欠账，建议主动披露，而不是等对方翻出来。

## 3. 评测不是提交门禁

- [`.github/workflows/eval-smoke.yml`](../../.github/workflows/eval-smoke.yml)：只有 `workflow_dispatch`，文件头写明
  *"no longer runs automatically on PRs or pushes because the old gate was generating repeated failure notifications."*
- [`.github/workflows/eval-nightly.yml`](../../.github/workflows/eval-nightly.yml)：每日 03:17 UTC + 手动触发，
  注释写明 *"Deliberately NOT a PR/push gate"*。

**不能说**"每次提交自动回归并阻断合并"。

> 注：[`docs/EVALUATION-CI.md`](../EVALUATION-CI.md) 曾把 `eval-smoke.yml` 写成 PR 门禁，与 workflow 实际配置矛盾，
> 该表已于 2026-12-04 更正为"手动触发，不阻断合并"。以 workflow 文件为准。

## 4. 指标数量是 17 个定义、16 个实现

[`packages/core/src/evaluation.ts`](../../packages/core/src/evaluation.ts) 定义 17 个 metric id：

- **12 个确定性 evaluator** — [`packages/shared/src/evaluation/evaluators/deterministic.ts`](../../packages/shared/src/evaluation/evaluators/deterministic.ts)：
  `task_completion` `tool_recall` `tool_precision` `tool_error_rate` `argument_validity` `max_tool_calls`
  `evidence_presence` `provenance_presence` `freshness_compliance` `partial_failure_honesty` `latency` `failure_recovery`
- **4 个 judge** — [`packages/shared/src/evaluation/judges/`](../../packages/shared/src/evaluation/judges/)：
  `groundedness` `research_completeness` `financial_reasoning` `decision_usefulness`
- **1 个只有定义没有实现**：`trajectory_quality`（`evaluation.ts:419`，全仓库无对应 evaluator）

**不能说**"实现了 17 个评测指标"。只能说 16 个。

---

## 通用规则

涉及评测、质量、可靠性的一切表述，一律采用 **"机制 + 版本化基线"** 的措辞：

> 搭了版本化数据集、确定性 evaluator 和基线比较机制，让 Agent 行为可以被重复测量。

数字只在**能当场演示**时才写。演示不了、也不能被追问细节的数字，一个都别写。
