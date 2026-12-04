Folio 的国际化不是"给组件加一个 `t()`"那么简单，而是一条从**领域类型契约**到**资源文件拓扑**、再到**编译期/CI 双层门禁**的完整链路。本页聚焦三个问题：双语资源如何组织成可维护的切片、`en-US` 与 `zh-CN` 的键一致性靠什么机制保证、以及 locale 解析与运行时切换的边界在哪里。界面令牌与工作台外壳的设计约束请见 [设计系统与工作台外壳：三栏布局与语义令牌](25-she-ji-xi-tong-yu-gong-zuo-tai-wai-ke-san-lan-bu-ju-yu-yu-yi-ling-pai.md)，渲染进程状态投影请见 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)。

Sources: [I18N.md](../../docs/I18N.md#L1-L40), [index.ts](../../packages/i18n/src/index.ts#L1-L9)

## 分层职责：契约、内核、消费与门禁

架构的第一个决策是**把 locale 的类型定义放在 `@finagent/core`，把解析逻辑放在 `@finagent/i18n`**。这样 renderer、Electron 主进程、评测脚本和单测都在同一套词汇上工作，不会出现"中文界面里两套 locale 拼写"的漂移。`core` 只声明 `SupportedLocale`（`'zh-CN' | 'en-US'`）、`LocalePreference`（`'system' | SupportedLocale`）、存储形状 `LocalePreferenceStorage` 与快照 `AppPreferencesSnapshot`；具体如何把 OS 语言标签折算成受支持 locale，属于 `i18n` 包的责任。

Sources: [locale.ts](../../packages/core/src/locale.ts#L1-L35), [locales.ts](../../packages/i18n/src/locales.ts#L1-L8)

```mermaid
graph TD
  subgraph Contract["契约层 @finagent/core"]
    C1["locale.ts<br/>SupportedLocale / LocalePreference<br/>AppPreferencesSnapshot"]
  end
  subgraph Kernel["内核层 @finagent/i18n"]
    K1["locales.ts<br/>resolveLocale + 类型守卫 + endonym"]
    K2["locales/{en-US,zh-CN}/*.ts<br/>命名空间资源"]
    K3["resources.ts<br/>注册表 + parity 引擎"]
    K4["i18n.ts<br/>i18next 实例工厂"]
    K5["format.ts<br/>Intl 格式化单例"]
    K6["error-messages.ts<br/>错误码 → 译文键"]
  end
  subgraph Consumers["消费层"]
    U1["packages/ui/src/i18n/I18nProvider.tsx<br/>react-i18next 根"]
    U2["Electron main<br/>app-preferences.ts"]
    U3["bun test<br/>单元测试"]
  end
  subgraph Gate["门禁层"]
    G1["scripts/i18n-check.ts<br/>bun run i18n:check"]
    G2["scripts/i18n-audit.ts<br/>硬编码串扫描"]
  end
  C1 --> K1
  K2 --> K3
  K3 --> K4
  K1 --> K4
  K5 --> K4
  K4 --> U1
  K1 --> U2
  K4 --> U3
  K3 --> G1
  G2 -.启发式.- U1
```

| 层 | 单一职责 | 关键文件 |
|---|---|---|
| 契约 | 定义 locale 词汇与快照结构，禁止解析逻辑外溢 | `packages/core/src/locale.ts` |
| 解析 | `resolveLocale` / 类型守卫 / endonym 标签 / `Intl` 格式化 | `packages/i18n/src/locales.ts`、`format.ts` |
| 资源 | 每个 domain 一个 namespace 文件，双语一一对应 | `packages/i18n/src/locales/en-US/*.ts`、`zh-CN/*.ts` |
| 引擎 | 组装资源、初始化 i18next、parity 校验 | `resources.ts`、`i18n.ts` |
| 胶水 | React Provider、即时切换、`<html lang>` 同步 | `packages/ui/src/i18n/I18nProvider.tsx` |
| 门禁 | CI 一致性检查、硬编码扫描、双语冒烟 | `scripts/i18n-check.ts`、`i18n-audit.ts`、`eval/i18n-smoke.mjs` |

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L1-L20), [i18n.ts](../../packages/i18n/src/i18n.ts#L1-L23), [index.ts](../../packages/i18n/src/index.ts#L10-L58)

一个容易踩坑的命名细节：`packages/i18n/src/locales.ts`（**文件**）负责 locale 解析，`packages/i18n/src/locales/`（**目录**）存放资源，二者在 import 路径上只差一个斜杠。`resources.ts` 通过 `./locales.ts` 引入类型，通过 `./locales/en-US/index.ts` 引入资源包，这个区分是有意为之。

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L6-L14), [locales.ts](../../packages/i18n/src/locales.ts#L9-L16)

## Locale 解析：唯一受支持的两种语言与单向下沉规则

解析函数只有三行有效逻辑，却把三件事固定下来：显式偏好原样生效、`system` 模式下 `zh*` 归一到 `zh-CN`、其余一律 `en-US`。`String(systemLocale).toLowerCase().split('-')[0]` 先取主语言子标签，再与 `{'zh','zh-hans','zh-hant'}` 比对，因此 `zh-TW`、`zh-Hant-HK` 这类繁体标签也会落到简体中文——这是产品取舍（只支持两个 locale），不是遗漏，`docs/I18N.md` 明确写了"不支持的语言一律 fallback 英文"。

Sources: [locales.ts](../../packages/i18n/src/locales.ts#L36-L45), [I18N.md](../../docs/I18N.md#L3-L5)

| preference | systemLocale 样例 | effectiveLocale | 说明 |
|---|---|---|---|
| `'zh-CN'` | 任意 | `zh-CN` | 显式偏好原样胜出 |
| `'en-US'` | `zh-CN` | `en-US` | 显式偏好压过 OS |
| `'system'` | `zh-CN` / `zh-Hans` / `zh-TW` | `zh-CN` | 主语言标签为 `zh` 即命中 |
| `'system'` | `en-GB` / `ja-JP` / `fr-FR` | `en-US` | 非中文一律英文 |
| 非法值（存储污染） | 任意 | `en-US` | 守卫后回落默认 |

Sources: [locales.test.ts](../../packages/i18n/src/locales.test.ts#L1-L50)

守卫函数的存在理由与仓库的"禁止 `any`、用类型守卫收敛不可信输入"纪律一致：`isSupportedLocale` 与 `isLocalePreference` 把 IPC 与磁盘读回的任意 `unknown` 收敛成受支持类型，`isSupportedLocale` 直接复用 core 的 `SUPPORTED_LOCALES` 常量，避免两处硬编码语言列表。语言选择器显示的标签走 `LOCALE_LABELS`（`简体中文` / `English`），这是**族名（endonym）**——它在任何界面语言下都恒定，因此刻意不进翻译资源，避免出现"中文界面里显示 Chinese"的递归荒谬。

Sources: [locales.ts](../../packages/i18n/src/locales.ts#L14-L24), [locales.ts](../../packages/i18n/src/locales.ts#L47-L59), [GeneralTab.tsx](../../packages/ui/src/components/settings/GeneralTab.tsx#L52-L63)

## 资源拓扑：一个命名空间等于一个领域切片

资源以 **namespace = domain slice** 组织，而不是一个巨型 JSON。`SUPPORTED_NAMESPACES` 声明了 24 个领域名（`common`、`navigation`、`today`、`discover`、`security`、`research`、`thesis`、`portfolio`、`compare`、`alerts`、`automation`、`agent`、`trace`、`skills`、`performance`、`settings`、`connections`、`onboarding`、`evaluation`、`diagnostics`、`errors`、`events`、`profile`、`demo`），每个语言目录下对应一个同名 `.ts` 文件，再由 `index.ts` 聚合成 `enUsResources` / `zhCnResources`。

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L22-L49), [index.ts](../../packages/i18n/src/locales/en-US/index.ts#L1-L54)

```
packages/i18n/src/locales/
├── keys.ts                 # NsValue / NamespaceResource / SameKeysAs
├── en-US/
│   ├── index.ts            # export const enUsResources = { common, demo, … }
│   ├── common.ts           # common.save: 'Save'
│   ├── portfolio.ts        # portfolio.heatmap.exclusions.short: '…'
│   └── … 共 23 个 namespace 文件
└── zh-CN/
    ├── index.ts            # export const zhCnResources = { … 同序聚合 }
    ├── common.ts           # satisfies SameKeysAs<typeof enCommon>
    └── … 共 23 个 namespace 文件
```

聚合顺序在两个 `index.ts` 中保持一致，便于人工 diff；注释也直言"Feature slices add their own namespace here… 与匹配的 zh-CN 条目并列"。值得记录的一处**声明与实现的差集**：`SUPPORTED_NAMESPACES` 包含 `skills`，但两语目录中都没有 `skills.ts`，`index.ts` 也未注册该键——它是被预留的命名空间，i18next 的 `ns` 列表里存在而资源缺失，因此不要在其中直接取键，否则会走缺失键路径。

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L22-L33), [index.ts](../../packages/i18n/src/locales/en-US/index.ts#L24-L54), [index.ts](../../packages/i18n/src/locales/zh-CN/index.ts#L25-L50)

键的表达形态有两种，i18next 都能解析：**扁平键**（`save: 'Save'` → `common.save`）与**任意深度嵌套组**（`heatmap.exclusions.short` → `portfolio.heatmap.exclusions.short`）。嵌套适合表达"一个概念下的 N 个变体"，例如 `portfolio.failure.*` 存短标签、`portfolio.failureDetail.*` 存同序长句，UI 用 `failure` 当标题、`failureDetail` 当正文；`portfolio` 命名空间里 `exclusions` 组甚至使用了带连字符的键名 `'missing-value'`，同样是合法的 dotted 路径段。

Sources: [portfolio.ts](../../packages/i18n/src/locales/en-US/portfolio.ts#L4-L76), [portfolio.ts](../../packages/i18n/src/locales/zh-CN/portfolio.ts#L5-L74)

资源值不限于字符串：`NsValue` 允许 `readonly string[]`，`agent.suggestions.research/portfolio/discover/…/default` 就是提示语数组，组件侧通过 `t(groupKey, { returnObjects: true }) as string[]` 取回整组文案，实现"按当前板块给出建议提问"。这一约定要求**数组元素顺序在两种语言下语义对齐**——键一致性检查只看键与占位符，不看数组长度，所以数组是被类型包围的薄弱点，需要评审时靠人眼保证。

Sources: [keys.ts](../../packages/i18n/src/locales/keys.ts#L11-L19), [agent.ts](../../packages/i18n/src/locales/en-US/agent.ts#L129-L162), [AgentPanel.tsx](../../packages/ui/src/components/agent/AgentPanel.tsx#L446-L465)

## 双层一致性：编译期类型守卫与运行期/CI 全量校验

一致性由两套机制叠加而成，它们覆盖面不同、触发时机也不同。类型层用 `satisfies` 双向夹击：`en` 文件声明 `satisfies NamespaceResource`（保证形状只由字符串/数组/嵌套组构成），`zh` 文件声明 `satisfies SameKeysAs<typeof enPortfolio>`（保证中文侧至少定义英文侧的全部**顶层**键）。`SameKeysAs<T> = Record<keyof T, unknown>` 的 `unknown` 值类型是有意的宽松：它只卡键名，不卡值的形状，所以漏掉深层嵌套键或多出一个键都**不会**让 `tsc` 报错。

Sources: [keys.ts](../../packages/i18n/src/locales/keys.ts#L1-L19), [portfolio.ts](../../packages/i18n/src/locales/en-US/portfolio.ts#L1-L5), [portfolio.ts](../../packages/i18n/src/locales/zh-CN/portfolio.ts#L1-L5)

| 机制 | 覆盖范围 | 触发时机 | 失败表现 |
|---|---|---|---|
| `satisfies NamespaceResource`（en） | 值形状合法性 | `bun run typecheck` | 类型错误 |
| `satisfies SameKeysAs<typeof en…>`（zh） | 顶层键缺失 | `bun run typecheck` | 类型错误 |
| `checkKeyParity()` | 扁平化后全量键 + 插值占位符集合 | 单测 + `i18n:check` | issue 数组 |
| `assertKeyParity()` | 同上，抛异常 | 显式调用方（dev/test 启动） | `I18N_KEY_PARITY` 抛出 |
| `scripts/i18n-check.ts` | 上述全部 + locale 注册合法性 + 形状遍历 | PR CI 必过 | 退出码 1 |

Sources: [keys.ts](../../packages/i18n/src/locales/keys.ts#L4-L9), [resources.ts](../../packages/i18n/src/resources.ts#L79-L148), [i18n-check.ts](../../scripts/i18n-check.ts#L1-L22)

一处值得注意的实现覆盖差异：`en-US` 侧 23 个 namespace 文件中只有 15 个带 `satisfies NamespaceResource`（`common`、`demo`、`discover`、`errors`、`events`、`navigation`、`profile`、`today` 等文件目前未加），而 `zh-CN` 侧除 `index.ts` 外全部带 `SameKeysAs`。因此中文侧的键守护是全覆盖的，英文侧的形状守护是部分覆盖的——这把"值形状"的兜底责任交给了 `i18n:check` 的形状遍历（它会把非字符串/非数组/非对象的值直接判为失败）。

Sources: [i18n-check.ts](../../scripts/i18n-check.ts#L38-L56), [resources.ts](../../packages/i18n/src/resources.ts#L51-L66)

## 键一致性校验引擎的算法与报告语义

校验的第一步是**扁平化**：`flattenLocale(locale)` 用 `walk` 递归遍历一个 locale 的全部 namespace，把 `ns.key.sub` 映射到叶子值——字符串原样、数组 `JSON.stringify`、对象继续下钻。第二步是**占位符提取**：`interpolationVars` 用 `/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g` 收集 `{{var}}` 名字集合，正则容忍花括号内空白，`{{ name }}` 与 `{{name}}` 等价。

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L51-L77)

```mermaid
flowchart TD
  A["resources = { en-US, zh-CN }"] --> B["reference = SUPPORTED_LOCALES_FOR_RESOURCES[0] (en-US)"]
  B --> C["flattenLocale(en-US)"]
  A --> D["flattenLocale(zh-CN)"]
  C --> E{"reference key 在对照 locale 中存在?"}
  E -- 否 --> F["issue: missing, locale=zh-CN"]
  E -- 是 --> G["interpolationVars 比对 {{var}} 集合"]
  G -- 集合不等 --> H["issue: interpolation-mismatch, locale=zh-CN"]
  G -- 集合相等 --> I["通过"]
  D --> J{"对照 locale 独有的 key?"}
  J -- 是 --> K["issue: extra, locale=zh-CN"]
```

`checkKeyParity` 的报告语义有一条被测试钉死的设计约束：**每个差异只报一次，且 `locale` 字段永远指向"有缺口的那一侧"**。实现上只以第一个 locale 作为 reference 单向遍历，`missing` 表示参照侧有而对照侧没有，`extra` 表示对照侧多出，`interpolation-mismatch` 附带两侧占位符数组的 JSON 对照。代码注释解释了为什么不双向遍历：双向会把同一处缺口同时报成 `missing` 和 `extra`，使 `issues.length`（也就是 `i18n:check` 打印给用户的 `N issue(s)`）翻倍，并把 `extra` 那条标错 locale。

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L79-L131)

| issue 类型 | 含义 | `detail` |
|---|---|---|
| `missing` | 对照 locale 缺少参照 locale 的键 | 无 |
| `extra` | 对照 locale 定义了参照 locale 没有的键 | 无 |
| `interpolation-mismatch` | 同一键两侧 `{{var}}` 集合不同 | `["count"] vs []` 形式 |

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L79-L86)

`assertKeyParity()` 是同一引擎的抛异常封装：有 issue 时抛出 `I18N_KEY_PARITY: N issue(s) between zh-CN and en-US translations.`，并附前 8 条样例，避免长列表淹没首屏信息。它被 `@finagent/i18n` 导出，供 dev/test 启动路径调用；而 `i18n:check` 走非抛异常版本，以便一次性打印全部问题再统一以退出码 1 结束。

Sources: [resources.ts](../../packages/i18n/src/resources.ts#L133-L148), [index.ts](../../packages/i18n/src/index.ts#L36-L46)

针对报告语义的四个回归测试值得作为反面教材阅读：缺键时报一条 `missing` 且 `locale` 为 `zh-CN`；只在中文里存在的 `__parity_probe__` 报 `extra` 且 `locale` 仍为 `zh-CN`（若报成 en-US 的 extra 就"陈述了与事实相反的事"）；把中文 `automation.run.lastRun` 的占位符删掉只产生一条 `interpolation-mismatch`；以及对全量键做**集合语义**的占位符比对——翻译语序不同，所以只比名字集合，不比位置。

Sources: [resources.test.ts](../../packages/i18n/src/resources.test.ts#L31-L103)

## i18next 实例配置中的四个硬约定

`buildI18nOptions` 把策略固化成配置而非散落在调用处，其中四个键值得记住：`nsSeparator` 与 `keySeparator` 都被显式设为 `'.'`，因为 i18next v21+ 的 namespace 分隔符默认是 `:`，若交给默认值，`t('portfolio.totalAssets')` 的语义会随版本/重构漂移；`fallbackLng: 'en-US'` 保证中文缺键时回落到英文而不是渲染原始键；`defaultNS: 'common'` 让跨页面通用词可以简写；`returnEmptyString: false` 让空字符串视为缺失，继续回落。

Sources: [i18n.ts](../../packages/i18n/src/i18n.ts#L25-L48)

| 配置项 | 值 | 作用 |
|---|---|---|
| `resources` | 双语资源对象 | 完全离线，无 CDN/SaaS |
| `supportedLngs` | `['en-US','zh-CN']` | 只认两种语言 |
| `ns` | `SUPPORTED_NAMESPACES` 展开 | 全量命名空间预注册 |
| `nsSeparator` / `keySeparator` | `'.'` / `'.'` | 固定 dotted key 约定 |
| `initImmediate` | `false` | 同步初始化（主进程可用） |
| `missingKeyHandler` | 仅开发环境 console.warn | 生产中静默回落，避免噪音 |
| `interpolation.escapeValue` | `false` | React 已负责转义 |

Sources: [i18n.ts](../../packages/i18n/src/i18n.ts#L26-L47)

工厂函数有意分成两个：`createI18n` 不等待 `init` 完成（renderer/测试可接受异步），`createSyncI18n` 同步初始化（Electron 主进程启动期需要立即可用的 `t`）。两者都返回**独立实例**，不共享可变全局——这样渲染进程根实例、主进程实例与每个测试实例互不污染。`attachFormatterSync` 是二者共用的收尾步骤：注册 `languageChanged` 监听，把当前 locale 推给 `format.ts` 的格式化单例，并在初始化后立即同步一次首态。

Sources: [i18n.ts](../../packages/i18n/src/i18n.ts#L50-L77)

缺失键的运行时契约由测试明确表达：在 `zh-CN` 实例上取 `common.nonexistentKey`，返回的是键名本身（`nonexistentKey`），既不是 `undefined` 也不是原始英文，调用方的错误兜底因此总有一个字符串可判。同一组测试还验证了同实例上的即时切换（`changeLanguage('zh-CN')` 后 `navigation.today` 立刻变 `今日`）与嵌套键解析（`settings.sections.application` → `应用`）。

Sources: [i18n.test.ts](../../packages/i18n/src/i18n.test.ts#L8-L37)

## 格式化层：locale 只管展示，不管计算

`format.ts` 的设计是"单例当前 locale + 可选显式覆盖"：模块级 `currentLocale` 由 `i18nSetCurrentLocale` 更新，`localeOf(locale)` 在调用方未显式传 locale 时回落到它。这样绝大多数组件只写 `formatCurrency(v, 'USD')` 就能跟随界面语言，而测试可以显式传 locale 得到确定性断言。

Sources: [format.ts](../../packages/i18n/src/format.ts#L22-L36), [format.test.ts](../../packages/i18n/src/format.test.ts#L1-L30)

| 函数 | 输入语义 | en-US 输出 | zh-CN 输出 |
|---|---|---|---|
| `formatCurrency(v, 'USD')` | ISO 币种码，不硬编码 `$` | `$1,234.56` | `US$1,234.56` |
| `formatCompactNumber(v)` | 紧凑计数，不硬编码 K/M/B | `1.2B` | `1.2亿` |
| `formatPercent(23.5)` | **值已 ×100** | `+23.5%` | `+23.5%` |
| `formatPercentRatio(0.235)` | **值域 0..1** | `23.5%` | `23.5%` |
| `formatDate(ts)` | 毫秒时间戳 | `Aug 18, 2026` | `2026年8月18日` |
| `formatRelativeTime(ts)` | 相对时间，可传入 `now` | `8 seconds ago` | `8 秒前` |

Sources: [format.ts](../../packages/i18n/src/format.ts#L39-L181), [format.test.ts](../../packages/i18n/src/format.test.ts#L20-L60)

两个"防呆"细节常被引用：其一，百分比双函数刻意并存，`formatPercent` 内部除以 100 再交给 `Intl` 的 `style:'percent'`，`formatPercentRatio` 直接把 0..1 交给 `Intl`——混用就会产生 100 倍的展示错误，测试用 `formatPercentRatio(0.5) === '50%'` 守住这条线；其二，未知/非 ISO 币种码会被 `try/catch` 捕获后降级为"分组数字 + 币种码"，而不是抛错让整个卡片白屏。所有格式化函数对 `undefined`/`NaN`/非正时间戳统一返回破折号 `—`，把空态表达下沉到格式化层。

Sources: [format.ts](../../packages/i18n/src/format.ts#L64-L113), [format.ts](../../packages/i18n/src/format.ts#L115-L181)

## 错误码到文案：稳定标识符 + 可译展示

错误路径的国际化用的是**静态映射表**而非拼接字符串：`ERROR_CODE_TO_KEY` 把 `ApiError.code`（形如 `PI_RUNTIME_NOT_FOUND`、`RESEARCH_SYMBOL_INVALID`、`SYNTHESIS_TIMEOUT`）映射到 `errors.*` 下的键名，`ErrorKey` 类型从英文 `errors` 资源对象反推（`keyof typeof enErrors`），因此表里写了资源中不存在的键名会直接编译失败。这是"域标识符不翻译、只翻译展示文案"原则在错误链上的落地。

Sources: [error-messages.ts](../../packages/i18n/src/error-messages.ts#L1-L33)

`errorKeyForCode` 对未知或非字符串输入返回 `null`，`translateErrorCode` 在拿到 `null` 时也返回 `null`，把"没有对应文案"的判断权交回调用方（调用方据此展示经过清洗的技术信息，而不是原始堆栈）。测试对表内每一个键都做双语断言：英文侧不得回落到原始键名（`errors.*` 前缀即视为失败），中文侧必须能解析出真实文案；另有针对具体语义的断言，例如 `PI_RUNTIME_NOT_FOUND` 的中文文案应包含"运行时"。

Sources: [error-messages.ts](../../packages/i18n/src/error-messages.ts#L35-L62), [i18n.test.ts](../../packages/i18n/src/i18n.test.ts#L39-L58)

## 运行时切换：Provider、主进程持久化与 `<html lang>`

渲染进程的 React 胶水集中在一个 Provider 里。它构造实例时先 `use(initReactI18next)` 再 `init`，并以 `en-US` 预置，注释说明了动机：**避免主进程快照到达前出现原始键闪烁**。挂载后通过 `client.prefs.get()` 读取主拥有的偏好；若客户端不可用（浏览器/测试环境），则用 `navigator.language` 现场合成一个等价快照，中文标签归一到 `zh-CN`，其余归 `en-US`。

Sources: [I18nProvider.tsx](../../packages/ui/src/i18n/I18nProvider.tsx#L27-L97)

```mermaid
sequenceDiagram
    participant R as Renderer I18nProvider
    participant M as Main appPreferences
    participant S as JsonFileStore
    participant I as i18next 实例
    R->>R: createRendererI18n() 以 en-US 预置（防原始键闪烁）
    R->>M: client.prefs.get()
    M->>S: read app-preferences.json
    S-->>M: { locale? }
    M->>M: resolveLocale(preference, getSystemLocale())
    M-->>R: AppPreferencesSnapshot(preference, systemLocale, effectiveLocale)
    R->>I: changeLanguage(effectiveLocale)
    I-->>R: languageChanged → i18nSetCurrentLocale()
    R->>R: document.documentElement.lang = effectiveLocale
    Note over R,M: 用户切换语言
    R->>M: client.prefs.update(preference)
    M->>M: isLocalePreference 守卫（否则 INVALID_ARGUMENT）
    M->>S: write app-preferences.json
    M-->>R: 新 snapshot
    R->>I: changeLanguage(新 effectiveLocale)（全树重渲染，无需重启）
```

切换路径把"持久化先行、展示随后"的顺序固定下来：`changeLanguage(preference)` 先 `client.prefs.update`，成功则用返回快照，失败则用内存兜底快照，然后才在实例上 `changeLanguage`。这样即使写盘失败，界面语言仍会即时生效，而下次启动会回到旧偏好——一个显式的降级取舍。`<html lang>` 由一个独立 effect 同步，供 a11y 与排版（中文换行/标点）使用；上下文还提供 `localeLabel`（来自 `LOCALE_LABELS`）与绑定实例的 `t`，`useI18n()` 在 Provider 外调用会主动抛错。

Sources: [I18nProvider.tsx](../../packages/ui/src/i18n/I18nProvider.tsx#L63-L142)

主进程侧的存储层把 locale 当成普通偏好字段：`app-preferences.json` 经原子化 `JsonFileStore` 读写，`readStored` 对磁盘值先做 `typeof` 检查再过 `isLocalePreference`，任何不合法的历史值都被静默丢弃并回落 `'system'`；`update` 对入参再校验一次，非法值抛 `INVALID_ARGUMENT`。快照里的 `effectiveLocale` 永远是 `resolveLocale` 的即时结果，而不是从磁盘读到的字符串——这样 OS 语言变化后无需迁移数据也能正确解析。

Sources: [app-preferences.ts](../../apps/electron/src/main/app-preferences.ts#L1-L56)

界面入口有两处，都复用同一套 `LOCALE_LABELS` 与 `useI18n().changeLanguage`：设置页 General 标签的语言下拉（"系统默认"走翻译资源，两个具体语言走 endonym），以及 onboarding 欢迎步骤里让新用户第一屏即可选语言。成功切换后通过 toast 反馈，文案由 `settings.languageChanged` 提供，语言名追加 endonym。

Sources: [GeneralTab.tsx](../../packages/ui/src/components/settings/GeneralTab.tsx#L20-L63), [settings.ts](../../packages/i18n/src/locales/en-US/settings.ts#L1-L20)

## 辅助工具：硬编码扫描与双语评测冒烟

`scripts/i18n-audit.ts` 是**提示性而非权威**的扫描器，只扫描 `packages/ui/src/components` 与 `packages/ui/src/lib` 下的 `.tsx/.ts`，用三组启发式正则捕获 JSX 文本、`placeholder/title/aria-label/label/message/hint/…` 等属性值、以及 `toast.*()` 首串。它有意放行领域标识符（ticker、币种码、工具名、产品名）、CSS/类名/`data-*`、纯小写标识符、数字开头串，以及常见单词。退出码恒为 0，输出可疑候选的按文件 top 20 与最差 25 条，供人评审。

Sources: [i18n-audit.ts](../../scripts/i18n-audit.ts#L1-L96)

`scripts/eval/i18n-smoke.mjs` 用评测管线验证双语**运行时**路径：在临时目录里以 fixture 模式跑中文子集 `folio-agent-v1-zh`（`--smoke --dataset … --mode fixture --store <tmp>`），把 case 的 locale 一路传到运行时的语言指示，因此不需要凭据、不联网、也完全不动已提交的英文基准。它复用 `run.ts` 的 CLI 契约：成功退出 0，基础设施错误非零。注意根 `package.json` 里只注册了 `i18n:check` 一个别名，另两个需按脚本路径直接调用。

Sources: [i18n-smoke.mjs](../../scripts/eval/i18n-smoke.mjs#L1-L37), [package.json](../../package.json#L20-L31)

| 工具 | 调用方式 | 是否阻断 | 检查对象 |
|---|---|---|---|
| `i18n:check` | `bun run i18n:check` | 是（CI 门禁） | locale 注册、值形状、键 parity、插值 parity |
| `i18n-audit` | `bun scripts/i18n-audit.ts [--json]` | 否（信息性） | UI 文件中的可疑硬编码串 |
| `i18n-smoke` | `bun scripts/eval/i18n-smoke.mjs` | 是（非零即失败） | 中文子集的 end-to-end 运行路径 |
| 单测 | `bun test packages/i18n` | 是 | 解析、格式化、parity 报告语义、错误码映射 |

Sources: [i18n-check.ts](../../scripts/i18n-check.ts#L58-L72), [eval-smoke.yml](../../.github/workflows/eval-smoke.yml#L32-L40), [package.json](../../package.json#L30)

## 新增一条双语文案的完整路径

把上述机制压缩成操作序列，顺序本身就体现了架构约束：先选命名空间、再写英文（形状受 `NamespaceResource` 约束）、再写中文（键受 `SameKeysAs` 约束）、再注册聚合、最后调用与校验。

```mermaid
flowchart TD
  A["1. 选定领域 namespace<br/>无则新建 en-US/<ns>.ts 与 zh-CN/<ns>.ts"] --> B["2. en: export const ns = {…} satisfies NamespaceResource"]
  B --> C["3. zh: export const ns = {…} satisfies SameKeysAs<typeof enNs>"]
  C --> D["4. 两个 index.ts 同步注册该 namespace"]
  D --> E["5. 组件内 useTranslation() + t('ns.key')<br/>数组用 { returnObjects: true }"]
  E --> F["6. 数值/日期/货币一律走 @finagent/i18n formatters"]
  F --> G["7. bun run typecheck → bun run i18n:check → bun scripts/i18n-audit.ts"]
  G -- 有 issue --> A
  G -- 通过 --> H["8. 提交（PR 上 i18n:check 必过）"]
```

来源规范同样成体系：`common` 只放跨页面复用动作词（Save/Cancel/Delete…），禁止把所有文案塞进单文件；域标识符（ticker、工具名、能力/技能/策略 ID、数据字段名）不翻译，只翻译展示层文案。术语一致性靠 `docs/I18N-GLOSSARY.md` 的中英对照表（例如 Thesis → 投资逻辑、Evidence → 依据、Groundedness → 依据可信度），feature 迁移必须遵循，避免同一概念在不同页面出现"研究/分析/调查"三种译法。

Sources: [I18N.md](../../docs/I18N.md#L42-L52), [common.ts](../../packages/i18n/src/locales/en-US/common.ts#L1-L3), [I18N-GLOSSARY.md](../../docs/I18N-GLOSSARY.md#L1-L25)

## 边界与延伸阅读

本页只覆盖资源组织与键一致性；有三类相邻主题在其他页面展开：**类型化回答块与流式 Markdown** 涉及 Agent 输出如何不经过翻译资源而被渲染，见 [类型化回答块与流式 Markdown 的安全渲染](26-lei-xing-hua-hui-da-kuai-yu-liu-shi-markdown-de-an-quan-xuan-ran.md)；**IPC 白名单与凭据** 决定 `prefs:get/update` 通道的信任边界，见 [安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)；**评测基准的可复现性** 与 locale 决定基准输出的规则相关，见 [Agent 工程评测：数据集、评测器与实验回归](21-agent-gong-cheng-ping-ce-shu-ju-ji-ping-ce-qi-yu-shi-yan-hui-gui.md) 与 [评测 CI 策略：Fixture 门槛与夜间全量运行](22-ping-ce-ci-ce-lue-fixture-men-jian-yu-ye-jian-quan-liang-yun-xing.md)。