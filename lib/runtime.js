/**
 * router-worker-runtime — 把 store / outbox / dispatcher 接到宿主服务上。
 *
 * ── 它补的是哪几个洞 ──────────────────────────────────────────────────────────
 *
 * Phase 1 的 `ticket_create` 是「起名 + 立刻派发」。它有三个洞，全部来自**宿主
 * 明确不负责**的部分：
 *
 *   1. **宿主不排队**。`startActivation` 在名额用完时直接拒绝
 *      （`ACTIVATION_LIMIT_REACHED`），原文写着 “Admission does not queue”。所以
 *      一次派三张、而上限是 1 时，第二三张必须由**我们**记住并在名额释放后补派。
 *   2. **进程一退出，工单就忘了**。Phase 1 的工单表是进程内 Map，`⌘Q` 之后
 *      谁在跑、跑到哪、结果有没有送到，全部无从得知。
 *   3. **结果送达是「尽力而为」**。`delivery: 'parent'` 让宿主在子代理结束时给
 *      父会话发一条完成通知 —— 但如果那一刻父会话不在回合中、或应用刚重启，
 *      这条通知就没有落点。落表 + 退避重投才有「一定送到」。
 *
 * ── 为什么不自己数并发名额 ────────────────────────────────────────────────────
 *
 * `subagent.maxActiveSubagents` 的口径我们把不住：它是 process-local 的，包含
 * **别的插件**派的活，且每次新建/冷恢复前重新采样。自己维护一个预算表等于维护
 * 第二本账，两本账一旦不一致就会出现「我们以为还有名额、宿主却拒绝」——
 * 上游某个插件正因此同时叠了两个上限出过事故并被删掉。
 *
 * 所以这里的策略是**只对拒绝作反应**：撞到名额错误就把工单留在 `queued`，
 * 等下一个信号（子代理结束 / 定时器）再试。详见 `dispatcher.js` 文件头。
 *
 * ── 结果回流的两条通道 ────────────────────────────────────────────────────────
 *
 * 正常运行时不发 outbox：宿主自己的完成通知已经把结果送到父会话了，我们再发一遍
 * 就是重复。outbox 只在**宿主送不到**的场景启用 —— 目前就是重启恢复：
 *
 *   - 重启后发现某张 `running` 的子会话已经不在了 → 标记 `failed` + 说明原因，
 *     并投一条「这张活丢了」的通知，让人知道要重跑；
 *   - 重启后发现子会话还在（应用重开而子代理的会话仍被宿主认领）→ 标 `orphaned`，
 *     不投通知、也不猜结果 —— 猜成失败会让人去重跑一个其实还活着的活。
 *
 * 判定工单完成用的是 `session/event` 上的 `turn/end`，不是轮询：子代理每跑完一轮
 * 宿主都会发这个事件（`dsh-better-sidebar` 就是用它判失败的，见其
 * `client-registry.js` 的 `failureText`）。失败文本的两种形状也照它的写法取
 * ——`reason.error.message`（agent loop 的）和 `reason.failure.message`
 * （dsh-llm 的 adapterFailureChunk）。
 *
 * @module dsh-router-worker/lib/runtime
 */

import { createDispatcher, providerOf, isCapacityError } from './dispatcher.js'
import { createOutbox } from './outbox.js'
import { openStore, recoverOnBoot } from './store.js'
import { createWatchdog } from './watchdog.js'

/** 派单泵与投递泵的间隔：够快让人感觉是「立刻」，又不至于空转。 */
const TICK_MS = 2_000

/**
 * 启动恢复的等待上限。
 *
 * 恢复要问宿主 `listChildren`「这个子会话还活着吗」，而在父会话等审批、父会话已被
 * 归档、或宿主实现有 bug 时，这个调用可能**永不 resolve** —— 不是抛错，是挂住。
 * 正常恢复是几十毫秒量级，10 秒足够覆盖慢盘与冷启动，又不至于让派单停摆太久。
 */
const RECOVER_TIMEOUT_MS = 10_000

/**
 * 运行时句柄在 `globalThis` 上的键。
 *
 * ── 为什么走全局而不是 `ctx.provide` ─────────────────────────────────────────
 *
 * 本模块装在**宿主平面**，而用它的 `ticket_create` 装在**preset 内部**。那是两个
 * 不同的 cordis context，服务可见性要顺着挂载树传下来 —— 而 preset 的 plugins
 * 由 `agentPresets.register(definition)` 在注册表自己的挂载点上组装，那条路是不是
 * 本 ctx 的后代并不由我们决定（换个 DSH 版本就可能变）。
 *
 * `Symbol.for` 是**进程级**的同一份符号，两边拿到的一定是同一个键，不受挂载树
 * 与 `?v=N` 缓存键影响（`ticket-create.mjs` 被 composition 的 `local()` 带上
 * query 导入，模块实例与本文件可能不是同一个，但它们共享同一个 `globalThis`）。
 *
 * 代价：同一进程里装两份本插件会互相覆盖 —— 但那本来就不该发生，且
 * `index.js` 的 `mounted` WeakSet 已经在拦重复挂载。
 */
export const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

/** 结果文本进 outbox 时的截断长度 —— 通知是给人看的摘要，不是全文搬运。 */
const RESULT_MAX_CHARS = 600

/**
 * 取 `turn/end` 里那条失败原因的可读文本。
 *
 * 与 `dsh-better-sidebar/lib/client-registry.js` 的 `failureText` 同源规则：
 * 只有 `kind === 'error'` 才算失败，消息可能在 `reason.error.message` 或
 * `reason.failure.message`，两处都没有就退回 `String(reason)`，保证行不为空。
 *
 * @param reason - `turn/end` 事件里的 `data.reason`。
 * @returns 失败说明；不是失败则 undefined。
 */
function failureText(reason) {
  if (reason === null || typeof reason !== 'object' || Array.isArray(reason)) return undefined
  if (reason.kind !== 'error') return undefined
  for (const candidate of [reason.error, reason.failure]) {
    if (candidate === null || typeof candidate !== 'object') continue
    if (typeof candidate.message === 'string' && candidate.message !== '') return candidate.message
  }
  return String(reason)
}

/**
 * 从一条 `assistant/message` 事件里抽正文。
 *
 * @param message - `data.message`。
 * @returns 拼好的文本；没有文本块则空串。
 */
function messageText(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * 把字符串截到指定长度，超出补省略号。
 *
 * @param text - 原文。
 * @param max - 上限（按 code point 计）。
 * @returns 截断后的文本。
 */
function clip(text, max) {
  const chars = [...text]
  if (chars.length <= max) return text
  return `${chars.slice(0, max - 1).join('')}…`
}

/**
 * 从异常里取「抛出点」的 `文件:行`，给安装失败的 warn 用。
 *
 * 为什么不用 `error.stack` 整串：日志里要的是能一眼定位的一行，而整串栈里绝大多数
 * 是包装层的帧。取第一个来自本包（非 `node:` 内部模块）的帧即可 —— 装配期的每一
 * 步（取服务、开定时器、建 watchdog）都在本仓库的源码里。
 *
 * @param error - 抛出物。
 * @returns `文件:行`；取不到时给一句可读的占位。
 */
function failurePoint(error) {
  const stack = typeof error?.stack === 'string' ? error.stack : ''
  for (const line of stack.split('\n').slice(1)) {
    const match = /([^\s()]+):(\d+):\d+\)?$/.exec(line.trim())
    if (match === null) continue
    const file = match[1].replace(/^file:\/\//, '')
    if (file.startsWith('node:')) continue
    return `${file}:${match[2]}`
  }
  return 'an unknown location (the error carried no stack)'
}

/**
 * 关掉（可能根本没打开的）store —— 安装失败路径专用。
 *
 * `store.close()` 在两个实现上都是幂等的（sqlite 版把 `db.close()` 包在 try 里，
 * 内存版只是清三张 Map），所以重复调用无害；这里再包一层 try 是因为关闭失败没有
 * 补救手段，更不能让它盖掉**安装失败本身**这个更重要的信息。
 *
 * @param store - `openStore` 交回的 store，或 undefined（还没打开就失败了）。
 */
function closeStoreQuietly(store) {
  try {
    store?.close?.()
  } catch {
    // 故意吞掉：见上面的注释。
  }
}

/**
 * 安装失败时的告警。
 *
 * 单独包一层 try：如果日志实现自己抛错（宿主 logger 被替换、或测试里故意让它抛），
 * 不能让它把原始安装错误顶掉 —— 排查时那个错误才是唯一有用的线索。
 *
 * @param ctx - 宿主平面上下文。
 * @param message - 已经写好的告警正文。
 */
function warnInstallFailure(ctx, message) {
  try {
    ctx.logger?.warn?.(`dsh-router-worker: ${message}`)
  } catch {
    // 故意吞掉：见上面的注释。
  }
}

/**
 * 装载调度运行时。
 *
 * 返回的对象里 `enqueue` / `wake` 给 `ticket_create` 用，`dispose` 给卸载用。
 * 服务取不到都只是**降级**（拿不到子代理服务就只记录不发），不会抛；但装配本身
 * 出错时本函数会抛，且抛前会把已打开的 store 关掉、写一条说明后果的 warn ——
 * 调用方（`lib/index.js:603-616`）负责把它兜成「退回直派」，本插件的主功能
 * （侧栏树）绝不受影响。
 *
 * @param ctx - 宿主平面的插件上下文。
 * @param options - `{ enabled, stateDir, logger, agentOptionsOf, openStore }`。
 *   `agentOptionsOf(workerType)` 返回该 worker 类型在**组合出来的那一行**上的
 *   `config.agentOptions`（按类型配的模型），返回 undefined 表示「继承协调者」。
 *   不传时队列派发不带 `agentOptions` —— 子代理继承父会话模型，与加入该选项之前等价。
 *   `openStore(options)` 默认就是 `lib/store.js` 的 `openStore`；只给测试/嵌入方替换
 *   （例如用假 store 断言「安装失败会关句柄」），生产不传。
 * @returns 运行时句柄。
 */
export function installRuntime(ctx, options = {}) {
  // 已经打开、但装配还没走完的 store 记在这个槽里。`installRuntime` 抛错时调用方
  // （`lib/index.js:613-615`）只会把 `runtime` 置成 undefined —— 那个 sqlite 句柄
  // 从此没有任何人还会 close，要等进程退出才回收。所以抛错前必须在这里关掉。
  //
  // 为什么用「槽 + 包装层」而不是给整段函数体套 try：函数体 600 多行，套一层要把
  // 每一行整体缩进，diff 大到没人愿意读；把兜底放在最外层，改动只落在头尾两处。
  const held = { store: undefined }
  try {
    return bootRuntime(ctx, options, held)
  } catch (error) {
    // 安装失败**不该静默**：这一行要把「丢了哪些功能」和「失败在哪里」一次说清。
    // 仍然是 warn 不是 error —— 插件主体（侧栏树）照常工作，不该惊动用户。
    const reason = error instanceof Error ? error.message : String(error)
    warnInstallFailure(
      ctx,
      `router runtime failed to install at ${failurePoint(error)} (${reason}); until this is fixed: ` +
        'tickets are NOT written to tickets.db (ticket_create falls back to direct dispatch, so they are ' +
        'lost on restart and never show up in the sidebar), the notes tool stays unavailable, and the ' +
        'sidebar reads no ticket data (per-thread grouping has nothing to group) ' +
        '[ROUTER-RUNTIME-INSTALL-FAILED]',
    )
    // 句柄泄漏的兜底：store 是本次装配里唯一「打开即持有系统资源」的东西。
    closeStoreQuietly(held.store)
    throw error
  }
}

/**
 * `installRuntime` 的本体 —— 真正的装配在这里。
 *
 * 从这里抛出的任何错误都由包装层兜底（写一条说明后果的 warn、关掉已打开的 store、
 * 再原样抛出），所以本体不需要自己 `try`/`finally`。
 *
 * @param ctx - 宿主平面的插件上下文。
 * @param options - 见 `installRuntime`。
 * @param held - `installRuntime` 的槽；store 一打开就登记进去。
 * @returns 运行时句柄。
 */
function bootRuntime(ctx, options, held) {
  const log = (message) => ctx.logger?.info?.(`dsh-router-worker: ${message}`)
  const warn = (message) => ctx.logger?.warn?.(`dsh-router-worker: ${message}`)

  if (options.enabled === false) {
    log('runtime disabled by configuration; tickets stay in memory and results are not tracked')
    return undefined
  }

  // `options.openStore` 是给测试/嵌入方的替换点（生产不传，走 lib/store.js 的真实现）。
  const openStoreFn = typeof options.openStore === 'function' ? options.openStore : openStore
  const opened = openStoreFn({ dir: options.stateDir, logger: ctx.logger })
  const store = opened.store
  // 登记给包装层：此后任何一步抛错，它都会替我们 close。
  held.store = store
  if (opened.durable !== true) {
    warn(
      'tickets are NOT durable on this machine (sqlite could not be opened) — after a restart, ' +
        'running tickets cannot be recovered and queued tickets are lost',
    )
  } else {
    log(`ticket store ready at ${opened.file}`)
  }

  /**
   * 子会话 id → `{ ticketId, summary }`。重建自 `running` 行，派发成功后补进来。
   *
   * 刻意不落一张映射表：`worker_session` 列本来就是那条映射，只是反查要多扫几行。
   * `running` 的行数等于当前在跑的并发数（个位数），扫一遍比多一张表、多一次
   * 写事务更划算。
   *
   * ── 摘要为什么挂在这张表的条目上，而不是另开一张 `lastText` ─────────────────
   *
   * 之前是两张表：`byWorkerSession`（sessionId → ticketId）和 `lastText`
   * （sessionId → 最近一条 assistant 正文）。两张表同生共死，却没有任何机制保证
   * 它们一起回收，实际就是两条各自泄漏的路：
   *
   *   · 写入侧无门控 —— `session/event` 是**进程级**广播，主对话和别的插件派的
   *     子代理都会经过监听器，于是每来一条与工单无关的助手消息就在 `lastText`
   *     里留一份全文（单条可达数十 KB）；
   *   · 只有成功分支删 —— 失败分支 `markFailed` 后直接 return，`ticket.status`
   *     已非 `running` 的早退分支也是直接 return，两条路都留下一条；
   *   · watchdog 直接改库收尾的工单根本走不到 `forget()`。
   *
   * 合成一条之后，`forget()` 一次就把映射和摘要一起回收，两张表不同步的问题从
   * 结构上消失：只要条目在，摘要就在；条目被回收，摘要一定跟着走。代价是摘要的
   * 生命周期与「这条子会话还被跟踪」严格对齐 —— 而这正是它该有的语义。
   */
  const byWorkerSession = new Map()
  let runSeq = 0

  const remember = (ticketId, workerSession) => {
    if (typeof workerSession !== 'string' || workerSession === '') return
    let runs = byWorkerSession.get(workerSession)
    if (runs === undefined) {
      runs = []
      byWorkerSession.set(workerSession, runs)
    }
    // 同一张工单重复登记时**保留已攒下的摘要**：重启恢复与补派可能先后在同一条
    // 会话上各来一次，若每次都重置空串，会丢掉重建前已经收到的正文。
    if (runs.some((run) => run.ticketId === ticketId)) return
    // 每次交付记一个单调 runId（新建与 thread 复用都各记一次）。turn/end 结算按
    // runId 顺序 FIFO 出队，避免复用场景下「旧轮次的 turn/end 记到新票」。
    runSeq += 1
    runs.push({ ticketId, summary: '', runId: runSeq })
  }

  const forget = (ticketId) => {
    for (const [workerSession, runs] of byWorkerSession) {
      const index = runs.findIndex((run) => run.ticketId === ticketId)
      if (index !== -1) {
        runs.splice(index, 1)
        if (runs.length === 0) byWorkerSession.delete(workerSession)
      }
    }
  }

  /**
   * 子会话 id → 最近一次亲眼看到的 `turn/end`：`{ at, failure }`。
   *
   * 只服务一件事：watchdog 在把一张「静默 15 分钟」的票判死之前，能问一句「它的子会话
   * 是不是其实已经正常结束了，只是回执没落到这张票上」。真机上那张跑满 929.8 秒才被判
   * failed 的票正是这个形态（子会话 11.8 秒就 `turn/end {kind:'completed'}`）。
   *
   * 刻意**不落库、不持久化**：它是一次进程内的旁证，重启后没有任何意义（重启由
   * `recoverOnBoot` 用 `listChildren` 处理）。也因此它不能无限增长 —— 条目只随会话 id
   * 增加，与 `byWorkerSession` 同量级；`dispose` 时一起清空。
   */
  const turnEnds = new Map()

  /**
   * 回执找不到归属时的兜底：按库里的 `worker_session` 反查「这个子会话是哪张 running 票的」。
   *
   * 为什么需要：`pump()` 里的 `remember` 是在 `await dispatcher.pump()` **之后**才登记的，
   * `turn/end` 落在这个窗口里就会扑空；重启恢复没跑完时同理。原来这条路上是裸 `return`
   * —— 回执被静默丢掉，票留在 `running`，15 分钟后被 watchdog 判 failed，而子代理其实
   * 早就交付了结论。现在改成：先认领能认领的，认领不到才放手，并且**一定留一条 warn**。
   *
   * @returns {number} 认领到的票数（0 = 这个子会话确实不归我们管）
   */
  const adoptRuns = (workerSession) => {
    let owners
    try {
      owners = store.listByStatus('running').filter((row) => row.worker_session === workerSession)
    } catch (error) {
      warn(
        `could not look up running tickets for child session ${workerSession}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      )
      return 0
    }
    if (owners.length === 0) return 0
    for (const row of owners) remember(row.id, workerSession)
    warn(
      `child session ${workerSession} ended without a tracked receipt; adopted ` +
        `${owners.map((row) => `"${row.title}" (${row.id})`).join(', ')} from the ticket store ` +
        '[ROUTER-TICKET-RECEIPT-ADOPTED]',
    )
    return owners.length
  }

  // ── 恢复：把重启前留下的 running 账单算清 ────────────────────────────────────
  //
  // 这一步必须早于第一个泵，否则泵会把「其实还活着」的工单当成新活再派一遍。
  // 所以这里把 promise 留下来，`pump()` 会先等它（见下面 `pump` 的定义）。
  //
  // ── 为什么要一个三态门闩（pending / done / abandoned）────────────────────────
  //
  // 恢复里要问宿主 `listChildren`「这个子会话还活着吗」。宿主在父会话等审批、父会话
  // 已被归档、或实现有 bug 时，这个调用可能**永不 resolve** —— 不是抛错，是挂住。
  // 下面 `recovered` 里的 try/catch 只接得住「抛出」，接不住「永不 settle」，于是
  // `pump()` 每个 tick 都挂在同一个永不 settle 的 promise 上：派单管道整体停摆，而
  // 通知照发（`outbox.pump` 不走这条路）—— 表现就是「结果收得到、新活派不出去」。
  //
  // 只加 `Promise.race` 也不够：超时之后 `recovered` 本身仍然 pending，若下一个 tick
  // 还去 `await` 它，就又多挂一条 reaction，闭包照样每 2 秒涨一个（一天约 4.3 万个）。
  // 所以超时必须**改状态**：判成 `abandoned` 后，后续 `pump()` 连等都不等。
  //
  // 晚到的恢复结果**不回滚**：`recoverOnBoot` 是逐票推进的，已经写下去的判定就让它
  // 生效（部分完成就部分完成），这里只是不再等它。
  //
  // 安全性（超时会不会误伤「超时后新派发、刚变 running」的工单）：不会。
  // `store.js` 的 `recoverOnBoot` 在**第一个 await 之前**就用
  // `const running = store.listByStatus('running')` 取好了快照（早于
  // `await listChildren`），而那段同步前缀在 `installRuntime` 的同步函数体里就跑完了
  // （定时器还没装、第一个 `pump()` 还没被调用）。所以晚到的恢复只遍历那份旧快照，
  // 超时后新派发的工单不在其中，不会被它判成失败。
  let recoveryState = 'pending'
  let recoveryTimer

  const recovered = (async () => {
    try {
      const subagents = serviceOf('subagents')
      const report = await recoverOnBoot(store, {
        listChildren:
          subagents !== undefined && typeof subagents.listChildren === 'function'
            ? (parentSession) => subagents.listChildren(parentSession)
            : undefined,
        logger: ctx.logger,
      })
      if (report.kept + report.lost + report.orphaned + report.requeued > 0) {
        log(
          `recovered tickets after restart: kept ${report.kept}, lost ${report.lost}, ` +
            `orphaned ${report.orphaned}, requeued ${report.requeued} [ROUTER-RUNTIME-RECOVERED]`,
        )
      }
      for (const row of store.listByStatus('running')) {
        remember(row.id, row.worker_session)
        // 被判 kept 的工单在重启前可能已经跑了 20 分钟，心跳表却是空的：给它们
        // 一个从「现在」起算的完整宽限期，否则第一轮巡检就会把还在跑的活误杀。
        // `watchdog` 在本函数体更下方用 const 声明，但这里处在 await 之后的
        // microtask 里，届时整个同步函数体（含那条声明）早已执行完。
        watchdog.touch(row.worker_session)
      }
      // 恢复过程本身可能产生待送通知（例如「工单在重启时丢失」）。立刻投一次，
      // 别让用户等下一个 2 秒节拍。
      if (report.notified > 0) void outbox.pump().catch(() => {})
    } catch (error) {
      warn(`recovering tickets failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })()

  /** 恢复本体 settle 后转 `done`；已经 `abandoned` 时保持原判，不覆盖、不重复 warn。 */
  const recoverySettled = recovered.then(
    () => {
      if (recoveryState === 'pending') recoveryState = 'done'
    },
    () => {
      // 恢复自己已经把异常吞成 warn 了，这里只是不让它把状态卡在 pending。
      if (recoveryState === 'pending') recoveryState = 'done'
    },
  )

  /**
   * `pump()` 等待的门闩：恢复 settle 或超时，先到先开。
   *
   * 整个生命周期只创建一次、只对 `recoverySettled` 挂一条 reaction —— 这是「挂载次数
   * 不随时间增长」的根：无论多少个 tick 调 `pump()`，那条可能永不 settle 的链上永远
   * 只有这一条 reaction，闭包不会每 2 秒涨一个。
   *
   * 超时分支只做两件事：把状态改成 `abandoned`（让后续 `pump()` 不再等）、warn 一次。
   * 已经写下去的恢复结果**不回滚** —— 恢复是幂等的部分写入，部分完成就让它部分完成。
   */
  const recoveryGate = new Promise((resolve) => {
    const open = () => {
      if (recoveryTimer !== undefined) {
        clearTimeout(recoveryTimer)
        recoveryTimer = undefined
      }
      resolve()
    }
    recoverySettled.then(open, open)
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined
      // 已经 `done` 就别覆盖状态，也别重复告警。
      if (recoveryState !== 'pending') return
      recoveryState = 'abandoned'
      warn(
        `boot recovery did not finish within ${RECOVER_TIMEOUT_MS} ms; dispatching continues with the ` +
          'recovery state unknown, so restart recovery may stay incomplete for the rest of this session ' +
          '[ROUTER-RUNTIME-RECOVER-TIMEOUT]',
      )
      resolve()
    }, RECOVER_TIMEOUT_MS)
  })

  /**
   * 取一个宿主服务。
   *
   * 用 `ctx.get` 而不是 `ctx.<name>`：后者对被声明为受控属性的服务会抛
   * `cannot get property "…" without inject`（本项目在 `ctx.document` 上踩过一次，
   * 那次直接让渲染进程起不来）。`get` 抛错也在这里吃掉，调用方只看得到 undefined。
   *
   * @param name - 服务名。
   * @returns 服务实例，或 undefined。
   */
  function serviceOf(name) {
    try {
      const service = ctx.get?.(name)
      return service === undefined || service === null ? undefined : service
    } catch {
      return undefined
    }
  }

  // ── outbox：只在宿主送不到的场景投递 ────────────────────────────────────────
  const outbox = createOutbox({
    store,
    warn,
    deliver: async (row) => {
      const sessions = serviceOf('sessions')
      if (sessions === undefined || typeof sessions.prompt !== 'function') {
        throw new Error('the sessions service is unavailable, so the result cannot be delivered')
      }
      // `queue` 而不是 `steer`：这条通知可能在退避几分钟后才送到，那时父会话
      // 正在跑的那一步与这张工单毫无关系，按 steer 插进去就是捣乱。
      await sessions.prompt(row.parent_session, row.id, row.body, 'queue')
    },
  })

  // ── dispatcher：把 queued 的工单在名额允许时派出去 ──────────────────────────
  const dispatcher = createDispatcher({
    store,
    outbox,
    log,
    warn,
    resolveMaxDepth: (configured) => {
      const subagents = serviceOf('subagents')
      return typeof subagents?.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth(configured) : configured
    },
    // ── 父 Agent 反查 ─────────────────────────────────────────────────────
    //
    // `startActivation` 的 `parent` 必须是**那一个活的 Agent 对象**：宿主拿
    // `spec.parent.id` 去 `agents` 注册表里比**对象身份**
    // （`dsh-subagent/src/index.ts:275`，`!==` 就抛 `UNAUTHORIZED`）。字符串 id
    // 不行，重新构造的壳对象也不行 —— 只能是注册表里那个。
    //
    // dispatcher 不在工具执行里，没有 `exec.agent`，所以只能按工单里的
    // `parent_session`（一个 session id 字符串）反查。注册表本身就是宿主比对用的
    // 那一份，所以 `agents.get(id)` 取到的正是**同一个对象**，身份校验自然通过
    // （`dsh-agent/src/index.ts:580-582`：`get(id)` 返回 `store.get(id)?.agent`）。
    //
    // 服务不可用时**抛**而不是返回 undefined：那是「判断不了」，与「父会话已经
    // 结束」是两件不同的事，dispatcher 会给它们不同的失败文案。
    resolveParent: (sessionId) => {
      const agents = serviceOf('agents')
      if (agents === undefined || typeof agents.get !== 'function') {
        throw new Error('the agents service is unavailable, so the parent agent of this ticket cannot be resolved')
      }
      return agents.get(sessionId)
    },
    // 按 worker 类型取该行 `config.agentOptions`（模型映射）—— 由宿主平面注入，
    // 因为映射来自本插件的配置（`lib/index.js` 的 `readModelMap`）。见
    // `lib/dispatcher.js` 里 `agentOptionsOf` 的注释：这条路径绕过了
    // `dsh-tool-subagent`，不自己带上就等于是「按类型配模型」对该工单失效。
    agentOptionsOf: options.agentOptionsOf,
    startActivation: async (spec) => {
      const subagents = serviceOf('subagents')
      if (subagents === undefined || typeof subagents.startActivation !== 'function') {
        throw new Error('the subagent service is unavailable, so the ticket cannot be dispatched')
      }
      const activation = await subagents.startActivation(spec)
      return activation
    },
    // ── thread 复用：给已建子会话续接一条消息（而非新建）─────────────────────
    //
    // 签名与 dispatcher 约定一致：`sendMessage(childId, parent, brief)`。
    // `parent` 必须是那个活的父 Agent —— 宿主 `subagents.sendMessage(agent, targetId,
    // blocks, { signal })` 的第一参是**发送方**（见 approval-gate.mjs 的兜底通知，
    // 子代理通知父会话时传的是子代理自己），所以这里父→子时第一参传父 Agent、
    // 第二参传目标子会话 id。`signal` 是上游必填，这里给一条不触发的空信号。
    sendMessage: async (childId, parent, brief) => {
      const subagents = serviceOf('subagents')
      if (subagents === undefined || typeof subagents.sendMessage !== 'function') {
        throw new Error('the subagent service exposes no sendMessage, so the thread cannot reuse a child')
      }
      const signal = new AbortController().signal
      await subagents.sendMessage(parent, childId, [{ type: 'text', text: brief }], { signal })
    },
  })

  // 派发成功后立刻把 `worker_session → ticket` 记下来，好在 `turn/end` 时反查。
  // 放在一个包裹里而不是改 dispatcher：dispatcher 是纯逻辑模块，不认识宿主事件。
  const pump = async () => {
    // 恢复没跑完就派活的话，一张「其实还活着」的工单可能被重复派出去 ——
    // 等它落地（正常是几十毫秒，且只等一次）。
    //
    // 只在 `pending` 时等：判成 `abandoned` 之后连 `await` 都不做。`recovered` 那个
    // promise 可能永不 settle，每 tick 挂一条 reaction 正是「一天 4.3 万个闭包」的
    // 泄漏本身（`recoveryGate` 只对 settle 时机有上限，挡不住这种累积）。
    if (recoveryState === 'pending') {
      // 这个门闩只有 `resolve`，永不 reject；超时分支已经 warn 过，这里不会抛。
      await recoveryGate
    }
    const before = new Set(store.listByStatus('running').map((row) => row.id))
    const stats = await dispatcher.pump()
    if (stats.dispatched > 0) {
      for (const row of store.listByStatus('running')) if (!before.has(row.id)) remember(row.id, row.worker_session)
    }
    return stats
  }

  // ── 结果回流：写进 outbox，由投递泵送回父会话 ────────────────────────────────
  //
  // 宿主在 `delivery: 'parent'` 时**自己**也会发一条面向模型的完成通知，所以正常
  // 情况下用户已经能看到子代理的结论。outbox 补的是它补不了的两件事：
  //   · 进程重启后——宿主那条通知随进程没了；
  //   · 父会话当时不在回合中——通知会落在空处。
  // 因此这里的文案刻意写得**像给人看的摘要**（带工单名），而不是「又一条模型消息」；
  // 重复一次总比丢了强。
  const notify = (ticket, body) => {
    // 先回收这张工单的映射（连同挂在条目上的摘要），再谈投递。
    //
    // 为什么在**这里**清：看门狗是直接改库收尾的（lib/watchdog.js 的
    // `transition` / `markFailed`），它不走 `turn/end` 的任何一条出口，也不经过
    // `cancel()` —— 于是「工单已终态、`byWorkerSession` 条目还在」只可能从那条路
    // 留下。而它在改库成功后紧接着调用的正是本函数，所以「发通知」这个动作天然
    // 就是那条路的收尾钩子：在这里清一行就够，既不用给 `createWatchdog` 加回调
    // （那要动 watchdog.js），也不用在 `pump()` 里按 `listByStatus('running')`
    // 反向裁剪（那会误删「刚派出去、行还没落 running」的映射）。
    //
    // 为什么幂等：`forget` 只按 `ticketId` 扫掉 `byWorkerSession` 里匹配的条目，
    // 扫不到就是空操作，不抛错。成功 / 失败两个出口在调本函数**之前**已经
    // `forget` 过（成功分支的 `entry.summary` 也早在那之前就取进了局部变量
    // `summary`），所以这条对它们是一次无害的空跑。
    forget(ticket.id)
    const parentSession = ticket.parent_session
    if (typeof parentSession !== 'string' || parentSession === '') return
    outbox.enqueue({ ticketId: ticket.id, parentSession, body })
    // 立刻拉一次投递泵：否则要等下一个 2 秒兜底节拍，用户会觉得「结果迟迟不回来」。
    void outbox.pump().catch(() => {})
  }

  // ── Watchdog：给「没崩、没结束、也不再产出」的工单收尾 ───────────────────────
  //
  // `turn/end` 盖正常结束、`recoverOnBoot` 盖重启，剩下的空格是：子会话还活着
  // 却不再发任何事件（网络挂起 / 模型卡死 / 工具僵住）。那种工单会永远挂在
  // running，占住一个并发名额，后面 queued 也永远派不出去。
  //
  // 纯逻辑在 lib/watchdog.js，这里只负责三件宿主相关的事：心跳（下面的
  // session/event 监听里调 touch）、中断（interrupt）、查存活（isAlive）。

  // 中断一个子会话 —— watchdog 与 `cancel()` 共用的**唯一**入口。
  //
  // 为什么抽出来：`kind` 与「哪个方法优先」是两个调用方必须逐字一致的决定，各写
  // 一份迟早会分叉（同一个子会话被两种 authority 形状各叫一次，或一处能停、一处
  // 停不了）。抽在这里也不用动 lib/watchdog.js。
  //
  // 用「持久父地址」形式的 authority：调用方都跑在宿主平面，手上没有那个父会话的
  // live Agent 对象，`kind:'ancestor'` 要求精确 live agent，拿不到。
  // `{kind:'user', parentSessionId}` 只需 durable id，正是 `interruptByParent`
  // 内部使用的形状（asar 104673015 可查）。
  //
  // kind 取 `'continuable'`（与 watchdog 一致）：无论「卡死判失败」还是「用户取消」，
  // 该停的都是**当前这一步**，会话本身仍算可续接 —— 取消后 store 还允许
  // `cancelled → queued` 的显式重试，用一个「不可恢复」的 kind 去停，会让重试失去
  // 前提。这是我核对过 watchdog 的取值后**刻意沿用**的，没有更合适的候选。
  //
  // 抛错是**有意**的：两个调用方对失败的取舍不同（watchdog 照旧判失败、cancel 照旧
  // 落终态），warn / log 留给它们写；这里只负责如实报告「没叫成」，不自己吞。
  const interruptWorker = async (childSessionId, parentSessionId) => {
    const subagents = serviceOf('subagents')
    if (subagents === undefined) throw new Error('subagent service unavailable')
    if (typeof subagents.interruptByParent === 'function') {
      await subagents.interruptByParent(childSessionId, parentSessionId, 'continuable')
      return
    }
    if (typeof subagents.interrupt === 'function') {
      subagents.interrupt(childSessionId, { kind: 'user', parentSessionId })
      return
    }
    throw new Error('subagent service exposes no interrupt capability')
  }

  // timer 是**可选**服务，必须走 `serviceOf` 安全读取：宿主没把它放进 `inject` 时，
  // `ctx.timer` 这个属性读取本身就会同步抛 `cannot get property "timer" without inject`
  // —— `?.` 挡不住属性读取，之前就这一行把整个 runtime 装崩了（见本文件顶部
  // `RUNTIME_KEY` 的注释与 `lib/index.js` 的 installRuntime 调用点）。
  // 取不到就给 undefined：`lib/watchdog.js:359-363` 与下面的兜底定时器都对 undefined 安静降级。
  const timerService = serviceOf('timer')

  const watchdog = createWatchdog({
    store,
    notify,
    now: () => Date.now(),
    log,
    warn,
    timer: timerService,
    // 中断调用本身抽在 `interruptWorker` 里（watchdog 与 cancel 共用一份）：
    // 它为什么优先 `interruptByParent`、kind 为什么取 `'continuable'`，见那边注释。
    interrupt: interruptWorker,
    // 判「还活着吗」：宿主 listChildren 交回来的可能是字符串也可能是对象
    // （recoverOnBoot 踩过这个坑），两种都认。查不出来一律按「还活着」处理，
    // 顶多多一次注定空转的 interrupt，不影响判失败的方向。
    isAlive: async (parentSession, childSessionId) => {
      const subagents = serviceOf('subagents')
      if (subagents === undefined || typeof subagents.listChildren !== 'function') return true
      const children = await subagents.listChildren(parentSession)
      if (!Array.isArray(children)) return true
      return children.some((child) =>
        typeof child === 'string'
          ? child === childSessionId
          : child?.id === childSessionId || child?.sessionId === childSessionId,
      )
    },
    // 判死前的第二次核对：**这个子会话是不是其实已经正常 turn/end 过了**，只是那条回执
    // 没能落到这张票上（派单与登记之间的窗口、或本文件历史上那个「一次 turn/end 只结算
    // 一张票」的缺陷）。能确认已结束就按成功结算并通知。
    //
    // 判据只认本次进程内亲眼看到的 `turn/end`，而且必须晚于这张票开跑的时刻：
    //   · 没看到 turn/end、或看到的是带失败原因的 → `'unknown'`，watchdog 按原判据继续；
    //   · 看到的 turn/end 早于 `started_at`（是上一张票的那一轮）→ `'unknown'`。
    // 绝不因为「问不出来」放过一张真卡死的单：只有确证「已经结束」才改变结论。
    reconcile: async (ticket) => {
      const childSessionId = ticket.worker_session
      if (typeof childSessionId !== 'string' || childSessionId === '') return 'unknown'
      const seen = turnEnds.get(childSessionId)
      if (seen === undefined || seen.failure !== undefined) return 'unknown'
      const startedAt = Number(ticket.started_at ?? 0)
      if (Number.isFinite(startedAt) && startedAt > 0 && seen.at < startedAt) return 'unknown'
      try {
        // 再过一次库：看门狗判的是快照，这期间它可能已被 turn/end 正常结算过。
        // 已经不是 running 就什么都不用改（幂等），也算「已由别人收尾」。
        const fresh = store.getTicket(ticket.id)
        if (fresh === undefined || fresh.status !== 'running') return 'settled'
        const runs = byWorkerSession.get(childSessionId) ?? []
        const entry = runs.find((run) => run.ticketId === ticket.id)
        const summary = clip(entry?.summary ?? '', RESULT_MAX_CHARS)
        store.markSucceeded(ticket.id, summary)
        notify(
          ticket,
          `工单「${ticket.title}」的子会话已经正常结束，但完成回执没有落到这张票上；` +
            `已按成功结算。\n\n${summary === '' ? '（子代理没有留下文字结论）' : summary}`,
        )
        log(`ticket "${ticket.title}" settled from the observed turn/end [ROUTER-WATCHDOG-RECONCILED]`)
      } catch (error) {
        warn(
          `could not settle "${ticket.title}" from the observed turn/end: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        )
        return 'unknown'
      }
      return 'settled'
    },
  })
  watchdog.start()

  // ── 完成判定：订阅子会话的 turn/end ─────────────────────────────────────────
  //
  // 不用轮询：子代理每跑完一轮宿主都发这个事件，轮询只能靠「看起来没动静了」
  // 猜，猜早了会把还在跑的活标成功。
  const offEvent = (() => {
    try {
      return ctx.on('session/event', (session, event) => {
        try {
          const sessionId = typeof session?.id === 'string' ? session.id : undefined
          if (sessionId === undefined) return
          const type = event?.type
          const data = event?.data

          // 心跳：只要这个子会话还有任何事件，就说明它没卡住。必须在下面所有
          // return 之前调 —— 否则一个只流式输出、迟迟不 `turn/end` 的 worker
          // 会被 15 分钟后误杀。只对「被跟踪的子会话」记，主会话的事件不进来。
          if (byWorkerSession.has(sessionId)) watchdog.touch(sessionId)

          if (type === 'assistant/message') {
            // 写入侧必须门控，和上一行的心跳同一口径：`session/event` 是**进程级**
            // 广播，主对话、别的插件派的子代理都会流经这个监听器。不门控就等于
            // 「每见一条助手消息就留一份全文」，条目数随会话数单调增长 —— 这正是
            // 之前那个「开一天就慢慢涨」的泄漏。
            const runs = byWorkerSession.get(sessionId)
            if (runs !== undefined && runs.length > 0) {
              const text = messageText(data?.message)
              // 摘要写到**最近**那一轮的 run 上：复用后新的 assistant/message 属于最新投递的票。
              if (text !== '') runs[runs.length - 1].summary = text
            }
            return
          }
          if (type !== 'turn/end') return

          const failure = failureText(data?.reason)
          // 记一笔「这个子会话刚刚正常结束」。watchdog 判死前会回查它（见上面的 reconcile）：
          // 没有这条旁证，一张「子会话早就正常结束、回执却丢了」的票只会在 15 分钟后
          // 被写成 failed，用户看到的结论与事实相反。
          turnEnds.set(sessionId, { at: Date.now(), failure })

          let runs = byWorkerSession.get(sessionId)
          if (runs === undefined || runs.length === 0) {
            // 回执没人认领。**绝不能**再像以前那样裸 `return` —— 那正是「子会话正常结束、
            // 票却挂到 15 分钟被判 failed」的入口之一（另一个是下面那个「一次 turn/end
            // 只结算一张票」）。先按库里的 `worker_session` 反查归位，认领不到才放手。
            if (adoptRuns(sessionId) === 0) return
            runs = byWorkerSession.get(sessionId)
            if (runs === undefined || runs.length === 0) return
          }

          // ★ 一次 turn/end 未必只对应一张票。
          //
          // 真机证据（票 f0c0b6c7「读 node 引擎要求」/ 子会话 d98df143 的 transcript）：
          // thread 复用在子会话**正在跑**的时候续投消息时，宿主把这条消息以
          // `agent/inbox/spliced {target:'next-step'}` 拼进**同一个回合**（transcript 里
          // seq 36/39 就是这么发生的），于是两张票只产生一个 `turn/end`。
          // 原来这里只结算 `runs[0]`（FIFO 出队一张），另一张的条目留在表里等一个永远
          // 不会到来的 turn/end —— 15 分钟后 watchdog 只能把它判成 failed，尽管答案
          // 早已在同一条会话里交付。
          //
          // 因此改为：这一次 turn/end 消费的是**此刻全部**待结算的投递，逐张结算。
          // 记账按票各自 try/catch：一张票写库失败不能连累同一回合里的其它票 ——
          // 它们的回执也只有这一次机会。
          const pending = [...runs]
          for (const entry of pending) {
            const ticketId = entry.ticketId
            try {
              const ticket = store.getTicket(ticketId)
              // 已经有终态就不再改写：continuable 的 worker 可能被续接，第二轮结束时
              // 这张工单早成功了，第二个 turn/end 不该把它改成别的结论。
              // 但映射**必须**在这里回收 —— 被 watchdog 直接改库收尾的工单不会走下面
              // 任何一条 `forget()`，残留的条目（连同那份摘要）只能在这个早退口清掉。
              if (ticket === undefined || ticket.status !== 'running') {
                forget(ticketId)
                continue
              }

              if (failure !== undefined) {
                store.markFailed(ticketId, failure)
                // 失败也是终态：摘要与映射一起回收（`forget` 现在覆盖两样）。
                forget(ticketId)
                log(`ticket "${ticket.title}" failed: ${clip(failure, 200)} [ROUTER-TICKET-FAILED]`)
                notify(ticket, `工单「${ticket.title}」失败了：${clip(failure, 300)}`)
                continue
              }

              const summary = clip(entry.summary, RESULT_MAX_CHARS)
              store.markSucceeded(ticketId, summary)
              forget(ticketId)
              log(`ticket "${ticket.title}" succeeded [ROUTER-TICKET-SUCCEEDED]`)
              notify(
                ticket,
                `工单「${ticket.title}」完成了：\n\n${summary === '' ? '（子代理没有留下文字结论）' : summary}`,
              )
            } catch (error) {
              warn(
                `ticket "${ticketId}" bookkeeping failed: ` +
                  `${error instanceof Error ? error.message : String(error)}`,
              )
            }
          }
        } catch (error) {
          // 监听器抛错会打断宿主的 Session 发布循环 —— 这里的失败必须自己吞掉。
          warn(`ticket bookkeeping failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
    } catch {
      // 极简 context 没有 `on`：工单仍能派发，只是完成状态不会落库。
      return undefined
    }
  })()

  // ── 两个泵：一个派活，一个投递 ───────────────────────────────────────────────
  //
  // 定时器是**兜底**，不是主通道：新工单入队时、子代理结束时都会主动 wake 一次。
  // 兜底值不值得设？值得 —— 名额是别的插件也会释放的资源，我们不订阅它。
  //
  // 用已经安全取到的 `timerService`，而不是再读一次 `ctx.timer`：那个属性读取没有
  // 保护时会抛（同上面 watchdog 处的注释），`?.` 只保护调用、不保护读取。
  let timer
  try {
    timer = timerService?.interval?.(() => {
      void pump().catch(() => {})
      void outbox.pump().catch(() => {})
    }, TICK_MS)
  } catch {
    timer = undefined
  }

  // 子代理结束时名额腾出来一个，立刻补派；顺带把投递泵拉一下，省一次等待。
  const offAgent = (() => {
    try {
      return ctx.on('agent/disposed', () => {
        void pump().catch(() => {})
      })
    } catch {
      return undefined
    }
  })()

  // 卸载。
  let closed = false
  const dispose = () => {
    if (closed) return
    closed = true
    // 收掉恢复超时的定时器：卸载后不该再留一个 10 秒的句柄把进程吊着，也不该
    // 在已卸载之后还 warn 一条「恢复超时」。
    if (recoveryTimer !== undefined) {
      clearTimeout(recoveryTimer)
      recoveryTimer = undefined
    }
    // 卸载时恢复还挂着：把状态挪出 `pending`，免得卸载后仍被调用的 `pump()`
    // 永远等一个不会再有超时兜底的门闩（dispose 之后的派单本来就只是空转）。
    if (recoveryState === 'pending') recoveryState = 'abandoned'
    dispatcher.dispose()
    outbox.dispose()
    watchdog.dispose()
    for (const off of [offEvent, offAgent]) if (typeof off === 'function') off()
    // 进程内旁证随实例一起丢掉：卸载后再拿旧记录去核账只会算错账。
    turnEnds.clear()
    if (typeof timer === 'function') timer()
    else if (timer !== undefined && typeof timer.dispose === 'function') timer.dispose()
    store.close()
  }

  /**
   * 开一张工单 —— `ticket_create` 的落库入口，派发由泵负责。
   *
   * @param record - `{ title, brief, worker, parentSession, parentRequest }`。
   * @returns `{ ok, ticketId, message }`。
   */
  const enqueue = (record) => {
    const ticketId = store.createTicket(record)
    // 立刻拉一次泵：多数情况下名额是够的，工单应当在同一个回合内就派出去，
    // 等两秒的定时器才动手会让人觉得「派单没反应」。
    void pump().catch(() => {})
    return { ok: true, ticketId, message: `Opened ticket "${record.title}" (${record.worker}); it is queued and will start as soon as a worker slot is free.` }
  }

  /**
   * 对外句柄。`ticket_create` 通过 `globalThis[RUNTIME_KEY]` 拿到的就是它
   * （为什么要走全局键，见本文件顶部 `RUNTIME_KEY` 的注释）。
   */
  const handle = {
    store,
    durable: opened.durable === true,
    file: opened.file ?? null,
    enqueue,
    pump,
    wake: () => void pump().catch(() => {}),
    list: (parentSession) =>
      typeof parentSession === 'string' && parentSession !== ''
        ? store.listByParent(parentSession)
        : store.listAll(),
    /**
     * 取消一张工单。
     *
     * 语义是「**已请求中断**」，不是「已保证停止」：底层 `interrupt` /
     * `interruptByParent` 只是把停止请求交给宿主，子会话是否真的停下、多久停下，
     * 本插件既无从得知也不再跟踪（取消后它不再是 running，watchdog 只扫 running，
     * 不会再管它）。因此措辞一律是「asked to stop」，绝不写「已停止」。
     *
     * 顺序是**先落状态、再中断**，与 watchdog 的「先中断、后落库」相反，理由：
     *  · 落状态是同步且带来源守卫的（store 的 `setStatus` 只接受 queued / running），
     *    所以它同时充当「这次取消是否还有效」的判据 —— 若这一瞬间子会话刚好
     *    `turn/end`，写会落成 0 行，我们就不会去中断一个已经正常结束的会话；
     *  · 反过来「先中断」的话，中断引发的 `turn/end` 可能在我们的 UPDATE 之前到达，
     *    turn/end 处理器看到 status 仍是 running，会把这张票标成 succeeded 并发出
     *    「工单完成了」的通知 —— 用户刚点了取消，却收到一句「完成了」。
     * 代价是：落状态到子会话真正停下这段窗口里，它的 `turn/end` 会被 turn/end
     * 处理器早退丢弃（状态已终态）。这正是取消该有的结果 —— 取消之后那份结论
     * 本来就不该再被当成一张 running 工单的成果。
     *
     * 异步：中断是异步的，返回 `Promise<{ ok, message }>`，**解析后的形状与旧同步版
     * 逐字一致**（本仓库内 `cancel` 目前没有调用方，见 index.js 只开了只读 GET 路由）。
     *
     * @param ticketId - 工单 id。
     * @returns `{ ok, message }`。
     */
    async cancel(ticketId) {
      const ticket = store.getTicket(ticketId)
      if (ticket === undefined) return { ok: false, message: `No ticket "${ticketId}".` }
      if (ticket.status !== 'queued' && ticket.status !== 'running') {
        return { ok: false, message: `Ticket "${ticket.title}" is already ${ticket.status}.` }
      }

      // 受守卫的同步迁移：0 行 = 这张票在我们读它之后已经走了别的终态
      // （成功 / 失败 / 被 watchdog 收掉）。此时既不覆盖状态，也不发中断。
      const changes = store.setStatus(ticketId, 'cancelled')
      if (changes === 0) {
        const current = store.getTicket(ticketId)
        // 票在我们读它之后被删掉了（或库被换掉）：如实说没这张票，不编一个状态。
        if (current === undefined) return { ok: false, message: `No ticket "${ticketId}".` }
        return { ok: false, message: `Ticket "${ticket.title}" is already ${current.status}.` }
      }
      // 状态落定后立刻回收映射：此后到达的 `turn/end` 在处理器里查不到条目，
      // 也就不会把一份迟到的结论写成这张票的成果（或再发一条完成通知）。
      forget(ticketId)

      const workerSession = ticket.worker_session
      // queued 的票没有子会话 —— 没有可中断的对象，落终态就完事，不当异常。
      if (ticket.status === 'queued') {
        return { ok: true, message: `Cancelled ticket "${ticket.title}".` }
      }
      if (typeof workerSession !== 'string' || workerSession === '') {
        // running 却没有 worker_session 是异常数据（旧库 / 派发中途崩溃）。中断
        // 无从下手，但名额泄漏点必须留痕，别让它无声无息。
        warn(`ticket "${ticket.title}" was running without a worker_session; there was nothing to interrupt [ROUTER-CANCEL-NO-WORKER-SESSION]`)
        return { ok: true, message: `Cancelled ticket "${ticket.title}", but it had no recorded worker session to interrupt.` }
      }

      // 中断是**尽力而为**：失败只 warn，取消本身已经生效（状态已落 cancelled）。
      // 绝不能因为宿主那边叫不停就把这次取消回滚成「没取消」—— 那会让用户以为
      // 工单还在跑，而实际上我们已经不再跟踪它了。
      try {
        await interruptWorker(workerSession, ticket.parent_session)
        log(`asked the worker session of "${ticket.title}" to stop on cancel [ROUTER-CANCEL-INTERRUPTED]`)
        return { ok: true, message: `Cancelled ticket "${ticket.title}"; its worker session was asked to stop.` }
      } catch (error) {
        warn(
          `cancel could not interrupt the worker session of "${ticket.title}" (it may keep running until it ends on its own): ` +
            `${error instanceof Error ? error.message : String(error)} [ROUTER-CANCEL-INTERRUPT-FAILED]`,
        )
        return {
          ok: true,
          message: `Cancelled ticket "${ticket.title}", but its worker session could not be interrupted and may keep running.`,
        }
      }
    },
    dispose,
  }

  // 登记到进程级全局键：`ticket-create.mjs` 在 preset 内部的另一个 context 里，
  // 拿不到本 ctx 的服务，只能从这里取。关闭时摘掉 —— 但只在还是自己那份时才摘，
  // 否则会把热替换后新实例登记的那份误删（表现是「重载后工单再也派不出去」）。
  globalThis[RUNTIME_KEY] = handle
  const unregister = dispose
  const wrappedDispose = () => {
    if (globalThis[RUNTIME_KEY] === handle) delete globalThis[RUNTIME_KEY]
    unregister()
  }
  handle.dispose = wrappedDispose

  return handle
}
export { providerOf, isCapacityError, failureText }
