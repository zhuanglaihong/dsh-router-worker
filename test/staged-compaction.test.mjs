/**
 * `staged-compaction` 的行级单测 —— 零依赖，只用 node:test / node:assert。
 *
 * 本文件不启动 DSH、不碰 cordis：`ctx`、`ctx.compaction`、`tokenMeter`、
 * `llm.resolveModelInfo` 全部是手写假对象，所以可以在任何平台的 CI 上等价运行。
 *
 * 运行： node --test test/staged-compaction.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../presets/router-worker/staged-compaction.mjs'

/** 与测试数字配套的上下文窗口：阈值 = min(0.8 * 200k, 200k - 0 - 65536) = 134464。 */
const CONTEXT_WINDOW = 200_000

/** 每个 surface 节点的计价 token（内建 meter 的 `nodes[].tokens`）。 */
const NODE_TOKENS = 6_000

/**
 * 造一个假 session。
 *
 * @param options.nodes - surface 节点数（seq 从 1 递增）。
 * @param options.eventAt - 可选：按 seq 返回自定义事件（默认普通 user 消息）。
 */
function makeSession({ nodes = 20, eventAt } = {}) {
  const seqs = Array.from({ length: nodes }, (_, index) => index + 1)
  const events = new Map()
  for (const seq of seqs) {
    events.set(seq, eventAt?.(seq) ?? { type: 'user/message', seq })
  }
  return {
    requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }),
    surface: { nodes: seqs, replaceGeneration: 0 },
    eventAt: (seq) => events.get(seq),
  }
}

/**
 * 装一行 staged-compaction，返回可断言的钩子。
 *
 * @param options.totalTokens - 数字或返回数字的函数（后者用于「压完再测」）。
 * @param options.session - 假 session。
 * @param options.config - 覆盖该行 config（`enabled: false` 的用例直接传）。
 * @param options.compactRegion - 覆盖引擎方法（默认只记录调用）。
 * @param options.unavailable - true 时不提供 `ctx.compaction`。
 */
function setup({
  totalTokens,
  session,
  config = {},
  compactRegion,
  unavailable = false,
  tokenMeter: meterOverride,
  extraServices = {},
  dynamicServices = null,
  getThrows = [],
} = {}) {
  const listeners = []
  const warnings = []
  const infos = []
  const calls = []
  let disposed = 0
  const current = () => (typeof totalTokens === 'function' ? totalTokens() : totalTokens)
  const activeSession = session ?? makeSession()

  const engine = {
    async compactRegion(start, end, agent, signal) {
      calls.push({ start, end, agent, signal })
      return { shadowedRange: { start, end } }
    },
  }
  if (compactRegion !== undefined) engine.compactRegion = compactRegion

  const tokenMeter = meterOverride ?? {
    measure() {
      return {
        totalTokens: current(),
        nodes: activeSession.surface.nodes.map((seq) => ({ seq, tokens: NODE_TOKENS })),
      }
    },
  }

  const llm = {
    async resolveModelInfo() {
      return { context: { contextWindow: CONTEXT_WINDOW } }
    },
  }

  const services = {
    tokenMeter,
    llm,
    ...(unavailable ? {} : { compaction: engine }),
    ...extraServices,
  }
  const throwing = new Set(getThrows)

  const ctx = {
    logger: {
      warn: (message) => warnings.push(message),
      info: (message) => infos.push(message),
    },
    on(name, handler, options) {
      listeners.push({ name, handler, options })
      return () => {
        disposed += 1
      }
    },
    get(service) {
      if (throwing.has(service)) throw new Error(`service ${service} unavailable`)
      const dynamic = dynamicServices?.[service]
      return dynamic !== undefined ? dynamic : services[service]
    },
  }

  apply(ctx, { enabled: true, ...config })

  const step = async () => {
    assert.equal(listeners.length, 1, '应当恰好注册一个 pre-step 监听')
    const { handler, name, options } = listeners[0]
    assert.equal(name, 'agent/pre-step')
    assert.deepEqual(options, { prepend: true }, '必须 prepend，先于内建压缩')
    return handler(
      { agent: { session: activeSession }, signal: { aborted: false } },
      () => 'NEXT',
    )
  }

  return { listeners, warnings, infos, calls, step, session: activeSession, get disposed() { return disposed } }
}

test('用量低于第一个水位 → 不压缩，next() 照常返回', async () => {
  const harness = setup({ totalTokens: 90_000 })
  const result = await harness.step()
  assert.equal(result, 'NEXT')
  assert.equal(harness.calls.length, 0)
})

test('越过 0.5 但低于内建阈值 → 触发一次小范围压缩', async () => {
  const harness = setup({ totalTokens: 120_000 })
  await harness.step()
  assert.equal(harness.calls.length, 1)
  // 目标 = 120000 * 0.25 = 30000，单节点 6000 → 取最早 5 个节点。
  assert.deepEqual(
    { start: harness.calls[0].start, end: harness.calls[0].end },
    { start: 1, end: 5 },
  )
})

test('已高于内建阈值 0.8 → 不重复压，交给内建', async () => {
  const harness = setup({ totalTokens: 170_000 })
  await harness.step()
  assert.equal(harness.calls.length, 0)
})

test('enabled: false → 一个监听都不注册', async () => {
  const harness = setup({ totalTokens: 120_000, config: { enabled: false } })
  assert.equal(harness.listeners.length, 0)
  assert.equal(harness.calls.length, 0)
})

test('compactRegion 抛错 → 被吞掉，且同类错误只 warn 一次', async () => {
  const harness = setup({
    totalTokens: 120_000,
    compactRegion: async () => {
      throw new Error('summarizer exploded')
    },
  })
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.warnings.length, 1, '同一条错误只报一次')
  assert.match(harness.warnings[0], /summarizer exploded/)
})

test('同一 pre-step 内最多压一次（即使压完仍在第二个水位之上）', async () => {
  let usage = 120_000
  const harness = setup({
    totalTokens: () => usage,
    compactRegion: async (start, end) => {
      harness.calls.push({ start, end })
      usage = 140_000 // 仍高于 0.65 水位，但低于 0.8 阈值
      return { shadowedRange: { start, end } }
    },
  })
  await harness.step()
  assert.equal(harness.calls.length, 1)
})

test('引擎接口不可用 → warn 一次并自我禁用，不抛错', async () => {
  const harness = setup({ totalTokens: 120_000, unavailable: true })
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.warnings.length, 1)
  assert.match(harness.warnings[0], /unavailable/)
})

test('结束边界落在半开的工具调用上 → 回退到最近的平衡切点', async () => {
  // seq 3 是带 tool-call 的助手消息，seq 4 是它的结果。
  const session = makeSession({
    nodes: 10,
    eventAt: (seq) => {
      if (seq === 3) {
        return { type: 'assistant/message', seq, data: { message: { content: [{ type: 'tool-call' }] } } }
      }
      if (seq === 4) return { type: 'tool/result', seq }
      return { type: 'user/message', seq }
    },
  })
  const harness = setup({ totalTokens: 120_000, session })
  await harness.step()
  assert.equal(harness.calls.length, 1)
  // 10 节点 * 6000 = 60000 < 目标 30000？不，节点 token 固定 6000，3 个节点即 18000，
  // 5 个节点 30000；但这里节点数被 25% 封顶为 3，end 先落在 seq 3（半开），回退到 seq 2。
  assert.deepEqual(
    { start: harness.calls[0].start, end: harness.calls[0].end },
    { start: 1, end: 2 },
  )
})

test('首节点是 system/message → firstIdx=1，压缩区从第二个节点开始', async () => {
  // 这是唯一直接调 `session.eventAt()` 决定起始边界的路径，必须单独覆盖。
  const session = makeSession({
    nodes: 20,
    eventAt: (seq) => (seq === 1 ? { type: 'system/message', seq } : { type: 'user/message', seq }),
  })
  const harness = setup({ totalTokens: 120_000, session })
  await harness.step()
  assert.equal(harness.calls.length, 1)
  // available = 19，节点数上限 ceil(19 * 0.25) = 5 → seq 2..6。
  assert.deepEqual(
    { start: harness.calls[0].start, end: harness.calls[0].end },
    { start: 2, end: 6 },
    'system message 不能进压缩区',
  )
})

test('退化路径：surface 与 meter.nodes 不一致 → 不压、不抛', async () => {
  const session = makeSession({ nodes: 10 })
  const harness = setup({
    totalTokens: 120_000,
    session,
    tokenMeter: {
      measure: () => ({
        totalTokens: 120_000,
        nodes: session.surface.nodes.slice(1).map((seq) => ({ seq, tokens: NODE_TOKENS })),
      }),
    },
  })
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.calls.length, 0)
})

test('退化路径：空 surface → 不压、不抛', async () => {
  const harness = setup({ totalTokens: 120_000, session: makeSession({ nodes: 0 }) })
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.calls.length, 0)
})

test('退化路径：单节点 surface → 不压、不抛（不把一条事件压成摘要）', async () => {
  const harness = setup({ totalTokens: 120_000, session: makeSession({ nodes: 1 }) })
  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.calls.length, 0)
})

test('同一区间失败后冷却：后续步不再拿同一个 span 重试，窗口过后才重试', async () => {
  let attempts = 0
  const harness = setup({
    totalTokens: 120_000,
    config: { failureCooldown: 2 },
    compactRegion: async () => {
      attempts += 1
      throw new Error('summary is not small enough')
    },
  })

  await harness.step() // 第 1 步：调用并失败，进入冷却（until = 3）
  assert.equal(attempts, 1)

  await harness.step() // 第 2 步：冷却窗口内，不得重试
  assert.equal(attempts, 1, '同一会话 + 同一区间的失败必须被记住')

  await harness.step() // 第 3 步：窗口已过，允许再试（不是永久禁用）
  assert.equal(attempts, 2, '冷却结束后必须重新尝试')
  assert.equal(harness.warnings.length, 1, '同一错误仍然只 warn 一次')
})

// ── 压缩通道被接管时的让位 ──────────────────────────────────────────────────

test('启动自检：接管者的策略服务已提供 → 不注册监听，只打一条 info', async () => {
  const harness = setup({
    totalTokens: 120_000,
    extraServices: { biliBasicCompactionPolicy: { owner: 'billion-context', issue: '#3354' } },
  })
  assert.equal(harness.listeners.length, 0, '认出接管后一个监听都不该注册')
  assert.equal(harness.calls.length, 0)
  assert.equal(harness.infos.length, 1)
  assert.match(harness.infos[0], /检测到压缩通道由 billion-context 接管/)
  assert.match(harness.infos[0], /staged-compaction 已自动停用/)
  assert.equal(harness.warnings.length, 0, '这不是异常，不该 warn')
})

test('启动自检：bili 的全局判定为 active → 同样让位且不打 warn', async () => {
  globalThis.__BILI_DSH_COMPACTION_VERDICT__ = 'active'
  try {
    const harness = setup({ totalTokens: 120_000 })
    assert.equal(harness.listeners.length, 0)
    assert.equal(harness.infos.length, 1)
    assert.match(harness.infos[0], /billion-context/)
    assert.equal(harness.warnings.length, 0)
  } finally {
    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
  }
})

test('运行时才出现接管者（会话中途激活）→ 首步即让位并注销监听，之后不再压缩', async () => {
  const dynamic = {}
  const harness = setup({ totalTokens: 120_000, dynamicServices: dynamic })

  dynamic.biliBasicCompactionPolicy = { owner: 'billion-context' }

  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.infos.length, 1, '让位只报一次')
  assert.equal(harness.disposed, 1, '应当调用 ctx.on 返回的 disposer 注销监听')
  assert.equal(harness.calls.length, 0, '认出让位后不得再发压缩请求')

  assert.equal(await harness.step(), 'NEXT')
  assert.equal(harness.infos.length, 1, '重复触发不得重复打日志')
  assert.equal(harness.calls.length, 0)
})

test('行为探测：compactRegion 报「通道归 bili」→ info 让位，而不是 warn + 冷却', async () => {
  let attempts = 0
  const harness = setup({
    totalTokens: 120_000,
    compactRegion: async () => {
      attempts += 1
      throw new Error('bili_gate_dsh_compaction_refused: bili owns compression on this lane ... terminal (bili_final)')
    },
  })

  assert.equal(await harness.step(), 'NEXT')
  assert.equal(attempts, 1)
  assert.equal(harness.warnings.length, 0, '预期内的让位不该 warn')
  assert.equal(harness.infos.length, 1)
  assert.match(harness.infos[0], /检测到压缩通道由 billion-context 接管/)
  assert.equal(harness.disposed, 1)

  await harness.step()
  assert.equal(attempts, 1, '让位后不得再尝试压缩')
  assert.equal(harness.infos.length, 1)
})

test('自检本身抛错 → 不让位，行为与原来一致', async () => {
  const harness = setup({
    totalTokens: 120_000,
    getThrows: ['biliBasicCompactionPolicy'],
  })
  assert.equal(harness.listeners.length, 1, '检测失败不等于通道被接管')
  await harness.step()
  assert.equal(harness.calls.length, 1, '仍应正常压一次')
  assert.equal(harness.infos.length, 0)
})

test('enabled: false 叠加接管信号 → 以 config 为准：不注册、不打 info', async () => {
  const harness = setup({
    totalTokens: 120_000,
    config: { enabled: false },
    extraServices: { biliBasicCompactionPolicy: { owner: 'billion-context' } },
  })
  assert.equal(harness.listeners.length, 0)
  assert.equal(harness.infos.length, 0)
})