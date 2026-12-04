Folio 是本地优先的桌面应用，这意味着它同时持有三类高风险资产：**用户钱包之外的敏感数据**（API 密钥、券商会话）、**操作系统能力**（子进程、文件系统、浏览器外部跳转）以及**不可信的输入源**（LLM 输出、新闻正文、用户粘贴的组合导入文本）。安全架构的全部设计都围绕一个判断展开——渲染进程不是信任边界，主进程才是唯一的裁决者。本页剖析三条边界的具体实现：「渲染进程 → 主进程」的 IPC 白名单、「磁盘 ↔ 内存」的凭据加密，以及「主进程 → 子进程」的命令注入防护。

需要先建立的前置概念：Electron 的三进程模型中，`renderer` 运行 Chromium 沙箱、`preload` 是唯一能被两侧同时引用的桥接脚本、`main` 拥有 Node 能力。Folio 把"能力授予"全部集中在 preload 的字面量通道名上，把"能力执行"全部集中在 main 的处理器里，两者之间只传递 `{ ok, data | error }` 信封。

Sources: [index.ts](../../apps/electron/src/main/index.ts#L43-L56), [index.ts](../../apps/electron/src/preload/index.ts#L195-L231)

## 三条边界的拓扑

下图展示三类资产如何被三条边界隔开。请注意渲染进程在任何路径上都无法直接触达 `fs`、数据库、Pi 子进程或 Longbridge CLI——所有箭头都必须经过主进程的守卫函数。

```mermaid
flowchart LR
  subgraph R["渲染进程（sandbox: true, nodeIntegration: false）"]
    UI["React 组件树"]
  end
  subgraph P["preload（contextIsolation: true）"]
    Bridge["window.electronAPI<br/>117 个 invoke 通道名（字面量）<br/>6 个推送订阅通道"]
  end
  subgraph M["主进程（裁决者）"]
    Guard["requireString / requireObject<br/>长度与枚举上限"]
    Envelope["toIpcResult 信封"]
    Host["AgentKernelHost"]
  end
  subgraph S["外部边界"]
    Keychain["safeStorage / OS 密钥库"]
    CLI["longbridge CLI（argv 数组，无 shell）"]
    Pi["Pi runtime（shell: false）"]
    Skills["SKILLS_DIR（realpath 校验）"]
  end
  UI --> Bridge --> Guard --> Envelope --> Host
  Host --> Keychain
  Host --> CLI
  Host --> Pi
  Host --> Skills
```

三条边界各自承担不同的失败模式：IPC 边界防的是**越权能力调用**，凭据边界防的是**静止数据泄露**，子进程边界防的是**参数逃逸导致任意命令执行**。

Sources: [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L227-L235), [index.ts](../../apps/electron/src/main/kernelHost.ts#L268-L275)

## 窗口与预加载桥：能力清单即白名单

窗口创建处只有四个属性，但缺一不可：`contextIsolation: true` 隔离 preload 与页面上下文，`nodeIntegration: false` 让页面拿不到 `require`，`sandbox: true` 把渲染进程关进 Chromium 沙箱，`preload` 指向编译产物 `index.cjs`。这四条决定了"即使渲染进程被 XSS 打穿，攻击面也只剩 preload 暴露的那张表"。

Sources: [index.ts](../../apps/electron/src/main/index.ts#L43-L56)

白名单的**机制**值得单独强调：通道名从不作为参数传递给主进程，而是在 preload 中以字面量写死在每个方法体内（`ipcRenderer.invoke('sessions:create', title)`）。渲染进程能控制的只有**载荷**，不能控制**目的地**。当前桥面共 117 个 `ipcRenderer.invoke` 通道与 6 个 `ipcRenderer.on` 推送订阅，主进程侧对应 116 + 1 个 `ipcMain.handle` 注册点（`app:about` 单独成文件）。

| 命名空间 | 典型通道 | 边界性质 |
| --- | --- | --- |
| `window:*` | `window:minimize` / `window:isMaximized` | 纯窗口控制，无数据 |
| `kernel:*` / `sessions:*` / `runs:*` | `kernel:hydrate`、`runs:start`、`runs:stream-replay` | 会话与运行控制面 |
| `market:*` / `longbridge:*` | `market:getQuote`、`longbridge:getStatus` | 只读行情（转 CLI） |
| `llm:*` | `llm:setCredential`、`llm:listCredentials` | **写入密钥 / 读回元数据** |
| `skills:*` | `skills:readResource` | 受路径校验的文件读取 |
| `openExternal` | 无命名空间前缀 | **唯一显式出站通道** |

推送方向同样受控：`agent:event` 与 `agent:stream` 只在 `attach(window)` 时绑定到那一个 `BrowserWindow`，且发送前检查 `isDestroyed()`；每个订阅方法都返回退订函数，避免监听器泄漏导致的重复投递。

Sources: [index.ts](../../apps/electron/src/preload/index.ts#L202-L231), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L501-L521)

## 主进程侧的三个契约：信封、守卫、上限

处理器之间共享三条不成文契约。**其一，异常永不穿越边界**：所有处理器把实现包进 `toIpcResult`，捕获后转成 `{ ok: false, error }`；`toIpcError` 在生成错误对象时立即调用 `redactSecrets`，并把脱敏后的消息推入主进程错误环形缓冲 `mainErrorLog`（诊断导出只带最近 20 条）。这意味着一条栈信息里混入的 `sk-...` 不可能顺着 `error.message` 回流到界面。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2709-L2750)

**其二，入参一律视为 `unknown`**。处理器签名普遍写成 `(event, input: unknown)`，随后用 `requireObject` / `requireString` 收窄；失败即抛 `INVALID_ARGUMENT`，由信封转成结构化错误，而不是让 `undefined` 传播到服务层。**其三，量级必须封顶**：`compare:build` 的证券数量上限为 4，热力图 `requestId` 长度上限 128 字符，评测设置的字符串字段在 `sanitizeSettings` 里被 `slice` 到 128 / 512。上限的作用不是安全隔离本身，而是阻止渲染进程用一次 IPC 触发无界的内存与渲染开销。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L255-L257), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L619-L640), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2783-L2795), [settings.ts](../../packages/shared/src/evaluation/settings.ts#L24-L49)

## 凭据：静止加密与单向流动

`CredentialStore` 是本项目里最"窄"的组件：一个文件、两种记录、三条 API。文件位于 `<userData>/credentials.json`，形如 `{ version: 1, credentials: { [provider]: { encrypted, updatedAt } }, customProviders: {...} }`；`encrypted` 字段的格式是 `v1:<base64(safeStorage.encryptString(plaintext))>`，由 Electron 调用操作系统密钥库（macOS Keychain / Windows DPAPI / Linux libsecret）完成实际加密。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L13-L31), [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L205-L218)

关键设计决策是**加密不可用即失败，绝不降级**：`encrypt()` 在 `safeStorage.isEncryptionAvailable()` 为假时直接抛错，因此一个缺少 keyring 的 Linux 环境不会悄悄写出明文文件——单元测试断言此时文件根本不存在（`ENOENT`）。`decrypt()` 仍保留一个 `plain:` 前缀分支以兼容历史记录，但仓库内已无任何写入方，新增密文只可能是 `v1:` 形态。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L205-L218), [credentialStore.test.ts](../../apps/electron/src/main/credentialStore.test.ts#L111-L118)

持久化层有两条不显眼但必要的保证。写入走 `writeFile(tmp) → rename()` 的原子替换，失败时 `unlink` 临时文件并**保持内存缓存不变**（测试验证旧值仍可读、新值未生效）；所有变更通过 `mutationQueue` 串行化，且每次都在 `structuredClone` 的副本上修改，避免并发 `setCredential` 互相覆盖——这与仓储层的写锁是同一类问题的两种解法。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L181-L203), [credentialStore.test.ts](../../apps/electron/src/main/credentialStore.test.ts#L121-L142)

流动方向的单向性是整套设计的目的：渲染进程只能"写入一次"，读回的永远是元数据。`listCredentials()` 返回 `CredentialInfo`（`provider` / `configured` / `updatedAt` / `custom`），不带任何密钥字段；`getCredential()` 只在主进程内部被调用。

| 凭据消费者 | 读取方式 | 用途 |
| --- | --- | --- |
| `buildRuntimeEnv` | `getCredential(provider)` + `listCustomProviders()` | 拼装 `FINAGENT_PROVIDER_OVERRIDES` 注入 Pi 子进程环境 |
| LangSmith 追踪 | `getCredential('langsmith')` | `LANGSMITH_PI_API_KEY`（仅在 `tracingEnabled` 为真时） |
| Langfuse | `getCredential('langfuse')` | 序列化后的 publicKey/secretKey |
| Massive 备用行情 | `getApiKey: () => getCredential(...)` | 提供方适配器回调 |
| `llm:setCredential` | 反向：`setCredential(provider, apiKey)` | 写入后立即 `restart()` 重启 Pi |

最后一行揭示了单向性的代价：凭据在 Pi **进程启动时**通过环境变量固化，因此任何密钥变更都必须重启子进程才能生效（会话状态不受影响）。这是一次有意识的取舍——用一次重启换取"密钥永不出现在 IPC 返回值和界面状态里"。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1097-L1137), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2625-L2675), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1187-L1219)

## 凭据外流的四个窄口

密钥本身被加密，但"与密钥相邻的字段"仍可能泄露。代码里有四处收窄，值得作为模式记忆。

**连接配置只复制白名单字段**：`ConnectionStore.setConfig` 显式构造 `{ enabled, endpoint, region }`，注释说明这正是为了在调用方传入 `apiKey` 时阻止意外持久化；`endpoint` 还要经过 `sanitizeEndpoint`，把 `https://user:pass@host` 的 userinfo 替换成 `[REDACTED]@`。同一个脱敏函数也应用在**读取路径**上，因为 issue #93 之前的文件可能已落盘明文 userinfo——这是"惰性修复"而非"迁移脚本"。

Sources: [connection.ts](../../packages/shared/src/providers/connection.ts#L12-L16), [connection.ts](../../packages/shared/src/providers/connection.ts#L106-L133)

**评测设置走枚举白名单**：`sanitizeSettings` 逐字段校验类型、裁剪长度、用 `isPrivacyLevel` 限定隐私等级取值，未识别字段被丢弃而非透传。**错误消息双套正则脱敏**：`redactSecrets`（主进程错误路径，覆盖 `sk-/rk-/pk-/ak-`、JSON `apiKey`、JWT）与 diagnostics 的 `redact`（导出路径，额外覆盖 AWS `AKIA`、Bearer、GitHub token、LangSmith `lsv2_`、长 base64 块），后者还定义 `REDACTION_POLICY` 文本随包导出，让用户知道脱敏规则。

Sources: [settings.ts](../../packages/shared/src/evaluation/settings.ts#L24-L49), [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L34-L41), [redact.ts](../../packages/shared/src/diagnostics/redact.ts#L1-L50)

**环境加载不覆盖真实环境**：`loadFinagentEnv` 先把 `process.env` 的键集合快照为 `shellEnv`，加载 `.env` / `.env.local` 时跳过已存在的键，并对变量名施加 `^[A-Za-z_][A-Za-z0-9_]*$` 约束。效果是"开发者 shell 里的显式变量永远优先于仓库内的 dotenv 文件"，避免一个被投毒的 `.env` 覆盖用户已注入的凭据。

Sources: [loadEnv.ts](../../apps/electron/src/main/loadEnv.ts#L9-L51)

## 命令注入：结构性防御优先于校验

Folio 需要调用 `longbridge` CLI 与 Pi runtime 两个外部可执行文件，两者的参数都部分源自 IPC 载荷。防线不是"转义拼接字符串"，而是**让拼接这一步根本不存在**。

| 层级 | 机制 | 证据 |
| --- | --- | --- |
| L1 传输 | argv 数组 + 无 shell | `execa('longbridge', args)`、`spawn('longbridge', args)`、Pi 启动 `shell: false` |
| L2 词汇表 | 每个工具内 `args` 的命令与选项字面量固定 | `['kline', symbol, '--period', period, '--format', 'json']` |
| L3 值校验 | 证券符号锚定正则 + 枚举白名单 + 数值化 | `^[A-Z0-9]{1,6}\.(US\|HK\|SG\|SH\|SZ\|HAS)$`、`KLINE_PERIODS`、`String(n)` |
| L4 唯一例外 | 仓库内仅一处同步 shell 调用，且参数为固定字面量 | `execSync('git rev-parse HEAD')` |

L1 是根本：`execa` 与 `node:child_process.spawn` 的数组形式直接构造 `execve` 的参数向量，空格、`;`、`$()`、`|` 都不再具有语法意义——它们只会成为某个 argv 元素的一部分。全仓库源码中不存在 `shell: true`，唯一使用字符串形式的 `execSync` 出现在 `currentGitSha()`，其命令不含任何变量插值。

Sources: [executor.ts](../../packages/longbridge-tools/src/executor.ts#L8-L22), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2757-L2767), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L481-L486), [experiment-service.ts](../../packages/shared/src/evaluation/experiment-service.ts#L197-L205)

L2 与 L3 是纵深：即使 argv 结构已免疫注入，错误的参数值仍会导致越权查询或 CLI 误解析。证券符号在 `validateSymbolOrThrow` 中被锚定正则校验（拒绝裸代码、未知市场、超长输入），`getKline` 的 `period` 在适配层用 `KLINE_PERIODS.includes()` 过滤——注意这一步发生在**最贴近 argv 的一跳**，因为 IPC 层只是做类型断言透传，真正的取值裁决留给适配器。

Sources: [validator.ts](../../packages/longbridge-tools/src/validator.ts#L1-L19), [adapter.ts](../../packages/shared/src/providers/longbridge/adapter.ts#L207-L232), [kline.ts](../../packages/longbridge-tools/src/tools/kline.ts#L16-L25)

一个有用的架构判断：L3 的目的是**语义正确**，不是**注入免疫**。`calc-index --fields` 的字段值经 `readStringArray` 过滤为字符串数组后 `join(',')` 传入，理论上可含任意字符；它之所以安全，是因为 L1 保证它只是一个 argv 元素。这也解释了为何新增 CLI 能力时必须同时满足两个条件：参数写成数组、值走白名单——前者防注入，后者防误用。

Sources: [reference.ts](../../packages/longbridge-tools/src/tools/reference.ts#L23-L31), [adapter.ts](../../packages/shared/src/providers/longbridge/adapter.ts#L263-L275)

## 路径穿越与出站 URL：同一种"归一化后比对"模式

技能资源读取是 IPC 对外暴露的文件读取面，因此有两份等价实现——主进程的 `SkillHub.readSkillResource` 与 Pi 扩展的 `read_skill_resource` 工具。两者采用同一套四步校验：拒绝绝对路径（`/` 与 `C:\` 两种形态）、拒绝包含 `..` 的路径段、`realpath` 解析真实路径（消解符号链接）、最后用**目录前缀比对**确认目标仍在技能根目录内。任何一步失败即抛错，不存在"降级为部分读取"的分支。

Sources: [index.ts](../../packages/skill-hub/src/index.ts#L237-L284), [skillResources.ts](../../packages/pi-extension/src/tools/skillResources.ts#L19-L48)

值得注意的是 `realpath(candidate).catch(() => candidate)` 的写法：文件不存在时回退到归一化路径，让"不存在的文件"以 `ENOENT` 失败，而不是因 `realpath` 抛错而把错误类型混淆。测试覆盖了 `../secret.txt`、`references/../../secret.txt` 以及符号链接逃逸三种攻击，且在无法创建符号链接的 Windows 主机上以**显式跳过并说明原因**的方式降级，而不是静默通过。

Sources: [index.v2.test.ts](../../packages/skill-hub/src/index.v2.test.ts#L101-L126)

出站 URL 则是同一模式的字符串版本：`openExternal` 处理器要求参数是字符串且匹配 `/^https?:\/\//i`，否则抛错，注释直接写明"never a shell"。这条通道被刻意设计为唯一出口——Longbridge 设备码登录流程中的 `verification_uri` 也复用它，同样经主进程转发，而不是在渲染进程里直接调 `window.open`。

Sources: [index.ts](../../apps/electron/src/main/index.ts#L571-L579), [auth.ts](../../packages/shared/src/providers/longbridge/auth.ts#L127-L158), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1890-L1895)

## 边界失效时的行为矩阵

安全设计的可评估性来自"失效时做什么"。Folio 的选择是**拒绝而非降级**，唯一的例外是符号链接测试的环境性跳过。

| 失效场景 | 系统行为 | 是否静默降级 |
| --- | --- | --- |
| `safeStorage` 不可用 | 抛错，不写文件 | 否 |
| 凭据文件写入失败 | 删临时文件，缓存保持旧值 | 否 |
| IPC 载荷类型错误 | `INVALID_ARGUMENT` 信封返回 | 否 |
| 证券符号格式非法 | `INVALID_SYMBOL`，请求不发出 | 否 |
| 技能资源逃逸目录 | 抛错，`realpath` 后前缀比对失败 | 否 |
| `openExternal` 非 http(s) | 抛错，不调用 `shell.openExternal` | 否 |
| 加密不可用环境的主机测试 | 符号链接用例显式跳过并说明原因 | 是（仅测试） |

这套矩阵的代价是"宽容度低"——例如没有 keyring 的 Linux 用户无法保存密钥。这是明确的取舍：把不可用的安全能力暴露为可见错误，比静默写入等价于明文的 base64 更符合本地优先应用的信任模型。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L52-L55), [credentialStore.test.ts](../../apps/electron/src/main/credentialStore.test.ts#L103-L118), [index.v2.test.ts](../../packages/skill-hub/src/index.v2.test.ts#L23-L40)

## 与其他边界相邻的职责

本页覆盖的是"进程与基础设施"的边界。两条相邻边界由目录中的其他页面负责，需要区分以免混淆：**提示注入的内容层防御**（围栏中性化、哨兵伪造检测、来源标记）属于 [引用追溯、论断校验与提示注入分层防御](18-yin-yong-zhui-su-lun-duan-xiao-yan-yu-ti-shi-zhu-ru-fen-ceng-fang-yu.md)；**渲染进程内的 HTML/Markdown 与链接安全**属于 [类型化回答块与流式 Markdown 的安全渲染](26-lei-xing-hua-hui-da-kuai-yu-liu-shi-markdown-de-an-quan-xuan-ran.md)。本页所说的"注入"始终指**操作系统命令注入**，与提示注入是两套完全不同的威胁模型。

若需理解这些守卫函数所保护的服务内部如何组装（例如行情请求如何最终落到 CLI 工具），可继续阅读 [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md) 与 [能力注册表：清单驱动的只读金融能力约定](11-neng-li-zhu-ce-biao-qing-dan-qu-dong-de-zhi-du-jin-rong-neng-li-yue-ding.md)。