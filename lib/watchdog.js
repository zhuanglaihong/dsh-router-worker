/**
 * Watchdog —— 给「没崩、没结束、也不再产出」的工单收尾。
 *
 * # 它补的是哪一格
 *
 * runtime.js 已经盖住了两类异常：
 *   · worker 正常跑完 → `session/event` 的 `turn/end` 判 succeeded / failed；
 *   · 进程重启        → `recoverOnBoot` 用 `listChildren` 把失联的 running 标失败。
 *
 * 但有一种情况两个机制都够不到：**子会话还活着（或看起来活着），却不再有任何事件**
 * —— 网络挂起、模型卡死、工具调用僵住、上游流断在半路。`turn/end` 不会来，
 * `agent/disposed` 也不会来，工单会永远挂在 `running`，占着一个并发名额，
 * 后面的 queued 也永远派不出去。Watchdog 就是给这一格兜底的。
 *
 * 文章里它属于「持久自愈」；本插件不做 LLM 判断跑偏（成本不可靠），只做
 * 「静默超时」这一条机械判据。
 *
 * # 为什么是独立的纯模块
 *
 * 和 store / outbox / dispatcher 一样，本文件**不认识宿主**：不 import cordis、
 * 不看 ctx、不碰 DOM。它只通过注入的函数与外界交互，所以可以在任何机器上
 * 用假 store + 假时钟跑单测，不必等 15 分钟，也不必起 Electron。
 * 所有宿主相关的接线都在 `lib/runtime.js`。
 *
 * # 心跳从哪来
 *
 * 判「静默」不能只看工单行的 `updated_at` —— 那列只在状态流转时变，一个正在
 * 流式输出、连续调工具的 worker 一行都不写，15 分钟后照样会被误杀。
 * 所以心跳来自 `session/event`：`runtime.js` 在收到被跟踪子会话的**任意**事件时
 * 调 `touch(sessionId)`，本模块记住最后一次活动时间。
 *
 * 重启后被 `recoverOnBoot` 判定为 kept 的工单，`runtime.js` 会补一次 `touch`，
 * 给它们一个完整的宽限期 —— 否则一张重启前已经跑了 20 分钟的活，会在重启后
 * 第一轮巡检里立刻被判死。
 */

/** 巡检间隔。60 秒足够：阈值是 15 分钟，早一秒晚一秒没有区别。 */
export const WATCHDOG_INTERVAL_MS = 60_000
/** running 静默多久算卡死。 */
export const WATCHDOG_STUCK_MS = 15 * 60_000
/** queued 等多久开始提醒（只告警，不改状态 —— 排队等名额本身是合法的）。 */
export const WATCHDOG_QUEUED_WARN_MS = 30 * 60_000

/**
 * 单次「判活」查询（`isAlive` → 宿主的 `listChildren`）的等待上限。
 *
 * 判活查询会挂住，不是抛错：父会话在等审批、父会话已被归档、或宿主实现有 bug 时，
 * `await listChildren(...)` 可以**永不 resolve**。而 `sweep` 是靠共享 promise 串行化的
 * （同一时刻只有一轮在跑），这一挂就让本轮永不返回、后续所有轮次永不启动 —— 巡检
 * 正是「静默超过 15 分钟就判死并中断」这条唯一的自愈机制，它一死，卡死的工单永远
 * 无人收尾，而且既没有错误也没有日志。所以这个 await 必须有上限。
 *
 * 取 10 秒，与 `runtime.js` 的 `RECOVER_TIMEOUT_MS` 同量级（同样的宿主、同样的挂住
 * 原因）。**刻意不共享那个常量**：它没有 export，而为了一个数字去把 watchdog 反向
 * 依赖到宿主接线层（runtime.js）会毁掉本文件「纯逻辑、不认识宿主」的分层；何况那是
 * 派单管道的预算、这里是巡检管道的预算，失效代价不同，将来完全可能各自调整。
 * 卡死工单是 15 分钟量级的事，等 10 秒不影响判断，也不会让一轮巡检拖太久。
 */
export const ALIVE_PROBE_TIMEOUT_MS = 10_000

const STUCK_REASON =
  'no progress for 15 minutes; the worker was interrupted and this ticket was marked failed'
const LOST_REASON = 'worker session disappeared without a turn/end (session lost while running)'

/**
 * @typedef {object} WatchdogOptions
 * @property {object} store                     - store.js 的句柄（`listByStatus` / `transition`
 *                                                或 `markFailed` / `getTicket`）。优先用
 *                                                `transition(id, 'running', 'failed', patch)`，
 *                                                它返回写入行数，0 表示「判迟了」。
 * @property {(ticket: object, body: string) => void} notify - 把结论写进 outbox，送回父会话。
 * @property {(childSessionId: string, parentSessionId: string) => Promise<void>} [interrupt]
 *           中断一个卡住的子会话。抛错不影响判失败。
 * @property {(parentSession: string, childSessionId: string) => Promise<boolean>} [isAlive]
 *           查子会话是否还活着。不提供时按「还活着」处理（仍会尝试中断）。
 *           三种返回值都认：`true` = 活着，`false`（及其它非 true 值）= 确认没了，
 *           `undefined` = 问不出结论。**超时按 `undefined` 处理**，见 `aliveTimeoutMs`。
 * @property {(ticket: object) => Promise<'settled'|'unknown'>|('settled'|'unknown')} [reconcile]
 *           判死前的第二次核对：这张票是不是**其实已经正常结束了**，只是完成回执没能
 *           落到它身上（宿主把两次投递拼进同一个回合、登记有窗口、历史 FIFO 缺陷都
 *           会造成这种形态）。返回 `'settled'` 表示「已经按成功收尾，别再改」——本轮
 *           跳过中断、跳过写库、跳过「卡住」通知。其它任何返回值（含抛错、超时之外
 *           的异常）一律 `'unknown'`，按原判据继续判失败：**绝不因为「问不出来」放过
 *           一张真卡死的单**，那是本模块存在的意义。
 * @property {number} [aliveTimeoutMs]         - 单次判活查询的等待上限，默认
 *                                              `ALIVE_PROBE_TIMEOUT_MS`。超时只会让这一单
 *                                              本轮「不下结论」，绝不会判成 failed。
 * @property {() => number} [now]              - 可注入时钟，测试用。
 * @property {(msg: string) => void} [log]
 * @property {(msg: string) => void} [warn]
 * @property {number} [intervalMs]
 * @property {number} [stuckMs]
 * @property {number} [queuedWarnMs]
 * @property {object} [timer]                  - 宿主的 `ctx.timer`；提供时 `start()` 自己挂定时。
 */

/**
 * 建一个 Watchdog。
 *
 * @param {WatchdogOptions} options
 * @returns {{touch: Function, sweep: Function, start: Function, dispose: Function,
 *            lastActivityOf: Function}}
 */
export function createWatchdog(options) {
  const {
    store,
    notify,
    interrupt,
    isAlive,
    reconcile,
    now = () => Date.now(),
    log = () => {},
    warn = () => {},
    intervalMs = WATCHDOG_INTERVAL_MS,
    stuckMs = WATCHDOG_STUCK_MS,
    queuedWarnMs = WATCHDOG_QUEUED_WARN_MS,
    aliveTimeoutMs = ALIVE_PROBE_TIMEOUT_MS,
    timer,
  } = options

  /** 子会话 id → 最近一次活动时间戳。 */
  const lastActivity = new Map()
  /** 已经提醒过「排队太久」的工单 id，避免每 60 秒刷一条同样的 warn。 */
  const warnedQueued = new Set()

  let closed = false
  /** 共享的 in-flight promise，防止两轮巡检并发时把同一张工单判两次。 */
  let sweeping = null
  let stopTimer

  /**
   * 记一次心跳。`session/event` 里凡是来自被跟踪子会话的事件都调它。
   * 只在字符串非空时记，避免 undefined 变成 Map 的键。
   */
  const touch = (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') lastActivity.set(sessionId, now())
  }

  /** 给测试与看板用的只读视图。 */
  const lastActivityOf = (sessionId) => lastActivity.get(sessionId)

  /**
   * 问一次「这个子会话还活着吗」，**带超时**。
   *
   * 返回 `{ verdict, timedOut }`；verdict 有三种，这个三分法是本模块的正确性核心：
   *   · `'alive'`   —— 宿主明确回了 `true`；
   *   · `'gone'`    —— 宿主明确回了别的（`false`，或任何非 true 的值；口径与既有
   *                    用例「严格 === true」一致，不改）；
   *   · `'unknown'` —— **问不出结论**：查询超时，或 `isAlive` 返回 `undefined`。
   *
   * 为什么 `'unknown'` 必须与 `'gone'` 分开：`'gone'` 会把这单写成 failed，并给父会话
   * 发「子会话已失联」。超时只说明「这个问题没答上来」，不说明会话没了。把超时当
   * `'gone'` = 凭空误杀一张可能还在跑的工单，还给用户发一条与事实相反的通知。宁可
   * 这一轮什么都不做：只要不写库，工单就仍然是 running，下一轮还会再问一次。
   *
   * 晚到的结果：用 `Promise.race` 时只采纳先 settle 的那个，落后的那个即使后来
   * resolve / reject 也既不会被二次处理、也不会重复告警（它的值没人看）；每轮 sweep
   * 各自建一份门闩，所以上一轮晚到的结果不可能渗进下一轮。
   * 定时器在 finally 里清掉，并尽量 `unref()`，别让 10 秒的门闩把事件循环留住。
   */
  const probeAlive = async (ticket, sid) => {
    if (typeof isAlive !== 'function') return { verdict: 'alive', timedOut: false }

    let timerId
    const deadline = new Promise((resolve) => {
      timerId = setTimeout(() => resolve({ verdict: 'unknown', timedOut: true }), aliveTimeoutMs)
      // 浏览器的 setTimeout 返回数字 id，没有 unref；Node 的 Timeout 有。有就调。
      if (typeof timerId?.unref === 'function') timerId.unref()
    })

    let answer
    try {
      // 同步抛错与异步 reject 走同一口径：既有容错路径是「按还活着处理」（顶多多一次
      // 注定空转的 interrupt），本任务不动它。
      answer = Promise.resolve(isAlive(ticket.parent_session, sid)).then(
        (value) => {
          if (value === true) return { verdict: 'alive', timedOut: false }
          // undefined = 宿主说不出结论（例如没接 subagents 服务，或实现漏了 return）。
          // 不能当作「确认没了」。
          if (value === undefined) return { verdict: 'unknown', timedOut: false }
          return { verdict: 'gone', timedOut: false }
        },
        () => ({ verdict: 'alive', timedOut: false }),
      )
    } catch {
      clearTimeout(timerId)
      return { verdict: 'alive', timedOut: false }
    }

    try {
      return await Promise.race([answer, deadline])
    } finally {
      clearTimeout(timerId)
    }
  }

  /**
   * 跑一轮巡检。
   *
   * 三条规则：
   *   1. running 且静默超过 stuckMs → 中断子会话 + **受守卫地**写成 failed + 通知父会话。
 *      落库返回 0 行（说明它在我们 await 期间已经不是 running 了）时，跳过通知与记账
 *      —— 判迟了就该闭嘴，而不是把一次成功改写成失败；
   *   2. running 但 `worker_session` 为空 → **跳过**，交给 `recoverOnBoot` 处理，不猜；
   *   3. queued 超过 queuedWarnMs → 只 warn 一次，不改状态。
   *
   * 判活查询（规则 1 里的 `isAlive`）带超时，见 `probeAlive`：超时 / 宿主说不出结论
   * 时本单**不下结论**（计入 `skipped`，工单保持 running 等下一轮），绝不写成 failed。
   * 这条保证也意味着「宿主查询挂住」不会再让整轮 sweep 永不返回、把后续轮次一起拖死。
   *
   * outbox 的「重试 ≥10 次标红」不在本模块：outbox.js 的 `markOutboxDead` 已经做了，
   * 再判一次会重复告警。
   *
   * @returns {Promise<{checked: number, stuck: number, warned: number, healthy: number, skipped: number}>}
   *          `skipped` = 本轮**没有下结论**的 running 行（缺子会话 id，或判活查询没能确认）。
   *          被 `reconcile` 证实「其实已经正常结束」而放过的行计入 `healthy`（已有结论，不改契约）。
   */
  const sweep = () => {
    if (closed) return Promise.resolve({ checked: 0, stuck: 0, warned: 0, healthy: 0, skipped: 0 })
    if (sweeping !== null) return sweeping

    sweeping = (async () => {
      const result = { checked: 0, stuck: 0, warned: 0, healthy: 0, skipped: 0 }
      try {
        const at = now()
        const running = store.listByStatus('running')
        const queued = store.listByStatus('queued')
        result.checked = running.length
        const liveSessions = new Set()

        for (const ticket of running) {
          const sid = ticket.worker_session
          if (typeof sid !== 'string' || sid === '') {
            // 没有子会话 id 的 running 行是异常数据，但**不是** Watchdog 该判的：
            // recoverOnBoot 会把它标成 failed 并写明原因。这里猜只会猜错。
            result.skipped++
            continue
          }
          liveSessions.add(sid)

          const last = lastActivity.get(sid)
          if (last === undefined) {
            // 第一次见到这张工单 —— 最常见于重启后被 `recoverOnBoot` 判定为 kept
            // 的行。以「现在」为心跳起点，给一整个宽限期；绝不能用持久化的
            // `started_at`，那可能是 20 分钟前，会让一张刚恢复、其实还在跑的活
            // 在第一轮巡检里立刻被误杀。本轮只登记、不判。
            lastActivity.set(sid, at)
            result.healthy++
            continue
          }
          const silentFor = at - last
          if (silentFor < stuckMs) {
            result.healthy++
            continue
          }

          // 越过阈值。先问「还活着吗」：活着 → 主动中断；确认没了 → 省掉那次调用；
          // **问不出结论（超时 / 返回值是 undefined）→ 本轮什么都不做**。
          //
          // 这里绝不能把「问不出来」并入「确认没了」：那会把这单写成 failed，还给父会话
          // 发一条「子会话已失联」。超时只是宿主没答上来，工单可能还在跑 —— 误杀的代价
          // 比晚一轮收尾大得多。跳过时**不动** `lastActivity`：下一轮它仍然「静默超时」，
          // 会立刻重问，不会因此白拿一个 15 分钟宽限期。
          const probe = await probeAlive(ticket, sid)
          if (probe.verdict === 'unknown') {
            result.skipped++
            warn(
              `watchdog could not confirm the worker session for "${ticket.title}": ` +
                (probe.timedOut
                  ? `liveness probe did not settle within ${aliveTimeoutMs} ms`
                  : 'liveness probe returned no verdict') +
                '; leaving it running and retrying next round ' +
                (probe.timedOut
                  ? '[ROUTER-WATCHDOG-ALIVE-TIMEOUT]'
                  : '[ROUTER-WATCHDOG-ALIVE-UNCONFIRMED]'),
            )
            continue
          }
          // 判死前先问一次「它是不是其实已经正常结束了」。
          //
          // 这是**唯一**会改变结论的外部输入，所以只有明确回 `'settled'` 才放过；
          // 抛错、没注入、返回别的值一律当 `'unknown'` 走原判据 —— 不让一个新的钩子
          // 成为「卡死单永远没人收尾」的新路子。放在 interrupt 之前：确认已结束的会话
          // 不该再被中断一次。
          if (typeof reconcile === 'function') {
            let verdict
            try {
              verdict = await reconcile(ticket)
            } catch (error) {
              verdict = 'unknown'
              warn(
                `watchdog could not re-check ticket "${ticket.title}" before failing it: ` +
                  `${error instanceof Error ? error.message : String(error)} [ROUTER-WATCHDOG-RECONCILE-FAILED]`,
              )
            }
            if (verdict === 'settled') {
              lastActivity.delete(sid)
              // 本轮的记账口径沿用 `healthy`：这张票已经有结论了（由它自己的回执收的），
              // 不需要新的 `stuck`/`skipped` 计数改变既有对账契约。
              result.healthy++
              log(
                `watchdog left ticket "${ticket.title}" to its own completion receipt ` +
                  '[ROUTER-WATCHDOG-RECONCILED]',
              )
              continue
            }
          }

          const alive = probe.verdict === 'alive'

          if (alive && typeof interrupt === 'function') {
            try {
              await interrupt(sid, ticket.parent_session)
              log(
                `watchdog interrupted "${ticket.title}" after ${Math.round(silentFor / 60_000)} min of silence ` +
                  '[ROUTER-WATCHDOG-INTERRUPTED]',
              )
            } catch (error) {
              // 中断失败**不改变**判失败的方向：留一张永远 running 的单比误留一个
              // 还在跑的 worker 更糟。只记一条，让排障时知道 interrupt 没生效。
              warn(
                `watchdog could not interrupt "${ticket.title}": ` +
                  `${error instanceof Error ? error.message : String(error)} [ROUTER-WATCHDOG-INTERRUPT-FAILED]`,
              )
            }
          }

          const reason = alive ? STUCK_REASON : LOST_REASON
          // 受守卫的写入：只有这一行**此刻仍是 running** 才落库。
          //
          // 必须用 `transition` 而不是裸 `markFailed`：上面 `isAlive` / `interrupt` 都是
          // await，在这段窗口里子代理完全可能刚好 `turn/end`，`runtime.js:381-397` 已经把它
          // 标成 succeeded。无守卫的 UPDATE 会把那个成功覆盖成失败；守卫让这次写变成 0 行，
          // 而 0 行正是「我的判断已经过时」的信号。
          //
          // 兼容：不认识 `transition` 的 store（测试替身、旧实现）退回 `markFailed`，它的
          // 返回值若为 undefined 就按「写进去了」处理 —— 不能把「无从得知」误判成「没写」。
          const changes =
            typeof store.transition === 'function'
              ? store.transition(ticket.id, 'running', 'failed', { error: reason, finishedAt: at })
              : store.markFailed(ticket.id, reason)

          if (changes === 0) {
            // 没写进去 = 我们判迟了。这时**绝不能**覆盖状态，也**绝不能**发那条
            // 「卡住超过 15 分钟」的通知 —— 用户收到一句与事实相反的话，比什么都不知道更糟。
            //
            // 残留（本次刻意不修）：上面那刀 interrupt 已经发出去了。顺序是「先中断、
            // 后落库」，改顺序会牵动既有巡检用例，所以留在这里：若会话其实已结束，这次
            // interrupt 是空转；若它确实还活着，中断正是我们要的止损。真正治不干净的是
            // 「刚成功却被我们中断」这一瞬 —— 守卫至少保住了状态与通知这两件用户可见的事。
            lastActivity.delete(sid)
            log(
              `watchdog skipped ticket "${ticket.title}": it left running before the verdict landed ` +
                '[ROUTER-WATCHDOG-SUPERSEDED]',
            )
            continue
          }

          lastActivity.delete(sid)
          result.stuck++
          log(`watchdog marked ticket "${ticket.title}" failed: ${reason} [ROUTER-WATCHDOG-FAILED]`)
          notify(
            ticket,
            alive
              ? `工单「${ticket.title}」卡住超过 15 分钟没有进展，已被中断并标记为失败。`
              : `工单「${ticket.title}」的子会话已失联，已标记为失败。`,
          )
        }

        for (const ticket of queued) {
          const waited = at - (ticket.created_at ?? at)
          if (waited >= queuedWarnMs && !warnedQueued.has(ticket.id)) {
            warnedQueued.add(ticket.id)
            result.warned++
            warn(
              `ticket "${ticket.title}" has been queued for ${Math.round(waited / 60_000)} min — ` +
                'still waiting for a free worker slot [ROUTER-WATCHDOG-QUEUED]',
            )
          }
        }

        // 两张表都按「当前还有的」收敛，别让 Map/Set 随会话历史无限长。
        for (const sid of lastActivity.keys()) if (!liveSessions.has(sid)) lastActivity.delete(sid)
        const queuedIds = new Set(queued.map((row) => row.id))
        for (const id of warnedQueued) if (!queuedIds.has(id)) warnedQueued.delete(id)
      } catch (error) {
        // 巡检本身出错不能让定时器的宿主回调炸掉。
        warn(`watchdog sweep failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return result
    })()

    return sweeping.finally(() => {
      sweeping = null
    })
  }

  /** 挂上 60 秒定时。宿主没有 timer 服务时安静降级：仍可手动 sweep（测试/看板用）。 */
  const start = () => {
    if (closed || stopTimer !== undefined) return
    try {
      stopTimer = timer?.interval?.(() => {
        void sweep()
      }, intervalMs)
    } catch {
      stopTimer = undefined
    }
  }

  const dispose = () => {
    if (closed) return
    closed = true
    if (typeof stopTimer === 'function') stopTimer()
    else if (stopTimer !== undefined && typeof stopTimer.dispose === 'function') stopTimer.dispose()
    lastActivity.clear()
    warnedQueued.clear()
  }

  return { touch, sweep, start, dispose, lastActivityOf }
}

export { STUCK_REASON, LOST_REASON }
