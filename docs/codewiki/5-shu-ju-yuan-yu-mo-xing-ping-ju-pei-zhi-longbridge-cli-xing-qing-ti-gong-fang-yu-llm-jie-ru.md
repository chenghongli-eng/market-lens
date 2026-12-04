Folio 自身不生产行情，也不自带大模型。它把判断力建立在外部的**行情数据源**和**模型提供方**之上，而这一页只回答一件具体的事：如何把这些外部依赖接通，以及密钥在接通的过程中被放在哪里。理解这一点之后，你才能解释为什么「行情卡片有数字、Agent 却回答不了问题」，或者为什么新闻页会写着「Longbridge CLI 未安装」。

配置体系的核心约束只有一句：**机密内容（API 密钥、Longbridge 令牌）与非机密设置（端点、区域、启用开关、路由角色）走两条完全不同的落盘通道**，前者只有主进程能读，渲染进程永远只看得到元数据。

Sources: [README.zh-CN.md](../../README.zh-CN.md#L28)

## 两条通道：加密凭据 vs 非机密设置

在动手点任何按钮之前，先建立这个心智模型。Folio 的主进程里存在两个互不重叠的存储：`CredentialStore` 负责**机密**，`ConnectionStore` 负责**设置**。二者的分隔不是约定，而是代码里显式的类型与白名单——「端点」属于设置，「端点的 userinfo」属于机密，后者在写盘前就被抹掉。

```mermaid
flowchart LR
  subgraph renderer["渲染进程（Settings 界面）"]
    A["Connections 连接卡"]
    B["Models 凭据表单"]
  end
  subgraph main["主进程"]
    C["ConnectionStore<br/>connections.json<br/>非机密设置"]
    D["CredentialStore<br/>credentials.json<br/>safeStorage 加密"]
    E["ProviderRouter<br/>行情主备链"]
    F["Pi 运行时子进程"]
  end
  A -->|"connections:*"| C
  A -->|"setConfig + apiKey"| D
  B -->|"llm:setCredential"| D
  C -->|"routing / enabled 门控"| E
  D -->|"financial:massive"| E
  D -->|"FINAGENT_PROVIDER_OVERRIDES"| F
```

上图的每条箭头都能在 IPC 白名单里找到对应的通道名：`connections:list / connect / cancelConnect / disconnect / test / setConfig / coverage` 与 `llm:getProviders / listCredentials / setCredential / removeCredential / setCustomProvider / removeCustomProvider / testProvider`。所有处理程序都用统一的 `{ ok, data | error }` 信封返回，渲染进程拿不到任何密钥明文。

Sources: [index.ts](../../apps/electron/src/main/index.ts#L292-L310), [index.ts](../../apps/electron/src/main/index.ts#L430-L460)

## CredentialStore：密钥的唯一归宿

凭据库落在 `<userData>/credentials.json`，由主进程在启动时构造，传入的正是该路径。写入路径有两个强制性质值得初学者记住：**加密失败即拒绝写入**，以及**写入是串行且原子的**。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L332), [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L43-L58)

`encrypt()` 只要检测到系统不支持 safeStorage，就直接抛错 `Secure credential storage is unavailable on this system`，绝不退化成明文落盘；加密成功的密文带 `v1:` 前缀后以 base64 存储。`decrypt()` 同时兼容一个历史前缀 `plain:`（base64 明文），这意味着读取侧对旧数据更宽容，而写入侧始终只生产加密格式。仓库里的单元测试专门锁住了这两条性质：不会持久化明文，且在安全存储不可用时拒绝写入。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L205-L220), [credentialStore.test.ts](../../apps/electron/src/main/credentialStore.test.ts#L54-L120)

并发安全由一条 `mutationQueue` 承担：每次变更都是「clone 缓存 → 修改 → 写 tmp 文件 → rename 覆盖」，rename 失败时清理 tmp 并保留旧文件与旧缓存。这就是为什么两个几乎同时保存的 API 密钥不会互相覆盖。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L155-L200), [credentialStore.test.ts](../../apps/electron/src/main/credentialStore.test.ts#L121-L140)

渲染进程能拿到的只有 `CredentialInfo` 元数据（`provider`、`configured`、`updatedAt`、`custom`）。内置提供方与自定义提供方共用同一张凭据表，靠命名约定区分：自定义提供方的密钥以 `custom:<name>` 作为键，配置本体则存在 `customProviders` 记录里。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L84-L150)

最后是一层「兜底脱敏」。任何可能进入日志、错误消息或追踪的字符串，都会经 `redactSecrets` 处理，抹掉 `sk-`/`rk-`/`pk-`/`ak-` 形态的密钥、JSON 里的 `apiKey` 字段以及 JWT 形态的长串；连接与健康相关的错误消息在返回给界面前统一过这一层。

Sources: [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L35-L41), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2098-L2112)

## ConnectionStore：连接状态、非机密设置与路由

连接层把所有提供方抽象成同一种状态形状 `ConnectionState`，字段只有 `providerId`、`status`、`lastCheck`、`connectedAt` 与可选的 `error`。`status` 的取值域是七个值的联合类型，这张映射表几乎决定了你在界面上看到的所有文案。

| 状态 | 含义 | 典型触发原因 |
|---|---|---|
| `not-installed` | CLI 不存在 | 探测 `longbridge --version` 返回 ENOENT |
| `not-connected` | 未连接 | 没有令牌，或用户主动断开 |
| `connecting` | 授权中 | 设备流登录进行中 |
| `connected` | 已连接 | 令牌有效且权限完整 |
| `permission-limited` | 权限受限 | 令牌有效但某些市场仅有延迟行情 |
| `expired` | 已过期 | 令牌状态非 `valid` |
| `error` | 出错 | status/check 命令失败或登录超时 |

Sources: [provider.ts](../../packages/core/src/provider.ts#L43-L57), [connection.ts](../../packages/shared/src/providers/connection.ts#L38-L56)

设置写入受白名单保护：`setConfig` 只复制 `enabled`、`endpoint`、`region` 三个字段，即使调用方（或未来某个不严谨的调用点）传入 `apiKey`，它也不会被持久化。端点还会额外经过 `sanitizeEndpoint`，把 `scheme://user:pass@host` 中的 userinfo 替换为 `[REDACTED]@`；读取时再做一次惰性清洗，因此旧版本遗留的明文 userinfo 也不会被展示。

Sources: [connection.ts](../../packages/shared/src/providers/connection.ts#L4-L16), [connection.ts](../../packages/shared/src/providers/connection.ts#L106-L134)

路由是这份文件里唯一「跨提供方」的设置，形态就是主/备两个 id。`setRouting` 与 `update` 共用一把按文件路径取键的写锁，避免读改写竞态；每次成功写入后，订阅者会被通知，主进程借此把 `connections:changed` 推送回渲染进程——所以连接卡的状态会自己刷新，不需要轮询。

Sources: [connection.ts](../../packages/shared/src/providers/connection.ts#L92-L152), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2556-L2562)

## 第一步：接通 Longbridge CLI（设备授权）

Folio **不随附** Longbridge CLI，这是一个由用户自行安装的依赖；官方提供脚本、Homebrew 与手动下载三种方式。CLI 缺失时，Folio 不会静默失败，而是把连接状态标为 `not-installed` 并在卡片上给出「安装 / 设置」按钮，指向官方安装文档——注意代码里硬编码的是文档 URL，**渲染进程绝不会执行 `curl | sh`**。

Sources: [longbridge-skill-setup.zh-CN.md](../../docs/longbridge-skill-setup.zh-CN.md#L1-L45), [ConnectionCard.tsx](../../packages/ui/src/components/settings/ConnectionCard.tsx#L21-L21), [health.ts](../../packages/shared/src/providers/longbridge/health.ts#L58-L66)

安装完成后，点击「连接」触发的是 RFC 8628 设备授权流：主进程 spawn `longbridge auth login --format json`，从 stdout 中提取 `verification_uri`，用 `shell.openExternal` 打开浏览器，然后每 3 秒轮询 `auth status --format json`，直到 `token.status === 'valid'`、超过 180 秒或用户取消。整个流程中渲染进程只发出一次 IPC 请求，之后全靠推送。

```mermaid
sequenceDiagram
  participant U as 用户
  participant UI as Settings 连接卡
  participant K as 主进程 Kernel
  participant CLI as longbridge CLI
  participant B as 浏览器
  UI->>K: connections:connect {providerId: longbridge}
  K->>CLI: spawn auth login --format json
  CLI-->>K: verification_uri
  K->>B: shell.openExternal(uri)
  K-->>UI: {status: connecting, verificationUrl}
  UI-->>U: 等待授权…
  loop 每 3000ms，最长 180000ms
    K->>CLI: auth status --format json
    CLI-->>K: token.status
  end
  K->>K: 写入 connected / error(LOGIN_TIMEOUT)
  K-->>UI: 推送 connections:changed
```

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1856-L1934), [auth.ts](../../packages/shared/src/providers/longbridge/auth.ts#L127-L160)

`verification_uri` 的提取是防御式解析：先尝试把 stdout 中的第一个 JSON 对象解出来并检查 `verification_uri` / `verification_uri_complete` / `verification_url` / `url` 四个键，都失败时退回匹配任意 `http(s)://` URL。这条设计说明 CLI 的输出格式可能漂移，而适配层不允许因此崩掉。

Sources: [auth.ts](../../packages/shared/src/providers/longbridge/auth.ts#L81-L91)

断开连接则相反地简单：`longbridge auth logout` 清除已存令牌。主进程里已有一个登录在进行时会拒绝第二个请求（`LOGIN_IN_PROGRESS`），也支持显式取消。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1940-L1970), [auth.ts](../../packages/shared/src/providers/longbridge/auth.ts#L161-L163)

## 权限不是布尔值：quote_level 到权限矩阵

初学者最容易误解的一点：Longbridge 连接成功不等于「所有市场的实时行情都可用」。CLI 返回的 `quote_level` 是一串以分号分隔、带市场前缀的授权条目，Folio 会把它翻译成 `ProviderPermission[]`。

| 前缀（示例） | 归一化市场 | 权限标签 |
|---|---|---|
| `SH` / `SZ` | CN | China A-shares（`Mainland`） |
| `HK` | HK | Hong Kong |
| `US` | US | United States |
| `SG` | SG | Singapore |
| 未知前缀 | — | 原样透传，`granted: false` |

判定实时性的规则是把条目的最后一段与 `Delay` / `LV0` 比较：等于其中之一即视为**延迟但已授权**，于是标签追加 `(delayed)`；只要存在任一已知市场是延迟的，整个连接就被降级为 `permission-limited`。未知前缀绝不会被「猜」成某个市场，而是以原始标签透传——不虚构，是这一层的基本原则。

Sources: [health.ts](../../packages/shared/src/providers/longbridge/health.ts#L68-L150), [longbridge-auth.zh-CN.md](../../docs/longbridge-auth.zh-CN.md#L53-L60)

健康探测本身是廉价的：先跑 `--version` 判断是否安装，再跑 `auth status` 推导状态、账户标识、区域与权限。结果有 15 秒缓存，连接/断开后清空。探测出的权限会在连接卡上以 `US ✓ · Hong Kong (delayed) ✓` 这样的摘要串展示，让「能用但有折扣」这件事当场可见。

Sources: [health.ts](../../packages/shared/src/providers/longbridge/health.ts#L210-L259), [connections.ts](../../packages/ui/src/client/connections.ts#L316-L324)

## 第二步：选择行情数据源与主备路由

Folio 在启动时向注册表登记四个提供方，顺序固定；重复 id 会立即抛错，这是编程错误而非运行时状况。

| 注册顺序 | 提供方 id | 类型 | 凭据方式 | 数据时效 | 配额 |
|---|---|---|---|---|---|
| 1 | `longbridge` | 金融数据 | 设备授权（CLI 令牌） | 实时 | 由账户权限决定 |
| 2 | `longbridge` | 券商账户 | 同上 | 组合类能力 | — |
| 3 | `massive`（原 Polygon） | 金融数据 | API 密钥（BYOK） | 日终（免费档） | 5 次/分钟 |
| 4 | `yahoo` | 金融数据 | 无 | 延迟 | — |

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L344-L368), [registry.ts](../../packages/shared/src/providers/registry.ts#L1-L25), [router.ts](../../packages/shared/src/providers/router.ts#L478-L500)

默认路由是 `primary: longbridge`、`fallback: massive`。但实际候选链比这两个 id 更长：路由器会在主备之后追加**所有支持该能力但尚未入链的已注册提供方**，按注册顺序排列。这就是为什么 Longbridge 未安装时，美股报价仍然能出数——主备都失败后，无密钥的 Yahoo 作为最后兜底被调用，并在界面上如实标注「Yahoo Finance · Delayed」。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L212-L213), [router.ts](../../packages/shared/src/providers/router.ts#L215-L234)

Massive 是唯一「可配置」的提供方，卡片上会出现密钥、端点、区域三个字段。它的凭据在凭据库里使用固定 id `financial:massive`：写入时 `setProviderConfig` 收到 `apiKey` 就存入 CredentialStore，随后按需清空该适配器的缓存；而如果对非 Massive 提供方传 `apiKey`，主进程会直接拒绝（`CONFIG_UNSUPPORTED`），因为 Longbridge 用的是 CLI 令牌而非密钥。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2012-L2035), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L212)

端点字段有一条硬约束：**必须 https://**，否则 `INVALID_ARGUMENT`。这既防止明文传输，也防止把本地 http 代理当生产端点。路由角色的切换（「设为主数据源」/「设为备用数据源」）不是单纯写字段，而是会重排主备：把某提供方设为主源时，它原来的位置与对方互换，从而保证主备两个 id 始终不重复。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2030-L2055)

「测试连接」对不同提供方走不同路径：Longbridge 用 `longbridge check --format json` 并检查 token 有效性与区域连通性，结果再映射成 `diagnostic`（`healthy` / `partial-failure` / `missing-credential` / `unhealthy`）；其余金融数据提供方则实打实地跑一次 `market.quote`（`AAPL.US`，10 秒超时），成功即视为生产路径可用。这意味着「测试通过」是真实取数成功，而不是握手成功。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1971-L2010), [auth.ts](../../packages/shared/src/providers/longbridge/auth.ts#L175-L213)

## 第三步：接入 LLM 模型

模型侧的配置入口是「设置 → 模型」，它做三件事：展示提供方状态、管理凭据、登记自定义的 OpenAI 兼容提供方。状态判定规则很直白——**运行时注册表里有模型**且**凭据库里存在对应密钥**（或该提供方不需要密钥）为 `connected`；有模型但没密钥为 `missing_credential`；凭据存在但运行时没这个提供方，则单独列出并提示它与运行时注册表不一致。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1042-L1096), [ModelsTab.tsx](../../packages/ui/src/components/settings/ModelsTab.tsx#L206-L235)

保存密钥的动作会连带重启 Pi 子进程，因为扩展是在 Pi 启动时注册提供方的——签名注释写得很明确：「The extension registers providers at Pi startup — respawn to pick up」。重启只影响运行时进程，会话数据不受影响。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1101-L1116), [architecture.zh-CN.md](../../docs/architecture.zh-CN.md#L231-L232)

密钥之所以能被 Pi 读到，靠的是一次**受控的进程级传递**，而不是让 Pi 去翻 Folio 的凭据库：

```mermaid
flowchart TD
  S["llm:setCredential<br/>provider + apiKey"] --> X["safeStorage 加密<br/>写入 credentials.json"]
  X --> R["requireLlm().restart()"]
  R --> E["buildRuntimeEnv()<br/>读取凭据 + 自定义提供方"]
  E --> O["FINAGENT_PROVIDER_OVERRIDES<br/>JSON: provider/baseUrl/apiKey/api/models"]
  O --> P["spawn Pi 子进程"]
  P --> G["finagent 扩展<br/>agent.registerProvider(provider, config)"]
  G --> L["llm:getProviders<br/>注册表 ∩ 凭据 → 状态徽标"]
```

`buildRuntimeEnv` 组装的覆盖项来自三处：`ANTHROPIC_BASE_URL`（仅当用户显式设置时才生效）、每个自定义提供方（含 baseUrl、apiKey、api、models），以及每个已存密钥的内置提供方。同一个环境里还会注入 `FINAGENT_SKILLS_DIR` 与 `FINAGENT_PRIVACY_LEVEL`，后者决定工具输出的隐私级别。扩展侧解析这段 JSON 后逐个 `registerProvider`，因此 Folio 的自有配置**从不写入用户的全局 Pi 配置**。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2626-L2666), [index.ts](../../packages/pi-extension/src/index.ts#L160-L214)

自定义提供方适合接入任何兼容 OpenAI Chat Completions 协议的服务。表单要求至少一个模型才会落盘（否则 `INVALID_ARGUMENT`），`api` 缺省为 `openai-completions`；`baseUrl` 与 `displayName` 必填。凭据以 `custom:<name>` 为键单独加密存储，删除提供方时记录与密钥一并清除。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1117-L1137), [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L135-L150)

如果 Pi 启动时缺少必需的环境变量，错误不会被吞掉：`requiredEnvKeys`（来自 `FINAGENT_LLM_ENV_KEYS`）会在 spawn 之前逐个检查，缺失则抛出 `PI_LLM_ENV_MISSING`，并提示去 shell、`.env.local` 或 `FINAGENT_ENV_FILE` 里补上。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L462-L478)

## 开发态旁路：环境变量与 .env

除了界面配置，Folio 还留了一组仅用于开发与调试的环境变量。启动时 `loadFinagentEnv` 会按 `runtimeRoot` → `appRoot` 的顺序读取 `.env` 与 `.env.local`，**已存在的 shell 环境变量优先**，不会被文件覆盖；`FINAGENT_ENV_FILE` 可指定单一文件来替代默认搜索。

Sources: [index.ts](../../apps/electron/src/main/index.ts#L21-L24), [loadEnv.ts](../../apps/electron/src/main/loadEnv.ts#L9-L35)

| 变量 | 作用 | 影响范围 |
|---|---|---|
| `FINAGENT_ENV_FILE` | 指定唯一的 env 文件 | 开发启动 |
| `ANTHROPIC_BASE_URL` | Anthropic 兼容网关地址（opt-in） | LLM 接入 |
| `FINAGENT_PROVIDER_OVERRIDES` | 提供方覆盖的 JSON 数组（一般由主进程自动生成，也可手工注入做 e2e） | LLM 接入 |
| `FINAGENT_LLM_ENV_KEYS` | 逗号分隔的必需环境变量名，缺失则拒绝启动 Pi | LLM 接入 |
| `FINAGENT_AGENT_PROVIDER` | `local` 走本地合成器，否则 `pi-runtime` | Agent 运行时 |
| `FINAGENT_DEMO_DATA` | 设为 `1` 时开启离线示例数据兜底 | 行情数据 |
| `FINAGENT_USER_DATA_DIR` | 覆盖 userData 路径（凭据与连接配置随之迁移） | 全部配置 |

Sources: [loadEnv.ts](../../apps/electron/src/main/loadEnv.ts#L9-L24), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2626-L2660), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2752-L2772), [index.ts](../../apps/electron/src/main/index.ts#L19-L23)

需要注意 `FINAGENT_AGENT_PROVIDER=local` 的语义：它把研究综合与风险摘要切到本地实现，因此 LLM 控制面会不可用。这不是「模型坏了」，而是当前进程压根没接模型。

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1005-L1012), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L405-L415)

## 验证清单：怎么确认接线成功

配置是分层的，验证也应该分层。下图是最省时间的推进顺序——每一步的失败原因都是唯一的，排除了上层就可以锁定下层。

```mermaid
flowchart TD
  A["安装 longbridge CLI<br/>longbridge --version"] --> B{"连接卡状态"}
  B -->|not-installed| A
  B -->|not-connected / expired| C["点击连接，完成设备授权"]
  C --> D["测试连接 → connected / permission-limited"]
  B -->|connected| D
  D --> E["设置 → 模型：填 API 密钥并测试"]
  E --> F["健康检查 health:check"]
  F --> G["行情：AAPL.US 报价是否带来源标注"]
  G --> H["Agent：发一个需要模型的问题"]
```

三个可以直接观测的判定点：连接卡的状态点颜色（`connected` 绿、`permission-limited` 蓝、`error` 红）；「测试」按钮返回的摘要串；以及 `health:check` 返回的四项结构——`ai`（是否选中模型）、`marketData`（真实跑一次 `market.quote`）、`skills`、`agentRuntime`。任何一项失败都带独立的错误码，而不是一句笼统的「配置有误」。

Sources: [ConnectionCard.tsx](../../packages/ui/src/components/settings/ConnectionCard.tsx#L33-L60), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L1728-L1780), [connections.ts](../../packages/ui/src/components/settings/ConnectionsCenter.tsx#L26-L70)

## 故障排查速查表

| 现象 | 最可能的原因 | 处理方式 |
|---|---|---|
| 新闻 / 财报页显示「不可用」 | CLI 未安装或未授权 | 先 `longbridge --version`，再走设备授权；界面不会伪造数据 |
| 报价有数但标注 Delayed | 免费档或 Longbridge 仅延迟权限 | 属正常行为，`permission-limited` 已如实反映 |
| 保存密钥报 `Secure credential storage is unavailable` | 系统不支持 safeStorage（常见于无密钥环的 Linux） | 这是刻意的拒绝写入，不会降级为明文 |
| 模型页显示 `missing_credential` | 密钥未存或已被移除 | 在「设置 → 模型」重新填入并测试 |
| 模型页显示「已配置但不在运行时注册表」 | 提供方 id 与 Pi 注册表不一致 | 检查自定义提供方的 `name` 与运行时是否对得上 |
| Pi 启动报 `PI_LLM_ENV_MISSING` | `FINAGENT_LLM_ENV_KEYS` 声明的变量缺失 | 补全 shell 环境或 `.env.local` |
| 端点保存被拒 | 非 `https://` 开头 | 改用 HTTPS 端点 |
| 对 Longbridge 传 API 密钥被拒 | 该提供方使用 CLI 令牌而非密钥 | 走设备授权，不要走 BYOK |

Sources: [errors.ts](../../packages/longbridge-tools/src/errors.ts#L1-L25), [executor.ts](../../packages/longbridge-tools/src/executor.ts#L44-L73), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2012-L2035), [credentialStore.ts](../../apps/electron/src/main/credentialStore.ts#L205-L210)

## 阅读下一步

你已经知道「点哪里、密钥去哪、失败长什么样」。接下来两条主线会把这些配置背后的机制讲透：想理解主备切换、熔断与缓存如何在这条链路上生效，请读 [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md)；想知道配置接通后数据如何流向界面与 Agent，请读 [行情数据服务与工作区上下文共享](13-xing-qing-shu-ju-fu-wu-yu-gong-zuo-qu-shang-xia-wen-gong-xiang.md)。若你更关心「密钥为什么只能在主进程」，[安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md) 会从 IPC 与命令注入两个方向展开；而要理解 Pi 子进程本身，请从 [Pi Runtime 适配层：JSONL/stdio 传输与事件形态转换](7-pi-runtime-gua-pei-ceng-jsonl-stdio-chuan-shu-yu-shi-jian-xing-tai-zhuan-huan.md) 开始。