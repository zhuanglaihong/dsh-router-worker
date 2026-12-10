/**
 * router-worker-ticket-create — 把「派活」升格为「开一张工单」。
 *
 * ── 它解决什么问题 ────────────────────────────────────────────────────────────
 *
 * 上游的四个委派工具（`subagent` / `subagent_fork` / `subagent_ptc` /
 * `subagent_minimal`）都接受一个 `description`，而那个字段会进宿主记录的
 * `subagentCatalog.label` —— `dsh-router-worker` 的侧栏子对话树显示的就是它。
 *
 * 问题是 `description` 在那些工具的 schema 里是**可选**的，且描述只有一句
 * “A short (3-5 word) label for display”。实测里协调者十次有九次不传，于是侧栏
 * 显示的是提示词正文的第一行（`You are a worker executing…`），用户完全看不出
 * 每个子对话在干什么。
 *
 * 本模块把「起名」从**可选参数**变成**工单的第一等字段**：
 *
 *     ticket_create({ title: '核对版本号', brief: '……' })
 *
 * `title` 必填、有字符数上限、直接作为 `label` 传给 `startActivation`。这样侧栏
 * 天然是短语，而不是靠提示词里写「记得传 description」这种容易漂移的软约束。
 *
 * ── 为什么是「工单」而不是又一个委派工具 ──────────────────────────────────────
 *
 * Phase 1 只做「起名 + 委派」，工单记录暂时留在内存里（`ticketId` 已经是稳定的
 * UUID 形状，便于日志对照）。Phase 2 会把同一张表落到 `node:sqlite`
 * （`$DSH_HOME/state/router-worker/tickets.db`），届时本模块的 `execute` 换成
 * 「先写库、再入队」，对模型**完全透明** —— 工具名、参数、返回形状都不变。
 *
 * 所以这里刻意**不**把 state 做成配置项，也**不**导出内部 Map：工单的持久化是
 * Phase 2 的实现细节，提前暴露只会让模型学会依赖一个会变的东西。
 *
 * ── 为什么 `title` 的限制是 2–40 字 ──────────────────────────────────────────
 *
 * 下限 2：一个字的名字（「查」「改」）不携带任何信息，等于没起名。
 * 上限 40：侧栏一行大约能放下 20 个汉字（再长就省略号），40 是「略超但要能完整
 * 显示在悬浮提示里」的长度；再长就说明协调者在写任务书标题而不是短名。
 * 这两个数**只在这里校验**，不写进 schema 的 `maxLength` —— JSON Schema 的
 * 字符计数按 code point 算，与用户看到的「字」在 emoji / 组合字上不一致，容易
 * 把一条合法短名拒掉。校验放在 `execute` 里才能给出**可读的中文拒绝**。
 *
 * ── 失败取向 ─────────────────────────────────────────────────────────────────
 *
 * 与 `preset-dispatch.mjs` 同向：**绝不吞错**。派不出去时把原因原样带回去，让
 * 协调者能改派（换 worker 类型 / 缩并发 / 修目录），而不是对着一个空 id 发呆。
 *
 * @module dsh-router-worker/presets/router-worker/ticket-create
 */

import { randomUUID } from 'node:crypto'

/** Cordis 插件名，用于 loader 诊断。 */
export const name = 'router-worker-ticket-create'

/**
 * 注册 `ticket_create` 需要工具注册表与子代理服务。
 *
 * 用 `inject` 而不是「apply 里探测」：本模块的全部价值就是这条委派路径，服务不在时
 * 注册一个必然失败的工具只会让协调者白烧一轮。让 loader 把它显示为
 * “waiting for subagents” 比塞一个坏工具诚实。
 */
export const inject = ['tools', 'subagents']

/** 工具名 —— 与协调者保留集里的那一项必须逐字一致。 */
export const TOOL_NAME = 'ticket_create'

/**
 * 四类 worker 的「类型键 → provider 名」映射。
 *
 * ⚠️ 必须与 `composition.mjs` 的 `WORKER_PROVIDERS` **逐字一致**。
 * 两个文件各自留一份而不是互相 import，是为了守住本目录「子模块零相对 import」的
 * 约定（相对 import 不继承入口的 `?v=N` query，改文本后会取回旧模块且不报错）。
 * 代价是改一处必须改两处。
 */
const WORKER_PROVIDERS = {
  subagent: 'spawn',
  subagent_fork: 'fork',
  subagent_ptc: 'router_worker_ptc',
  subagent_minimal: 'router_worker_minimal',
}

/** 允许的 worker 类型（顺序即 schema 里的枚举顺序，从最常用到最窄）。 */
const WORKER_TYPES = ['subagent', 'subagent_minimal', 'subagent_ptc', 'subagent_fork']

/** 短名的长度区间（按字符长度计，见文件头注释）。 */
const TITLE_MIN = 2
const TITLE_MAX = 40

/**
 * Router 运行时在 `globalThis` 上的键。
 *
 * ⚠️ 必须与 `lib/runtime.js` 的 `RUNTIME_KEY` **逐字一致**（同一个
 * `Symbol.for` 描述符）。这里不 import 那个文件，理由同上面的 `WORKER_PROVIDERS`：
 * 本目录守「子模块零相对 import」的约定。`Symbol.for` 走的是全局符号注册表，
 * 同一个字符串在任何模块实例里都解析成同一个符号，所以两边不必共享代码。
 */
const ROUTER_RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      description:
        'The ticket title: a short (2-40 characters, ideally 3-5 words) name for this piece of work, in the user\u2019s language. ' +
        'It is what the user sees in the sidebar for this child conversation, so name the deliverable, not the method: ' +
        '「核对版本号」「修 0.2.0 打包清单」 rather than 「assistant」「task」 or the first line of the brief.',
    },
    brief: {
      type: 'string',
      description:
        'The complete, self-contained task brief. The worker does not see this conversation, so everything it needs must be here: ' +
        'goal, verified current state, project conventions, safety rails, write scope, numbered steps, conditional branches, ' +
        'stop conditions, and the report format.',
    },
    worker: {
      type: 'string',
      enum: WORKER_TYPES,
      description:
        'Which kind of worker runs this ticket. Defaults to `subagent` (full tool surface). ' +
        '`subagent_minimal` is read-only (investigate and report); `subagent_ptc` writes programs instead of calling tools one by one ' +
        '(best for filtering/aggregating large amounts of data); `subagent_fork` continues from this conversation\u2019s completed turns.',
    },
    thread: {
      type: 'string',
      description:
        'Optional short topic name. Tickets opened with the same `thread` reuse the same child session ' +
        '(the first ticket builds it, later ones continue it via a message instead of spawning a new child). ' +
        'Omit it to open a fresh child per ticket (the historical behaviour).',
    },
  },
  required: ['title', 'brief'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'False when the ticket was refused; the message says why.' },
    ticketId: { type: 'string', description: 'Stable ticket id, present only when ok.' },
    subagentId: { type: 'string', description: 'Durable child session id, present only when ok.' },
    worker_session: { type: 'string', description: 'Child session id this ticket will reuse (present only when a same-thread child already exists).' },
    message: { type: 'string', description: 'Human-readable result, or the exact refusal.' },
  },
  required: ['ok', 'message'],
}

/**
 * 每次进程只警告一次的记录器（与本目录其余模块同款）。
 *
 * @param ctx - 插件上下文。
 * @returns 记录函数。
 */
function warnOnceFactory(ctx) {
  const seen = new Set()
  return (message) => {
    if (seen.has(message)) return
    seen.add(message)
    try {
      ctx.logger?.warn?.(`dsh-router-worker/ticket-create: ${message}`)
    } catch {
      // 日志通道不可用不能反过来炸掉会话。
    }
  }
}

/**
 * 判断一个 agent 是不是被委派出来的子代理。
 *
 * 三个信号任一成立即视为子代理 —— 与 `coordinator-guard.mjs` / `minimal-guard.mjs` /
 * `subagent-mode.mjs` / `approval-gate.mjs` / `preset-dispatch.mjs` 保持**同一条判据**。
 *
 * 这里必须挡住的原因很机械：委派深度固定为 1，worker 再开票只会在 `startActivation`
 * 里撞 `subagent depth 2 exceeds maxDepth 1`。那次失败白烧一轮，而报错指向深度限制、
 * 与本模块毫无关系，很容易被误读成「工单功能坏了」。
 *
 * @param agent - 待判定的 agent。
 * @returns 是否为被委派的子代理。
 */
function isDelegatedChild(agent) {
  const header = agent?.session?.header
  if (header === undefined || header === null || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (typeof header.parentSession === 'string' && header.parentSession !== '') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  return false
}

/**
 * 规范化并校验短名。
 *
 * 只做两件保守的事：去掉首尾空白、把内部连续空白折成一个空格。**不做**大小写或标点
 * 改写 —— 中文短名不需要，而擅自改写用户语言里的名字比原样保留更糟。
 *
 * @param raw - 模型传进来的 `title`。
 * @returns `{ ok: true, title }` 或 `{ ok: false, message }`。
 */
function normalizeTitle(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, message: 'A `title` is required: a short (2-40 character) name for this ticket.' }
  }
  const title = raw.trim().replace(/\s+/g, ' ')
  if (title === '') {
    return { ok: false, message: 'A `title` is required: a short (2-40 character) name for this ticket.' }
  }
  const length = [...title].length
  if (length < TITLE_MIN) {
    return {
      ok: false,
      message: `The ticket title "${title}" is too short (${length} character). Name what this ticket produces, in 3-5 words.`,
    }
  }
  if (length > TITLE_MAX) {
    return {
      ok: false,
      message:
        `The ticket title is ${length} characters, over the ${TITLE_MAX} limit. That usually means the brief was pasted into the title: ` +
        'put the task in `brief` and give the ticket a 3-5 word name.',
    }
  }
  return { ok: true, title }
}

/**
 * 取一个**真**可用的取消信号。
 *
 * `SubagentActivationSpec.signal` 是必填字段（宿主
 * `dsh-subagent/src/types.ts:43`，实现 `dsh-subagent/src/index.ts:267-292` 会把它
 * 原样转给 provider）。宿主的 `assertCapabilities`（同文件 `:580-600`）**不**校验
 * 它，所以传 `undefined` 不会立刻报错，而是把它带到 provider 里再炸 —— 那种失败
 * 离根因很远，本函数就是为了不让它发生。
 *
 * 工具执行上下文里的 `exec.signal` 一直存在（宿主自己的委派工具在
 * `dsh-tool-subagent/src/index.ts:315` / `:331` 都是直接用的），因此正常路径原样透传；
 * 只有拿不到时才退化成一条**永不触发**的信号：派发已经成功，语义上「没有取消源」
 * 比「一上来就是 aborted」正确。
 *
 * @param exec - 工具执行上下文。
 * @returns `AbortSignal`（宿主给的那个，或一条新的）。
 */
function signalOf(exec) {
  const signal = exec?.signal
  if (signal !== undefined && signal !== null) return signal
  return new AbortController().signal
}

/**
 * 把工具返回值归一成**无损 JSON**。
 *
 * 宿主的 `output` 校验要求返回值能被 `JSON.parse(JSON.stringify(v))` 复原：值为
 * `undefined` 的对象字段会被 `JSON.stringify` **静默丢掉**，宿主因此判整次调用失
 * 败（`tool "ticket_create" returned invalid output: value is not lossless JSON`）。
 * 本工具曾因为复用分支里写了 `worker_session: undefined` 撞上这条校验 —— 一次
 * 调用既不开票也不起子会话。所以出口处统一过一遍：
 *
 * · 对象里值为 `undefined` 的键**整个省略**（不是改 null：`OUTPUT_SCHEMA` 里
 *   optional 字段是 `type: "string"`，null 反而不合规）；
 * · 数组里的 `undefined` 改 `null`（这是 `JSON.stringify` 的语义，保持往返相等）；
 * · `NaN` / `Infinity` 改 `null`，`Date` 改 ISO 字符串，`BigInt` 改十进制字符串；
 * · 其余原始类型原样返回。
 *
 * @param value - 即将交给宿主的返回值。
 * @returns 与 `JSON.parse(JSON.stringify(value))` 深度相等的值。
 */
function lossless(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (Array.isArray(value)) return value.map((entry) => lossless(entry))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      out[key] = lossless(entry)
    }
    return out
  }
  if (typeof value === 'function' || typeof value === 'symbol') return null
  return value
}

/**
 * 线程摘要的五个正文字段与投递前缀上限。
 *
 * ⚠️ 必须与 `notes-tool.mjs` 的 `BRIEF_FIELDS` / `BRIEF_PREFIX_MAX_CHARS` 逐字一
 * 致。这里不 import 那个模块，是守本目录「子模块零相对 import」的约定（相对 import
 * 不继承入口的 `?v=N` query，改文本后会取回旧模块且不报错）—— 代价是改一处要改两处，
 * 与上面的 `WORKER_PROVIDERS` 是同一笔账。
 */
const BRIEF_FIELDS = ['goal', 'decided', 'changed', 'todo', 'evidence']
const BRIEF_PREFIX_MAX_CHARS = 1500

/** 按码点截断，绝不劈开代理对（与 `notes-tool.mjs` 的 `cutChars` 同语义）。 */
function cutChars(text, limit) {
  const characters = [...text]
  return characters.length <= limit ? text : characters.slice(0, limit).join('')
}

/**
 * 把一条线程摘要渲染成交付给 worker 的**前缀**。
 *
 * 只在这一处拼：`dispatcher` 投递时读的是 `ticket.brief`（spawn 与复用都如此），所
 * 以前缀必须烘进 `runtime.enqueue` 的 brief —— 这也是为什么本函数要在入队之前调用。
 *
 * 空节跳过；五节全空返回空串（调用方据此保持 brief 逐字不变）。
 *
 * @param thread - 线程名（进标题行）。
 * @param row    - store 里的摘要行。
 * @returns 前缀字符串，或空串。
 */
function briefPrefixOf(thread, row) {
  const lines = []
  for (const field of BRIEF_FIELDS) {
    const value = typeof row?.[field] === 'string' ? row[field].trim() : ''
    if (value !== '') lines.push(`${field}: ${value}`)
  }
  if (lines.length === 0) return ''
  const topic = typeof thread === 'string' ? thread.trim() : ''
  return cutChars(`[THREAD BRIEF · ${topic !== '' ? topic : '(unnamed thread)'}]\n${lines.join('\n')}`, BRIEF_PREFIX_MAX_CHARS)
}

/**
 * 装载本模块：注册 `ticket_create`。
 *
 * @param ctx - preset scope 的插件上下文。
 * @param config - `{ enabled }`（见 `composition.mjs` 那一行）。
 */
export function apply(ctx, config) {
  if (config?.enabled === false) return

  const warn = warnOnceFactory(ctx)

  /**
   * Router 运行时句柄（工单表 + 派单泵 + 结果投递）。
   *
   * 它装在宿主平面（`lib/runtime.js`），本模块在 preset 内部 —— 两个不同的 cordis
   * context，服务可见性要顺挂载树传下来，而 preset 的 plugins 由注册表在自己的
   * 挂载点上组装，那条路不一定是本 ctx 的后代。所以两边约定了一个**进程级**
   * `Symbol.for` 键（`RUNTIME_KEY`），不受挂载树与 `?v=N` 缓存键影响。
   *
   * 拿不到不是错误：宿主没装运行时（老版本、或被 `runtime: false` 关掉）时，
   * `createTicket` 会退回「直接 startActivation」的老行为。
   *
   * @returns 运行时句柄，或 undefined。
   */
  const runtimeOf = () => {
    const handle = globalThis[ROUTER_RUNTIME_KEY]
    if (handle === undefined || handle === null) return undefined
    return typeof handle === 'object' ? handle : undefined
  }

  /**
   * 取父会话 id。工单表按它分组，恢复时也用它找 `subagents.listChildren`。
   *
   * 形状在不同版本里略有差异（`agent.session.id` / `agent.session.header.id`），
   * 所以逐层试；取不到时返回 undefined，工单照常入队，只是不会按会话分组。
   *
   * @param agent - 调用本工具的 Agent。
   * @returns 会话 id，或 undefined。
   */
  const sessionIdOf = (agent) => {
    for (const candidate of [agent?.session?.id, agent?.session?.header?.id, agent?.sessionId]) {
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
    return undefined
  }

  /**
   * 取子代理服务。
   *
   * @returns 子代理服务，或 undefined。
   */
  const subagentsOf = () => {
    try {
      const service = ctx.get?.('subagents')
      if (service !== undefined && service !== null) return service
    } catch {
      // 服务不可用不是致命错误：调用方会给出可读的拒绝。
    }
    return undefined
  }

  /**
   * 开一张工单并把它派出去。
   *
   * @param args - 工具参数。
   * @param exec - 工具执行输入（含 `agent` / `signal`）。
   * @returns 输出对象。
   */
  const createTicket = async (args, exec) => {
    const titleResult = normalizeTitle(args?.title)
    if (titleResult.ok !== true) return { ok: false, message: titleResult.message }
    const title = titleResult.title

    const brief = typeof args?.brief === 'string' ? args.brief : ''
    if (brief.trim() === '') {
      return {
        ok: false,
        message: 'A non-empty `brief` is required: the worker does not see this conversation, so the brief must be self-contained.',
      }
    }

    // 主题短名：非空字符串原样带下去，其余归一成 undefined（与 store 的 threadKey 同口径）。
    const thread = typeof args?.thread === 'string' && args.thread.trim() !== '' ? args.thread.trim() : undefined

    const workerType = typeof args?.worker === 'string' && WORKER_TYPES.includes(args.worker) ? args.worker : 'subagent'
    const providerName = WORKER_PROVIDERS[workerType]

    const parent = exec?.agent
    if (parent === undefined || parent === null) {
      return { ok: false, message: 'This tool requires a calling Agent (exec.agent was undefined).' }
    }

    if (isDelegatedChild(parent)) {
      return {
        ok: false,
        message:
          'A delegated worker cannot open further tickets (delegation depth is fixed at 1). ' +
          'Do the work yourself, or report back so the coordinator can open the ticket.',
      }
    }

    const subagents = subagentsOf()
    if (subagents === undefined || typeof subagents.startActivation !== 'function') {
      return { ok: false, message: 'The subagent service is unavailable, so the ticket cannot be dispatched.' }
    }

    // provider 没装上（`DSH_ROUTER_WORKER_MULTI_MODE=0`，或那两行 spawn 副本没启用）时，
    // 这里给出**可改派**的拒绝，而不是让 startActivation 抛一条 provider 不存在的错。
    //
    // ⚠️ 先问「宿主有没有这个能力」，再问「这张表里有没有这个 provider」。两件事必须分开：
    // `subagents.getProvider?.()` 在方法缺失时也返回 `undefined`，而下面的判断把 `undefined`
    // 读成「provider 没注册」—— 合在一起写，任何没有 `getProvider` 的宿主上**每一张工单**
    // （连必然可用的 `worker: "subagent"`）都会被判成「此部署不可用」，一句完全误导的拒绝。
    // 方法不存在只说明**判断不了**，那就放行，让 startActivation / 运行时给出真实失败原因。
    if (typeof subagents.getProvider === 'function') {
      let known
      let readable = true
      try {
        known = subagents.getProvider(providerName)
      } catch {
        // 读不到 name 表就交给 startActivation 去判：它会给出真实的失败原因。
        readable = false
      }
      if (readable && (known === undefined || known === null)) {
        return {
          ok: false,
          message:
            `The "${workerType}" worker is not available in this deployment (provider "${providerName}" is not registered). ` +
            'Open this ticket with `worker: "subagent"` instead.',
        }
      }
    }

    // ── 首选：交给 Router 运行时入队 ─────────────────────────────────────────
    //
    // 运行时装在宿主平面（`lib/runtime.js`），本模块在 preset 内部的另一个
    // context 里，拿不到它的服务，只能走进程级全局键 —— 那里的长注释解释了为什么
    // `ctx.provide` 在这里不可靠。
    //
    // 走运行时的好处是「入队」与「派发」分开：撞上宿主名额时工单留在队列里，
    // 名额腾出来后由泵补派；进程重启后 `recoverOnBoot` 会把断掉的接上。
    // Phase 1 那种「直接 startActivation、撞名额就整张判死」的行为不再出现。
    const runtime = runtimeOf()
    if (runtime !== undefined && typeof runtime.enqueue === 'function') {
      try {
        const parentSession = sessionIdOf(parent)
        // ── 交接前缀：必须在 enqueue **之前**烘进 brief ────────────────────
        //
        // dispatcher 投递时读的是 `ticket.brief`（spawn 与复用两条路都是），所以前缀
        // 只能在这一刻拼进去；入队之后再改 ticket 已经来不及。
        //
        // 只有「同 (父会话, thread) 已有可复用 child」才拼：新开的 child 没有上一棒，
        // 给它拼前缀只是白占开工提示。判定来源与下面 `reusedSession` 相同，只是挪到
        // 入队前查一次（那次查不到当前票，行为一致）。
        let reuseTarget
        if (thread !== undefined && typeof runtime.store?.latestReusableByThread === 'function') {
          try {
            reuseTarget = runtime.store.latestReusableByThread(parentSession, thread)?.worker_session
          } catch {
            // 查询失败只影响「要不要带前缀」，不影响开票 —— 静默降级为不带。
            reuseTarget = undefined
          }
        }
        let deliveryBrief = brief
        if (typeof reuseTarget === 'string' && reuseTarget !== '' && typeof runtime.store?.getThreadBrief === 'function') {
          try {
            const summary = runtime.store.getThreadBrief(parentSession, thread)
            const prefix = summary === undefined || summary === null ? '' : briefPrefixOf(thread, summary)
            // 没有摘要（或五节全空）时 brief 保持**逐字不变**：不能留下一个空标题行。
            if (prefix !== '') deliveryBrief = `${prefix}\n\n---\n\n${brief}`
          } catch {
            deliveryBrief = brief
          }
        }
        const queued = runtime.enqueue({
          title,
          brief: deliveryBrief,
          worker: workerType,
          parentSession,
          parentRequest: typeof exec?.requestId === 'string' ? exec.requestId : undefined,
          thread,
        })
        // 已知复用：若同 (父会话, thread) 下已有带 worker_session 的票，dispatcher 会走
        // sendMessage 复用那个 child —— 这里把 child id 提前报出去，模型就能续接。
        //
        // ⚠️ 没有可复用的 child 时**不写这个键**，绝不写 `worker_session: undefined`：宿主
        // 的 lossless-JSON 校验拒收 undefined（见 `lossless` 的注释）。OUTPUT_SCHEMA 里
        // 它是 optional 的 `string`，省略合法；写 null 反而不合 schema。
        let reusedSession
        // 必须用「只取已挂上 worker_session 的最近一张」，不能用 latestByThread：
        // `runtime.enqueue` 已经把**当前这张票**插库了（worker_session 还是空的），
        // 用「最近一张」拿到的就是它自己 → 回填永远为空，模型也就永远续接不上。
        if (thread !== undefined) {
          let prior
          try {
            if (typeof runtime.store?.latestReusableByThread === 'function') {
              prior = runtime.store.latestReusableByThread(parentSession, thread)?.worker_session
            } else if (typeof runtime.store?.latestByThread === 'function') {
              // 兼容旧 store：自己把当前票与没有子会话的票筛掉。
              const candidate = runtime.store.latestByThread(parentSession, thread)
              if (candidate?.id !== queued.ticketId) prior = candidate?.worker_session
            }
          } catch {
            // 查询失败只影响「提前告知 child id」，不影响工单本身 —— 静默降级。
            prior = undefined
          }
          if (typeof prior === 'string' && prior !== '') reusedSession = prior
        }
        ctx.logger?.info?.(
          `dsh-router-worker: ticket "${title}" (${workerType}) queued as ${queued.ticketId} [TICKET-CREATE-QUEUED]`,
        )
        const output = {
          ok: true,
          ticketId: queued.ticketId,
          message: `Opened ticket "${title}" (${workerType}); it will start as soon as a worker slot is free.`,
        }
        if (reusedSession !== undefined) output.worker_session = reusedSession
        return output
      } catch (error) {
        // 入队都失败了说明工单表坏了；退回直接派发至少还能把活干完。
        const message = error instanceof Error ? error.message : String(error)
        warn(`queueing ticket "${title}" failed, falling back to a direct dispatch: ${message}`)
      }
    }

    // ── 调用形状：**平铺**，不是把任务字段包进 `request` ────────────────────
    //
    // `SubagentActivationSpec` 是 `extends Omit<SubagentStartRequest, …>`
    // （`dsh-subagent/src/types.ts:29`），所以 `prompt` / `parent` / `maxDepth` /
    // `agentOptions` 全部在**顶层**。把 `prompt` 塞进 `request` 的写法会让
    // `spec.prompt` 缺席，而 `spec.parent` 更是直接没有 —— 实现在
    // `dsh-subagent/src/index.ts:275` 读 `spec.parent.id`，于是必然抛
    // `Cannot read properties of undefined (reading 'id')`。
    //
    // 与上游 `dsh-tool-subagent/src/index.ts:317-333` 逐字同形：先攒一个任务对象，
    // 再 `...` 展开进 spec，可选字段只在有值时才写进去（避免用显式的 undefined
    // 顶掉后端默认值）。
    const task = {
      prompt: [{ type: 'text', text: brief }],
      parent,
    }
    try {
      const maxDepth = subagents.resolveMaxDepth?.(1)
      if (maxDepth !== undefined) task.maxDepth = maxDepth
    } catch {
      // 解析不了就不带：让服务用它自己的默认值。
    }

    const ticketId = randomUUID()

    try {
      const activation = await subagents.startActivation({
        provider: providerName,
        // ★ 本模块存在的全部理由：短名直接当 label，进 `subagentCatalog.label`。
        label: title,
        ...task,
        signal: signalOf(exec),
        delivery: 'parent',
      })
      const subagentId = typeof activation?.childId === 'string' ? activation.childId : undefined
      if (subagentId === undefined) {
        return { ok: false, message: `Dispatching ticket "${title}" returned no subagent id.` }
      }
      ctx.logger?.info?.(
        `dsh-router-worker: ticket "${title}" (${workerType}) dispatched as subagent ${subagentId} [TICKET-CREATE-STARTED]`,
      )
      return { ok: true, ticketId, subagentId, message: `Opened ticket "${title}" (${workerType}): ${subagentId}` }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`opening ticket "${title}" failed: ${message} [TICKET-CREATE-SKIPPED reason=start-threw]`)
      return { ok: false, message: `Opening ticket "${title}" failed: ${message}` }
    }
  }

  try {
    ctx.tools.register({
      name: TOOL_NAME,
      description:
        'Open a work ticket and dispatch it to a worker. This is the normal way to delegate in this mode: ' +
        'every piece of work gets a named ticket, and the title is what the user sees in the sidebar for that child conversation. ' +
        'Use it for anything that needs doing rather than asking; use the bare `subagent*` tools only when you need an option this tool does not expose. ' +
        'The worker runs in the background and returns its result to you; it does not see this conversation, so the brief must be self-contained.',
      parameters: PARAMETERS,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        // 两条路径（入队 / 降级直派）的出口都在这里：统一归一成无损 JSON，保证
        // 返回值里永远没有 undefined / NaN / Date。宿主对 output 的校验不宽容。
        return lossless(await createTicket(args, exec))
      },
    })
    ctx.logger?.info?.(
      `dsh-router-worker: registered "${TOOL_NAME}" \u2014 delegation is ticket-shaped and titles reach the sidebar [TICKET-CREATE-ENGAGED]`,
    )
  } catch (error) {
    warn(
      `registering "${TOOL_NAME}" failed: ${error instanceof Error ? error.message : String(error)} \u2014 ` +
        'the bare delegation tools still work, tickets are unavailable [TICKET-CREATE-SKIPPED reason=register-threw]',
    )
  }
}
