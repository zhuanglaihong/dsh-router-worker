/**
 * dispatcher — 工单队列的消费者。
 *
 * ── 它解决什么问题 ────────────────────────────────────────────────────────────
 *
 * 宿主对并发名额的态度是**明确拒绝而不是排队**。原文（`startActivation` 的契约注释）：
 *
 *     At capacity, creation or cold resume rejects with ACTIVATION_LIMIT_REACHED
 *     (browser prompts receive subagent/delivery-unavailable): wait for a child
 *     to finish… Admission does not queue.
 *
 * 也就是说，用户一口气给十张工单，第 9、10 张会直接拿到一个 `ACTIVATION_LIMIT_REACHED`
 * 错误。如果 `ticket_create` 把它原样抛回去，协调者会看到「派活失败」并试图自己重试
 * —— 而它没有「等一个名额空出来」的能力，于是只能把活塞回自己的上下文或者干脆放弃。
 * 这正是「多任务」崩塌的地方。
 *
 * 所以本模块的唯一职责是：**把宿主的拒绝翻译成排队**。工单先落库为 `queued`，再由
 * 调度器按名额一张一张放出去。
 *
 * ── 为什么不自己算名额 ───────────────────────────────────────────────────────
 *
 * `subagent.maxActiveSubagents` 是宿主配置（默认 8），但它的**计数口径我们看不到**：
 * 它算的是「这一个主 Agent 下所有活着的 Subagent」，既包含我们派的，也包含用户或别的
 * 插件派的；而且名额是 process-local 的，每次新建/冷恢复前重新采样。
 *
 * 自己去读那个配置再数一遍，等于维护第二本账 —— 两本账迟早不一致（本项目在并发上限上
 * 已经踩过一次：上游插件曾有一个自己的上限字段，与宿主那个同时生效、谁先拒绝取决于
 * 运行时细节，最后被删除）。所以这里**不做预算，只做反应**：
 *
 *     尝试派 → 成功就继续 → 撞到名额拒绝就退回 queued，等下一次 pump
 *
 * 好处是它天然正确：不管名额是 1 还是 8，不管中间有没有别人派活，我们的行为都对。
 * 代价是「一次 pump 里会白撞一次失败」，可忽略不计（那是一次同步抛错，不发网络请求）。
 *
 * ── 语义边界 ─────────────────────────────────────────────────────────────────
 *
 * 只处理**本进程**创建、且**本父会话**的工单。跨进程不做（那需要分布式锁，本项目
 * 明确不做，见计划的「明确不做」一节）。
 *
 * @module dsh-router-worker/lib/dispatcher
 */

/**
 * 从错误对象里判断「是不是名额满了」。
 *
 * 宿主的错误码是 `ACTIVATION_LIMIT_REACHED`，但把它暴露成 `error.code` 还是塞在
 * `error.message` 里取决于调用路径（本地 provider 与浏览器 prompt 走的路不同）。
 * 这里两种都认，且**只**认这一个码 —— 把别的错误误判成「满了」会让工单无限排队而
 * 永远不失败，那比直接报错更难查。
 *
 * @param error - 捕获到的异常。
 * @returns 是否为名额拒绝。
 */
export function isCapacityError(error) {
  if (error === undefined || error === null) return false
  const code = typeof error.code === 'string' ? error.code : ''
  if (code === 'ACTIVATION_LIMIT_REACHED' || code === 'subagent/delivery-unavailable') return true
  const message = error instanceof Error ? error.message : String(error)
  // 只匹配这两个码的**原文**，不匹配「limit」这种泛词 —— 后者会把
  // 「limit must be less than or equal to 2000」这种完全无关的错误也算进来。
  return (
    message.includes('ACTIVATION_LIMIT_REACHED') ||
    message.includes('subagent/delivery-unavailable')
  )
}

/**
 * 创建一个调度器。
 *
 * @param options - 见下面的解构。
 * @returns `{ start, pump, wake, dispose, pending }`。
 */
export function createDispatcher(options) {
  const store = options.store
  const startActivation = options.startActivation
  const sendMessage = options.sendMessage
  const resolveMaxDepth = options.resolveMaxDepth
  const resolveParent = options.resolveParent
  const agentOptionsOf = options.agentOptionsOf
  const outbox = options.outbox
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const log = typeof options.log === 'function' ? options.log : () => {}
  const warn = typeof options.warn === 'function' ? options.warn : () => {}

  /** 把任意抛出物折成可读文本。 */
  const messageOf = (error) => (error instanceof Error ? error.message : String(error))

  /** 正在派发的工单 id 集合 —— 防止两次 pump 并发地派出同一张工单。 */
  const inFlight = new Set()
  /** 防重入的 pump promise。 */
  let pumping = null
  /** 卸载标志。 */
  let closed = false

  /**
   * 解析这张工单的**活父 Agent**。
   *
   * ── 为什么 dispatcher 必须自己解一次 ─────────────────────────────────────
   *
   * `SubagentActivationSpec` 是 `extends Omit<SubagentStartRequest, …>`
   * （`dsh-subagent/src/types.ts:29`），所以 `parent: Agent` 是**顶层必填**
   * （同文件 `:161`）。而且实现读的是 `spec.parent.id`（`dsh-subagent/src/index.ts:275`），
   * 紧接着拿它跟注册表比**对象身份**：
   *
   *     if (this.ctx.get('agents')?.get(spec.parent.id) !== spec.parent) throw UNAUTHORIZED
   *
   * 所以这里只能是**那一个活的 Agent 对象**：session id 字符串不行，重新构造的
   * 壳对象会直接撞 `UNAUTHORIZED`（比原报错更难查）。
   *
   * dispatcher 不在工具执行里（没有 `exec.agent`），只能按工单里的
   * `parent_session`（一个字符串 id）反查。反查能力由宿主平面注入
   * （`lib/runtime.js` 的 `resolveParent` 用 `ctx.get('agents')?.get(id)`）。
   *
   * 查不到时**不伪造**：那说明父会话已经结束（它的 Agent 已从注册表摘掉），此时
   * 派出去必然失败，而且失败会发生在宿主的身份校验里、指向一条与本模块无关的
   * `UNAUTHORIZED`。所以由这里给出**明确的终止**，理由写进工单的 `error` 列。
   *
   * @param ticket - store 里的一行。
   * @returns `{ ok: true, parent }`（`parent` 可能是 undefined，见下）或 `{ ok: false, reason }`。
   */
  function parentOf(ticket) {
    if (typeof resolveParent !== 'function') {
      // 没接解析器 = 调用方没接宿主平面（单测、或运行时装不上）。此时**不判死**：
      // 这一层没有能力判断父会话在不在，把「没有 parent」原样交给 startActivation
      // 才是诚实的 —— 它会给出真实原因，而不是本模块编一个。
      return { ok: true, parent: undefined }
    }
    const sessionId = ticket.parent_session
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, reason: 'the ticket records no parent session, so its worker cannot be dispatched' }
    }
    let parent
    try {
      parent = resolveParent(sessionId)
    } catch (error) {
      // 解析器自己坏了（例如 `agents` 服务不可用）：这是「判断不了」，不是「父会话没了」。
      return { ok: false, reason: `the parent agent could not be resolved: ${messageOf(error)}` }
    }
    if (parent === undefined || parent === null) {
      return {
        ok: false,
        reason: `the parent session "${sessionId}" is no longer live, so this ticket cannot be dispatched`,
      }
    }
    return { ok: true, parent }
  }

  /**
   * 攒出交给 `startActivation` 的 spec。
   *
   * 形状以宿主源码为准：任务字段**平铺**在顶层，没有 `request` 这一层。
   * 与上游 `dsh-tool-subagent/src/index.ts:317-333` 同形 —— 先攒任务对象，再 `...`
   * 展开，可选字段只在有值时才写进去（避免用显式的 undefined 顶掉后端默认值）。
   *
   * `signal` 这里是**一条新的、永不触发的** `AbortSignal`：dispatcher 跑在宿主平面、
   * 不在任何工具执行里，没有 `exec.signal` 可继承；而队列里工单的取消走的是另一条路
   * （`subagents.interrupt`，见 `lib/watchdog.js` / `runtime.js` 的 `cancel()`），
   * 与这次启动的取消信号无关。字段本身是必填（`types.ts:43`），所以不能省。
   *
   * @param ticket - store 里的一行（已带 `worker_provider`）。
   * @param parent - 活的父 Agent；解析不出来时不写入该键。
   * @returns spec。
   */
  function activationSpecFor(ticket, parent) {
    const spec = {
      provider: ticket.worker_provider,
      // ★ 短名直接当 label：这是侧栏子对话树读的那个字段。
      label: ticket.title,
      prompt: [{ type: 'text', text: ticket.brief }],
    }
    if (parent !== undefined && parent !== null) spec.parent = parent
    if (typeof resolveMaxDepth === 'function') {
      try {
        const maxDepth = resolveMaxDepth(1)
        if (maxDepth !== undefined) spec.maxDepth = maxDepth
      } catch {
        // 解析不了就不带，让服务用它自己的默认值。
      }
    }
    if (typeof agentOptionsOf === 'function') {
      // ★ 按 worker 类型配的模型：这里是**唯一**能把它带给队列派发的地方。
      // `ticket_create` 与 dispatcher 都绕过了 `dsh-tool-subagent` 直接调
      // `startActivation`，所以宿主不会再替我们把 `config.agentOptions` 算进来
      // （那条逻辑在 `dsh-tool-subagent/src/index.ts:285-297`）。
      try {
        const agentOptions = agentOptionsOf(ticket.worker)
        if (agentOptions !== undefined && agentOptions !== null) spec.agentOptions = agentOptions
      } catch (error) {
        // 读不到映射就继承父会话模型 —— 比让整张工单派不出去合理。
        warn(
          `dsh-router-worker: could not resolve agentOptions for worker "${ticket.worker}"; ` +
            `the child inherits the parent model: ${messageOf(error)} [ROUTER-DISPATCH-AGENT-OPTIONS]`,
        )
      }
    }
    spec.signal = new AbortController().signal
    spec.delivery = 'parent'
    return spec
  }

  /**
   * 派发一张工单。
   *
   * @param ticket - store 里的一行。
   * @returns `'dispatched'` / `'queued'`（名额不够）/ `'failed'`。
   */
  async function dispatchOne(ticket) {
    if (inFlight.has(ticket.id)) return 'queued'
    inFlight.add(ticket.id)
    try {
      // 父 Agent 必须先解出来：解不出来就没法派，也不该留在队列里装作还能派。
      const resolved = parentOf(ticket)
      if (resolved.ok !== true) {
        // ⚠️ 这里**绝不能**让异常漏出去：漏出去 = `pumpOnce` reject = 被 runtime 的
        // `.catch` 静默吞掉 = 这张票还是 `queued` = 下一轮再判死一次（无限循环）。
        try {
          store.markFailed(ticket.id, resolved.reason)
        } catch (error) {
          warn(
            `dsh-router-worker: ticket "${ticket.title}" (${ticket.id}) could not record why it was not ` +
              `dispatched: ${messageOf(error)} [ROUTER-DISPATCH-NO-PARENT]`,
          )
        }
        log(
          `dsh-router-worker: ticket "${ticket.title}" (${ticket.id}) cannot be dispatched: ` +
            `${resolved.reason} [ROUTER-DISPATCH-NO-PARENT]`,
        )
        return 'failed'
      }

      // ── thread 复用：同一 (父会话, thread) 已有子会话时，不再新建，而是给它发续接消息 ──
      //
      // `ticket_create` 可带一个 `thread` 主题短名；同一个 thread 下的第二张、第三张票
      // 复用第一张票建出来的那个子会话（走 sendMessage），而不是每次 spawn 一个新 child。
      // 只有注入 sendMessage（runtime 接了宿主 subagents.sendMessage）且同 (parent,thread)
      // 下确实已有带 worker_session 的**历史**票时，才走这条路；否则维持 startActivation 新建。
      // ⚠️ 查询必须用 latestReusableByThread 而不是 latestByThread：派单这一刻当前票
      // 已在库里、worker_session 仍为空，按「最近一张」查会命中它自己 → 恒不复用。
      let reusableChildId
      const thread = typeof ticket.thread === 'string' && ticket.thread !== '' ? ticket.thread : undefined
      const canLookUp =
        typeof store.latestReusableByThread === 'function' || typeof store.latestByThread === 'function'
      if (thread !== undefined && typeof sendMessage === 'function' && canLookUp) {
        let latest
        try {
          if (typeof store.latestReusableByThread === 'function') {
            // 首选：库层直接排除「还没挂上子会话的票」。
            // 派单时当前这张票**已经入库且 worker_session 为空**，用「最近一张」会拿到它自己，
            // 复用就永远判不出来 —— 那正是复用从未生效的根因。
            latest = store.latestReusableByThread(ticket.parent_session, thread)
          } else {
            // 兼容只有 latestByThread 的 store（测试替身 / 旧实现）：自己再筛一遍，
            // 至少把当前票与没有子会话的票排除掉。
            latest = store.latestByThread(ticket.parent_session, thread)
            if (latest?.id === ticket.id) latest = undefined
          }
        } catch (error) {
          // 查不到就当没有可复用的子会话 —— 复用是优化，绝不该因此判死一张能新建的票。
          latest = undefined
        }
        if (typeof latest?.worker_session === 'string' && latest.worker_session !== '') {
          reusableChildId = latest.worker_session
        }
      }

      if (reusableChildId !== undefined) {
        try {
          await sendMessage(reusableChildId, resolved.parent, ticket.brief)
        } catch (error) {
          if (isCapacityError(error)) {
            // 复用撞了名额（子会话正忙 / 投递不可用）—— 预期，退回 queued 等下一轮 pump。
            return 'queued'
          }
          const message = error instanceof Error ? error.message : String(error)
          store.markFailed(ticket.id, `reusing thread child failed: ${message}`)
          log(
            `dsh-router-worker: ticket "${ticket.title}" (${ticket.id}) failed to reuse thread child ` +
              `${reusableChildId}: ${message} [ROUTER-DISPATCH-REUSE-FAILED]`,
          )
          return 'failed'
        }

        // 消息送出去了，工单就挂在那个子会话上跑 —— 记账失败与新建路径同一套灰处理。
        try {
          store.markRunning(ticket.id, reusableChildId)
          log(
            `dsh-router-worker: ticket "${ticket.title}" (${ticket.worker}) reused thread child ` +
              `${reusableChildId} [ROUTER-DISPATCH-REUSED]`,
          )
          return 'dispatched'
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          orphanTicket(ticket, `bookkeeping failed after thread reuse: ${message}`)
          return 'failed'
        }
      }

      let activation
      try {
        activation = await startActivation(activationSpecFor(ticket, resolved.parent))
      } catch (error) {
        if (isCapacityError(error)) {
          // 名额不够 —— 这是**预期**，不是失败。工单留在 queued，等下一次 pump。
          return 'queued'
        }
        const message = error instanceof Error ? error.message : String(error)
        store.markFailed(ticket.id, `dispatch failed: ${message}`)
        log(`dsh-router-worker: ticket "${ticket.title}" dispatch failed: ${message} [ROUTER-DISPATCH-FAILED]`)
        return 'failed'
      }

      // ⚠️ 从这里往下，「工单已经派出去了」—— 子会话可能真的建成了。
      //
      // 这一段必须自己兜住所有异常：一旦漏出去，`pumpOnce` 的 promise 会 reject，
      // 被 runtime 的 `.catch(() => {})` 静默吞掉，而库里这张票**还是 `queued`**，
      // 下一轮 pump 就会再派一次同一张票（两个子代理干同一件事、烧双份额度）。
      // 所以记账失败一律推到终态 `orphaned`，绝不留在 queued。
      const childId = typeof activation?.childId === 'string' ? activation.childId : undefined
      try {
        if (childId === undefined) {
          // 宿主没回 childId，但子会话很可能已经建成。既不退回 queued（会双派），
          // 也不假装它没被派出去 —— 交给 `orphaned`，需要人看一眼。
          orphanTicket(ticket, 'dispatching returned no child session id')
          return 'failed'
        }

        store.markRunning(ticket.id, childId)
        log(
          `dsh-router-worker: ticket "${ticket.title}" (${ticket.worker}) running as ${childId} [ROUTER-DISPATCH-STARTED]`,
        )
        return 'dispatched'
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        orphanTicket(ticket, `bookkeeping failed after activation: ${message}`)
        return 'failed'
      }
    } finally {
      inFlight.delete(ticket.id)
    }
  }

  /**
   * 把一张「已经派出去、但没记上」的工单推到诚实的终态：`orphaned`。
   *
   * 为什么不是 `failed`：`failed` 会让看板显示「派活失败」，可事实上子代理**可能正在
   * 跑**，只是我们没记下它的 `worker_session`。而 runtime 靠那张反查表在 `turn/end`
   * 时找工单（`runtime.js` 的 `byWorkerSession`），表里没有它 → 它的结论大概率无人认领。
   * `orphaned` 正是 store 里已有的「派出去了但说不清」的语义（`recoverOnBoot` 也用它）。
   *
   * 写法是 `markFailed` 再 `setStatus`：`error` 字段只有 `markFailed` 会写，
   * `setStatus` 只改状态。两次写各自兜异常 —— 最坏情况至少留下日志、绝不静默，
   * 也绝不再往上抛（抛出去只会换回一张 `queued` 的票）。
   *
   * @param ticket - store 里的一行。
   * @param reason - 写进 `error` 字段的原因。
   */
  function orphanTicket(ticket, reason) {
    const id = ticket.id
    try {
      store.markFailed(id, reason)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(
        `dsh-router-worker: ticket "${ticket.title}" (${id}) could not record the failure reason: ${message} [ROUTER-DISPATCH-ORPHANED]`,
      )
    }
    try {
      // 就算上面的 markFailed 失败，这一步也要走：留在 queued 必被双派，
      // 那比「状态不完整」严重得多。
      store.setStatus(id, 'orphaned')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(
        `dsh-router-worker: ticket "${ticket.title}" (${id}) could not be marked orphaned: ${message} [ROUTER-DISPATCH-ORPHANED]`,
      )
    }
    log(`dsh-router-worker: ticket "${ticket.title}" (${id}) orphaned: ${reason} [ROUTER-DISPATCH-ORPHANED]`)
    // 结果没人认领，用户不该干等 —— 补一条给人看的通知。纯尽力而为。
    try {
      const parentSession = ticket.parent_session
      if (
        outbox !== undefined &&
        typeof outbox.enqueue === 'function' &&
        typeof parentSession === 'string' &&
        parentSession !== ''
      ) {
        outbox.enqueue({
          ticketId: id,
          parentSession,
          body: `工单「${ticket.title}」已经派出，但记账失败（${reason}），可能有一个子代理在无人认领地运行，请人工确认结果。`,
        })
        if (typeof outbox.pump === 'function') void outbox.pump().catch(() => {})
      }
    } catch {
      // 通知不是关键路径：送不到就算了，日志已经留下了。
    }
  }

  /**
   * 抽一轮队列。
   *
   * 每轮只派一张排队最久的工单，然后**重新**取下一张。这个「一次一张」的形状是刻意的：
   * 派完一张之后名额状态变了，继续按旧快照派就会连着撞墙；重新取一张的成本是一次
   * 索引查询，可以忽略。
   *
   * 停在三种情况：没有 queued 了 / 撞到名额 / 派发失败（失败的不该阻塞后面的）。
   *
   * @param limit - 最多派几张（防止一次 pump 吃太久）。
   * @returns `{ dispatched, failed, capacity }`。
   */
  async function pumpOnce(limit = 8) {
    const stats = { dispatched: 0, failed: 0, capacity: false }
    if (closed) return stats

    for (let index = 0; index < limit; index += 1) {
      if (closed) break
      const ticket = pickNext()
      if (ticket === undefined) break
      const outcome = await dispatchOne(ticket)
      if (outcome === 'dispatched') {
        stats.dispatched += 1
        continue
      }
      if (outcome === 'failed') {
        stats.failed += 1
        continue
      }
      // 名额不够：立刻停手。继续试只会连着撞同一堵墙。
      stats.capacity = true
      break
    }
    return stats
  }

  /**
   * 取下一张该派的工单。
   *
   * `worker_provider` 是 `ticket_create` 写进 `worker` 列的类型键（`subagent` /
   * `subagent_minimal` / …），这里映射成 provider 名。映射表刻意与
   * `ticket-create.mjs`、`composition.mjs` 保持一致的三份之一 —— 三处都能改错，
   * 但只有这里错了会导致「工单派不出去」，所以错得最响。
   *
   * @returns 带 `worker_provider` 的工单行，或 undefined。
   */
  function pickNext() {
    const row = store.nextQueued()
    if (row === undefined) return undefined
    return { ...row, worker_provider: providerOf(row.worker) }
  }

  /**
   * 防重入的泵。
   *
   * @param limit - 最多派几张。
   * @returns 统计。
   */
  function pump(limit = 8) {
    if (closed) return Promise.resolve({ dispatched: 0, failed: 0, capacity: false })
    if (pumping !== null) return pumping
    pumping = pumpOnce(limit).finally(() => {
      pumping = null
    })
    return pumping
  }

  /**
   * 「有事可做了」的信号。
   *
   * 调用点有三处：新工单入队、子代理结束（名额腾出来一个）、定时器兜底。它只是触发
   * 一次 pump，不做排队 —— 因为 pump 自身已经是幂等的，重复触发没有副作用。
   *
   * @returns 统计。
   */
  function wake() {
    return pump()
  }

  /** 卸载。 */
  function dispose() {
    closed = true
  }

  /** 当前排队中的数量（看板与日志用）。 */
  function pending() {
    return store.listByStatus('queued').length
  }

  return { start: dispatchOne, pump, wake, dispose, pending }
}

/**
 * worker 类型键 → provider 名。
 *
 * ⚠️ 必须与 `presets/router-worker/ticket-create.mjs` 的 `WORKER_PROVIDERS` 和
 * `composition.mjs` 的 `WORKER_PROVIDERS` **逐字一致**。三份各自保留而不是互相
 * import，是为了守住「子模块零相对 import」的约定（相对 import 不继承入口的 `?v=N`
 * query，改了文本会取回旧模块且不报错 —— 这个坑本项目已经踩过）。
 *
 * @param workerType - 工单的 `worker` 列。
 * @returns provider 名。
 */
export function providerOf(workerType) {
  switch (workerType) {
    case 'subagent_fork':
      return 'fork'
    case 'subagent_ptc':
      return 'router_worker_ptc'
    case 'subagent_minimal':
      return 'router_worker_minimal'
    default:
      return 'spawn'
  }
}
