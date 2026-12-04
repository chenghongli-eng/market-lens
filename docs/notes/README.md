# 工作笔记（Notes）

这里放**不属于产品文档、但对这个项目至关重要**的上下文：不能对外说错的事实、简历材料的取证纪律、
开发环境的坑、项目沿革与定位。

它们和 [`docs/`](../) 的其他文档的区别：那些描述**系统是什么**，这里描述**怎么谈论这个系统**。

| 文档 | 讲什么 | 什么时候读 |
|---|---|---|
| [`KNOWN-DEBTS.md`](KNOWN-DEBTS.md) | 四条不能对外说错的事：baseline 分数很低、`gitSha` 为 `null`、评测不是提交门禁、17 个指标只有 16 个实现 | 写简历/面试材料/对外介绍之前，**必读** |
| [`EVIDENCE-STANDARD.md`](EVIDENCE-STANDARD.md) | 取证标准：断言须可回查源码、个人归属未确认前只写项目级、交付物保留禁止清单 | 产出任何个人经历类文字之前 |
| [`PROJECT-HISTORY.md`](PROJECT-HISTORY.md) | 改名沿革、仓库历史、简历里的双项目结构与本项目的辅线定位 | 理解项目出处、决定写哪几条 bullet 时 |
| [`DEV-ENV.md`](DEV-ENV.md) | bun 路径、Electron `--no-sandbox`、npmmirror lock 噪音、密钥文件位置 | 换机器或重装依赖时 |
| [`audit-2026-12-01-dual-project-resume-structure.md`](audit-2026-12-01-dual-project-resume-structure.md) | 原始审计原文（2026-12-01） | 需要看当时的完整校验记录时 |

## 复核状态

`KNOWN-DEBTS.md` 的四条已于 **2026-12-04 对当前源码逐条复核，全部成立**。
其余笔记标注了各自的日期与来源；引用前请按"以源码为准"处理。
