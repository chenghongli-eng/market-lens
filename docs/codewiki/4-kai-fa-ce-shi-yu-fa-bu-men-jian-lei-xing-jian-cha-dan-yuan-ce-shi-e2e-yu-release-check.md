这一页回答一个问题：**一段代码要进入 `main`、再进入一个带标签的 Beta 构建，必须依次通过哪些可执行的检查？** 仓库把答案拆成了三层——本地迭代的按包检查、PR 的高信号 CI 检查、以及打标签前由 `release:check` 串行执行的发布门槛。三者不是同一套命令的复制，而是**按反馈成本递增、按覆盖范围递减**设计的三道闸门。阅读完本页，你应该能准确说出在任何一次改动中"我现在该跑哪条命令"，以及当 `release:check` 变红时到底是哪一道门出了问题。

Sources: [package.json](../../package.json#L9-L32), [release-check.mjs](../../scripts/release-check.mjs#L1-L30)

## 三道闸门的整体结构

所有检查的入口都收敛在根 `package.json` 的 `scripts` 里，CI 与本地开发者调用的是同一批命令字符串，因此"CI 挂了但本地绿"这类环境漂移只可能来自环境变量或依赖安装差异，而不来自命令定义分叉。

Sources: [package.json](../../package.json#L9-L32)

```mermaid
graph TD
  A["本地迭代<br/>bun test packages/pkg<br/>bunx tsc --noEmit"] --> B["PR CI<br/>Typecheck + Focused tests + Secret scan"]
  B --> C["合并到 main<br/>Full unit tests 变为硬门禁"]
  C --> D["release:check<br/>8 道门串行"]
  D --> E["打 tag vX.Y.Z-beta.N"]
  E --> F["release.yml<br/>打包 + 校验和 + GitHub Release"]
```

| 闸门 | 触发者 | 组成 | 失败后果 |
|---|---|---|---|
| 本地 | 开发者 / 子代理 | 按包 `bun test`、按包 `tsc --noEmit` | 立即返工 |
| PR CI | `pull_request` 事件 | Typecheck、变更工作区聚焦测试、Secret scan（全仓单测仅提示） | 阻塞合并 |
| main CI | `push` 到 `main` | 全仓 `bun test --isolate` | 阻塞后续发布 |
| 发布 | 人工执行 `bun run release:check` | 8 道门，含打包与打包后端到端 | 构建标记为 `NOT RELEASEABLE` |

Sources: [pr.yml](../../.github/workflows/pr.yml#L1-L28), [release-check.mjs](../../scripts/release-check.mjs#L24-L75), [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L3-L8)

## 命令地图

下表把散落在两个 `package.json` 中的命令按用途归类。注意根与 `apps/electron` 的职责划分：**根负责编排与仓库级门禁，`apps/electron` 负责所有需要真实 Electron 进程的测试框架**。

| 用途 | 命令 | 执行位置 | 定义处 |
|---|---|---|---|
| 类型检查（全仓） | `bun run typecheck` | 根 | 根 `scripts` 第 15 行 |
| 全仓单元测试（隔离模式） | `bun run test:unit` | 根 | 根 `scripts` 第 17 行 |
| 测试 + 类型检查合并 | `bun run test:integration` | 根 | 根 `scripts` 第 18 行 |
| 仅 UI 包测试 | `bun run test:ui` | 根 | 根 `scripts` 第 23 行 |
| 隐藏式 E2E 黄金路径 | `bun run test:e2e` | 根 → `apps/electron` | 根第 24 行 / electron 第 15 行 |
| 可见 E2E（手动调试） | `bun run test:e2e:visible` | 根 | 根 `scripts` 第 25 行 |
| 打包应用冒烟 | `bun run test:package-smoke` | 根 → `apps/electron` | 根第 26 行 / electron 第 22 行 |
| 发布门槛全套 | `bun run release:check`（别名 `test:release`） | 根 | 根第 27–28 行 |
| 打包 + 校验和 | `bun run release:package` | 根 | 根 `scripts` 第 29 行 |
| i18n 键一致性 | `bun run i18n:check` | 根 | 根 `scripts` 第 30 行 |

Sources: [package.json](../../package.json#L9-L32), [apps/electron/package.json](../../apps/electron/package.json#L10-L30)

## 测试金字塔的四层分工

规范把测试拆成四层，**每一层是下一层的前置门槛**：单元测试保障确定性，集成测试保障仓库一致性，隐藏式 E2E 保障真实进程契约，可见/发布层则是人工调试与最终gate。仓库同时约定了"谁该跑哪一层"——子代理只跑层级 1，Lead 与 CI 跑层级 2 与 3，发布流水线跑全部。

Sources: [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L23-L27)

| 层级 | 内容 | 命令 | 责任角色 |
|---|---|---|---|
| 1 单元 | 单包测试 + 单包类型检查 | `bun test packages/<pkg>`、`bunx tsc --noEmit`（cwd = 包目录） | 子代理，每次迭代 |
| 2 集成 | 仓库级测试、仓库级类型检查、UI 组件测试 | `bun run test:unit`、`bun run typecheck`、`bun run test:ui` | Lead / CI |
| 3 隐藏 E2E | 黄金路径、交互契约、技能交互、打包冒烟、全新安装引导 | `bun run test:e2e`、`test:interactions`、`test:skills-interactions`、`test:package-smoke`、`test:fresh-install` | Lead / CI |
| 4 可见/发布 | 可见 E2E 调试、`release:check` | `bun run test:e2e:visible`、`bun run release:check` | 发布负责人 |

Sources: [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L28-L81)

层级 1 有一条容易被忽略的纪律：**子代理在同一包内使用绝对最小验证面**，绝不运行仓库级门禁、绝不启动 Electron。这不是效率优化，而是防止多个并行子代理互相关闭对方的 CDP 端口、或互相污染 `userData` 目录（见下文 E2E 小节）。

Sources: [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L31-L35)

## 类型检查的真实语义

类型检查只有**一个** TypeScript 工程配置：仓库根 `tsconfig.json`。它的 `include` 同时覆盖 `packages/*/src` 与 `apps/*/src`，并把所有工作区包通过 `paths` 直接映射到源码目录（例如 `@finagent/core` → `./packages/core/src`），因此跨包类型错误会立即暴露，而不需要先构建产物。

Sources: [tsconfig.json](../../tsconfig.json#L1-L32)

配置本身是严格模式的：`strict: true`、`moduleResolution: bundler`、`jsx: react-jsx`、`types: ["bun-types"]`。`allowImportingTsExtensions` 打开，这解释了源码里可以直接 `import ... from './x.ts'` 的写法在类型层面是合法的（Bun 直接执行时也接受）。

Sources: [tsconfig.json](../../tsconfig.json#L4-L30)

这里有一个值得注意的**结构性事实**：`apps/electron` 目录下**没有** `tsconfig.json`，所以 `cd apps/electron && tsc --noEmit` 会向上查找到仓库根配置，结果是**Electron 应用的 typecheck 实际上覆盖了所有工作区源码**。

Sources: [apps/electron/package.json](../../apps/electron/package.json#L14-L14), [tsconfig.json](../../tsconfig.json#L29-L32)

但根级 `typecheck` 脚本并不是 `tsc --noEmit`，而是 `bun run --filter './**' typecheck`——它只会运行那些**自己声明了 `typecheck` 脚本**的包。当前有三个包没有声明，因此会被从根级门禁中静默跳过：`@finagent/longbridge-tools`、`@finagent/pi-extension`、`@finagent/skill-hub`。

| 包 | 是否存在 `typecheck` 脚本 | 是否被根级 `bun run typecheck` 覆盖 | 兜底覆盖来源 |
|---|---|---|---|
| `@finagent/core` | 是 | 是 | 自身 + electron |
| `@finagent/shared` | 是 | 是 | 自身 + electron |
| `@finagent/ui` | 是 | 是 | 自身 + electron |
| `@finagent/i18n` | 是 | 是 | 自身 + electron |
| `@finagent/longbridge-tools` | 否 | **否** | 仅 `apps/electron` 的 `tsc --noEmit` |
| `@finagent/pi-extension` | 否 | **否** | 仅 `apps/electron` 的 `tsc --noEmit` |
| `@finagent/skill-hub` | 否 | **否** | 仅 `apps/electron` 的 `tsc --noEmit` |
| `apps/electron` | 是 | 是 | 自身（含全部包源码） |

Sources: [package.json](../../package.json#L15-L15), [packages/core/package.json](../../packages/core/package.json#L28-L31), [packages/ui/package.json](../../packages/ui/package.json#L62-L67), [packages/shared/package.json](../../packages/shared/package.json#L34-L37)

这张表解释了为什么"根级 typecheck 全绿"并不等于"所有包的类型都干净"——真正的全量覆盖来自 `apps/electron` 那一条 `tsc --noEmit`。在实践中若要单独验证某个未声明脚本的包，应显式执行 `bunx tsc --noEmit`（cwd 为该包），这正是层级 1 的规定动作。

Sources: [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L28-L38)

## 单元测试层：隔离模式与 DOM 环境的手工装配

根级测试脚本使用 `bun test --isolate`，含义是**每个测试文件在独立进程中运行**。这条语义对 UI 层尤其关键：`packages/ui` 有 77 个测试文件，其中渲染类测试需要在文件作用域内临时安装 `happy-dom`，测试结束后再完整撤销，避免污染同进程内的纯函数测试。

Sources: [package.json](../../package.json#L17-L17), [setupHappyDom.ts](../../packages/ui/src/test/setupHappyDom.ts#L1-L20)

`happy-dom` v20 移除了全局注册器，仓库因此改成显式的 `installHappyDom()` / `restore()` 配对：构造一个 `Window` 实例，把 `window`、`document`、`navigator`、`localStorage` 等一组精选键安装到 `globalThis`，`restore()` 再逐键删除。每个渲染测试文件在顶部 `import { installHappyDom }` 并配对 `beforeAll` / `afterAll`，这是一种**约定优于配置**的做法——代价是每个文件都要记得写这套样板，收益是不依赖任何全局测试配置。

Sources: [setupHappyDom.ts](../../packages/ui/src/test/setupHappyDom.ts#L1-L40), [ExportMenu.test.tsx](../../packages/ui/src/components/research/ExportMenu.test.tsx#L5-L7)

需要注意一处**命令定义漂移**：根 `test:unit` 使用 `--isolate`，而 `release:check` 的第 1 道门执行的是裸 `bun test`（不带 `--isolate`）。对纯函数测试两者等价，但对依赖 `happy-dom` 安装/撤销时序的渲染测试，进程隔离是更强的保证。日常开发与 `release:check` 前自查时，应优先使用 `bun run test:unit` 以匹配 CI 的隔离语义。

Sources: [package.json](../../package.json#L17-L17), [release-check.mjs](../../scripts/release-check.mjs#L25-L31)

## E2E 层：隐藏窗口 + CDP 驱动

所有 E2E 测试框架都以**隐藏**方式启动真实 Electron 应用。隐藏不是模拟：`createWindow()` 里只有一行开关——`windowVisible = FINAGENT_E2E_VISIBLE === '1' || FINAGENT_E2E_HIDDEN !== '1'`，然后作为 `show` 参数传给 `BrowserWindow`。窗口照常创建、渲染进程照常加载、`--remote-debugging-port` 照常暴露完整 DOM 与 IPC 接口面，只是桌面上什么都不出现。

Sources: [index.ts](../../apps/electron/src/main/index.ts#L36-L58)

黄金路径框架 `run.mjs` 的启动契约完整暴露了这套机制：先用 `pkill -f 'remote-debugging-port=9333'` 清掉中断运行残留的僵尸进程（否则会连到旧实例上），再重新构建 preload 与渲染进程产物，然后清空并重建 `e2e/.user-data` 以获得确定性的空白起点，最后以固定环境变量组合 spawn Electron。

Sources: [run.mjs](../../apps/electron/e2e/run.mjs#L84-L124)

| 标志 | 设置者 | 作用 |
|---|---|---|
| `FINAGENT_E2E=1` | 每个框架（spawn 环境） | 标记为测试运行；当前无行为分支，属保留契约 |
| `FINAGENT_E2E_HIDDEN=1` | 每个框架（spawn 环境） | `show: false`，屏幕无窗口，CDP 完全可用 |
| `FINAGENT_E2E_VISIBLE=1` | 仅手动调试 | 强制可见，优先级高于 `HIDDEN` |
| `FINAGENT_E2E_KEEP_OPEN=1` | 仅调试 | 结束时**不**杀应用，打印 CDP 端口后退出 |
| `FINAGENT_AGENT_PROVIDER=local` | 框架 / 调用方 | 锁定本地确定性 provider，避免真实行情与 LLM 波动 |
| `FINAGENT_FORCE_PROD_LOAD=1` | 框架 | 跳过 Vite dev server，加载打包后的渲染产物 |
| `FINAGENT_USER_DATA_DIR` | 框架 | 指向框架私有的 `userData`，与真实用户数据隔离 |

Sources: [run.mjs](../../apps/electron/e2e/run.mjs#L104-L122), [index.ts](../../apps/electron/src/main/index.ts#L17-L20), [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L84-L92)

每个框架占用**固定且互不冲突**的 CDP 端口，这是"并行跑多个套件不会互相踢掉"的前提。端口分配是一张需要记住的表，因为调试时你要用 `pkill` 精确清理某一个：

| 套件 | CDP 端口 | 启动的对象 |
|---|---|---|
| `run.mjs`（黄金路径 A–H） | 9333 | 源码 + 打包后渲染产物 |
| `package-smoke.mjs` | 9334 | `dist/electron/mac*/Folio.app` |
| `interactions.mjs` | 9337 | 源码 |
| `skills-interactions.mjs` | 9338 | 源码 |
| `fresh-install.mjs` | 9347 | `dist/electron/mac-arm64/Folio.app` |
| `v5.mjs` | 9349 | 源码 |
| `product-flows.mjs` | 9369 | 源码 |

Sources: [run.mjs](../../apps/electron/e2e/run.mjs#L31-L32), [package-smoke.mjs](../../apps/electron/e2e/package-smoke.mjs#L25-L26), [interactions.mjs](../../apps/electron/e2e/interactions.mjs#L33-L33), [skills-interactions.mjs](../../apps/electron/e2e/skills-interactions.mjs#L32-L32), [fresh-install.mjs](../../apps/electron/e2e/fresh-install.mjs#L32-L33), [v5.mjs](../../apps/electron/e2e/v5.mjs#L24-L24)

还有第二代框架（`stream-replay`、`trace-showcase`、`ux-audit`、`research-recovery`）走的是共享 harness 路线：`reserveCdpPort()` 通过临时监听 `port 0` 让操作系统分配空闲端口（也可用 `FINAGENT_E2E_CDP_PORT` 固定），`spawnElectron()` 统一注入隐藏标志并把 stdout/stderr 落盘，`waitForCdp()` 在等待超时时能区分"进程提前退出"与"仅超时"并给出日志路径。这条路径**不需要 pkill**，因为端口不可能冲突。

Sources: [electron-harness.mjs](../../apps/electron/e2e/electron-harness.mjs#L18-L123)

`KEEP_OPEN` 是一条必须谨慎使用的逃生通道：设置后框架跳过关闭步骤，打印 `KEEP_OPEN CDP port <port>` 并让隐藏窗口继续存活，便于你手动 attach 调试。但 CI、`release:check`、`test:e2e`、`test:package-smoke`、`test:fresh-install` **绝不能**设置它——它们依赖框架在结束时杀进程并在下次运行时复用端口。残留实例的清理方式是 `pkill -f 'remote-debugging-port=<port>'`。

Sources: [run.mjs](../../apps/electron/e2e/run.mjs#L34-L46), [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L93-L100)

## release:check：8 道门的串行执行

`release:check` 是一个约百行的 Node 脚本，核心就是一个 `GATES` 数组加一次 `forEach`。每道门是一次 `spawnSync`，`stdio: 'inherit'` 让输出直接进终端，`env` 字段做门级别的环境注入（第 4 与第 8 道门注入 `FINAGENT_AGENT_PROVIDER=local`）。脚本在末尾用失败计数决定退出码。

Sources: [release-check.mjs](../../scripts/release-check.mjs#L24-L108)

```mermaid
flowchart TD
  G1["1 单元/集成测试<br/>bun test"] --> G2["2 类型检查<br/>bun run typecheck"]
  G2 --> G3["3 构建<br/>bun run build"]
  G3 --> G4["4 Electron E2E<br/>FINAGENT_AGENT_PROVIDER=local"]
  G4 --> G5["5 打包 DMG + 校验和<br/>bun run release:package"]
  G5 --> G6["6 打包应用冒烟"]
  G6 --> G7["7 全新安装 E2E<br/>打包产物"]
  G7 --> G8["8 V5 E2E<br/>discover/import/automation/outcome"]
  G8 --> R{"failures === 0 ?"}
  R -- 是 --> OK["release:check PASSED"]
  R -- 否 --> BAD["NOT RELEASEABLE<br/>exit 1"]
```

| # | 门 | 命令 | 工作目录 | 额外环境 |
|---|---|---|---|---|
| 1 | unit/integration tests | `bun test` | 仓库根 | — |
| 2 | typecheck | `bun run typecheck` | 仓库根 | — |
| 3 | build | `bun run build` | 仓库根 | — |
| 4 | electron e2e | `bun run test:e2e` | `apps/electron` | `FINAGENT_AGENT_PROVIDER=local` |
| 5 | package | `bun run release:package` | 仓库根 | — |
| 6 | packaged smoke | `bun run test:package-smoke` | `apps/electron` | — |
| 7 | fresh-install e2e | `bun run test:fresh-install` | `apps/electron` | — |
| 8 | v5 e2e | `bun run test:v5` | `apps/electron` | `FINAGENT_AGENT_PROVIDER=local` |

Sources: [release-check.mjs](../../scripts/release-check.mjs#L24-L75)

这个顺序不是随意的：**第 5 道门是第 6、7 道门的前置条件**——`test:package-smoke` 与 `test:fresh-install` 都直接 spawn `dist/electron` 下的 `Folio.app`，若打包未产出就会立刻报"找不到产物"。因此排查红门时应始终从上往下看：第 1 或第 2 道门红时，后面所有 E2E 的失败都是噪音。

Sources: [package-smoke.mjs](../../apps/electron/e2e/package-smoke.mjs#L1-L10), [fresh-install.mjs](../../apps/electron/e2e/fresh-install.mjs#L110-L113)

代码考古上有一处**注释与实现的偏差**值得记录，因为它直接影响你对输出的解读：文件头注释声称"按顺序执行 6 道门"且"在第一个失败的门就退出"，但实际上 `GATES` 有 8 项（多出 `fresh-install` 与 `v5`），并且 `forEach` **不会**提前 return——所有门都会跑完，失败数被累计后才在末尾统一退出。好处是单次运行能拿到完整的失败地图；代价是当第 1 道门就红时，后续耗时数分钟的门仍会白白跑一遍。

Sources: [release-check.mjs](../../scripts/release-check.mjs#L1-L14), [release-check.mjs](../../scripts/release-check.mjs#L77-L106)

同样地，`docs/release-gates.zh-CN.md` 的"质量门槛"表列出了交互审计与提供商冒烟，但 `release:check` 并没有跑 `test:interactions` 与 `test:skills-interactions`。这意味着**交互契约扫描是需要单独手动执行的补充门禁**，`release:check` 全绿并不代表按钮契约已被验证。

Sources: [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L102-L114), [apps/electron/package.json](../../apps/electron/package.json#L19-L20)

## 打包与签名：release:package 的四步

打包脚本按四步推进：先跑完整 `bun run build`（包 + 渲染进程 + preload + 主进程），再单独 bundle 两个 Pi 扩展（它们通过 `extraResources` 进入产物），随后调用 `package:builder`，最后把 DMG 与 `SHA256SUMS.txt` 暂存到 `dist/release/`。

Sources: [release-package.mjs](../../scripts/release-package.mjs#L1-L30)

签名是**由环境变量隐式开启**的：只有 `APPLE_CERTIFICATE_BASE64` 与 `APPLE_CERT_PASSWORD` 同时存在时才会注入 `CSC_LINK` / `CSC_KEY_PASSWORD` 并追加 `--config.mac.identity=`（覆盖 `package.json` 里写死的 `identity: null`）。否则保持未签名构建——这与门禁文档中"无 Apple 凭证 → 未签名 internal 构建，标记为 NOT RELEASEABLE"的策略一一对应。

Sources: [release-package.mjs](../../scripts/release-package.mjs#L48-L62), [apps/electron/package.json](../../apps/electron/package.json#L76-L83)

构建身份通过 `extraMetadata` 烘焙进产物：`FINAGENT_BUILD_SHA` → `folio.buildSha`，`FINAGENT_CHANNEL` → `folio.channel`。这样运行时（如 About 视图）读取的是打包后的 `package.json`，无需依赖构建期环境变量残留。仓库当前声明的通道是 `beta`。

Sources: [release-package.mjs](../../scripts/release-package.mjs#L64-L71), [apps/electron/package.json](../../apps/electron/package.json#L6-L8)

校验和采用 `shasum -a 256` 的原生输出格式（裸文件名 + 两空格分隔），因此 `dist/release/SHA256SUMS.txt` 可以在该目录下直接用 `shasum -a 256 -c SHA256SUMS.txt` 验证——CI 的 "Verify checksums" 步骤正是这么做的。若 `electron-builder` 没产出任何 `.dmg`，脚本会显式失败而不是静默通过。

Sources: [release-package.mjs](../../scripts/release-package.mjs#L76-L98), [release.yml](../../.github/workflows/release.yml#L78-L80)

## PR CI：三道高信号检查

PR 工作流的设计意图写在文件头注释里：**只阻塞高信号检查，把全仓测试降级为提示**，把 live eval 与 Electron E2E 留给 nightly / release，避免贡献者 PR 被外部环境噪音卡住。Bun 版本被钉在 `1.4.2` 而非 `latest`，以防运行时漂移造成随机回归；`paths-ignore` 让纯文档改动不触发流水线；`concurrency` 用 `cancel-in-progress` 让同一 PR 的新提交顶掉旧运行。

Sources: [pr.yml](../../.github/workflows/pr.yml#L1-L26)

| Job | 触发条件 | 阻塞性 | 作用 |
|---|---|---|---|
| `Typecheck` | 始终 | 硬门禁 | `bun run typecheck`，超时 15 分钟 |
| `Focused tests` | 仅 PR | 硬门禁 | 只测被改动的工作区 |
| `Full unit tests (advisory)` | 仅 PR | `continue-on-error: true` | 全仓 `bun test --isolate`，失败仅提示 |
| `Full unit tests` | 仅 push 到 main | 硬门禁 | 全仓 `bun test --isolate` |
| `Secret scan` | 始终 | 硬门禁 | 正则扫描高信号密钥模式 |

Sources: [pr.yml](../../.github/workflows/pr.yml#L28-L148)

`Focused tests` 的实现值得细看：它用 `git diff --name-only` 拿到变更文件清单，再用 `awk -F/` 把路径折叠成工作区名（`packages/<name>` 或 `apps/electron`），最后对每个目标先**探测是否存在测试文件**（`*.test.ts` / `*.test.tsx` / `*.spec.ts` / `*.spec.tsx`），没有则显式打印 "skipping" 而非失败。这避免了"只改了 README 里的配置注释却要跑整套测试"的浪费。

Sources: [pr.yml](../../.github/workflows/pr.yml#L43-L89)

`Secret scan` 用 `grep -rIlE` 扫描 GitHub token、`sk-` 前缀、AWS access key、PEM 私钥头等高信号模式，并排除 `node_modules`、`docs`、测试文件与 `bun.lock`。关键细节是**命中时只打印文件名**，绝不把疑似密钥原文写进 Actions 日志——否则扫描器本身就成了泄露渠道。

Sources: [pr.yml](../../.github/workflows/pr.yml#L122-L148)

除自动化门禁外，还有一层**社会性门禁**：`CONTRIBUTING.md` 要求每个进入正式审核的 PR 附带可复现测试报告，明确列出环境（Bun 版本 + OS）、真实执行过的命令、pass/fail 数量、以及失败是否能在 `main` 上复现。"已测试""本地通过"这类描述不被接受，PR 模板里也预置了对应小节。

Sources: [CONTRIBUTING.md](../../CONTRIBUTING.md#L71-L112), [pull_request_template.md](../../.github/pull_request_template.md#L7-L40)

## 打标签后的发布流水线

`release.yml` 由 `v*` 标签触发，跑在 `macos-latest` 上，超时 60 分钟。它复刻了 `release:check` 的前半段（测试 → 类型检查 → 构建 → 隐藏式 E2E），但**不跑 `release:check` 本身**，而是接着走打包、冒烟、校验和验证、发布四步。

Sources: [release.yml](../../.github/workflows/release.yml#L1-L44)

其中 "Classify build" 一步决定了这次发布的身份：只有 `APPLE_CERTIFICATE_BASE64`、`APPLE_CERT_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` **五个**全部存在才判定为可发布（`internal=false`、`channel=beta`），否则降级为 `internal` 通道。该判断通过 `$GITHUB_OUTPUT` 传给后续步骤，最终决定 release notes 里写"Signed and notarized."还是"INTERNAL BUILD — NOT RELEASEABLE"。

Sources: [release.yml](../../.github/workflows/release.yml#L46-L61)

注意这里与 `release-package.mjs` 的判定**不完全对称**：打包脚本只看两个证书变量，而工作流分类看五个（含公证三件套）。因此只提供证书、不提供公证信息的构建，会被打成"签名版"但被标记为 internal——这是一个刻意保守的设计，方向是"宁可降级，不可误标"。

Sources: [release-package.mjs](../../scripts/release-package.mjs#L48-L50), [release.yml](../../.github/workflows/release.yml#L48-L55)

最终产物是 `dist/release/*.dmg` 与 `SHA256SUMS.txt`，通过 `softprops/action-gh-release` 附加到 GitHub Release。版本号与通道的权威来源仍是两个 `package.json`（根与 `apps/electron`），标签格式为 `vX.Y.Z-beta.N`。

Sources: [release.yml](../../.github/workflows/release.yml#L82-L99), [release-gates.zh-CN.md](../../docs/release-gates.zh-CN.md#L131-L137)

## 与评测 CI 的边界

评测流水线**不属于**本页的发布门槛：`eval-smoke` 已改为仅 `workflow_dispatch` 手动触发（注释说明旧的 PR 自动运行在产生重复失败通知），`eval-nightly` 按 cron `17 3 * * *` 每日跑一次全量 live 评测，且明确"不作为 PR/push 门禁"，因为它消耗 API 额度并受真实行情波动影响。评测相关的数据集、评测器与门槛策略属于评测体系页面，本页只需记住：**`release:check` 全绿不包含任何 live eval 结论**。

Sources: [eval-smoke.yml](../../.github/workflows/eval-smoke.yml#L1-L12), [eval-nightly.yml](../../.github/workflows/eval-nightly.yml#L1-L20)

如需了解评测门槛与夜间策略，见 [评测 CI 策略：Fixture 门槛与夜间全量运行](22-ping-ce-ci-ce-lue-fixture-men-jian-yu-ye-jian-quan-liang-yun-xing.md)。

## 排障速查

下表汇总了跑门槛时最常见的失败形态与定位方式，全部源自脚本中的显式分支。

| 症状 | 根因 | 处置 |
|---|---|---|
| `Electron binary not found:` + 硬编码 `.bun/electron@39.8.9/...` 路径 | `run.mjs` 使用硬编码 Electron 路径，Electron 版本升级后失效 | 用 `electron-harness.mjs` 的 `ELECTRON_BINARY` 环境变量覆盖，或重建依赖 |
| CDP 端口连上了旧实例 / 测试结果诡异 | 中断的旧运行仍占用固定端口（如 9333） | `pkill -f 'remote-debugging-port=9333'` 后重跑 |
| 测试结束后桌面仍有隐藏窗口 | 设置了 `FINAGENT_E2E_KEEP_OPEN=1` | 按框架打印的端口 `pkill`，并确保自动化环境不设置该标志 |
| `Packaged app not found:` | 未先打包，或打包产物在非 `mac-arm64` 目录 | 先 `bun run package`，注意 `fresh-install.mjs` 硬编码 arm64 路径 |
| `electron-builder produced no .dmg` | 打包配置或签名失败导致无产物 | 查看 `dist/electron/` 实际输出与 `electron-builder` 日志 |
| `release:check` 第 1 道门红后仍有大量 E2E 失败 | 门禁不提前退出，失败被累计 | 先修第 1/2 道门，忽略下游噪音 |
| 根级 `typecheck` 绿但某包类型报错 | 该包未声明 `typecheck` 脚本，被 `--filter` 跳过 | 在包目录执行 `bunx tsc --noEmit` |
| Focused tests 打印 `has no detected test files; skipping.` | 变更落在无测试文件的工作区 | 属预期行为；请人工补充验证证据 |

Sources: [run.mjs](../../apps/electron/e2e/run.mjs#L26-L33), [run.mjs](../../apps/electron/e2e/run.mjs#L86-L106), [electron-harness.mjs](../../apps/electron/e2e/electron-harness.mjs#L34-L56), [fresh-install.mjs](../../apps/electron/e2e/fresh-install.mjs#L28-L31), [release-package.mjs](../../scripts/release-package.mjs#L78-L82), [release-check.mjs](../../scripts/release-check.mjs#L77-L100), [pr.yml](../../.github/workflows/pr.yml#L80-L89)

## 建议的下一步

如果你已经能够在本地完整复现"按包测试 → 仓库级 typecheck → 隐藏式 E2E → release:check"这条链路，接下来最有价值的两个方向是：先读 [仓库结构与包边界：core、shared、ui 与 Electron 的分层职责](3-cang-ku-jie-gou-yu-bao-bian-jie-core-shared-ui-yu-electron-de-fen-ceng-zhi-ze.md) 弄清楚每道门为什么落在那个工作区；再读 [数据源与模型凭据配置：Longbridge CLI、行情提供方与 LLM 接入](5-shu-ju-yuan-yu-mo-xing-ping-ju-pei-zhi-longbridge-cli-xing-qing-ti-gong-fang-yu-llm-jie-ru.md)，因为 E2E 与 launch 时的大量失败最终都指向凭据与 provider 接线。若你关心隐藏窗口背后的运行时机制，可继续 [流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md) 理解黄金路径中"agent 流式回答"这一步在协议层意味着什么。