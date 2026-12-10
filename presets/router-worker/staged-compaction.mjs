/**
 * router-worker-staged-compaction — 把「到 0.8 才一次性压缩」的悬崖，摊成阶梯。
 *
 * ── 它解决什么问题 ────────────────────────────────────────────────────────────
 *
 * 内建 `compaction-basic` 只在**一个**阈值上动手：`thresholdRatio` 默认 0.8
 * （且被 `contextWindow - reserved - headroomTokens` 再夹一次）。于是长会话的
 * 压力曲线是台阶式的：
 *
 *     …… 79% → 80% → 一次压掉一大段 → 掉到 40% 左右 → 再涨……
 *
 * 每一次压缩都要重放一段长历史、跑一次摘要、写一对 checkpoint 事件。压缩点越
 * 靠后，被替换的 span 越大，那一次请求的延迟与失败面也越大；而在 Router 这种
 * 「很多轮委派与回报」的会话里，这个尖峰出现的次数并不少。
 *
 * 本模块在**内建阈值之前**先压一小段：用量越过第一个水位（默认 0.5）时，只挑
 * **最早的一小截**（默认约 25% 的 surface 节点）压掉；压完如果仍高于下一个水位
 * （默认 0.65）且本轮配额还没用完，再压一次。默认 `maxPerStep: 1`，也就是每个
 * `agent/pre-step` 最多压一次 —— 压低一点就停，让后面的步骤继续跑，而不是在同
 * 一步里反复摘要、抖动。
 *
 * ── 为什么挂在 `agent/pre-step` 上 ────────────────────────────────────────────
 *
 * 内建压缩就挂在这个事件上（`compaction-basic/src/index.ts:157`）。它是瀑布：
 * 监听器按注册顺序跑，`next()` 之前的 await 都会阻塞本步。本模块用
 * `{ prepend: true }` 注册，保证**先于**内建行测量并压缩；否则内建在 0.8 已经
 * 压完，我们再压就是重复劳动。
 *
 * 但顺序不是正确性的前提：本模块在两个水位之间才动手，内建只在阈值之上动手，
 * 判据本身互斥。就算加载顺序反过来（`prepend` 失效或别处先注册），最坏也只是
 * 我们这一步不压，内建照旧兜底 —— 不会把会话压坏。
 *
 * ── 为什么惰性取引擎 ──────────────────────────────────────────────────────────
 *
 * 本行与 `compaction-basic` 同在一个 `isolate` 组里（见 composition.mjs 的
 * 「压缩」一节）。组内子行的加载顺序**不保证**，`compaction` 服务可能在本行
 * `apply()` 之后才注册。所以在 `apply()` 里缓存 `ctx.compaction` 会永久拿到
 * `undefined`；必须在事件触发时再 `ctx.get('compaction')`。
 *
 * ── 失败取向：静默降级，绝不影响请求 ──────────────────────────────────────────
 *
 * 这是压缩优化，不是请求的必要条件。引擎 / 测量 / 模型信息任何一环缺失，
 * 或 `compactRegion` 抛错（range 不合法、摘要失败、并发压缩锁被占），都只记
 * **一条**同因告警然后跳过；用户的那一步照常往下走。测量或引擎接口整体不可用
 * 时还会自我禁用，避免每个 pre-step 都白探一次。
 *
 * 对「同一会话 + 同一区间」的失败另有一层**短期退避**（默认 3 步）：失败一次后
 * 不拿同一个 span 反复请求，否则每一步都会烧掉一次注定失败的摘要调用。窗口过去
 * 或用量回落就重新尝试，不是永久禁用。
 *
 * ── 压缩通道被接管时让位 ──────────────────────────────────────────────────────
 *
 * 有些部署里压缩通道不归 DSH 内建层：例如 `billion-context`（bili）会在
 * `internal/config` 阶段把 `compaction-basic` 行整个 `disabled: true`，并由它
 * 自己的代理闸门接管压缩请求（拒绝码 `bili_gate_dsh_compaction_refused`，原文
 * 「bili owns compression on this lane」）。这种环境下本模块即使注册了监听也
 * 只会拿到 `ctx.compaction === undefined` 或一次注定被拒的调用 —— 纯占位。
 *
 * 所以 `apply()` 先做一次**自检**，命中就只打一条 info 然后不注册任何监听：
 *
 *   1. 接管者留下的全局判定 `__BILI_DSH_COMPACTION_VERDICT__ === 'active'`；
 *   2. 接管者通过 `ctx.reflect.provide` 声明的策略服务
 *      （`biliBasicCompactionPolicy`，见 bili 的 `registerCompactionDisable`）；
 *   3. 兜底的行为探测：真正调用 `compactRegion` 时若错误里带
 *      `compaction_refused` / `owns compression`，当成接管，立刻让位。
 *
 * 前两条在 `apply()` 与每次事件触发时都会重查（bili 可能在会话中途才激活），
 * 命中后调用 `ctx.on` 返回的 disposer 注销监听，后续 pre-step 不再有任何开销。
 * 自检自身抛错时**不**让位：检测失败不等于通道被接管，保持原行为。
 *
 * 这不是异常，是预期，所以用 info 而不是 warn —— 日志里不该出现一条「每天都
 * 在报的告警」。
 *
 * ── 怎么关掉 ─────────────────────────────────────────────────────────────────
 *
 * 把 composition 里本行的 `config.enabled` 改成 `false`：`apply()` 直接返回，
 * 一个监听器都不注册，行为与没有这一行逐字一致。也可以整行删掉。
 *
 * @module dsh-router-worker/presets/router-worker/staged-compaction
 */

/** Cordis 插件名，用于 loader 诊断。 */
export const name = 'router-worker-staged-compaction'

/**
 * 本模块**不**声明 `inject`。
 *
 * 它依赖的 `compaction` / `tokenMeter` / `llm` 都在事件触发时才去取：组内加载
 * 顺序不保证，声明注入会把本行的 apply 绑死在服务的就绪时机上。取不到就安静
 * 退场，这是设计前提。
 */
export const inject = []

/** 默认水位：用量 / contextWindow 的比值。第一个压，第二个决定能否再压。 */
const DEFAULT_WATERMARKS = [0.5, 0.65]

/** 内建默认阈值比（`compaction-basic` 的 `thresholdRatio`）。 */
const DEFAULT_THRESHOLD_RATIO = 0.8

/** 内建默认预留余量（`compaction-basic` 的 `headroomTokens`）。 */
const DEFAULT_HEADROOM_TOKENS = 65_536

/** 单次压缩最多覆盖多少比例的 surface 节点（也是 token 目标的比例）。 */
const DEFAULT_SPAN_RATIO = 0.25

/** 每个 `agent/pre-step` 最多压几次。 */
const DEFAULT_MAX_PER_STEP = 1

/**
 * 同一会话 + 同一区间失败后的冷却步数。
 *
 * 失败（例如 span 太短、摘要「不够小」）不会让区间变得更可压：下一步再拿同一个
 * span 去请求，几乎必然再失败一次 —— 那不只是一个 warn，而是一次真金白银的无效
 * LLM 调用。记下这次失败，在冷却窗口内复用它、直接跳过压缩。
 *
 * 与 `unavailable` 的区别：`unavailable` 是接口整体不可用、永久禁用；这里只是
 * 一段时间的退避，窗口过去（或用量回落到失败时的水位以下，说明别处已经压过）
 * 就重新尝试，不会因为一次失败永久关掉本模块。
 */
const DEFAULT_FAILURE_COOLDOWN_STEPS = 3

/**
 * 接管者可能留下的「这条通道归我」判定（`globalThis` 键 → 期望值）。
 *
 * bili 的 `dsh-native` 在原生代理模式下设置 `__BILI_DSH_COMPACTION_VERDICT__`，
 * 值 `'active'` 表示压缩已由它接管（对应拒绝日志里的 `terminal (bili_final)`）。
 * 故意写成表而不是散落的 if：将来出现别的接管者，在这里加一行即可。
 */
const TAKEOVER_VERDICTS = [
  { key: '__BILI_DSH_COMPACTION_VERDICT__', value: 'active', owner: 'billion-context' },
]

/**
 * 接管者通过 `ctx.reflect.provide` 声明的策略服务名 → 展示用的接管者名称。
 *
 * `biliBasicCompactionPolicy` 由 bili 的 `bili-compaction-gate` 无条件 provide
 * （billion-context/dist/agent/dsh-compaction-gate.js 的 `registerCompactionDisable`），
 * 且同一次 apply 里它就改写了预设、关掉了 `compaction-basic`。换句话说：这个
 * 服务存在 == 本模块的引擎一定拿不到 == 应当让位。
 */
const TAKEOVER_SERVICES = new Map([
  ['biliBasicCompactionPolicy', 'billion-context'],
])

/**
 * 行为探测用的拒绝特征。
 *
 * 只匹配接管语义明确的措辞，不用宽泛的 `/refused/`：普通权限拒绝、摘要服务
 * 4xx 都可能带 refused，那属于「这次失败」，不是「通道被接管」。
 */
const TAKEOVER_ERROR_PATTERN = /compaction_refused|owns compression|compaction .{0,40}refused/i

/** 从错误文本里认出接管者；认不出具体是谁时给一个中性称呼。 */
function takeoverFromError(error) {
  const text = `${error?.code ?? ''} ${messageOf(error)}`
  if (!TAKEOVER_ERROR_PATTERN.test(text)) return null
  return /bili/i.test(text) ? 'billion-context' : '另一个插件'
}

/**
 * 自检：压缩通道是否已被别的插件接管。
 *
 * 返回接管者名称；没有接管（或所有探针都不可用 / 抛错）时返回 `null`。
 * 任何探针的异常都在这里吞掉 —— 检测失败不能反过来关掉功能。
 *
 * @param ctx - 插件上下文。
 */
function detectTakeover(ctx) {
  for (const verdict of TAKEOVER_VERDICTS) {
    try {
      if (globalThis[verdict.key] === verdict.value) return verdict.owner
    } catch {
      // `globalThis` 的属性访问被拦截等极端情况：忽略这个探针。
    }
  }
  for (const [service, owner] of TAKEOVER_SERVICES) {
    try {
      if (ctx.get?.(service) !== undefined) return owner
    } catch {
      // 服务解析抛错（未就绪、代理拒绝）：当作没有这个探针。
    }
  }
  return null
}

/** 把任意异常转成一行可读文本。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 造一个「同因只报一次」的告警函数。
 *
 * 与同目录其它模块同款：热路径上的告警必须去重，否则一个长会话会被同一条消息
 * 刷屏。
 *
 * @param ctx - 插件上下文。
 * @returns 告警函数。
 */
function warnOnceFactory(ctx) {
  const seen = new Set()
  return (message) => {
    if (seen.has(message)) return
    seen.add(message)
    try {
      ctx.logger?.warn?.(`dsh-router-worker/staged-compaction: ${message}`)
    } catch {
      // 日志通道不可用不能反过来炸掉这一步。
    }
  }
}

/** 取一个正整数配置，非法值退回默认。 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** 取一个 (0, 1) 区间的比值配置，非法值退回默认。 */
function ratio(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback
}

/** 归一化水位数组：只留 (0, 1) 内的有限数，升序去重；空数组退回默认。 */
function normalizeWatermarks(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const result = []
  for (const item of list) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item <= 0 || item >= 1) continue
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  if (result.length === 0) return [...DEFAULT_WATERMARKS]
  return result.sort((a, b) => a - b)
}

/**
 * 一条 surface 事件对「未闭合工具调用数」的增量。
 *
 * 与内建 `tool-pairing.ts` 的 `eventDelta` 同义：助手消息里每个 tool-call 记 +1，
 * 每条 tool/result 记 -1，其余事件 0。
 */
function eventDelta(event) {
  if (event?.type === 'assistant/message') {
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) return 0
    return content.filter((block) => block?.type === 'tool-call').length
  }
  if (event?.type === 'tool/result') return -1
  return 0
}

/**
 * 计算 surface 每个切点是否工具配对平衡。
 *
 * `cuts[i]` 是「第 i 个节点之前」那个切点，`cuts[N]` 是队尾之后。只有平衡的
 * 切点才允许作为压缩边界，否则会把一次工具调用和它的结果拆开。
 *
 * @returns 切点数组；读不到事件（`session.eventAt` 不可用 / surface 不一致）时
 *   返回 `null` —— 宁可不压，也不猜一个边界去让引擎抛错。
 */
function balanceCuts(session, seqs) {
  const eventAt = session?.eventAt
  if (typeof eventAt !== 'function') return null
  const cuts = new Array(seqs.length + 1)
  cuts[0] = true
  let open = 0
  for (let index = 0; index < seqs.length; index += 1) {
    let event
    try {
      event = eventAt.call(session, seqs[index])
    } catch {
      return null
    }
    if (event === undefined || event === null || event.seq !== seqs[index]) return null
    open += eventDelta(event)
    if (open < 0) return null
    cuts[index + 1] = open === 0
  }
  return cuts
}

/**
 * 选「最早的一小截」作为压缩区间。
 *
 * 简化自内建的 `selectCompactableRange`，但目标相反：内建保留一段近期尾巴、
 * 压掉前面剩下的全部；这里只取前面一小段（token 目标 = `totalTokens * spanRatio`，
 * 节点数也按同一比例封顶），然后把结束边界回退到最近的平衡切点。
 *
 * @param session - 提供当前 surface 位置。
 * @param measurement - token meter 的测量结果（`nodes` 必须与 surface 逐位一致）。
 * @param spanRatio - 单次压缩覆盖的比例。
 * @returns 包含首尾的区间，或 `null`。
 */
function chooseEarlySpan(session, measurement, spanRatio) {
  const seqs = session?.surface?.nodes
  const priced = measurement?.nodes
  if (!Array.isArray(seqs) || !Array.isArray(priced)) return null
  if (seqs.length === 0 || priced.length !== seqs.length) return null
  for (let index = 0; index < seqs.length; index += 1) {
    if (priced[index]?.seq !== seqs[index]) return null
  }

  const cuts = balanceCuts(session, seqs)
  if (cuts === null || cuts[0] !== true) return null

  // 开头的 system message 永不进压缩区（内建同样处理）。
  let firstIdx = 0
  try {
    if (session.eventAt(seqs[0])?.type === 'system/message') firstIdx = 1
  } catch {
    return null
  }
  if (firstIdx >= seqs.length) return null
  while (firstIdx < seqs.length && cuts[firstIdx] !== true) firstIdx += 1
  // 只剩一个节点可压：把单条事件换成一行摘要没有收益，直接放弃（也避免
  // 引擎对「start === end」的退化区间抛错，白白消耗一次调用）。
  if (firstIdx >= seqs.length - 1) return null

  const available = seqs.length - firstIdx
  const maxNodes = Math.max(1, Math.ceil(available * spanRatio))
  const targetTokens = Math.max(1, Math.floor(measurement.totalTokens * spanRatio))

  let accumulated = 0
  let endIdx = firstIdx
  const limit = Math.min(seqs.length - 1, firstIdx + maxNodes - 1)
  while (endIdx < limit) {
    accumulated += priced[endIdx]?.tokens ?? 0
    if (accumulated >= targetTokens) break
    endIdx += 1
  }

  // 结束边界必须「之后平衡」（不能停在半开的工具调用上）。
  while (endIdx >= firstIdx && cuts[endIdx + 1] !== true) endIdx -= 1
  if (endIdx < firstIdx) return null

  return { start: seqs[firstIdx], end: seqs[endIdx] }
}

/**
 * 装载本模块。
 *
 * @param ctx - preset scope 的插件上下文（位于压缩组的 isolate realm 内）。
 * @param config - 该行在 composition 里的 `config`。
 */
export function apply(ctx, config) {
  if (config?.enabled === false) return

  const info = (message) => {
    try {
      ctx.logger?.info?.(`dsh-router-worker/staged-compaction: ${message}`)
    } catch {
      // 日志通道不可用不能反过来炸掉装载。
    }
  }
  const takeoverNotice = (owner) => `检测到压缩通道由 ${owner} 接管，staged-compaction 已自动停用`

  // 启动自检：此刻就能确定通道被接管时，一个监听器都不注册（零开销）。
  const declared = detectTakeover(ctx)
  if (declared !== null) {
    info(takeoverNotice(declared))
    return
  }

  const warn = warnOnceFactory(ctx)
  const watermarks = normalizeWatermarks(config?.watermarks)
  const maxPerStep = positiveInteger(config?.maxPerStep, DEFAULT_MAX_PER_STEP)
  const thresholdRatio = ratio(config?.thresholdRatio, DEFAULT_THRESHOLD_RATIO)
  const spanRatio = ratio(config?.spanRatio, DEFAULT_SPAN_RATIO)
  const headroomTokens = Number.isInteger(config?.headroomTokens) && config.headroomTokens >= 0
    ? config.headroomTokens
    : DEFAULT_HEADROOM_TOKENS
  const failureCooldown = positiveInteger(config?.failureCooldown, DEFAULT_FAILURE_COOLDOWN_STEPS)

  /** 接口整体不可用后自我禁用，避免每个 pre-step 都白探。 */
  let unavailable = false

  /** 已向接管者让位：注销监听后，即使 disposer 没生效也不再做任何事。 */
  let yielded = false

  /** `ctx.on` 返回的 disposer（运行时让位时用它摘掉监听）。 */
  let off = null

  /** 让位：只记一条 info，然后尽量注销监听；重复调用无副作用。 */
  const yieldTo = (owner) => {
    if (yielded) return
    yielded = true
    info(takeoverNotice(owner))
    try {
      if (typeof off === 'function') off()
    } catch {
      // 注销失败也无所谓：handler 里 `yielded` 会继续短路。
    }
  }

  /**
   * 每个会话的失败记忆：`{ step, spans: Map<区间键, { until, tokens }> }`。
   *
   * 键用 `start:end`（surface 节点 seq，会话内稳定）。`step` 是该会话被本模块
   * 检查过的 pre-step 计数，`until` 是允许重试的步号 —— 用步数而不是墙钟，
   * 因为「下一步」才是会重复发请求的时机。
   */
  const failureState = new WeakMap()

  /** 取（或初始化）某会话的失败记忆。 */
  const stateOf = (session) => {
    let state = failureState.get(session)
    if (state === undefined) {
      state = { step: 0, spans: new Map() }
      failureState.set(session, state)
    }
    return state
  }

  /** 一次 pre-step 的完整判断与压缩。任何异常都由调用方统一吞掉。 */
  const run = async ({ agent, signal }) => {
    if (yielded || unavailable || agent?.session === undefined || agent.session === null) return
    if (signal?.aborted === true) return

    // 通道可能在会话中途才被接管（bili 在原生代理就绪后才激活判定），所以
    // 每次事件都重查一次 —— 两个探针都是纯内存读，成本可忽略。
    const takeover = detectTakeover(ctx)
    if (takeover !== null) {
      yieldTo(takeover)
      return
    }

    const engine = ctx.get?.('compaction')
    const meter = ctx.get?.('tokenMeter')
    const llm = ctx.get?.('llm')
    if (typeof engine?.compactRegion !== 'function'
      || typeof meter?.measure !== 'function'
      || typeof llm?.resolveModelInfo !== 'function') {
      unavailable = true
      warn('compaction/tokenMeter/llm is unavailable; staged compaction disabled')
      return
    }

    const session = agent.session
    const failure = stateOf(session)
    failure.step += 1
    let header
    try {
      header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    } catch {
      return
    }
    const provider = header?.config?.provider
    const model = header?.config?.model
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return

    let contextWindow
    let defaultMaxTokens
    try {
      const info = await llm.resolveModelInfo(provider, model, signal)
      contextWindow = info?.context?.contextWindow
      defaultMaxTokens = info?.defaultMaxTokens
    } catch (error) {
      warn(`resolveModelInfo failed: ${messageOf(error)}`)
      return
    }
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return

    // 与内建 `resolveCompactSpec` 同一算法：阈值同时受比例与预留余量夹取。
    const reserved = Number.isInteger(header?.config?.maxTokens)
      ? header.config.maxTokens
      : (Number.isInteger(defaultMaxTokens) ? defaultMaxTokens : 0)
    const pressureBudget = contextWindow - reserved - headroomTokens
    if (pressureBudget <= 0) return
    const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))

    for (let compacted = 0; compacted < maxPerStep; compacted += 1) {
      if (signal?.aborted === true) return

      let measurement
      try {
        measurement = meter.measure(session, header)
      } catch (error) {
        warn(`token measurement failed: ${messageOf(error)}`)
        return
      }
      if (!Number.isFinite(measurement?.totalTokens)) return

      // 已到内建阈值：交给内建行，本模块不重复压。
      if (measurement.totalTokens >= thresholdTokens) return

      const watermark = watermarks[Math.min(compacted, watermarks.length - 1)]
      if (measurement.totalTokens < Math.floor(contextWindow * watermark)) return

      let span
      try {
        span = chooseEarlySpan(session, measurement, spanRatio)
      } catch {
        span = null
      }
      if (span === null) return

      // 同一区间刚失败过：冷却窗口内直接跳过，不再发一次注定失败的摘要请求。
      // 用量回落到失败时以下（别处已经压过）时清掉记忆、允许重试 —— 否则同一段
      // 历史被压过之后，这个区间可能已经不存在了，没必要继续退避。
      const spanKey = `${span.start}:${span.end}`
      const previous = failure.spans.get(spanKey)
      if (previous !== undefined) {
        if (measurement.totalTokens < previous.tokens) {
          failure.spans.delete(spanKey)
        } else if (failure.step < previous.until) {
          return
        } else {
          failure.spans.delete(spanKey)
        }
      }

      try {
        await engine.compactRegion(span.start, span.end, agent, signal)
      } catch (error) {
        // 行为探测兜底：错误文本明确表示「压缩通道归别人」，这不是本次失败，
        // 而是通道不可用 —— 让位，别再用 warn 污染日志、也别再重试。
        const owner = takeoverFromError(error)
        if (owner !== null) {
          yieldTo(owner)
          return
        }
        // range 不合法、摘要失败、并发锁被占……都只是这次优化没做成。
        // 记下区间与当时的用量：接下来 `failureCooldown` 步不再拿同一个 span 重试。
        failure.spans.set(spanKey, {
          until: failure.step + failureCooldown,
          tokens: measurement.totalTokens,
        })
        warn(`compactRegion failed: ${messageOf(error)}`)
        return
      }
    }
  }

  const dispose = ctx.on('agent/pre-step', async (payload, next) => {
    if (yielded) return next()
    try {
      await run(payload ?? {})
    } catch (error) {
      // 兜底：任何没预料到的异常都不得打断用户的请求。
      warn(`staged compaction failed: ${messageOf(error)}`)
    }
    return next()
  }, { prepend: true })
  off = typeof dispose === 'function' ? dispose : null
}