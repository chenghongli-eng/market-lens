这一页只解决一件事：**把仓库拉下来，装好依赖，并把 Folio 真正跑起来**。Folio 是一个 Bun workspace + Electron 的桌面应用，仓库里同时存在"只在浏览器里看渲染层"和"启动完整桌面进程 + Agent 内核"两种截然不同的运行形态，初学者最容易卡住的地方恰恰是把两者混为一谈。下面按"选路径 → 装依赖 → 起两个进程 → 首次运行向导 → 自检 → 排错"的顺序推进；模型密钥与数据源凭据的细节留给 [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md)，包边界留给 [仓库结构与包边界：core、shared、ui 与 Electron 的分层职责](3-cang-ku-jie-gou-yu-bao-bian-jie-core-shared-ui-yu-electron-de-fen-ceng-zhi-ze.md)。
Sources: [package.json](../../package.json#L4-L20), [README.zh-CN.md](../../README.zh-CN.md#L329-L383)

## 先确认你要的是哪一条启动路径

同一个仓库有四种"跑起来"的方式，成本与可验证能力完全不同。官方文档给了用户和开发者两条主线：用户从发布页下载 macOS 构建，开发者用 `bun install` + `bun run dev`；但 `bun run dev` 在根 `package.json` 里只是 `cd apps/electron && bunx vite`，也就是**只起 Vite 开发服务器**，并不启动 Electron 主进程。这一点决定了新手必须先想清楚目标是什么。
Sources: [package.json](../../package.json#L9-L15), [README.zh-CN.md](../../README.zh-CN.md#L331-L366)

| 路径 | 命令 | 拿到什么 | 拿不到什么 |
| --- | --- | --- | --- |
| 安装发布包（面向用户） | 从 Releases 下载 `.dmg` | 完整桌面应用、开箱可用的工作台与示例数据 | 无法改代码 |
| 渲染层预览（开发） | `bun run dev` | 浏览器里的三栏外壳与页面切换 | 无 `window.electronAPI`，会话/行情/Agent 全部返回不可用 |
| 完整桌面（开发，推荐） | `bun run dev` + 另起 Electron 主进程 | 主进程内核、IPC、Agent 副驾驶、本地持久化 | 需要额外的构建步骤 |
| 黄金路径 E2E | `FINAGENT_AGENT_PROVIDER=local bun run test:e2e` | 自动化验证 A–H 关键路径 | 窗口默认隐藏，不适合当日常开发入口 |

Sources: [README.zh-CN.md](../../README.zh-CN.md#L368-L383), [packages/ui/src/client.tsx](../../packages/ui/src/client.tsx#L313-L332), [docs/release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L50-L80)

"渲染层预览"为什么拿不到真数据，可以在代码里直接看到：渲染进程构造客户端时会检查 `window.electronAPI` 是否存在，不存在就退回 `fallbackClient`；而 `fallbackClient` 的每个方法都返回 `CLIENT_UNAVAILABLE` 错误，`onAgentEvent` 则是空订阅。所以在 `http://localhost:5173` 的纯浏览器里，你会看到一个能点但取不到数据的壳——这不是 bug，而是没有 preload 桥时的预期降级。
Sources: [apps/electron/src/renderer/finagentClient.ts](../../apps/electron/src/renderer/marketlensClient.ts#L15-L20), [packages/ui/src/client.tsx](../../packages/ui/src/client.tsx#L313-L332)

## 前置条件与版本基线

必需项只有两个：**Bun** 和 **Git**。README 的开发者前置条件写得明确：Bun 是唯一硬前置，Longbridge CLI 只在需要实时/财报/新闻等数据时才装，Pi 运行时需要一个 LLM 提供方而确定性本地运行时不需要外部模型。CI 侧把 Bun 固定为 `1.4.2` 以避免 `latest` 漂移，入门阶段按这个版本装最省事。
Sources: [README.zh-CN.md](../../README.zh-CN.md#L347-L352), [.github/workflows/pr.yml](../../.github/workflows/pr.yml#L24-L40)

| 依赖 | 是否必需 | 说明 |
| --- | --- | --- |
| Bun（1.4.2） | 必需 | 包管理、脚本运行、TS 直跑 |
| Git | 必需 | 拉仓库 |
| Node.js | 间接需要 | E2E runner 用 `node` 驱动 playwright-core |
| Longbridge CLI | 可选 | 不装则财报/新闻/盘口等能力显示为不可用 |
| LLM 提供方（API Key） | 可选 | 缺省 `pi-runtime` 需要；`FINAGENT_AGENT_PROVIDER=local` 不需要 |
| Windows 开发者模式 | Windows 必需 | 否则 workspace 符号链接可能装出空 `node_modules` |

Sources: [README.zh-CN.md](../../README.zh-CN.md#L349-L351), [apps/electron/e2e/run.mjs](../../apps/electron/e2e/run.mjs#L20-L32)

Windows 那条提示值得单独强调：README 明确写了在普通（非管理员）开发终端下要先开启「开发人员模式」，否则 Bun 安装 workspace 符号链接依赖时可能出现 `node_modules` 空目录、缺少 `.bin` 或 `tsc not found`。这类症状看起来像"依赖装坏了"，实际是符号链接权限问题，重装依赖并不能修好。
Sources: [README.zh-CN.md](../../README.zh-CN.md#L351)

## 第一步：克隆并安装依赖

安装本身是一条命令，但背后有三件事值得知道，它们解释了为什么"装完就能跑、不需要先 build 包"。整个仓库是 Bun workspace，成员是 `apps/*` 与 `packages/*`；每个 workspace 包的 `package.json` 直接把 `main` / `exports` 指向 `./src/index.ts`（例如 `@finagent/shared` 的 14 个导出子路径全部指向 TS 源码），因此开发态是**源码直连**，没有"先编译 packages 再跑应用"这一步。
Sources: [package.json](../../package.json#L4-L8), [packages/shared/package.json](../../packages/shared/package.json#L4-L22), [packages/ui/package.json](../../packages/ui/package.json#L4-L10)

```bash
# 使用资料包中的 folio-main.zip（解压根目录为 folio-main/），不要从公开仓库地址克隆
unzip folio-main.zip
cd folio-main
bun install
```

第二件事是根 `devDependencies` 里有一条 `file:` 依赖：`@earendil-works/pi-coding-agent` 指向仓库内 vendored 的 `.pi/extensions/langsmith/vendor/pi-coding-agent`（一个只有 `index.js` + `package.json` 的私有包）。它随仓库一起分发，因此 `bun install` 不需要为它访问网络；真正的网络开销出现在**首次启动 Pi 运行时**，因为运行时命令默认是 `bunx @mariozechner/pi-coding-agent`——这属于 cli 拉取，而不是安装期行为。
Sources: [package.json](../../package.json#L33-L35), [.pi/extensions/langsmith/vendor/pi-coding-agent/package.json](../../.pi/extensions/langsmith/vendor/pi-coding-agent/package.json#L1-L9), [packages/shared/src/agent/pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L783-L820)

第三件事是 `.gitignore` 已经排除了构建产物（`apps/electron/src/main/index.js`、`dist`、`apps/*/dist`）和本地环境文件（`.env`、`.env.*`）。也就是说，克隆下来的是**纯源码**：主进程入口脚本需要你自己构建一次，环境变量文件也不会跟着仓库来——这两点分别对应下面的第三步和环境变量小节。
Sources: [.gitignore](../../.gitignore#L1-L20)

## 第二步：启动渲染层开发服务器

在仓库根目录执行开发命令。根脚本 `dev` 只是转发到 `vite:dev`，最终在 `apps/electron` 下运行 `bunx vite`；Vite 配置把 `root` 指向 `src/renderer`、`base` 设为 `./`、输出目录为 `apps/electron/dist/renderer`，并且把六个 `@finagent/*` 别名直接映射到各包的 `src` 目录——这就是上一步"源码直连"的落地方式。
Sources: [package.json](../../package.json#L9-L14), [apps/electron/vite.config.ts](../../apps/electron/vite.config.ts#L9-L37)

```bash
bun run dev      # 终端 A：Vite，固定端口 5173
```

端口是 `5173` 且 `strictPort: true`，含义很直接：5173 被占用时 Vite 会**直接失败**而不是顺延到 5174，因为 Electron 主进程里写死的开发地址就是 `http://localhost:5173`。遇到启动报错先查端口占用，不要怀疑代码。另外配置里显式 `optimizeDeps.exclude: ['@finagent/*']`，注释写明是为了绕过 bun rolldown 相关的问题——这是已知的工程妥协，不是可删的装饰。
Sources: [apps/electron/vite.config.ts](../../apps/electron/vite.config.ts#L20-L37), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L62-L68)

## 第三步：启动 Electron 主进程（完整桌面的关键一步）

主进程加载哪一个界面，由它是否被打包和 `FINAGENT_FORCE_PROD_LOAD` 共同决定：`isDev = !app.isPackaged`，开发态且未强制生产加载时走 `loadURL('http://localhost:5173')`，否则回落到 `loadFile(dist/renderer/index.html)`。所以完整桌面的最小组合是"Vite 在跑 + Electron 主进程在跑"。
Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L33-L68)

主进程入口以 `apps/electron/package.json` 的 `main` 字段为准，指向构建产物 `./src/main/index.js`，而该文件被 `.gitignore` 排除，因此第一次必须构建。两个构建脚本分别把 preload 打成 CJS（`src/preload/index.cjs`，Electron 里用 `contextBridge` 挂 `window.electronAPI`）和把 main 打成 ESM 包：
Sources: [apps/electron/package.json](../../apps/electron/package.json#L9-L24), [apps/electron/src/preload/index.ts](../../apps/electron/src/preload/index.ts#L195-L195), [apps/electron/src/preload/index.ts](../../apps/electron/src/preload/index.ts#L421-L425)

```bash
# 终端 A（保持运行）
bun run dev

# 终端 B
cd apps/electron
bun run build:preload     # 生成 src/preload/index.cjs
bun run build:main        # 生成 src/main/index.js（package.json 的 main）
bunx electron .           # 启动桌面窗口，加载 http://localhost:5173
```

如果只是想验证"打包后的界面能不能加载"，构建渲染层后用 `FINAGENT_FORCE_PROD_LOAD=1` 启动即可：该开关会跳过 5173，直接读 `dist/renderer/index.html`，因此前置条件是先跑过一次 `vite build`（`bun run build` 会依次做 renderer、preload、main）。仓库自己的 E2E harness 走的就是这条路：它先 `bun run build:preload` 与 `bunx vite build`，再以 `FINAGENT_FORCE_PROD_LOAD=1`、`FINAGENT_AGENT_PROVIDER=local`、独立 `FINAGENT_USER_DATA_DIR` 启动 Electron。
Sources: [apps/electron/e2e/run.mjs](../../apps/electron/e2e/run.mjs#L90-L119), [apps/electron/package.json](../../apps/electron/package.json#L12)

一个容易踩的细节：E2E harness 是**直接以 `apps/electron/src/main/index.ts` 作为入口参数**去 spawn Electron 二进制的（Electron 39 可以直接消耗 TS 源），并把 cwd 设为仓库根目录。这说明两条入口（TS 源 / 构建后的 `index.js`）都能启动桌面进程；日常开发用构建产物最稳，因为 preload 路径是按 `__dirname` 相对解析的，两者必须落在同一个目录结构里。
Sources: [apps/electron/e2e/run.mjs](../../apps/electron/e2e/run.mjs#L22-L32), [apps/electron/e2e/run.mjs](../../apps/electron/e2e/run.mjs#L104-L118), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L46-L60)

下面这张图把开发态的四层进程/边界关系与"启动谁"讲清楚：

```mermaid
flowchart LR
  subgraph 终端A["终端 A：bun run dev"]
    V["Vite dev server<br/>localhost:5173<br/>strictPort"]
  end
  subgraph 终端B["终端 B：bunx electron ."]
    M["Electron 主进程<br/>AgentKernelHost<br/>会话 / 运行 / 行情 / 凭证"]
  end
  P["Preload<br/>contextBridge → window.electronAPI<br/>(白名单 IPC)"] --> R
  M --> P
  V -->|"loadURL"| R["渲染进程 React UI<br/>Jotai 视图缓存"]
  R -->|"IPC 上行"| M
  M -->|"JSONL / stdio"| PI["Pi 运行时<br/>bunx pi-coding-agent"]
  M --> U[("userData<br/>store / pi-sessions / credentials.json")]
```

Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L36-L68), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L329-L345), [packages/shared/src/agent/pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L133-L160)

安全边界顺带记一下，因为它解释了"为什么浏览器预览注定不可用"：窗口以 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true` 创建，渲染进程只能通过 preload 暴露的 `electronAPI` 访问能力；主进程另外加了单实例锁，保证同一 userData 目录只有一个主进程在写检查点与存储。
Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L46-L60), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L24-L26)

## 首次启动会发生什么

第一次进入工作台时，你会被一个全屏引导向导拦住，而不是直接看到三栏界面。触发条件是"未完成引导 **且** 未配置 LLM **且** 没有任何数据源连接成功"三者同时成立；步骤序列是动态的：`welcome` → （LLM 未配置时才有）`connect-ai` → `connect-data` → `broker` → `environment`。也就是说，如果你先把模型配好，`connect-ai` 这一步会被自动省略。
Sources: [packages/ui/src/components/onboarding/wizardState.ts](../../packages/ui/src/components/onboarding/wizardState.ts#L5-L28), [packages/ui/src/components/onboarding/OnboardingWizard.tsx](../../packages/ui/src/components/onboarding/OnboardingWizard.tsx#L36-L46)

"已完成引导"这个标记由**主进程**持久化到 `userData/onboarding.json`，而不是依赖渲染层的 localStorage——注释给出的理由很实际：打包构建里的 web storage 不保证持久。引导组件挂载在 `AppShell` 内，首次渲染时先从主进程读权威值，再决定是否显示。
Sources: [packages/ui/src/components/onboarding/OnboardingOverlay.tsx](../../packages/ui/src/components/onboarding/OnboardingOverlay.tsx#L17-L45), [packages/ui/src/components/layout/AppShell.tsx](../../packages/ui/src/components/layout/AppShell.tsx#L5-L35), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2521-L2537)

数据落在哪里同样可以控制：若设置了 `FINAGENT_USER_DATA_DIR`，主进程会在创建窗口前把 `userData` 改到该目录。做实验、跑演示或想"从零体验首次启动"时，指向一个干净目录比清理真实用户数据安全得多。
Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L17-L21)

## 运行模式：本地确定性 Agent vs Pi 运行时

Agent 后端由 `FINAGENT_AGENT_PROVIDER` 单点决定：值等于 `local` 时用确定性本地运行时，其余任何值（含未设置）一律按 `pi-runtime`。这也是为什么 README 的最短验证命令是带 `local` 的那条——它不需要任何外部模型。
Sources: [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2752-L2755), [README.zh-CN.md](../../README.zh-CN.md#L359-L366)

| 环境变量 | 取值 | 作用 | 何时用 |
| --- | --- | --- | --- |
| `FINAGENT_AGENT_PROVIDER` | `local` / 其它 | 选择本地确定性运行时或 Pi 运行时 | 无模型先跑通用 `local` |
| `FINAGENT_DEMO_DATA` | `1` | 真实提供方全不可用时回退内置示例数据 | 离线演示 |
| `FINAGENT_USER_DATA_DIR` | 路径 | 覆盖 Electron userData | 隔离实验、从零体验引导 |
| `FINAGENT_ENV_FILE` | 路径 | 指定唯一的 env 文件，跳过默认搜索 | 多套配置切换 |
| `FINAGENT_FORCE_PROD_LOAD` | `1` | 跳过 5173，直接加载 `dist/renderer/index.html` | 验证构建产物 |
| `FINAGENT_OPEN_DEVTOOLS` | `1` | 开发态自动打开 DevTools | 调试渲染层 |
| `FINAGENT_PI_COMMAND` | 命令 | 替换 Pi 运行时启动命令（默认 `bunx`） | 本机已装 Pi CLI |
| `FINAGENT_PI_PROVIDER` / `FINAGENT_PI_MODEL` | 字符串 | 传给 Pi 的 `--provider` / `--model` | 换模型 |
| `FINAGENT_LLM_ENV_KEYS` | 逗号分隔 | 启动 Pi 前必须存在的环境变量名 | 强制校验密钥来源 |

Sources: [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L377-L385), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2769-L2775), [packages/shared/src/agent/pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L783-L820), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L62-L67)

环境变量文件按固定顺序加载：默认在"运行时根目录"和 `apps/electron` 两个 root 下各找 `.env` 与 `.env.local`；一旦设置了 `FINAGENT_ENV_FILE`，就只读这一个文件。**进程已有的环境变量优先**——`loadFinagentEnv` 先把 `process.env` 的键记下来，文件里的同名键会被跳过，所以命令行内联赋值永远压过文件里的值。
Sources: [apps/electron/src/main/loadEnv.ts](../../apps/electron/src/main/loadEnv.ts#L9-L34), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L27-L29)

`pi-runtime` 模式下，主进程会 spawn `bunx @mariozechner/pi-coding-agent --mode rpc --provider <provider>`，并额外补 `--extension` 指向 `.pi/extensions/finagent/index.ts`（开发态）或打包后的 `extensions/finagent/index.js`；cwd 固定为运行时根目录，保证扩展路径可解析。这也是"首次提问可能慢"的原因：`bunx` 第一次需要把 CLI 拉下来。
Sources: [packages/shared/src/agent/pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L783-L820), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L329-L338), [packages/shared/src/resources/resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L47-L96)

三种"跑起来了"的推荐姿势，对应三种典型场景：

```bash
# 1) 只想看界面与 Agent 的确定性回答，不需要任何密钥
FINAGENT_AGENT_PROVIDER=local bun run dev

# 2) 离线演示：真实提供方不可用时用内置示例数据补齐
FINAGENT_AGENT_PROVIDER=local FINAGENT_DEMO_DATA=1 bun run dev

# 3) 只想从零体验首次引导（隔离 userData，不污染真实数据）
FINAGENT_USER_DATA_DIR=/tmp/folio-fresh FINAGENT_AGENT_PROVIDER=local bun run dev
```

Sources: [README.zh-CN.md](../../README.zh-CN.md#L356-L366), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L372-L384), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L17-L21)

## 安装是否成功：最小自检清单

克隆 + 安装之后，不必跑全套测试，按下面的梯度确认即可；完整门槛（类型检查、单元测试、E2E、`release:check`）在 [开发、测试与发布门槛：类型检查、单元测试、E2E 与 release:check](4-kai-fa-ce-shi-yu-fa-bu-men-jian-lei-xing-jian-cha-dan-yuan-ce-shi-e2e-yu-release-check.md) 里展开。

| 检查 | 命令 | 通过的样子 |
| --- | --- | --- |
| 依赖完整 | `bun install` | 无 `tsc not found`、`node_modules` 非空 |
| 类型通过 | `bun run typecheck` | `--filter './**'` 全 workspace exit 0 |
| 单元测试 | `bun test --isolate` | 有通过数输出（跨平台基线差异需另判） |
| 渲染层可服务 | `bun run dev` | `http://localhost:5173` 返回三栏外壳 |
| 桌面可启动 | `bunx electron .`（先 `build:preload`/`build:main`） | 出现原生窗口，非浏览器标签页 |
| 黄金路径 | `FINAGENT_AGENT_PROVIDER=local bun run test:e2e` | A–H 步骤逐条 PASS |

Sources: [package.json](../../package.json#L15-L23), [apps/electron/package.json](../../apps/electron/package.json#L12-L23), [docs/release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L104-L112), [README.zh-CN.md](../../README.zh-CN.md#L368-L383)

做手工调试时有个官方开关很实用：E2E 默认把窗口隐藏（`FINAGENT_E2E_HIDDEN=1`），`bun run test:e2e:visible` 或 `FINAGENT_E2E_VISIBLE=1` 会强制显示窗口，方便你一边看自动化跑到哪一步一边观察界面。自动化运行绝不要设置它。
Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L36-L44), [docs/release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L76-L92)

## 常见故障与对应症状

下面的每一条都能在源码里找到判定依据，而不是经验猜测。特别是两个 `PI_*` 错误码：它们是运行时在 spawn 前后抛出的类型化错误，`action` 字段里直接写了修复建议。

| 症状 | 根因 | 处理 |
| --- | --- | --- |
| 浏览器里一切点击都报 `CLIENT_UNAVAILABLE` | 缺 `window.electronAPI`，走了 `fallbackClient` | 用 Electron 启动，而不是只开 5173 |
| Vite 起不来，端口冲突 | `server.port: 5173` + `strictPort: true` | 释放 5173，不要指望自动换端口 |
| `PI_RUNTIME_NOT_FOUND` | `bunx` 不在 PATH / 命令不存在 | 装 Bun 或设 `FINAGENT_PI_COMMAND` |
| `PI_LLM_ENV_MISSING` | `FINAGENT_LLM_ENV_KEYS` 列出的键缺失 | 在 shell、`.env.local` 或 `FINAGENT_ENV_FILE` 里补齐 |
| `LLM_UNAVAILABLE`（设置里的模型操作） | 当前是 `local` 运行时，没有 LLM 控制面 | 切到 `pi-runtime` |
| Windows `node_modules` 空 / `tsc not found` | 符号链接权限 | 开启「开发人员模式」后重装 |
| 桌面窗口白屏 | 未打包且 5173 没起 | 先启动 `bun run dev`，或用 `FINAGENT_FORCE_PROD_LOAD=1` 加载构建产物 |

Sources: [packages/ui/src/client.tsx](../../packages/ui/src/client.tsx#L313-L332), [apps/electron/vite.config.ts](../../apps/electron/vite.config.ts#L27-L32), [packages/shared/src/agent/pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L913-L931), [packages/shared/src/agent/pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L463-L476), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1005-L1013), [README.zh-CN.md](../../README.zh-CN.md#L351), [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L62-L68)

还有一条不算故障但会让人困惑：`requestSingleInstanceLock()` 失败时主进程会直接 `app.exit(0)`。如果你发现"双击没反应"或第二个实例立刻消失，先看是不是已有一个 Folio 主进程在同一 userData 目录下运行——这是刻意的单写者约束，因为检查点和 JSON 存储不能被两个进程同时改写。
Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L24-L31)

## 目录结构速览：你只需要认识这几个位置

入门阶段只需要记住"启动链路"上的五个位置：根 `package.json`（脚本入口）、`apps/electron`（Vite 配置 + 主进程 + preload + 渲染入口）、`packages/*`（源码直连的 workspace 包）、`skills/`（随包分发的 SKILL.md）、`.pi/extensions`（Pi 扩展入口）。打包时 `extraResources` 会把 `skills/` 与构建出的 `build/extensions` 复制进应用资源目录，这正是开发态与打包态路径分歧的来源。
Sources: [apps/electron/package.json](../../apps/electron/package.json#L55-L85), [packages/shared/src/resources/resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L16-L52)

```
folio/
├── package.json              # workspaces: apps/* + packages/*，dev/build/typecheck 入口
├── apps/electron/
│   ├── package.json          # main → src/main/index.js；build:preload / build:main
│   ├── vite.config.ts        # root=src/renderer，port 5173 strictPort，@finagent/* 别名
│   ├── src/main/             # 主进程：index.ts、kernelHost.ts、credentialStore.ts、loadEnv.ts
│   ├── src/preload/          # index.ts（contextBridge）+ index.cjs（构建产物）
│   ├── src/renderer/         # index.html、main.tsx、App.tsx、finagentClient.ts
│   └── e2e/                  # run.mjs（黄金路径）、fresh-install.mjs（首次启动）
├── packages/                 # core / shared / ui / i18n / skill-hub / longbridge-tools / pi-extension
├── skills/                   # 随应用分发的 SKILL.md 技能包
└── .pi/extensions/           # Pi 扩展入口（finagent、langsmith + vendored CLI）
```

Sources: [package.json](../../package.json#L4-L20), [apps/electron/vite.config.ts](../../apps/electron/vite.config.ts#L9-L25), [apps/electron/package.json](../../apps/electron/package.json#L55-L75)

## 接下来读什么

跑通之后，建议按入门指南的顺序继续：先看 [仓库结构与包边界：core、shared、ui 与 Electron 的分层职责](3-cang-ku-jie-gou-yu-bao-bian-jie-core-shared-ui-yu-electron-de-fen-ceng-zhi-ze.md) 建立包依赖直觉，再看 [开发、测试与发布门槛：类型检查、单元测试、E2E 与 release:check](4-kai-fa-ce-shi-yu-fa-bu-men-jian-lei-xing-jian-cha-dan-yuan-ce-shi-e2e-yu-release-check.md) 把验证流程固化，最后按 [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md) 接上真实数据与模型——那是从"能启动"到"能干活"的分界线；如果此时还想回看产品定位，可回到 [产品概览：本地优先的 AI 原生投资研究工作台](1-chan-pin-gai-lan-ben-di-you-xian-de-ai-yuan-sheng-tou-zi-yan-jiu-gong-zuo-tai.md)。