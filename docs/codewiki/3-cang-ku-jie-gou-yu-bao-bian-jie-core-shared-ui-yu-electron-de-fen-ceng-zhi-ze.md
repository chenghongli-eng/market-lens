Folio 是一个用 **Bun workspaces** 组织起来的单仓库（monorepo）：根目录只放工作区声明与全局脚本，真正的代码分布在 `packages/` 下的七个包和 `apps/electron` 这一个应用中。理解这套结构的核心，不是记住每个文件夹叫什么，而是理解一条规则——**依赖只能单向流动**。类型向下沉淀到 `core`，业务逻辑留在主进程可用的 `shared`，界面只认一个客户端接口，Electron 只是把三者装配起来的壳。本页会先给出分层全景，再逐层拆解每个包"能做什么、不能做什么"，最后给出落到实践中的边界判断清单。

Sources: [package.json](../../package.json#L5-L8), [docs/architecture.md](../../docs/architecture.md#L239-L289)

## 一、分层全景：依赖箭头只允许向下

仓库根 `package.json` 用 `workspaces: ["apps/*", "packages/*"]` 声明了两类工作区成员，并且 `build` 的顺序是先 `build:packages` 再 `build:electron`——这本身就是分层的第一个信号：包是基础，应用是上层。

Sources: [package.json](../../package.json#L5-L13)

下图是从各包 `package.json` 的 `workspace:*` 依赖声明中直接读出的真实依赖图。请注意三条关键事实：**没有任何包反向依赖 `ui`**；**`ui` 不依赖 `shared`**；**`shared` 不依赖 `electron`**。

```mermaid
flowchart TD
    core["@finagent/core<br/>纯类型契约"]
    i18n["@finagent/i18n<br/>语言与格式化"]
    lb["@finagent/longbridge-tools<br/>CLI 封装"]
    hub["@finagent/skill-hub<br/>SKILL.md 加载"]
    shared["@finagent/shared<br/>主进程业务逻辑"]
    piext["@finagent/pi-extension<br/>Pi 工具"]
    ui["@finagent/ui<br/>React 渲染层"]

    main["Electron main<br/>（Node 环境）"]
    preload["Electron preload<br/>（contextBridge）"]
    renderer["Electron renderer<br/>（浏览器环境）"]

    i18n --> core
    lb --> core
    hub --> core
    shared --> core
    shared --> i18n
    shared --> lb
    shared --> hub
    piext --> shared
    ui --> core
    ui --> i18n

    main --> shared
    main --> lb
    main --> hub
    main --> piext
    renderer --> ui
    preload -.->|"仅暴露 window.electronAPI"| renderer
```

依赖声明的原文证据如下：`@finagent/i18n` 依赖 `core`；`@finagent/shared` 依赖 `core`、`i18n`、`longbridge-tools`、`skill-hub`；`@finagent/ui` 只依赖 `core` 与 `i18n`（**不含 `shared`**）；`@finagent/pi-extension` 依赖 `shared`。

Sources: [packages/i18n/package.json](../../packages/i18n/package.json#L12-L12), [packages/shared/package.json](../../packages/shared/package.json#L22-L29), [packages/ui/package.json](../../packages/ui/package.json#L41-L44), [packages/pi-extension/package.json](../../packages/pi-extension/package.json#L11-L11)

`apps/electron` 是唯一同时依赖全部七个包的地方——因为它是**唯一的装配点**。这不是巧合，而是分层设计的落点：所有跨层连接都必须发生在应用层，而不是让下层互相调用。

Sources: [apps/electron/package.json](../../apps/electron/package.json#L31-L40)

## 二、目录地图：每个包的形状

七个包共享同一套极简约定：`package.json` 的 `main` 与 `types` 都直接指向 `./src/index.ts`，也就是说**这些包分发的是 TypeScript 源码，而不是编译产物**。这样开发时无需 `tsc --watch`，但代价是消费方必须提供路径别名（见第六节）。`core` 还额外提供了一个子路径导出 `./market-data`，`shared` 则提供了十余个可深度导入的子路径。

Sources: [packages/core/package.json](../../packages/core/package.json#L5-L13), [packages/shared/package.json](../../packages/shared/package.json#L5-L21)

```
folio/
├── packages/
│   ├── core/            # 类型与契约（唯一外部依赖：typebox）
│   ├── i18n/            # 双语资源、格式化、键一致性校验
│   ├── longbridge-tools/# LongBridge CLI 的 execa 封装 + 解析器
│   ├── skill-hub/       # SKILL.md 包加载与资源访问
│   ├── shared/          # 业务逻辑：kernel / storage / providers /
│   │                    #   capabilities / agent / research / thesis …
│   ├── pi-extension/    # 由能力注册表生成 Pi 工具
│   └── ui/              # React 组件 + Jotai atoms + FinagentClient 契约
└── apps/electron/
    ├── src/main/        # 主进程：IPC 注册 + kernelHost 装配
    ├── src/preload/     # contextBridge 白名单（源码 .ts，构建 .cjs）
    └── src/renderer/    # React 入口（App.tsx 仅 7 行）
```

Sources: [docs/architecture.md](../../docs/architecture.md#L241-L289)

下面这张表把"谁负责什么"压缩成一眼可查的对照，后续几节会逐个展开。

| 包 / 应用 | 运行环境 | 一句话职责 | 关键判据 |
|---|---|---|---|
| `@finagent/core` | 中立（可被任意一端引用） | 定义所有跨层的数据形状 | 无 `node:*` / `electron` 导入，无运行副作用 |
| `@finagent/i18n` | 中立 | 语言解析、格式化、键对齐校验 | 主进程与渲染进程共用同一份翻译 |
| `@finagent/longbridge-tools` | Node | 把 CLI 转成类型化函数 | 用 execa 数组参数，禁止字符串拼接 |
| `@finagent/skill-hub` | Node | 读取 `<skillsDir>/<name>/SKILL.md` | 依赖 `node:fs/promises`，有路径安全检查 |
| `@finagent/shared` | Node（主进程） | 全部业务逻辑与持久化 | 依赖 `node:fs`、仓储、Provider 路由 |
| `@finagent/pi-extension` | Node（Pi 子进程） | 把能力清单变成 agent 工具 | 从 `shared/capabilities` 生成 |
| `@finagent/ui` | 浏览器（渲染进程） | 组件、atoms、客户端契约 | 零 `electron` / `node:*` 导入 |
| `apps/electron` | 三者皆有 | 装配 + IPC + 打包 | 唯一依赖全部包的地方 |

Sources: [packages/core/src/index.ts](../../packages/core/src/index.ts#L1-L12), [packages/i18n/src/index.ts](../../packages/i18n/src/index.ts#L1-L7), [packages/skill-hub/src/index.ts](../../packages/skill-hub/src/index.ts#L1-L17), [packages/longbridge-tools/src/index.ts](../../packages/longbridge-tools/src/index.ts#L1-L11)

## 三、core：只定义"形状"的类型契约层

`@finagent/core` 是整个仓库最底层，也是最容易被误解的一层。它看起来像一个巨大的 `index.ts`（600 余行），但它的内容是**纯粹的声明**：接口（`Quote`、`Portfolio`、`Session`、`Run`、`AgentEvent`）、联合类型（`StopReason`、`ApiResult<T>`）、以及少量纯函数式判定（如 `isRuntimeInfraCode`）。这些定义全部以 `export *` 的形式从同目录的领域文件汇总导出，领域文件本身也几乎只包含 `interface` / `type` / `export`。

Sources: [packages/core/src/index.ts](../../packages/core/src/index.ts#L587-L617)

这一层的边界最严格，可以用两条命令验证：`core` 的源码中不存在任何 `from 'node:*'`、`from 'electron'` 或 `from 'fs'` 的导入；它的 `dependencies` 中只有一个用于 schema 描述的 `@sinclair/typebox`。换言之，**`core` 不会在运行时触碰文件系统、子进程或浏览器窗口**。

Sources: [packages/core/package.json](../../packages/core/package.json#L11-L13)

为什么这条规则如此重要？因为 `core` 同时被 `ui`（渲染进程）和 `shared`（主进程）引用。如果 `core` 里混入了 `node:fs`，这个导入会顺着 `ui → core` 的链路被打进浏览器 bundle，直接构建失败或在运行时抛错。`core` 的"纯"不是洁癖，而是让同一个类型在两端共享的必要条件。一个典型的例子是 `AgentEvent`：它明确被注释为 runtime、IPC 与 UI 三方共用的统一协议，因此只能住在 `core`。

Sources: [packages/core/src/index.ts](../../packages/core/src/index.ts#L175-L195)

## 四、shared：主进程才允许存在的业务逻辑层

如果 `core` 回答"数据长什么样"，`@finagent/shared` 就回答"逻辑怎么跑"。它是仓库里体量最大的包，`src` 下有二十余个子目录，每个子目录对应一个业务域。它的 `index.ts` 分两段：前半段手写导出（配置校验、符号校验 schema、存储工具函数），后半段把 `storage`、`kernel`、`agent` 三个核心子系统显式列出，再以 `export *` 铺开全部 V3 业务模块。

Sources: [packages/shared/src/index.ts](../../packages/shared/src/index.ts#L79-L136), [packages/shared/src/index.ts](../../packages/shared/src/index.ts#L138-L162)

| `shared/src` 子目录 | 职责 | 为什么必须在主进程 |
|---|---|---|
| `kernel/` | `SessionManager`、`RunManager`、`AgentKernel`、运行预算与失控检测 | 持有运行时句柄、串行化 run |
| `storage/` | `JsonFileStore`、Session/Message/Run 仓储、写锁 | 直接读写磁盘 |
| `providers/` | `ProviderRouter`（主备切换）、注册表、健康检查、各数据源适配器 | 发起网络请求、读取凭据 |
| `capabilities/` | 能力清单、注册表、执行器（并发/超时/中止）、Pi 工具适配 | 驱动真实取数 |
| `agent/` | `PiRpcClient`、`PiRuntimeAdapter`、`MarketDataService` | spawn 子进程、走 stdio |
| `research/`、`thesis/`、`compare/`、`alerts/`… | 深度研究、投资逻辑、对比、告警等业务域 | 依赖上面的一切 |

Sources: [docs/architecture.md](../../docs/architecture.md#L247-L277)

`shared` 之所以被称作"主进程层"，是因为它主动使用了 Node 能力。例如 `skill-hub` 直接从 `node:fs/promises` 导入文件操作、从 `node:path` 导入路径工具；`shared/src/resources` 则通过 `ResourceLocator` 打破"开发仓库路径 vs 打包后 `resourcesPath`"的差异——这恰恰是只有 Node 侧才能知道的信息。

Sources: [packages/skill-hub/src/index.ts](../../packages/skill-hub/src/index.ts#L12-L17), [packages/shared/src/resources/index.ts](../../packages/shared/src/resources/index.ts#L1-L9)

一个值得注意的细节：`shared` 通过 `package.json` 的 `exports` 暴露了大量子路径（如 `@finagent/shared/providers/longbridge`、`@finagent/shared/diagnostics`）。这让消费方可以只导入需要的子系统，而不必把整个业务层拉进依赖图——主进程正是这么用的。

Sources: [packages/shared/package.json](../../packages/shared/package.json#L7-L21), [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L164-L190)

## 五、ui：只认 FinagentClient 的渲染层

`@finagent/ui` 名字像是"组件库"，实际更像"渲染进程应用包"：除了 `components/`（近三十个子目录）之外，它还有 `atoms/`（Jotai 状态）、`client/`（分域客户端契约）、`lib/`（纯展示逻辑）、`styles/`、`i18n/`。它的入口 `index.ts` 逐个导出这些模块，形成一个稳定的公共面。

Sources: [packages/ui/src/index.ts](../../packages/ui/src/index.ts#L1-L10), [packages/ui/src/index.ts](../../packages/ui/src/index.ts#L38-L59)

这一层的边界由一条硬规则守住，`docs/coding-guide.md` 写得非常直白：**不要在 `packages/ui` 里放 Node、Electron 或 LongBridge 的导入；UI 代码只通过 `FinagentClient` 通信。** 仓库当前完全符合这条规则——在 `packages/ui/src` 下搜索 `from 'electron'`、`from 'node:*'`、`from 'fs'`、`from 'child_process'` 均无结果。

Sources: [docs/coding-guide.md](../../docs/coding-guide.md#L42-L45)

那么 UI 如何拿到数据？答案是 `FinagentClient` 这个纯接口。它把整个后端能力抽象成若干命名空间——`kernel`（会话/运行/事件订阅）、`agent`、`market`、`alerts`、`research`、`thesis`、`settings`、`diagnostics` 等——每个方法都返回 `Promise<ApiResult<T>>`，即成功与失败都是数据而非异常。

Sources: [packages/ui/src/client.tsx](../../packages/ui/src/client.tsx#L179-L198)

更有意思的是它自带的兜底实现：`fallbackClient` 把每个方法实现为返回 `CLIENT_UNAVAILABLE` 错误的空函数。这带来两个好处——组件在 Storybook、单元测试或纯浏览器环境下不会因缺少后端而崩溃；同时它构成了编译期的"契约清单"，任何新增能力都必须同时补齐真实实现与兜底实现。

Sources: [packages/ui/src/client.tsx](../../packages/ui/src/client.tsx#L314-L330)

`ui` 的构建配置同样体现了边界：`vite.config.ts` 把库入口设为 `src/index.ts`，并在 `rollupOptions.external` 中把 `react`、`jotai` 以及所有 `@finagent/*` 标为外部依赖——**UI 包不打包下层包，只引用它们**。

Sources: [packages/ui/vite.config.ts](../../packages/ui/vite.config.ts#L11-L24)

## 六、Electron：三进程外壳与唯一装配点

`apps/electron` 把界面上的一切落到真实的桌面进程上，它由三层组成，各自的权限严格递减：

| 进程 / 目录 | 运行环境 | 职责 | 边界证据 |
|---|---|---|---|
| `src/main/` | Node（完整权限） | 注册 IPC、装配服务、启动窗口 | 导入 `shared`、`longbridge-tools`、`skill-hub`、`pi-extension` |
| `src/preload/` | 受限 Node | 通过 `contextBridge` 暴露白名单 API | 单一 `exposeInMainWorld('electronAPI', …)` |
| `src/renderer/` | 浏览器（无 Node） | 渲染 React、订阅事件 | 入口仅 7 行 |

Sources: [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L164-L190), [apps/electron/src/preload/index.ts](../../apps/electron/src/preload/index.ts#L421-L421), [apps/electron/src/renderer/App.tsx](../../apps/electron/src/renderer/App.tsx#L1-L7)

主进程窗口配置是这套边界的物理保障：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，preload 指向构建产物 `index.cjs`。这意味着渲染进程即使想调用 `fs` 也没有入口——它只有 `window.electronAPI` 这一个通道。

Sources: [apps/electron/src/main/index.ts](../../apps/electron/src/main/index.ts#L45-L62)

`kernelHost.ts` 是"装配点"的实体：它在同一个文件里从 `@finagent/core` 取类型与目录常量，从 `@finagent/shared` 取 kernel/storage/providers/capabilities，从 `@finagent/shared/providers/longbridge` 取主数据源适配器，从 `@finagent/skill-hub` 取技能加载器，从 `@finagent/longbridge-tools` 取 CLI 执行器。所有跨层拼装都在这里发生，下层包彼此之间不知道对方被谁组合。

Sources: [apps/electron/src/main/kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L164-L190)

renderer 侧则被压缩到极简：`App.tsx` 只做两件事——导入 `@finagent/ui` 的 `AppShell`，导入本地 `finagentClient` 并作为 prop 传入。而 `finagentClient.ts` 的全部工作就是把 `window.electronAPI` 的每个方法转发一层，并按需断言为 `ApiResult<T>`；若 `window.electronAPI` 不存在（例如在浏览器中预览），直接回退到 `fallbackClient`。

Sources: [apps/electron/src/renderer/App.tsx](../../apps/electron/src/renderer/App.tsx#L1-L7), [apps/electron/src/renderer/finagentClient.ts](../../apps/electron/src/renderer/marketlensClient.ts#L16-L46)

## 七、一次点击的跨层旅程

把上述分层串起来看，一次"用户发问"要穿过全部四层再折返。下面的时序图展示了每一跳发生在哪个包、用的是什么机制：

```mermaid
sequenceDiagram
    participant U as 用户
    participant UI as "@finagent/ui<br/>组件 + Jotai atom"
    participant RC as "renderer/finagentClient.ts"
    participant PL as "preload<br/>window.electronAPI"
    participant M as "main/index.ts<br/>ipcMain.handle"
    participant KH as "main/kernelHost.ts"
    participant SH as "@finagent/shared<br/>AgentKernel"

    U->>UI: 输入并提交
    UI->>RC: client.kernel.startRun(...)
    RC->>PL: electronAPI.kernel.startRun(...)
    PL->>M: ipcRenderer.invoke('runs:start')
    M->>KH: agentKernelHost.startRun(...)
    KH->>SH: RunManager 驱动 AgentRuntime
    SH-->>KH: AgentEvent 流
    KH-->>M: 事件转发
    M-->>PL: webContents.send('agent:event')
    PL-->>RC: onAgentEvent 回调
    RC-->>UI: 事件投影进 atom
```

这条链路上有一个关键约束：**渲染进程从不直接写会话、运行或消息**，它只从内核 hydrate 状态，再把事件流投影到 Jotai 里。因此 Jotai atoms 的角色是"视图缓存"，而不是"事实来源"——事实来源是主进程持有的持久化仓储。

Sources: [docs/architecture.md](../../docs/architecture.md#L44-L44), [docs/coding-guide.md](../../docs/coding-guide.md#L33-L45)

## 八、路径别名与构建顺序：让源码包可用

由于所有包都以 `./src/index.ts` 作为入口，消费方必须知道源码位置。仓库为此维护了两份等价的映射。第一份在根 `tsconfig.json` 的 `paths` 中，`include` 覆盖 `packages/*/src` 与 `apps/*/src`，使整个仓库的 `bun run typecheck` 能一次性跨包检查；第二份在 `apps/electron/vite.config.ts` 的 `resolve.alias` 中，把 `@finagent/*` 指向对应 `src` 目录，并配置 `optimizeDeps.exclude: ['@finagent/*']` 避免预打包干扰。

Sources: [tsconfig.json](../../tsconfig.json#L19-L31), [apps/electron/vite.config.ts](../../apps/electron/vite.config.ts#L18-L35)

Electron 应用本身的构建分三步，顺序不可颠倒：`vite build`（渲染进程）→ `build:preload`（把 `preload/index.ts` 打成 CJS 的 `index.cjs`）→ `build:main`（把 `main/index.ts` bundle 成 ESM 的 `index.js`，`electron` 保持 external）。发布时再追加 `build:extension`，把 `.pi/extensions/finagent/index.ts` 打包成运行时扩展。

Sources: [apps/electron/package.json](../../apps/electron/package.json#L12-L26)

这里有一个体现"薄壳"设计的细节：`.pi/extensions/finagent/index.ts` 只有六行，它不实现任何工具，只是调用 `@finagent/pi-extension` 的 `registerTools` 与 `registerProviderOverrides`。工具的真正来源是通过 `@finagent/shared/capabilities` 的 `createCapabilityTools` 从能力清单生成的——于是"新增一个能力"只需要改注册表，扩展与 UI 都会自动跟上。

Sources: [.pi/extensions/finagent/index.ts](../../.pi/extensions/marketlens/index.ts#L1-L6), [packages/pi-extension/src/index.ts](../../packages/pi-extension/src/index.ts#L41-L45)

打包阶段的 `extraResources` 同样反映分层：`skills/` 目录被复制为 `resources/skills`，构建出的扩展被复制为 `resources/extensions`。两者都是**运行时资源**而非代码依赖，因此不能出现在 `dependencies` 里。

Sources: [apps/electron/package.json](../../apps/electron/package.json#L66-L75)

## 九、边界判断速查表

当你要新增一个文件时，最容易出错的是"放哪一层"。下表把常见场景与判定规则一一对应：

| 你想做的事 | 正确落点 | 判定理由 |
|---|---|---|
| 新增一个跨端共享的数据结构 | `packages/core/src/` | 主进程与渲染进程都要能 `import type` |
| 新增一条业务规则（如风险阈值计算） | `packages/shared/src/<domain>/` | 需要被 main 调用，且可能用到 Node |
| 读取一个磁盘文件 | `packages/shared/` | `ui` 不允许触碰 `node:fs` |
| 调用新的 LongBridge 子命令 | `packages/longbridge-tools/src/tools/` | CLI 封装只在这一层 |
| 新增一个视图组件 | `packages/ui/src/components/` | 纯渲染，通过 props 与 client 拿数据 |
| 组件需要后端数据 | 先扩展 `FinagentClient` 接口 | UI 只能通过 client 契约通信 |
| 新增一个 IPC 通道 | `main` 注册 + `preload` 白名单 + `finagentClient` 转发 | 三处必须同步，否则通道不可达 |
| 新增一个 agent 工具 | `shared/capabilities` 清单 | 工具由清单生成，不手写 |

Sources: [docs/coding-guide.md](../../docs/coding-guide.md#L36-L45), [docs/coding-guide.md](../../docs/coding-guide.md#L148-L153)

反过来，以下三种写法会直接破坏分层，是代码评审中最常见的退回理由：

- 在 `packages/ui` 中 `import` 任何 `@finagent/shared` 路径——渲染进程会尝试解析 `node:fs`，导致构建失败；
- 在 `packages/core` 中写带副作用的代码（读写文件、发请求、`process.env` 分支）——`core` 会被打进两端，副作用行为不可控；
- 在 `main` 之外直接 `spawn` LongBridge CLI——符号校验与数组参数保护都封在 `longbridge-tools` 内，绕过即失去防护。

Sources: [docs/coding-guide.md](../../docs/coding-guide.md#L42-L45), [packages/longbridge-tools/src/index.ts](../../packages/longbridge-tools/src/index.ts#L1-L11)

## 十、继续深入

到这里，你已经知道了"代码放在哪一层"以及"为什么"。接下来最自然的三个方向是：

- 想弄清楚终端命令怎么跑起来、类型检查与 E2E 门槛如何组合，请读 [开发、测试与发布门槛：类型检查、单元测试、E2E 与 release:check](4-kai-fa-ce-shi-yu-fa-bu-men-jian-lei-xing-jian-cha-dan-yuan-ce-shi-e2e-yu-release-check.md)；
- 想理解 `shared/kernel` 里会话与运行的生命周期，请读 [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)；
- 想弄清渲染进程如何把事件流投影成界面状态，请读 [渲染进程状态投影：Jotai 视图缓存与 IPC 上行边界](24-xuan-ran-jin-cheng-zhuang-tai-tou-ying-jotai-shi-tu-huan-cun-yu-ipc-shang-xing-bian-jie.md)。