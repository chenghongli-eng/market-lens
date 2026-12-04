Folio 把所有领域状态（会话、运行、报告、投资逻辑、观点与结果、自动化规则）落在用户目录下的一批 JSON 文件里，而不是数据库。这种选择的风险不在"能不能存"，而在**并发写入时能不能不丢数据、不读到半截文件**。本页拆解这个持久化底座的两块基石：`JsonFileStore` 提供的单文件原子替换，以及 `withWriteLock` 提供的跨实例读—改—写互斥。二者解决的是不同的时间窗口，理解它们的边界是使用或扩展任何仓储的前提。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L27-L34), [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L1-L18)

## 三层栈：仓储语义 / 互斥 / 原子替换

整个持久化栈可以分成三层，每一层只对自己那一段窗口负责。最下层是 `JsonFileStore`，它把 `write(file, data)` 实现为"临时文件 + `rename` 替换"，保证任何时刻磁盘上的目标文件要么是旧的完整快照，要么是新的完整快照。中间层是 `withWriteLock(target, task)`，它以目标文件的解析路径为键维护一条 Promise 队列，把整个"读—改—写"事务串行化。最上层是各个 Repository，它们决定文件布局（单文件、索引 + 分片文件等）和领域语义（upsert、append、删索引同时删正文）。

```mermaid
flowchart TB
  subgraph L3["第三层：领域仓储"]
    R1["SessionRepository / MessageRepository / RunRepository"]
    R2["ResearchReportRepository / ThesisRepository / OutcomeRepository"]
    R3["ConnectionStore / AutomationRuleRepository / ResearchDiffRepository"]
  end
  subgraph L2["第二层：读改写互斥"]
    W["withWriteLock(target, task)<br/>Map&lt;绝对路径, Promise&gt; 链式排队"]
  end
  subgraph L1["第一层：单文件原子替换"]
    S["JsonFileStore.read / write / remove"]
    P["publish(target, tmp)<br/>Map&lt;目标路径, Promise&gt; 串行 rename"]
  end
  subgraph FS["文件系统"]
    T["&lt;target&gt;.&lt;uuid&gt;.tmp"]
    D["&lt;target&gt;.json"]
  end
  R1 --> W
  R2 --> W
  R3 --> W
  W --> S
  S --> T
  S --> P
  P -->|rename| D
```

`AgentKernel` 就是这套栈的组装点：它在构造时用 `options.storageDir` 建一个 `JsonFileStore`，然后把同一个实例分发给会话、消息、运行三个仓储，从而让它们共享同一存储根。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L35-L44), [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L20-L29), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L66-L91)

| 层 | 保护的时间窗口 | 崩溃/并发时的保证 | 不保证什么 |
|---|---|---|---|
| `publish` 锁 | 仅 `rename` 这一瞬间 | 多个写者轮流发布，Windows 上替换顺序确定 | `read` 到 `write` 之间的竞态 |
| `JsonFileStore.write` | 单个文件的落盘 | 目标文件永远是一个完整 JSON 快照；临时文件不共享 | 多文件写操作的原子性 |
| `withWriteLock` | 整个 `read → 修改 → write` | 同目标路径上的更新串行，不丢更新 | 跨进程互斥（锁是进程内 `Map`） |
| Repository | 领域不变量 | 索引与正文的写入顺序、清理时机 | 进程被杀死时的中间状态 |

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L8-L25), [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L8-L18), [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L65-L102)

## 原子发布：唯一临时文件 + rename

`write` 的第一步不是写盘，而是序列化：`JSON.stringify(data, null, 2)` 后追加换行符。这一步放在 `mkdir` 之前是有意的——如果值不可序列化（`undefined`、函数、`Symbol`、`toJSON` 返回 `undefined`），函数在触碰文件系统之前就直接失败，因此一次失败的首写不会留下空目录。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L70-L75), [json-file-store.serialization.test.ts](../../packages/shared/src/storage/json-file-store.serialization.test.ts#L35-L44)

随后它以 `'wx'`（独占创建）+ `0o600` 权限打开一个命名为 `<target>.<uuid>.tmp` 的临时文件。每次写入使用**独立的**临时文件而不是共享的 `state.json.tmp`，这正是 issue #109 修复的核心：共享暂存文件会让同一进程内的并发写者互相覆盖对方的字节流，最终发布出一个拼接错误的对象。`mkdir(dirname(target), { recursive: true })` 保证嵌套路径（如 `sessions/<id>/messages.json`）的父目录在需要时才创建。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L66-L82), [json-file-store.concurrent.test.ts](../../packages/shared/src/storage/json-file-store.concurrent.test.ts#L20-L48)

最后一步交给 `publish(target, tmp)`。它维护一个以**目标路径**为键的 `Map<string, Promise<void>>`，把对同一目标的 `rename` 排成链：前一个 `rename` 完成后才执行下一个。注释说明了这个设计的两点意图——临时文件的准备阶段可以完全并发（因为文件名唯一），而**最终替换**必须串行，这样在 Windows 上多个 store 实例同时发布同一目标时替换顺序是确定的，不会因 `EPERM`/共享冲突随机失败。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L8-L25)

```mermaid
flowchart LR
  A["write(file, data)"] --> B["JSON.stringify + \\n"]
  B -->|不可序列化| X["抛 STORAGE_WRITE_FAILED<br/>旧快照保持不变"]
  B --> C["mkdir(dirname(target), recursive)"]
  C --> D["open(tmp, 'wx', 0o600)<br/>tmp = target.&lt;uuid&gt;.tmp"]
  D --> E["handle.writeFile + close"]
  E --> F["publish(target, tmp)"]
  F --> G["rename(tmp, target)"]
  G -->|成功| H["ownsTemp = false"]
  G -->|失败| I["unlink(tmp)<br/>仅清理自己的临时文件"]
  H --> J["目标文件 = 完整新快照"]
```

失败清理用一个 `ownsTemp` 布尔量把"我是否还拥有这个临时文件"表达清楚：只有 `rename` 尚未成功时才为 `true`，`finally` 分支才会 `unlink`。注释明确了两条不可越界的规则——绝不删除最后一份可读目标文件，也绝不删除其他写者的暂存文件；清理失败只记一条 `console.warn` 而不覆盖原始写入错误，且 `ENOENT` 被静默接受（文件可能已被移走）。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L83-L101)

并发测试给出了三条可验证的结论：32 个并发写同一文件后，落盘内容是**某一个**写者的完整载荷（`id` 在 `[0,32)` 且 `body` 与 `id` 自洽）、根目录没有残留 `.tmp`；两个独立的 `JsonFileStore` 实例交叉写入同一目录时结论相同；当 `rename` 目标被一个目录占位而失败时，错误码为 `STORAGE_WRITE_FAILED` 且临时文件与目标目录都保持干净。

Sources: [json-file-store.concurrent.test.ts](../../packages/shared/src/storage/json-file-store.concurrent.test.ts#L21-L65)

## 读取语义与错误码契约

`read(file, fallback)` 的契约是"缺失即默认值，损坏即抛错"。只有 `ENOENT` 会返回 `fallback`，任何其他错误（权限、磁盘、以及 `JSON.parse` 抛出的语法错误）都被包装成带 `code: 'STORAGE_READ_FAILED'` 的错误，消息里带上文件名和原始错误文本。`remove` 则采用相反的宽容度：`ENOENT` 直接视作成功，其他错误原样抛出（不包装）。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L46-L63), [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L104-L117)

这两个错误码不是纯内部字符串：`createCodeError` 产出的 `{ code, message, action? }` 形状与 `toApiError` 的转换目标一致，并且 `@finagent/i18n` 的错误消息表里为它们各自注册了本地化键，因此存储错误可以一路冒泡到 UI 而不丢失语义。

Sources: [errors.ts](../../packages/shared/src/agent/errors.ts#L1-L31), [error-messages.ts](../../packages/i18n/src/error-messages.ts#L18-L19)

| 场景 | 行为 | 测试证据 |
|---|---|---|
| 文件不存在（`ENOENT`） | 返回 `fallback` | `returns the fallback for missing files` |
| JSON 语法错误 / 权限错误 | 抛 `STORAGE_READ_FAILED` | 代码路径 |
| 值不可序列化为 JSON | 抛 `STORAGE_WRITE_FAILED`，旧快照逐字节不变 | `rejects ... without replacing the last readable snapshot` |
| 首写值不可序列化 | 不创建目录、不创建文件 | `does not create directories or files for an unsupported first write` |
| `rename` 失败（目标被占用） | 抛 `STORAGE_WRITE_FAILED`，临时文件被清理 | `cleans up its temporary file when publishing fails` |
| `remove` 不存在的文件 | 静默成功 | 代码路径 |

Sources: [json-file-store.serialization.test.ts](../../packages/shared/src/storage/json-file-store.serialization.test.ts#L8-L59), [json-file-store.concurrent.test.ts](../../packages/shared/src/storage/json-file-store.concurrent.test.ts#L50-L65), [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L46-L63)

还有一个易被忽略的细节：合法的"假值"必须能往返。`null`、`false`、`0`、`''` 都能正常读写，而带自定义 `toJSON` 的对象按其序列化结果落盘。判断"不可序列化"的依据是 `JSON.stringify` 的返回值是否为 `undefined`，而不是值本身的真值性——这避免了把 `0` 或 `''` 误判为失败。

Sources: [json-file-store.serialization.test.ts](../../packages/shared/src/storage/json-file-store.serialization.test.ts#L46-L59), [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L70-L73)

## 为什么还需要第二把锁

`publish` 只覆盖了 `rename` 那一瞬，`read` 与 `write` 之间的窗口完全裸露。每个仓储的变更方法都是"整文件读入 → 内存编辑 → 整文件写回"，两个重叠的更新会基于同一份快照各自写回，后者静默覆盖前者的改动——这正是 issue #213/#214 修复的丢更新（lost update）问题，模块注释里也直接点名了 `ConnectionStore` 的 issue #145 同源案例。

Sources: [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L1-L17)

```mermaid
sequenceDiagram
  participant A as 更新 A
  participant B as 更新 B
  participant S as JsonFileStore
  Note over A,B: 无 withWriteLock
  A->>S: read → 快照 {x:1}
  B->>S: read → 快照 {x:1}
  A->>S: write {x:1, a}
  B->>S: write {x:1, b}
  Note over S: 最终 {x:1, b}，a 丢失
  Note over A,B: 有 withWriteLock（同一 target）
  A->>S: read → 快照 {x:1}
  A->>S: write {x:1, a}
  B->>S: read → 快照 {x:1, a}
  B->>S: write {x:1, a, b}
  Note over S: 最终 {x:1, a, b}
```

`withWriteLock` 的实现只有十行，但三个细节决定了它的正确性。它从 `Map` 里取出前一个 Promise，用 `previous.catch(() => undefined).then(task)` 把当前任务接到链尾——`catch` 保证前一个任务失败不会毒化后续任务，这也正是 thesis 测试"失败的索引写入之后，排队中的 save 仍然完成"所验证的行为。它在 `finally` 里用恒等比较 `writeLocks.get(target) === current` 才删除表项，避免一个已结束的旧任务删掉后来者登记的新队尾。对应的端到端断言出现在"propagates a failed index write and lets the next queued save complete"。

Sources: [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L18-L29), [repository.concurrent.test.ts](../../packages/shared/src/thesis/repository.concurrent.test.ts#L162-L182)

## 锁键：必须是解析后的绝对路径

模块注释对键的选择给出了明确的约束：键使用 `store.resolve(file)` 得到的**绝对目标路径**，绝不用裸的相对文件名，因为两个根目录不同的 `JsonFileStore` 完全可能在同一时刻使用相同的相对名（例如都叫 `index.json`）。`resolve` 的实现是 `join(rootDir, file)`，所以只要 `rootDir` 是绝对路径，键就是绝对路径。

Sources: [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L14-L18), [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L42-L44)

但代码库里的实际调用点在键的归一化上并不统一，这是一个需要知道的现状差异而非设计意图：

| 调用点 | 键表达式 | 是否经 `node:path.resolve` | Windows 大小写折叠 |
|---|---|---|---|
| `SessionRepository` / `MessageRepository` / `RunRepository` | `store.resolve(file)` | 否 | 否 |
| `ConnectionStore` | `store.resolve(FILE)` | 否 | 否 |
| `OutcomeRepository` | `resolve(store.resolve(FILE))` | 是 | 否 |
| `ResearchDiffRepository` | `resolve(store.resolve(DIFFS_FILE))` | 是 | 否 |
| `AutomationRuleRepository` | `resolve(...)` + `toLowerCase()` | 是 | 是 |
| `ThesisRepository` / `ThesisImpactRepository` | `fileLockKey()` = `resolve(...)` + 平台条件小写化 | 是 | 是 |

Sources: [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L31-L32), [message-repository.ts](../../packages/shared/src/storage/message-repository.ts#L26-L27), [run-repository.ts](../../packages/shared/src/storage/run-repository.ts#L31-L32), [connection.ts](../../packages/shared/src/providers/connection.ts#L92-L93), [repository.ts](../../packages/shared/src/outcome/repository.ts#L42-L54), [repository.ts](../../packages/shared/src/research-diff/repository.ts#L29-L30), [rules-repository.ts](../../packages/shared/src/automation/rules-repository.ts#L35-L40), [repository.ts](../../packages/shared/src/thesis/repository.ts#L10-L13)

小写化只在 `win32` 上生效，因为 Windows 路径大小写不敏感，同一个目录可以表示为两种不同的字符串。thesis 的并发测试里专门有一个 `it.skipIf(process.platform !== 'win32')` 的用例断言"不同大小写的 Windows 根目录共享同一把索引锁"，而测试装置本身用 `root` 与 `root.toUpperCase()` 构造两个仓储来模拟这种别名。这解释了为什么 `fileLockKey` 需要在 `resolve` 之上再加一层平台判定。

Sources: [repository.concurrent.test.ts](../../packages/shared/src/thesis/repository.concurrent.test.ts#L76-L90), [repository.concurrent.test.ts](../../packages/shared/src/thesis/repository.concurrent.test.ts#L184-L197)

## 仓储模式：单文件 vs 索引 + 分片

仓储层的文件布局分成两种形态。**单集合文件**把整个集合放在一个 JSON 对象里（`{ sessions: [...] }`、`{ runs: [...] }`），任何变更都是整集合重写，因此必须对该文件加锁。**索引 + 分片文件**把列表元数据放索引、把每项正文放独立文件；对正文的写入彼此不冲突，但对索引的写入仍须持同一把索引锁。

Sources: [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L9-L19), [repository.ts](../../packages/shared/src/thesis/repository.ts#L44-L57)

| 存储根 | 文件布局 | 锁粒度 |
|---|---|---|
| `userData`（kernel 传入 `storageDir`） | `sessions.json` 索引 + `sessions/<id>/messages.json`、`sessions/<id>/runs.json` | 索引锁 + 每会话消息锁 + 每会话运行锁 |
| `userData/thesis` | `index.json` 索引 + `<id>.json` 正文 + `impacts/<id>.json` | 正文与索引**共用**索引锁；影响历史按 thesis 独立加锁 |
| `userData/store`（研究） | `research/index.json`、`research/reports/<id>.json`、`research/evidence/<id>.json`、`research/runs.json` | 实例级写队列（非跨实例锁） |
| `userData`（其余） | `outcomes.json`、`research-diffs.json`、`automations.json`、`automation-runs.json`、`connections.json` 等单集合文件 | 每文件一把锁 |

Sources: [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L66-L76), [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L9-L13), [message-repository.ts](../../packages/shared/src/storage/message-repository.ts#L17-L19), [repository.ts](../../packages/shared/src/thesis/repository.ts#L44-L57), [repository.ts](../../packages/shared/src/research/repository.ts#L11-L31)

`ThesisRepository.save` 里有一条值得注意的设计说明：正文文件与索引**共享索引锁**，理由写在注释里——重叠的删除不能在索引条目发布之前把正文删掉（反之亦然）。`delete` 因此也在同一把锁内先 `remove` 正文、再改写索引。这让"正文存在"与"索引存在"这对不变量在单次临界区内收敛为同一个顺序。

Sources: [repository.ts](../../packages/shared/src/thesis/repository.ts#L67-L79), [repository.ts](../../packages/shared/src/thesis/repository.ts#L103-L113)

`SessionRepository.remove` 则划出了另一个边界：索引更新被串行化，但每个会话文件的删除**不在**同一临界区内执行。注释直接承认了后果——一条追加到已被删除会话的消息仍然能重建它的文件。这是有意识的取舍：若把删除放进索引锁，任何针对任意会话的消息追加都要与全局索引锁竞争，代价远高于接受一个空壳文件。

Sources: [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L44-L58)

## 跨文件写入：显式承认的不原子

`ResearchReportRepository.saveReport` 一次请求写三个文件：正文报告、从报告投影出的证据包、以及摘要索引。源码注释明确写了"分别的文件写入不是原子的，如果一次保存在中途失败"，并且把"每次保存都从报告重算证据包"作为弥补手段——证据包永远可以从权威报告重新导出，所以它损坏或缺失都不致命。它使用的不是 `withWriteLock`，而是实例私有的 `writes` Promise 链，因此**只在一个仓储实例内部**串行。

Sources: [repository.ts](../../packages/shared/src/research/repository.ts#L124-L145), [repository.ts](../../packages/shared/src/research/repository.ts#L51-L57)

`saveCheckpoint` 是全库唯一显式做 `fsync` 的写路径：写入临时文件后 `handle.sync()`，`rename` 遇到 Windows 上的 `EPERM`/`EACCES`/`EBUSY` 做最多 5 次指数退避重试（20ms 起，最多 `20 * 2^4`），成功后非 Windows 平台再打开父目录 `sync` 一次以固化目录项。注释同时说明了为何跳过 Windows 的目录 `fsync`——Windows 不支持以该方式打开目录。这条路径服务于崩溃恢复场景，语义细节属于检查点恢复主题，此处只需知道它是"普通写入之上再加耐久性"的例外。

Sources: [repository.ts](../../packages/shared/src/research/repository.ts#L84-L118)

| 写入形态 | 单文件原子 | 跨文件一致 | 并发丢更新防护 |
|---|---|---|---|
| `store.write` 单次调用 | 是（`rename`） | 不适用 | 不适用（最后发布者胜出，但每个结果都完整） |
| `withWriteLock` 包裹的读改写 | 是 | 否 | 是（同进程、同键） |
| 实例级 `writes` 队列（研究仓储） | 是 | 否 | 仅同实例内 |
| 多文件组合写（`saveReport` / `remove`） | 每文件是 | 否（注释显式承认） | 视是否入锁 |
| 无锁读改写（告警规则、筛选、评测存储） | 是 | 否 | 否 |

Sources: [repository.ts](../../packages/shared/src/research/repository.ts#L124-L145), [rules-repository.ts](../../packages/shared/src/alerts/rules-repository.ts#L235-L264), [repository.ts](../../packages/shared/src/screening/repository.ts#L23-L28), [store.ts](../../packages/shared/src/evaluation/store.ts#L82-L84)

## 并发正确性是如何被证明的

因为这类缺陷对时序极度敏感，测试没有依赖真实的文件系统延迟，而是构造两种可控装置。第一种是 `SlowReadJsonFileStore`，它覆写 `read` 插入固定延时（20ms），把 `read → write` 窗口撑大到让丢失更新在 `Promise.all` 下必然交错；仓储测试用它分别验证会话 upsert、消息 append、运行 create 三者"都不静默丢弃"。第二种是 thesis 测试里的 `SnapshotStore`，它用 `deferred()` 门闩把某一次 `read` 的**快照捕获**与**放行**拆成两步，并在捕获时 `structuredClone`，从而精确控制"B 的快照已被捕获但 A 尚未写回"这一时刻。

Sources: [repositories.test.ts](../../packages/shared/src/storage/repositories.test.ts#L39-L54), [repositories.test.ts](../../packages/shared/src/storage/repositories.test.ts#L108-L116), [repositories.test.ts](../../packages/shared/src/storage/repositories.test.ts#L140-L196), [repository.concurrent.test.ts](../../packages/shared/src/thesis/repository.concurrent.test.ts#L17-L68)

| 测试装置 | 操控的能力 | 验证的保证 |
|---|---|---|
| `SlowReadJsonFileStore` | 给每次读注入固定延时 | 并发写不丢更新（会话/消息/运行） |
| `SnapshotStore.pauseNextRead` | 捕获快照后暂停，`release()` 放行 | 保存与删除的交叉顺序、跨实例 + 绝对/相对根别名 |
| `SnapshotStore.failNextWrite` | 指定下一次写抛出预设错误 | 失败的锁任务不阻塞后续排队任务 |
| 真实 `mkdtemp` 目录 | 真实文件系统 + 并发 32 写 | 落盘内容为某个完整快照、无 `.tmp` 残留 |

Sources: [repository.concurrent.test.ts](../../packages/shared/src/thesis/repository.concurrent.test.ts#L22-L74), [repository.concurrent.test.ts](../../packages/shared/src/thesis/repository.concurrent.test.ts#L107-L142), [json-file-store.concurrent.test.ts](../../packages/shared/src/storage/json-file-store.concurrent.test.ts#L20-L48)

## 边界与扩展路径

这套机制的边界必须明说：`writeLocks` 与 `publishLocks` 都是**进程内**的 `Map`。它们能协调同一进程里的多个仓储与多个 store 实例（这正是测试覆盖的范围），但无法协调两个进程或两份应用副本同时写同一目录。若未来需要多进程访问，唯一诚实的路径是引入操作系统级文件锁或迁移到 `SQLite`——`JsonFileStore` 的类注释已经把这个迁移点写明："这是 V1 的存储基座；仓储之后可以换成 SQLite 而不触碰调用方"。

Sources: [write-lock.ts](../../packages/shared/src/storage/write-lock.ts#L8-L18), [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L27-L34)

可替换性来自依赖注入的形状：构造函数只接收一个 `JsonFileStore`，仓储只调用 `read` / `write` / `remove` / `resolve` 四个方法；thesis 与 kernel 直接 `new JsonFileStore(dir)`，其余场景由 `kernelHost` 注入 `new JsonFileStore(userData)`。因此替换底层只需让新实现满足同一接口并保留 `resolve` 的键语义。

Sources: [json-file-store.ts](../../packages/shared/src/storage/json-file-store.ts#L35-L44), [repository.ts](../../packages/shared/src/thesis/repository.ts#L54-L57), [agent-kernel.ts](../../packages/shared/src/kernel/agent-kernel.ts#L66-L68), [kernelHost.ts](../../apps/electron/src/main/kernelHost.ts#L335-L352)

新增一个 JSON 仓储时，建议按顺序确认以下六点：

1. **文件布局**——单集合文件还是索引 + 分片？索引锁与正文锁是共用还是分离？
2. **锁键**——必须传入 `store.resolve(file)`，并考虑是否与既有站点一致地再做 `resolve()` 与平台小写化。
3. **临界区范围**——`read`、修改、`write` 全部放进 `withWriteLock` 回调内，不要只锁 `write`。
4. **失败语义**——确认 `ENOENT` 需要回退还是视为错误；损坏文件是抛错还是降级为空集（告警与手动组合仓储选择降级）。
5. **组合写顺序**——多文件写入时确定索引与正文的先后，并把不原子性写进注释。
6. **测试装置**——用延时读或门闩 store 覆盖并发用例，并断言无 `.tmp` 残留。

Sources: [session-repository.ts](../../packages/shared/src/storage/session-repository.ts#L31-L58), [repository.ts](../../packages/shared/src/thesis/repository.ts#L67-L79), [rules-repository.ts](../../packages/shared/src/alerts/rules-repository.ts#L1-L16), [repository.ts](../../packages/shared/src/portfolio-import/repository.ts#L35-L54)

## 下一步阅读

持久化层是内核的"落点"，它的上层消费者是会话、运行与事件的实体模型，见 [内核设计：会话、运行与事件的一等实体模型](6-nei-he-she-ji-hui-hua-yun-xing-yu-shi-jian-de-deng-shi-ti-mo-xing.md)。若关心崩溃后的续跑语义（`saveCheckpoint` 的 `fsync` 与校验和设计服务于它），继续读 [检查点恢复：崩溃后续跑与恰好一次的外部读取边界](16-jian-cha-dian-hui-fu-beng-kui-hou-xu-pao-yu-qia-hao-ci-de-wai-bu-du-qu-bian-jie.md)。而 `ConnectionStore` 的 `withWriteLock` 用法与配置脱敏，属于 [提供方路由：主备切换、熔断重试与类型化缓存](12-ti-gong-fang-lu-you-zhu-bei-qie-huan-rong-duan-zhong-shi-yu-lei-xing-hua-huan-cun.md) 的上下文。