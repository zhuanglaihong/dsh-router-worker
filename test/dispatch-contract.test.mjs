/**
 * 契约测试 · `startActivation` 的**调用形状**
 *
 * ── 为什么需要这一份 ─────────────────────────────────────────────────────────
 *
 * 本插件的三条派发路径（`ticket_create` 直派 / `subagent_preset` 跨模式派发 /
 * dispatcher 队列派发）都**绕过** `dsh-tool-subagent`，直接调宿主
 * `ctx.subagents.startActivation()`。绕过工具意味着绕过它那层「把 request 展开成
 * spec」的代码，形状一旦写错，宿主不会给你编译错误 —— 它只会在运行时抛一条
 * 与根因毫不相干的异常。
 *
 * 这三处**曾经全部**写成嵌套形状 `{ provider, label, request: { prompt, parent } }`，
 * 结果是 `ticket_create` 从未成功过一次，每次都收到：
 *
 *     Opening ticket "…" failed: Cannot read properties of undefined (reading 'id')
 *
 * 那句话来自 `dsh-subagent/src/index.ts:275` 的 `spec.parent.id` —— `parent` 被埋在
 * `request` 里，顶层根本没有这个字段。
 *
 * ── 契约的来源（逐条对过源码，不是猜的）────────────────────────────────────
 *
 *   · `SubagentActivationSpec extends Omit<SubagentStartRequest, 'label' | 'signal'>`
 *     —— `dsh-subagent/src/types.ts:29`
 *   · `prompt: ContentBlock[]`（必填）、`parent: Agent`（必填）、
 *     `signal: AbortSignal`（必填）、`maxDepth?: number`、`agentOptions?`
 *     —— 同文件 `:144-191`，全部**顶层**
 *   · `startActivation` 读 `spec.parent.id`，并与注册表比**对象身份**
 *     —— `dsh-subagent/src/index.ts:267-292`（比较在 `:275`）
 *   · `assertCapabilities` **不**校验 `signal` —— 同文件 `:580-600`
 *   · 参考实现（工具那一侧怎么摊开）—— `dsh-tool-subagent/src/index.ts:317-333`
 *
 * 所以本文件的假 `startActivation` 按上面每一条逐项校验，并且**额外**做那条对象
 * 身份比较：形状对、身份不对，真实宿主照样抛 `UNAUTHORIZED`。
 *
 * 不碰真实 `$DSH_HOME`：本文件不用 sqlite、不写盘（`lib/store.js` 一行都没导入）。
 *
 * 运行： node --test test/dispatch-contract.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'

import { createDispatcher } from '../lib/dispatcher.js'
import { apply as applyTicketCreate, TOOL_NAME as TICKET_TOOL } from '../presets/router-worker/ticket-create.mjs'
import { apply as applyPresetDispatch, TOOL_NAME as PRESET_TOOL } from '../presets/router-worker/preset-dispatch.mjs'

const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

after(() => {
  delete globalThis[RUNTIME_KEY]
})

// ───────────────────────────────────────────────────────────────────────────
// 契约校验器 —— 宿主 `startActivation` 的入参判据
// ───────────────────────────────────────────────────────────────────────────

/**
 * 列出 spec 违反宿主契约的所有问题。
 *
 * 返回**数组**而不是抛第一个：一条错误的调用形状通常同时违反好几项，一次全列出来
 * 才能看出「是不是又把字段包起来了」。
 *
 * @param spec - 假 `startActivation` 收到的入参。
 * @returns 问题清单；空数组表示合规。
 */
function contractProblems(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) return ['spec 必须是对象']

  const problems = []

  // ★ 核心：宿主读的是**顶层**字段，`request` 这一层不存在。
  if (Object.hasOwn(spec, 'request')) {
    problems.push('顶层出现了 `request` 键（任务字段必须平铺，不能被包起来）')
  }

  if (typeof spec.provider !== 'string' || spec.provider === '') {
    problems.push('`provider` 必须是非空字符串')
  }
  if (typeof spec.label !== 'string' || spec.label === '') {
    problems.push('`label` 必须是非空字符串')
  }
  if (!Array.isArray(spec.prompt) || spec.prompt.length === 0) {
    problems.push('`prompt` 必须是非空数组（ContentBlock[]）')
  }

  const parent = spec.parent
  if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) {
    problems.push('`parent` 必须是 Agent 对象（不能是 session id 字符串）')
  } else if (parent.id === undefined || parent.id === null || parent.id === '') {
    problems.push('`parent.id` 必须存在')
  }

  if (!(spec.signal instanceof AbortSignal)) {
    problems.push('`signal` 必须是 AbortSignal（宿主不校验它，但缺了会在 provider 里炸）')
  }

  if (Object.hasOwn(spec, 'maxDepth') && typeof spec.maxDepth !== 'number') {
    problems.push('`maxDepth` 若存在必须是数字')
  }

  if (spec.agentOptions !== undefined) {
    if (spec.agentOptions === null || typeof spec.agentOptions !== 'object' || Array.isArray(spec.agentOptions)) {
      problems.push('`agentOptions` 若存在必须是对象')
    }
  }

  if (spec.delivery !== 'parent' && spec.delivery !== 'caller') {
    problems.push('`delivery` 必须是 `parent` 或 `caller`')
  }

  return problems
}

/** 断言 spec 完全符合宿主契约。 */
function assertContract(spec) {
  const problems = contractProblems(spec)
  assert.deepEqual(problems, [], `startActivation 的入参不符合宿主契约：\n  - ${problems.join('\n  - ')}`)
}

/**
 * 假的宿主 `startActivation`：先按契约校验，再做**与宿主实现同一条**的身份校验。
 *
 * 身份校验照抄 `dsh-subagent/src/index.ts:275`：
 *
 *     if (this.ctx.get('agents')?.get(spec.parent.id) !== spec.parent) throw UNAUTHORIZED
 *
 * 所以传字符串 id、或重新构造一个同 id 的壳对象，这里都会抛 —— 与真实宿主一致。
 *
 * @param options - `{ agents?: Map }`。
 * @returns `{ calls, startActivation }`。
 */
function fakeHost(options = {}) {
  const agents = options.agents ?? new Map()
  const calls = []
  const startActivation = async (spec) => {
    calls.push(spec)
    assertContract(spec)
    if (agents.get(spec.parent.id) !== spec.parent) {
      throw new Error('subagent creation requires the exact live parent agent')
    }
    return options.activation ?? { childId: 'child-1' }
  }
  return { calls, agents, startActivation }
}

/** 一个普通的协调者 Agent（活的，已登记在假注册表里）。 */
function coordinator(id = 'parent-session-1') {
  return { id, session: { id, header: {} } }
}

// ───────────────────────────────────────────────────────────────────────────
// 反向断言 —— 证明这份测试**真的**能抓住旧形状
// ───────────────────────────────────────────────────────────────────────────

test('反向断言：旧的嵌套形状必须被契约校验拒绝（否则这份测试是假的）', () => {
  const parent = coordinator()
  const legacy = {
    provider: 'spawn',
    label: '核对版本号',
    request: { prompt: [{ type: 'text', text: 'brief' }], parent, maxDepth: 1 },
    signal: new AbortController().signal,
    delivery: 'parent',
  }

  const problems = contractProblems(legacy)
  assert.ok(problems.length > 0, '旧的嵌套形状必须被拒绝')
  assert.ok(problems.some((p) => p.includes('request')), `应当点名 request 键，实际：${problems.join('；')}`)
  assert.ok(problems.some((p) => p.includes('prompt')), '顶层 prompt 缺席应当被点名')
  assert.ok(problems.some((p) => p.includes('parent')), '顶层 parent 缺席应当被点名')
  assert.throws(() => assertContract(legacy), /不符合宿主契约/)
})

test('反向断言：旧形状交给宿主实现会抛 Cannot read properties of undefined (reading id)', async () => {
  // 直接复刻宿主 `startActivation` 里那一行（dsh-subagent/src/index.ts:275）：
  // 不先校验形状，而是直接读 `spec.parent.id`。旧形状在这里必然抛。
  const hostReadingParent = (spec) => {
    if (spec.parent.id !== undefined) throw new Error('should not reach here')
  }

  const legacy = {
    provider: 'spawn',
    label: '核对版本号',
    request: { prompt: [{ type: 'text', text: 'brief' }], parent: coordinator() },
    delivery: 'parent',
  }

  assert.throws(
    () => hostReadingParent(legacy),
    /Cannot read properties of undefined \(reading 'id'\)/,
    '这正是现场那条报错的原文',
  )
})

// ───────────────────────────────────────────────────────────────────────────
// 路径 ①：ticket_create 的直派
// ───────────────────────────────────────────────────────────────────────────

/**
 * 装一个只有 `ticket_create` 的假 ctx，并**强制走直派路径**（不挂运行时）。
 *
 * @param host - `fakeHost()` 的返回。
 * @param worker - 可选的 worker 类型。
 * @returns 工具定义。
 */
function ticketCreateTool(host, worker) {
  const registered = []
  const subagents = {
    startActivation: host.startActivation,
    resolveMaxDepth: () => 1,
    getProvider: () => ({ name: 'spawn' }),
  }
  const ctx = {
    tools: { register(tool) { registered.push(tool) } },
    get: (name) => (name === 'subagents' ? subagents : undefined),
    logger: { info() {}, warn() {} },
  }
  applyTicketCreate(ctx, {})
  // 入队走的是进程级全局键；删掉它 = 「没有运行时」= 直派。
  delete globalThis[RUNTIME_KEY]
  assert.equal(worker, worker, 'worker 参数仅为可读性保留')
  return registered.find((tool) => tool.name === TICKET_TOOL)
}

test('路径① ticket_create 直派：传给 startActivation 的 spec 符合宿主契约', async () => {
  const parent = coordinator()
  const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
  const tool = ticketCreateTool(host)

  const result = await tool.execute(
    { title: '核对版本号', brief: '把三个包的版本号对齐', worker: 'subagent' },
    { agent: parent, signal: new AbortController().signal },
  )

  assert.equal(result.ok, true, `派发应当成功，实际：${result.message}`)
  assert.equal(result.subagentId, 'child-1')
  assert.equal(host.calls.length, 1)

  const spec = host.calls[0]
  assertContract(spec)
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, '核对版本号', 'label 必须是规范化后的短名')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '把三个包的版本号对齐' }])
  assert.equal(spec.parent, parent, 'parent 必须是**那一个**活的 Agent 对象')
  assert.equal(spec.maxDepth, 1)
  assert.equal(spec.delivery, 'parent')
  assert.ok(spec.signal instanceof AbortSignal)
})

test('路径① ticket_create 直派：exec.signal 缺席时也不会把 undefined 传下去', async () => {
  const parent = coordinator()
  const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
  const tool = ticketCreateTool(host)

  // 刻意不给 exec.signal。
  const result = await tool.execute({ title: '补测试', brief: 'b' }, { agent: parent })

  assert.equal(result.ok, true, `派发应当成功，实际：${result.message}`)
  assert.ok(host.calls[0].signal instanceof AbortSignal, 'signal 必须是可用的 AbortSignal，不能是 undefined')
})

test('路径① ticket_create 直派：worker 类型映射到正确的 provider', async () => {
  const parent = coordinator()
  for (const [worker, provider] of [
    ['subagent', 'spawn'],
    ['subagent_fork', 'fork'],
    ['subagent_ptc', 'router_worker_ptc'],
    ['subagent_minimal', 'router_worker_minimal'],
  ]) {
    const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
    const tool = ticketCreateTool(host, worker)
    const result = await tool.execute({ title: '核对', brief: 'b', worker }, { agent: parent })
    assert.equal(result.ok, true, `${worker} 应当派发成功：${result.message}`)
    assert.equal(host.calls[0].provider, provider)
    assertContract(host.calls[0])
  }
})

// ───────────────────────────────────────────────────────────────────────────
// 路径 ②：subagent_preset 的跨模式派发
// ───────────────────────────────────────────────────────────────────────────

/** 装一个只有 `subagent_preset` 的假 ctx。 */
function presetDispatchTool(host, roster = [{ id: 'other-mode', name: 'Other', description: 'x' }]) {
  const registered = []
  const subagents = {
    startActivation: host.startActivation,
    resolveMaxDepth: () => 1,
    getProvider: () => ({ name: 'spawn' }),
  }
  const registry = { list: async () => roster }
  const ctx = {
    tools: { register(tool) { registered.push(tool) } },
    get: (name) => {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return registry
      return undefined
    },
    logger: { info() {}, warn() {} },
  }
  applyPresetDispatch(ctx, { selfPresetId: 'router-worker' })
  return registered.find((tool) => tool.name === PRESET_TOOL)
}

test('路径② subagent_preset 派发：spec 符合宿主契约，且 agentPreset 在顶层', async () => {
  const parent = coordinator()
  const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
  const tool = presetDispatchTool(host)

  const result = await tool.execute(
    { preset: 'other-mode', prompt: '按那个模式的做法重做一遍', description: '跨模式重做' },
    { agent: parent, signal: new AbortController().signal },
  )

  assert.equal(result.ok, true, `派发应当成功，实际：${result.message}`)
  const spec = host.calls[0]
  assertContract(spec)
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, '跨模式重做')
  assert.equal(spec.agentPreset, 'other-mode', 'agentPreset 必须是顶层字段')
  assert.equal(spec.parent, parent)
  assert.equal(spec.maxDepth, 1)
})

// ───────────────────────────────────────────────────────────────────────────
// 路径 ③：dispatcher 的队列派发
// ───────────────────────────────────────────────────────────────────────────

/** 只实现 dispatcher 用到的那几个方法的假 store。 */
function fakeStore(rows) {
  const state = rows.map((row) => ({ ...row }))
  const calls = []
  return {
    rows: state,
    calls,
    nextQueued() {
      const queued = state.filter((row) => row.status === 'queued')
      if (queued.length === 0) return undefined
      queued.sort((a, b) => a.created_at - b.created_at)
      return { ...queued[0] }
    },
    markRunning(id, childId) {
      calls.push(['markRunning', id, childId])
      const row = state.find((entry) => entry.id === id)
      if (row) {
        row.status = 'running'
        row.worker_session = childId
      }
    },
    markFailed(id, error) {
      calls.push(['markFailed', id, error])
      const row = state.find((entry) => entry.id === id)
      if (row) {
        row.status = 'failed'
        row.error = error
      }
    },
    setStatus(id, status) {
      calls.push(['setStatus', id, status])
      const row = state.find((entry) => entry.id === id)
      if (row) row.status = status
    },
    listByStatus(status) {
      return state.filter((row) => row.status === status).map((row) => ({ ...row }))
    },
  }
}

/** 一张排队中的工单。 */
function ticket(id = 'T1', extra = {}) {
  return {
    id,
    title: `工单-${id}`,
    brief: `brief-${id}`,
    worker: 'subagent',
    parent_session: 'parent-session-1',
    status: 'queued',
    attempts: 0,
    created_at: 1000,
    ...extra,
  }
}

test('路径③ dispatcher 队列派发：spec 符合宿主契约，parent 是注册表里那一个对象', async () => {
  const parent = coordinator()
  const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
  const store = fakeStore([ticket()])

  const dispatcher = createDispatcher({
    store,
    startActivation: host.startActivation,
    resolveParent: (sessionId) => host.agents.get(sessionId),
    resolveMaxDepth: () => 1,
  })

  const stats = await dispatcher.pump()
  assert.deepEqual(stats, { dispatched: 1, failed: 0, capacity: false })
  assert.equal(host.calls.length, 1)

  const spec = host.calls[0]
  assertContract(spec)
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, '工单-T1')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'brief-T1' }])
  assert.equal(spec.parent, parent, '必须是同一个对象，重新构造的壳会撞 UNAUTHORIZED')
  assert.equal(spec.maxDepth, 1)
  assert.equal(store.rows[0].status, 'running')
})

test('路径③ dispatcher：agentOptionsOf 把「按 worker 类型配的模型」带进 spec', async () => {
  const parent = coordinator()
  const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
  const store = fakeStore([ticket('T2', { worker: 'subagent_ptc' })])

  const seenTypes = []
  const dispatcher = createDispatcher({
    store,
    startActivation: host.startActivation,
    resolveParent: (sessionId) => host.agents.get(sessionId),
    agentOptionsOf: (workerType) => {
      seenTypes.push(workerType)
      return { provider: 'some-provider', model: 'some-model', reasoningEffort: 'high' }
    },
  })

  await dispatcher.pump()
  assert.deepEqual(seenTypes, ['subagent_ptc'], '查询用的是 worker 类型键，不是 provider 名')
  assert.deepEqual(host.calls[0].agentOptions, {
    provider: 'some-provider',
    model: 'some-model',
    reasoningEffort: 'high',
  })
  assertContract(host.calls[0])
})

test('路径③ dispatcher：没有 agentOptionsOf 时不写该键（子代理继承协调者模型）', async () => {
  const parent = coordinator()
  const host = fakeHost({ agents: new Map([[parent.id, parent]]) })
  const dispatcher = createDispatcher({
    store: fakeStore([ticket('T3')]),
    startActivation: host.startActivation,
    resolveParent: (sessionId) => host.agents.get(sessionId),
  })

  await dispatcher.pump()
  assert.equal(Object.hasOwn(host.calls[0], 'agentOptions'), false, '未配置时必须是字段缺席，不是 undefined')
})

test('路径③ dispatcher：父会话已经不在 → 明确失败，绝不伪造 parent、也不留在队列里', async () => {
  // 注册表里没有这个父会话（已经结束 / 进程重启后没恢复）。
  const host = fakeHost({ agents: new Map() })
  const store = fakeStore([ticket('T4')])
  const logs = []

  const dispatcher = createDispatcher({
    store,
    startActivation: host.startActivation,
    resolveParent: (sessionId) => host.agents.get(sessionId),
    log: (message) => logs.push(message),
  })

  const stats = await dispatcher.pump()

  assert.deepEqual(stats, { dispatched: 0, failed: 1, capacity: false })
  assert.equal(host.calls.length, 0, '拿不到活 Agent 就一次都不能调 startActivation')
  assert.equal(store.rows[0].status, 'failed', '必须落到终态，不能留在 queued')
  assert.match(store.rows[0].error, /no longer live/, '失败理由必须说清是父会话不在了')
  assert.match(store.rows[0].error, /parent-session-1/, '理由里要带上是哪个会话')
  assert.ok(
    logs.some((line) => line.includes('[ROUTER-DISPATCH-NO-PARENT]')),
    '必须留下可检索的日志标记',
  )
})

test('路径③ dispatcher：agents 服务不可用（判断不了）与父会话已结束用不同的失败文案', async () => {
  const host = fakeHost({ agents: new Map() })
  const store = fakeStore([ticket('T5')])

  const dispatcher = createDispatcher({
    store,
    startActivation: host.startActivation,
    resolveParent: () => {
      throw new Error('the agents service is unavailable, so the parent agent of this ticket cannot be resolved')
    },
  })

  await dispatcher.pump()
  assert.equal(store.rows[0].status, 'failed')
  assert.match(store.rows[0].error, /could not be resolved/, '这是「判断不了」，不是「父会话没了」')
  assert.doesNotMatch(store.rows[0].error, /no longer live/)
  assert.equal(host.calls.length, 0)
})

test('路径③ dispatcher：工单没记父会话 → 立刻判死，且不调 startActivation', async () => {
  const host = fakeHost({ agents: new Map() })
  const store = fakeStore([ticket('T6', { parent_session: null })])

  const dispatcher = createDispatcher({
    store,
    startActivation: host.startActivation,
    resolveParent: (sessionId) => host.agents.get(sessionId),
  })

  await dispatcher.pump()
  assert.equal(store.rows[0].status, 'failed')
  assert.match(store.rows[0].error, /no parent session/)
  assert.equal(host.calls.length, 0)
})