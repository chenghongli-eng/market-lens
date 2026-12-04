# MarketLens 源码深潜文档（CodeWiki）

本目录是**一次系统性的源码通读笔记**，共 29 篇，按"入门指南 → 深入解析"组织，每篇都带
`Sources:` 行标注可回查的**文件路径 + 行号**。这是重新接手这个仓库时最快的入口：先读产品概览，
再按需要跳到对应模块，不用从头翻源码。

## 怎么用

- **第一次读这个仓库**：从第 1 篇《产品概览》开始，它给出产品定位、三栏工作台和导航地图。
- **要改某个模块**：直接用下面的索引定位到对应页面，它会告诉你该模块的入口文件、关键函数和行号。
- **要核对事实**：每条结论都有 `Sources:` 锚点，点开就能回到源码验证。写简历/文档时以源码为准。

## 重要提示

- 这批文档生成于 **2026-11-30**，对应改名前的快照 commit `e42e9279bf6aac810dd1361ba458fec0b94be9dc`。
  项目当时叫 **Folio / Finance Agent**，此后已改名为 **MarketLens**——文档正文里出现的 "Folio" 均指本项目。
- **行号可能随代码变动漂移**，路径与函数名是更可靠的锚点；核对时请以文件为准。
- 快照之后的重命名已同步到链接（如 `folio-agent-v1.ts` → `marketlens-agent-v1.ts`、
  `finagentClient.ts` → `marketlensClient.ts`），但**正文描述可能仍用旧名**。
- 每篇末尾的 `Sources:` 使用相对仓库根目录的路径，链接已改写为从本目录出发的相对路径。

## 目录

## 入门指南

- [产品概览：本地优先的 AI 原生投资研究工作台](1-chan-pin-gai-lan-ben-di-you-xian-de-ai-yuan-sheng-tou-zi-yan-jiu-gong-zuo-tai.md)  ·  `Beginner`
- [快速开始：安装依赖并启动桌面应用](2-kuai-su-kai-shi-an-zhuang-yi-lai-bing-qi-dong-zhuo-mian-ying-yong.md)  ·  `Beginner`
- [仓库结构与包边界：core、shared、ui 与 Electron 的分层职责](3-cang-ku-jie-gou-yu-bao-bian-jie-core-shared-ui-yu-electron-de-fen-ceng-zhi-ze.md)  ·  `Beginner`
- [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md)  ·  `Beginner`
- [开发、测试与发布门槛：类型检查、单元测试、E2E 与 release:check](4-kai-fa-ce-shi-yu-fa-bu-men-jian-lei-xing-jian-cha-dan-yuan-ce-shi-e2e-yu-release-check.md)  ·  `Intermediate`

## 深入解析

- [设计系统与工作台外壳：三栏布局与语义令牌](25-she-ji-xi-tong-yu-gong-zuo-tai-wai-ke-san-lan-bu-ju-yu-yu-yi-ling-pai.md)  ·  `Beginner`
- [原子化持久化：JSON 仓储抽象与写锁机制](10-yuan-zi-hua-chi-jiu-hua-json-cang-chu-chou-xiang-yu-xie-suo-ji-zhi.md)  ·  `Intermediate`
- [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)  ·  `Intermediate`
- [行情数据服务与工作区上下文共享](13-xing-qing-shu-ju-fu-wu-yu-gong-zuo-qu-shang-xia-wen-gong-xiang.md)  ·  `Intermediate`
- [投资组合、风险指标与热力图估值路径](14-tou-zi-zu-he-feng-xian-zhi-biao-yu-re-li-tu-gu-zhi-lu-jing.md)  ·  `Intermediate`
- [检索结果规范化、去重与排序策略](19-jian-suo-jie-guo-gui-fan-hua-qu-zhong-yu-pai-xu-ce-lue.md)  ·  `Intermediate`
- [评测 CI 策略：Fixture 门槛与夜间全量运行](22-ping-ce-ci-ce-lue-fixture-men-jian-yu-ye-jian-quan-liang-yun-xing.md)  ·  `Intermediate`
- [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)  ·  `Intermediate`
- [类型化回答块与流式 Markdown 的安全渲染](26-lei-xing-hua-hui-da-kuai-yu-liu-shi-markdown-de-an-quan-xuan-ran.md)  ·  `Intermediate`
- [国际化架构：双语资源、命名空间与键一致性校验](27-guo-ji-hua-jia-gou-shuang-yu-zi-yuan-ming-ming-kong-jian-yu-jian-zhi-xing-xiao-yan.md)  ·  `Intermediate`
- [技能包体系：SKILL.md 元数据索引与渐进式资源加载](28-ji-neng-bao-ti-xi-skill-md-yuan-shu-ju-suo-yin-yu-jian-jin-shi-zi-yuan-jia-zai.md)  ·  `Intermediate`
- [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)  ·  `Advanced`
- [深度研究管线：固定能力计划、并发取数与结构化综合](15-shen-du-yan-jiu-guan-xian-gu-ding-neng-li-ji-hua-bing-fa-qu-shu-yu-jie-gou-hua-zong-he.md)  ·  `Advanced`
- [检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md)  ·  `Advanced`
- [统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)  ·  `Advanced`
- [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)  ·  `Advanced`
- [投资逻辑与观点—结果—校准反馈闭环](20-tou-zi-luo-ji-yu-guan-dian-jie-guo-xiao-zhun-fan-kui-bi-huan.md)  ·  `Advanced`
- [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md)  ·  `Advanced`
- [追踪导出与隐私分级：LangSmith / Langfuse 集成](23-zhui-zong-dao-chu-yu-yin-si-fen-ji-langsmith-langfuse-ji-cheng.md)  ·  `Advanced`
- [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)  ·  `Advanced`
- [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)  ·  `Advanced`
- [Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md)  ·  `Advanced`
- [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)  ·  `Advanced`
- [运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)  ·  `Advanced`
