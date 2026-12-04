本页拆解 Folio 与 Pi Agent 运行时之间的适配层：它如何把一个外部 CLI 进程包装成 `AgentRuntime`，如何在 stdio 之上用换行分隔的 JSON（JSONL）承载双向 RPC，以及如何把 Pi 私有的原子事件形态翻译成内核契约里的 `AgentEvent`。读者应已了解 Agent 内核的会话/运行/事件模型与本项目的分层包边界，本页只关注**适配层内部**的机制与不变量。

适配层由三个可独立测试的部件组成，各自职责边界清晰：传输层只负责帧与超时，映射层只负责形态，编排层只负责会话与提示。这种"两段式"切分（传输 + 纯映射）是整页的核心设计判断。

| 部件 | 文件 | 职责 | 有状态? |
|---|---|---|---|
| `PiRpcClient` | `packages/shared/src/agent/pi-rpc-client.ts` | 进程启停、JSONL 帧读写、请求关联、超时与工具护栏、诊断轨迹 | 是（进程 + 两套 pending 表） |
| `PiEventAdapter` | `packages/shared/src/agent/pi-event-adapter.ts` | Pi 原始事件 → `AgentEvent` 的纯映射 | 是（每次运行一个实例） |
| `PiRuntimeAdapter` | `packages/shared/src/agent/pi-runtime-adapter.ts` | `AgentRuntime` 实现：会话↔JSONL 文件、提示组装、降级重试、控制面 | 是（会话表 + 活动路径） |

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L101-L153), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L18-L38), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L73-L107)

## 一、边界契约：为什么必须把传输与形态分开

内核只认识 `AgentRuntime` 这一个接口：工具清单、会话准备、流式运行、取消、资源释放。它不包含任何关于 Pi 的知识——没有 `switch_session`，没有 `tool_execution_start`，也没有 stdin/stdout 的概念。适配层的存在意义就是把一个"会说话的进程"收敛进这个五方法契约里。

Sources: [index.ts](../../packages/core/src/index.ts#L531-L549), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L126-L142)

```ts
export interface AgentRuntime {
  getTools: () => Promise<ApiResult<ToolDefinition[]>>;
  ensureSession: (session: { id: string; title?: string; sessionPath?: string; recentSymbols?: string[] }) => Promise<RuntimeSession>;
  run: (input: AgentRunInput) => AsyncIterable<AgentEvent>;
  cancel: (input: { sessionId: string; runId: string }) => Promise<void>;
  disposeSession?: (sessionId: string) => Promise<void>;
  dispose: () => Promise<void>;
}
```

分开的两个理由可以逐条落到代码上。其一是**可替换性**：`LocalRuntimeAdapter` 用同一契约在不启动任何进程的情况下跑通完整链路，测试与演示因此不依赖 Pi 是否安装。其二是**错误归属**：传输层抛出的错误码（`PI_PROTOCOL_ERROR`、`PI_RUNTIME_EXITED`、`PI_REQUEST_TIMEOUT` 等）被归类为"运行时基础设施失败"，渲染进程用独立的运行时横幅呈现，而不是伪装成一条助手回复。若把 Pi 事件形状直接泄进内核，这两件事都做不到。

Sources: [local-runtime-adapter.ts](../../packages/shared/src/agent/local-runtime-adapter.ts#L20-L90), [index.ts](../../packages/core/src/index.ts#L333-L357)

下面的拓扑图给出一次运行的完整帧流向，注意 stderr 是**旁路**：它不参与协议，只进日志与诊断尾部缓冲。

```mermaid
flowchart LR
  subgraph Main["Electron 主进程"]
    K["AgentKernel<br/>RunManager"]
    PRA["PiRuntimeAdapter<br/>会话 / 提示 / 降级"]
    PEA["PiEventAdapter<br/>形态映射"]
    RPC["PiRpcClient<br/>帧 / 超时 / 进程"]
  end
  K -- "run(input)" --> PRA
  PRA -- "promptStreaming(text)" --> RPC
  RPC -- "kind:event 原始事件" --> PRA
  PRA -- "consume(event)" --> PEA
  PEA -- "AgentEvent[]" --> PRA
  PRA -- "AsyncIterable" --> K

  RPC -- "stdin: 一行一个 JSON 请求" --> PROC["Pi 子进程<br/>bunx @mariozechner/pi-coding-agent --mode rpc"]
  PROC -- "stdout: 一行一个 JSON 事件" --> RPC
  PROC -- "stderr: 人类可读日志" --> DIAG["onLog / stderrHistory"]
  PROC -. "工具执行（--extension 注入）" .-> EXT[".pi/extensions/finagent/index.ts"]
```

Sources: [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L462-L478), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L217-L273), [index.ts](../../.pi/extensions/marketlens/index.ts#L1-L6)

## 二、进程的诞生：参数、环境与前置校验

进程启动参数由环境变量驱动，并有一个确定的默认值：命令默认 `bunx`（可用 `FINAGENT_PI_COMMAND` 覆盖），参数默认 `@mariozechner/pi-coding-agent --mode rpc --provider <provider>`，模型名来自 `FINAGENT_PI_MODEL` 或 `ANTHROPIC_MODEL`，随后为每个扩展追加一对 `--extension <path>`。`FINAGENT_PI_ARGS` 一旦设置则完全接管参数构造，这是给需要在容器或受限环境里替换启动方式的使用者留的逃生舱。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L783-L825)

扩展列表的解析带有明确的优先级：`FINAGENT_PI_EXTENSIONS`（逗号分隔、可多个）优先；未设置时回退到单扩展的 `FINAGENT_PI_EXTENSION`；都未设置才用仓库内默认路径 `.pi/extensions/finagent/index.ts`。注意 `FINAGENT_PI_EXTENSIONS` 被视为权威来源——一旦设置，legacy 变量不再被"加回"，避免重复加载。生产构建下该路径由资源定位器解析为 `resources/extensions/finagent/index.js`，开发态则是 TypeScript 入口。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L787-L802), [resource-locator.ts](../../packages/shared/src/resources/resource-locator.ts#L83-L96)

`ensureStarted` 是唯一的 spawn 入口，被 `promptStreaming`、`prompt`、`sendControl` 三处共享，因此进程是**懒启动且单例**的：只有真正要发帧时才 spawn。它做了三件有顺序依赖的事——先求值环境、再校验必需键、最后才 spawn。

环境字段接受静态对象**或返回 Promise 的函数**，这是刻意设计：凭据在应用运行期可能变化，而 Pi 扩展只在进程启动时注册 provider，所以每次 respawn 都必须重新读取最新凭据。主进程把 `buildRuntimeEnv()` 以函数形式传入，其中含 `FINAGENT_PROVIDER_OVERRIDES`（自定义 OpenAI 兼容 provider 与 API Key）与 `FINAGENT_PRIVACY_LEVEL`。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L461-L479), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L34-L35), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L2626-L2653)

前置校验失败即拒绝，不 spawn：`requiredEnvKeys` 中任一缺失会抛 `PI_LLM_ENV_MISSING`，并携带一条可执行的 `action` 指引（在 shell、`.env.local` 或 `FINAGENT_ENV_FILE` 中补齐）。spawn 本身用 `stdio: 'pipe'`、`shell: false`，后者排除了命令注入面。`ENOENT` / `EACCES` 被归一为 `PI_RUNTIME_NOT_FOUND` / `PI_RUNTIME_NOT_EXECUTABLE`，同样附带修复建议。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L464-L489), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L913-L931)

## 三、进程所有权：退役进程不得污染继任者

这是整个传输层最容易被忽略、但对可靠性最关键的机制。`kill()` 不会等待退出，也不会清空已缓冲的输出：一个被 `restart()` 退役的进程仍可能在之后触发 `exit`、`error`，甚至吐出半截 stdout。如果这些事件被当真，就会把新进程正在等待的请求批量拒绝，或者把旧进程的 stderr 写进新进程的诊断尾部。

代码用一套统一的所有权守卫来消除这类竞态：每个 `data` / `error` / `exit` 回调的第一句都是 `if (this.process !== proc) return;`。旧进程的一切后续事件被静默丢弃，既不结算请求，也不修改 `lastExitInfo` 与 `stderrHistory`。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L495-L518)

`restart()` 的实现因此极简：`dispose()` 之后把 `exited` 重置为 `false`，下一次命令触发全新 spawn。`dispose()` 自身是"宽进严出"的——先对所有 pending 的 prompt 与 control 批量拒绝 `PI_RUNTIME_STOPPED`，清空每工具定时器，再 `stdin.end()`、`SIGTERM`、清空 `process` 并置 `exited`。顺序很要紧：先拒绝再杀进程，保证等待方立刻收到确定结果而不是悬挂到超时。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L239-L247), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L403-L432), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L746-L767)

这组不变量有针对性测试覆盖：对 `exit` / `error` / `stdout`（畸形行）/ `stderr` 四类"陈旧事件"，分别在新进程有 control 请求与 prompt 请求在途时触发，断言旧进程事件既不结算请求、不记 `lastExitInfo`、也不产生日志；同时验证新进程正常完成、`isRuntimeAlive()` 为真、`getLastExitInfo()` 为 null。

Sources: [pi-rpc-restart.test.ts](../../packages/shared/src/agent/pi-rpc-restart.test.ts#L27-L72)

## 四、帧的写入：一条 JSON = 一行

下行方向只有一个写入口 `writeJson`，实现即 `JSON.stringify(payload) + '\n'`。围绕这一次写入有三层处理。写异常（管道已断）被归一化：若有归属的 prompt，直接以该错误终结该 prompt 而不是抛出；否则抛出。写入成功后，一条 `jsonl_request` 轨迹被记录，其中 prompt 正文被**替换为长度占位**（`[1234 chars]`），因此轨迹可以留档而不会把用户输入落进可导出的诊断数据。若 `write()` 返回 `false`，说明触发了 Node 的写背压，此时追加一条 `stdin_backpressure` 轨迹作为可观测信号——但**不等待 drain**，即不阻塞调用方。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L521-L548), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L897-L903)

所有下行帧都带 `id`（`randomUUID()`）：控制帧形如 `{ type: 'get_state', id }`，提示帧形如 `{ type: 'prompt', id, message: content }`。这个 `id` 是后续上行关联的唯一依据。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L434-L459), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L357)

## 五、帧的读入：不完整行累积与两套 pending 表

stdout 是字节流，不是消息流，因此读入侧必须自己完成分帧。`consumeStdout` 把 chunk 追加到一个成员缓冲 `stdoutBuffer`，循环取第一个 `\n` 之前的片段、`trim()`、丢弃空行，然后把剩余部分写回缓冲。关键点是：**没有换行结尾的尾部永远留在缓冲里**，直到下一次 chunk 补全它——这保证了被系统调用切断的半条 JSON 不会被误判为畸形输入。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L550-L561)

分帧后的每一行进入 `handleStdoutLine`，第一步就是 `JSON.parse`；解析失败不是"跳过并继续"，而是 `rejectAll(PI_PROTOCOL_ERROR)` ——一次畸形输出意味着协议已不可信，所有在途请求统一失败，运行由上层收敛为失败终态。这是"永不悬挂"策略在协议层的体现。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L590-L597)

解析成功后的事件要回答"这是谁的回包"，而 Pi 的 stdout 是**多路复用**的：控制响应与提示事件交错在同一管道上。代码用两张表分别处理：

| 判定顺序 | 查找函数 | 依据 | 命中后的处理 |
|---|---|---|---|
| 1 | `findControl` | `id` / `requestId` 命中 `pendingControls` | `type === 'error'` 或 `success === false` → reject(`PI_RUNTIME_ERROR`)；否则 `resolve(event.data)`；**不再向下走** |
| 2 | `findPending` | `id` / `requestId` 命中 `pendingPrompts`；若 `type === 'response'` 直接放弃；若仅有一个在途 prompt 则兜底归属它 | 记轨迹 → 聚合/加固 → 转发给流的 `onEvent` |

控制响应优先且立刻返回，还有一层意义：`type === 'response'` 的事件在 `findPending` 里被显式排除，避免"某个失配的控制响应被当成提示事件"进而污染答案或触发误终结。而"仅一个在途 prompt 时兜底归属"则是对不保证回填 `id` 的运行时实现的兼容。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L599-L621), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L709-L721), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L905-L911)

控制面指令与各自超时的对应关系如下。注意 `get_available_models` 与 `set_model` / `set_thinking_level` 使用更宽松的 `controlTimeoutMs`，因为首次模型目录预热可能很慢。

| 指令 | 类型 | 超时 | 返回值用途 |
|---|---|---|---|
| `get_state` | 健康检查 / 状态读取 | `healthTimeoutMs`（默认 5s） | `PiState`：`sessionId`、`model`、`thinkingLevel`、`isStreaming`、`messageCount` |
| `switch_session` | 会话切换 | `healthTimeoutMs` | 切换后再 `get_state` 取新身份 |
| `get_available_models` | 模型枚举 | `controlTimeoutMs`（默认 90s） | `LlmModel[]`，缺列表即 `PI_PROTOCOL_ERROR` |
| `set_model` | 模型切换 | `controlTimeoutMs` | 生效后的模型描述符 |
| `set_thinking_level` | 推理强度 | `controlTimeoutMs` | 由运行时就近取整 |
| `abort` | 中断当前提示 | `healthTimeoutMs` | 失败被吞掉，随后强制收敛 |

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L155-L199), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L143-L148)

## 六、单次运行：队列化事件源与三条终止路径

`promptStreaming` 是流式主路径，它必须同时满足两个互相拉扯的要求：事件要**按到达顺序实时**交给调用方，且无论发生什么都不能让 `for await` 永远等下去。实现方式是一个极简的"队列 + 等待者"配对：

- `push(event)`：若有等待中的 resolver，直接交付；否则入队。
- `next()`：若队列非空则立即返回；否则把 resolver 压入等待者列表。
- 生成器主体先 `await ensureStarted()`，写入 `prompt` 帧，然后循环 `next()`：`error` 直接 throw，`end` yield 后 return，其余原样 yield。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L287-L375)

```mermaid
sequenceDiagram
  participant PRA as PiRuntimeAdapter
  participant RPC as PiRpcClient
  participant P as Pi 子进程

  PRA->>RPC: promptStreaming(text)
  RPC->>RPC: pendingPrompts.set(id) + requestTimeout 定时器
  RPC->>P: {"type":"prompt","id","message"}⏎
  loop 每个 stdout 行
    P-->>RPC: {"type":"message_update","assistantMessageEvent":{...}}⏎
    RPC-->>PRA: yield {kind:'event'}
  end
  P-->>RPC: {"type":"agent_end","messages":[...]}⏎
  RPC->>RPC: finishPrompt() → resolve(result)
  RPC-->>PRA: yield {kind:'end', result}
```

三条终止路径都在 `PiRpcClient` 内部收敛，调用方只需处理 `end` 与 `throw`：

| 路径 | 触发 | 收敛动作 | 对调用方可见结果 |
|---|---|---|---|
| 正常结束 | 收到 `agent_end` | `finishPrompt()`：清定时器、删除 pending、`resolve({answer, toolCalls, trace, aborted})` | `{kind:'end'}` 后生成器 return |
| 超时 | `requestTimeoutMs`（默认 60s） | 先删除 pending 并清空每工具定时器，再 push `PI_REQUEST_TIMEOUT` | 生成器 throw |
| 主动取消 | `abortCurrentPrompt()` | 先发 `abort` 控制帧（失败可忽略），再 `finishPrompt()` 结算 | `{kind:'end', result.aborted === true}` |
| 运行时错误 | `type === 'error'` 的提示事件 | `finishPrompt(err)` → `PI_RUNTIME_ERROR` | 生成器 throw |
| 进程死亡 / 停止 | `exit` / `error` / `dispose` | `rejectAll()` | 生成器 throw（`PI_RUNTIME_EXITED` / `PI_RUNTIME_STOPPED`） |

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L311-L326), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L644-L656), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L723-L740)

超时分支有一个容易写错、这里显式处理的细节：清理必须发生在 push 错误**之前**，且要逐个 `clearTimeout` 每工具定时器并清空 map。否则某次工具超时回调可能在流已终结之后触发第二次 `finishPrompt`，造成一次"迟到的失败"覆盖已结算结果。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L311-L326)

取消是两阶段的：先尝试告知运行时（`abort` 控制帧，用较短的 `healthTimeoutMs`），无论成功与否都强制结算本地状态。这样即使运行时对 abort 无响应，用户侧的"停止"也立即生效，不会把 UI 卡在一个已经没人想要的运行上。`abortCurrentPrompt` 取的是 `pendingPrompts` 中的**第一个**在途提示——这隐含了"一次只跑一个 prompt"的单飞假设，与内核 `RunManager` 的 `RUN_IN_PROGRESS` 约束一致。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L260-L278), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L742-L744)

## 七、客户端级工具护栏：超时与次数上限

工具调用的两道护栏不在映射层，而在传输层——因为它需要在**事件流经的瞬间**就终结整个提示，而不是等到映射完成。`recordToolEvent` 在 `tool_execution_start` 时为该工具挂一个 `singleToolTimeoutMs`（默认 30s）定时器，超时即以 `PI_TOOL_TIMEOUT` 终结提示；同一时刻若在途工具调用数超过 `maxToolCalls`（默认 8），则以 `PI_TOOL_LIMIT_EXCEEDED` 终结。`tool_execution_end` 到达时清除对应定时器并回填 `completedAt`、`status`、`result` 与 `error`。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L659-L707)

这个位置的取舍值得说明：把护栏放在传输层意味着它们对**流式与非流式两条路径同时生效**（`prompt()` 与 `promptStreaming()` 共用 `recordToolEvent`），且不依赖映射层是否"看懂"了某个工具事件。代价是传输层因此持有少量领域状态（`toolCalls` 数组），这也是 `PendingPrompt` 需要携带 `answerParts`、`finalAnswer`、`toolCalls`、`trace` 的原因：它同时是聚合器与结算凭据。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L80-L92), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L377-L401)

## 八、可观测轨迹：trace 是原始帧的日志

每个在途提示都带一个 `trace` 数组，它记录的是**原始帧**而非映射结果，因此可用于回放协议层故障而无需重跑模型。轨迹有四类来源：

| trace.type | 来源 | 内容 |
|---|---|---|
| `jsonl_request` | `writeJson` | 请求帧；`prompt` 的 `message` 被替换为长度占位 |
| `stdin_backpressure` | `writeJson` | 写返回 `false` 时的信号，无载荷 |
| `<Pi 事件 type>` | `handleStdoutLine` | 归属该提示的原始事件对象（如 `message_update`、`tool_execution_end`） |
| `stderr` | `consumeStderr` | 逐行的 stderr 文本（同时进 `onLog`） |

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L534-L547), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L618-L623), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L563-L588)

stderr 有两份缓冲，职责严格不同：`stderrBuffer` 是**行切分累加器**，只保留未结束的尾部，逐行排出后即丢弃；`stderrHistory` 是**有上限的字节历史**（16 000 字节，`capTail` 保留最近部分），用于诊断面板。若只有前者，诊断永远拿不到完整的行；若只有后者，行切分会重复输出。`dispose()` 与 `ensureStarted()` 都会把两者清空，因此诊断尾部**不会跨进程泄漏**——这一点在降级重试场景下尤其重要。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L117-L128), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L490-L493), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L770-L776), [pi-rpc-stderr-tail.test.ts](../../packages/shared/src/agent/pi-rpc-stderr-tail.test.ts#L82-L135)

诊断数据的对外出口被刻意做得"可用于缺陷报告、不可用于泄密"：`getLaunchInfo()` 返回命令、参数、cwd 与从 `--extension` 解析出的扩展列表；`getLastExitInfo()` 返回码与信号；`getRecentStderr(maxBytes)` 返回尾部并按字节截断。三者都不含 API Key（凭据只存在于 spawn 的 env 里）。

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L202-L237)

## 九、形态转换层：PiEventAdapter 的有状态映射

`PiEventAdapter` 的定位在类注释里写得明确：**纯映射层，UI 永远看不到 Pi 的事件形状**。它没有 I/O、没有定时器、没有进程引用，唯一输入是 `consume(event)`，唯一输出是 `AgentEvent[]`。但它并非无状态——每次运行一个实例，因为文本增量需要累积，工具调用需要跨事件关联。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L18-L38)

实例状态只有四个字段，各自服务于一个明确目的：

| 字段 | 作用 | 为什么必须在运行内保持 |
|---|---|---|
| `sequence` | 事件内序号，每次 `emit` 自增 | 同一运行的 AgentEvent 需要严格单调序号 |
| `toolCalls: Map` | id → 活动中的工具调用 | `start` / `end` 是两条独立事件，需合并为一条完整记录 |
| `answer` | 已累积的答案文本 | 增量流与最终文本可能不一致，需以终态为准 |
| `messageStarted` | `message_started` 是否已发 | 保证一次运行最多一个 `message_started` |

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L25-L38), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L136-L148)

映射关系本身是一张精确的白名单，未列出的类型一律返回空数组（静默忽略，不作为错误）：

| Pi 事件 `type` | 产出 `AgentEvent` | 关键载荷 |
|---|---|---|
| `tool_execution_start` | `tool_started` | `{ toolCall }`，`status: 'running'` |
| `tool_execution_end` | `tool_completed` | `{ toolCall }`，合并 `completedAt/status/result/error` |
| `message_update`（`assistantMessageEvent.type === 'text_delta'`） | `message_started`（首次）+ `message_delta` | `{ delta, answer }` |
| `agent_end` | `message_completed` + `run_completed` | `{ answer, usage? }`、`{ answer, toolCalls }` |
| `error` | `run_failed` | `{ error: { code: 'PI_RUNTIME_ERROR', message } }` |
| 其他 | —（`[]`） | — |

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L40-L101)

`message_started` 采用**惰性合成**：不依赖运行时的显式"开始"事件，而是在第一条有效 `text_delta` 出现时才发；若模型完全不流式（只在 `agent_end` 里给出整段文本），则在 `agent_end` 分支里补发。这样无论运行时的流式粒度如何，UI 侧的"消息开 → 增量 → 消息完"三段式都不会缺失或重复。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L62-L89)

增量提取只认一条路径：`assistantMessageEvent.type === 'text_delta'` 且 `delta` 为字符串。这与传输层的 `extractEventText` 形成有意的分工——传输层为了聚合答案而**更宽容**（还接受 `text_end`、`text`、`content`、`message`、`delta` 以及 `data.*`），映射层为了 UI 一致性而**更严格**。结果是：即使某个运行时只在 `text_end` 里给全文，最终答案依然正确，只是 UI 不逐字流式。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L190-L196), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L827-L846)

`agent_end` 是这个映射层唯一的"收口"事件，它做四件事：取最终答案、补发 `message_started`、归一化 token 用量、发两条终态事件。最终答案的提取从消息数组末尾往前找第一条 `role === 'assistant'` 的消息，把 `content` 里所有 `type === 'text'` 的片段拼接并 `trim()`——这个形状覆盖了 Pi 的"内容分片数组"表示法，也兼容 `content` 直接是字符串的旧形状。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L75-L89), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L198-L233)

用量归一化是一个别名字段收敛过程，并且**缺失即省略**：先尝试事件自身的 `usage`，再回退到"最后一条带 `usage` 的 assistant 消息"；`input`/`inputTokens`/`promptTokens` 与 `output`/`outputTokens`/`completionTokens` 都接受，`cacheRead`/`cacheWrite`/`cost`（及 `costUsd`）为可选。若 input 与 output 都读不到，`usage` 字段整个不出现——这一点被测试显式钉住，因为"provider 不报用量"绝不能变成一次失败运行。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L235-L266), [pi-event-adapter.test.ts](../../packages/shared/src/agent/pi-event-adapter.test.ts#L8-L49)

工具结果是这里唯一做**结构改写**的地方，原因是 Pi 的工具返回是一个信封：`{ content: [{type:'text', text}], details, provenance, evidence }`。`text` 是给模型读的（摘要 + `DATA:` + `EVIDENCE:` 行），而 `details` 才是结构化数据。适配层据此把 `details` 提升为 `data`，并把非空的 `provenance` 与 `evidence` 原样带出；若信封里没有 `details`，则保留原始结果不动。这条规则是"模型读文本、产品读结构"分工在事件层的落点。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L161-L188), [pi-tools.ts](../../packages/shared/src/capabilities/pi-tools.ts#L9-L52)

另一处防御性设计是**身份兜底链**：工具 id 依次尝试 `toolCallId` → `callId` → `id` → `tool-<now>`，工具名依次尝试 `toolName` → `name` → `'unknown'`。没有这条链，任何字段名偏差都会让 `tool_started` 与 `tool_completed` 无法配对，UI 上就表现为"工具永远在转圈"。状态判定同样基于事实而非假设：`event.isError` 或存在 `error` 字段即为 `error`，并生成 `PI_TOOL_ERROR`。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L151-L188)

映射层还提供两条与事件流无关的终态入口：`fail(error)` 把任意异常经 `toApiError` 转为 `run_failed`；`cancelled()` 在已有部分文本时先发 `message_completed`（保留部分答案），再发 `run_failed` 且 `code: 'RUN_CANCELLED'`。后者是"取消也要留下产出"的取舍——用户看到的是一段被标记为中断的部分回答，而不是空白。

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L103-L130), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L273-L286)

```mermaid
flowchart TD
  A["Pi stdout 行"] --> B{"type?"}
  B -- tool_execution_start --> C["tool_started<br/>status: running"]
  B -- tool_execution_end --> D["tool_completed<br/>合并已有记录"]
  B -- "message_update<br/>(text_delta)" --> E["message_started*<br/>+ message_delta"]
  B -- agent_end --> F["message_completed<br/>+ run_completed"]
  B -- error --> G["run_failed<br/>PI_RUNTIME_ERROR"]
  B -- 其他 --> H["[] 忽略"]

  C --> I["toolCalls Map"]
  D --> I
  E --> J["answer 累积"]
  F --> J
```

Sources: [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L40-L148)

## 十、编排层：会话映射、提示组装与一次降级重试

`PiRuntimeAdapter` 把分散的能力组装成 `AgentRuntime`。会话隔离不靠多进程，而靠**每个 Folio 会话一个 JSONL 会话文件**：`sessionPathFor(sessionId)` 返回 `<sessionDir>/<sessionId>.jsonl`，默认目录是 `~/.finagent/pi-sessions`，实际由主进程指向 `<userData>/pi-sessions`。`activate(state)` 只有在活动路径变化时才发 `switch_session`，并缓存返回的运行时 `sessionId`——这是避免每次运行都做一次多余 RPC 的关键。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L324-L344), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L99-L107)

`run()` 的结构是一个**最多两次的循环**，其设计目标是"可观测性不能阻塞 Agent 执行"。第一次尝试若在启动阶段死亡，且 stderr 里出现可选扩展加载失败的签名（`Failed to load extension` / `Cannot find module` / `Error loading extension`），则把扩展列表降级为仅核心扩展（列表第一项）、重启进程、再跑同一次提示。为了不把一次基础设施抖动变成对话里的一条错误气泡，第一轮在"可选扩展失败"判定成立时**抑制** `run_failed`（由 `yieldInfraFailure` 参数控制）。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L152-L176), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L217-L290)

```mermaid
flowchart TD
  S["run(input)"] --> A1["attempt 0: runAttempt<br/>yieldInfraFailure=false"]
  A1 --> Q{"terminated?"}
  Q -- 是 --> END["结束"]
  Q -- 否 --> E{"错误码属退出类<br/>且 stderr 有扩展加载签名?"}
  E -- 否 --> F["失败事件正常发出"]
  E -- 是 --> D["updateExtensions(核心扩展)<br/>restart() 后 attempt 1"]
  D --> A2["attempt 1: yieldInfraFailure=true"]
  A2 --> END
```

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L161-L175), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L275-L290)

判断函数里有一个前置短路值得注意：`this.extensions.length <= this.coreExtensions.length` 时直接返回 `false`。也就是说，当用户只配置了核心扩展，任何失败都不会被当作"可选扩展问题"——降级路径只对真正存在可选扩展的安装生效，避免了误导性的重试。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L113-L125), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L276-L281)

`runAttempt` 自身是薄的一层编排：确保会话激活 → 建一个本次运行的 `PiEventAdapter` → 调 `promptStreaming(buildPrompt(...))` → 逐条 `consume` 并透传 → 若 `item.kind === 'end'` 且 `result.aborted` 为真，补发 `cancelled()`。它同时维护 `recentSymbols`：从 `tool_started` / `tool_completed` 的 `args.symbol` 提取大写代码，去重后保留最近 5 个，用于下一次提示的上下文提示。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L240-L273), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L346-L359)

提示组装 `buildPrompt` 返回的是**一整段字符串**，这决定了传输层只需一个字段：`message`。字符串由固定指令块（工具纪律、类型化回答块格式、不可信内容安全规则、引用契约、技能索引加载提示）、可选的 workspace 上下文、可选的语言偏好行、最近标号，以及末尾的 `User request: <content>` 顺序拼接而成，空段被过滤。语言处理是一个明确的架构约束：**只有一个共享提示，只有"表达语言"这一行随 locale 变化**，绝不为每种语言分叉系统提示。workspace 上下文的语义（活动标号、选中持仓、比较集合）属另一页主题，此处只需知道它被折叠进同一条 `prompt` 帧。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L472-L528), [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L28-L32)

控制面的 `testProvider` 展示了会话切换的一个重要副作用与相应防护：连接测试用一个一次性的 `llm-test-<uuid>.jsonl` 会话文件，切到该文件、设置模型、发一个只要求回 "OK" 的提示，最后在 `finally` 里删除临时文件并**恢复原活动会话**。若不恢复，一次"测试连接"就会把用户的对话上下文换成临时会话。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L402-L445)

会话删除是双向的：`disposeSession` 从内存表移除状态，并 `unlink` 确定性命名的 JSONL 文件；若该会话曾使用过非标准路径，也一并清理；若被删会话正好是活动路径，则清空 `activePath` 以使下一次 `activate` 重新切换。

Sources: [pi-runtime-adapter.ts](../../packages/shared/src/agent/pi-runtime-adapter.ts#L300-L313)

最后是序列号归属这一处容易误解的细节：`PiEventAdapter` 从 1 开始自增序号，而 `RunManager` 也会自产 `run_started` 并从 1 计数，因此两者会撞号。协议层在 **唯一的汇聚点**统一重排：`emit` 时以协议序号覆盖事件序号，保证 run 内严格 +1 单调，从而支撑回放游标与幂等键（`runId + sequence`）。适配层因此不需要关心全局序号——它只保证自己的产出是"顺序正确的局部序列"。

Sources: [run-manager.ts](../../packages/shared/src/kernel/run-manager.ts#L553-L575), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L136-L148)

## 十一、失败分类：错误码即语义

适配层抛出的每个码都对应一个可判定的处置方式，这也是渲染进程能区分"运行时坏了"与"这次回答失败"的基础。

| 错误码 | 产生位置 | 触发条件 | 处置倾向 |
|---|---|---|---|
| `PI_RUNTIME_NOT_FOUND` | `normalizeSpawnError` | spawn `ENOENT` | 提示安装 CLI 或设置 `FINAGENT_PI_COMMAND` |
| `PI_RUNTIME_NOT_EXECUTABLE` | `normalizeSpawnError` | spawn `EACCES` | 提示修权限 |
| `PI_LLM_ENV_MISSING` | `ensureStarted` | `requiredEnvKeys` 缺失 | 携带 `action` 指向配置来源 |
| `PI_RUNTIME_EXITED` | `exit` 回调 | 进程退出（含 code/signal 描述） | 诊断横幅 + 可重试 |
| `PI_RUNTIME_STOPPED` | `dispose` | 主动停止时的所有在途请求 | 静默收敛 |
| `PI_PROTOCOL_ERROR` | `handleStdoutLine` / `get_available_models` | 畸形 JSONL、缺模型列表 | 全量 reject，视为不可信 |
| `PI_REQUEST_TIMEOUT` | 请求定时器 | 超 `requestTimeoutMs` | 终止运行 |
| `PI_HEALTH_TIMEOUT` | `sendControl` 定时器 | 控制帧超时 | 控制面失败 |
| `PI_TOOL_TIMEOUT` / `PI_TOOL_LIMIT_EXCEEDED` | `recordToolEvent` | 单工具超时 / 工具过多 | 终止运行（护栏） |
| `PI_RUNTIME_ERROR` | 提示 `error` 事件、控制帧 `success: false` | 运行时自报错误 | 终止运行 |
| `PI_TOOL_ERROR` | `parseToolEnd` / `recordToolEvent` | 工具返回 `error` | 标记该工具失败，不终止运行 |
| `RUN_CANCELLED` | `PiEventAdapter.cancelled()` | 用户取消 | 保部分答案 |

Sources: [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L913-L931), [pi-rpc-client.ts](../../packages/shared/src/agent/pi-rpc-client.ts#L468-L475), [index.ts](../../packages/core/src/index.ts#L333-L357), [pi-event-adapter.ts](../../packages/shared/src/agent/pi-event-adapter.ts#L103-L121)

## 十二、如何验证这些不变量

适配层的可靠性断言基本都写成了独立测试，可以逐条对照阅读：进程所有权用假进程发出"陈旧事件"来验证（4 类事件 × 2 种在途请求）；stderr 双缓冲用"有换行的行能否被 `getRecentStderr` 读到"、"超限后是否保留最新"、"是否跨进程残留"来验证；用量归一化用三种真实形状（消息内 usage、事件级 usage、完全无 usage）来验证；降级重试则用"仅核心扩展时不降级"与"无签名匹配时不重试"两个反例来界定边界。

Sources: [pi-rpc-restart.test.ts](../../packages/shared/src/agent/pi-rpc-restart.test.ts#L27-L90), [pi-rpc-stderr-tail.test.ts](../../packages/shared/src/agent/pi-rpc-stderr-tail.test.ts#L82-L135), [pi-event-adapter.test.ts](../../packages/shared/src/agent/pi-event-adapter.test.ts#L8-L49), [pi-runtime-adapter.test.ts](../../packages/shared/src/agent/pi-runtime-adapter.test.ts#L77-L110)

## 下一步阅读

- 事件从适配层出来后如何被赋予单调序号、取消语义与断线回放能力：[流事件协议 v1：单调序号、取消语义与断线回放](8-liu-shi-jian-xie-yi-v1-dan-diao-xu-hao-qu-xiao-yu-yi-yu-duan-xian-hui-fang.md)
- 上层如何把运行收敛为可持久化的终态、预算与超时护栏如何介入：[运行预算、超时与失控检测的收敛保证](9-yun-xing-yu-suan-chao-shi-yu-shi-kong-jian-ce-de-shou-lian-bao-zheng.md)
- 适配层所实现的契约与内核组合根：[内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)
- 工具结果里 `details` / `provenance` / `evidence` 的下游用途：[统一证据契约：来源、证据与论点的确定性身份](17-tong-zheng-ju-qi-yue-lai-yuan-zheng-ju-yu-lun-dian-de-que-ding-xing-shen-fen.md)
- 工具输出在进入模型前的隐私裁剪（`--extension` 侧的另一半）：[安全边界：IPC 白名单、凭据加密与命令注入防护](29-an-quan-bian-jie-ipc-bai-ming-dan-ping-ju-jia-mi-yu-ming-ling-zhu-ru-fang-hu.md)