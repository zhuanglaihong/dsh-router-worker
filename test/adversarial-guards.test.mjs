/**
 * 对抗性测试 · 两条 guard 的 deny 计算 —— coordinator-guard（可见集 − 保留集）
 * 与 worker-guard（黑名单 ∩ 可见集）。
 *
 * 两个模块都不 import 宿主，只通过 ctx.on / ctx.get / agent.ctx.tools 交互，
 * 所以这里用假 ctx + 假 agent 直接调 apply()，再从捕获的事件处理器驱动 sync()。
 *
 * 运行： node --test test/adversarial-guards.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply as applyCoordinator } from '../presets/router-worker/coordinator-guard.mjs'
import { apply as applyWorker } from '../presets/router-worker/worker-guard.mjs'

/** 假 ctx：记录事件处理器、服务与日志。 */
function fakeCtx(services = {}) {
  const handlers = new Map()
  const warns = []
  const infos = []
  return {
    handlers,
    warns,
    infos,
    on(event, fn) {
      handlers.set(event, fn)
      return () => handlers.delete(event)
    },
    get(name) {
      return services[name]
    },
    logger: {
      warn: (m) => warns.push(m),
      info: (m) => infos.push(m),
    },
  }
}

/**
 * 假 agent：可见集可变（模拟「运行期间又注册了新工具」），
 * restrictableNames 可缺席（undefined）或抛错，restrict 可注入失败。
 */
function fakeAgent(options = {}) {
  const state = {
    visible: [...(options.visible ?? [])],
    restrictable: options.restrictable,
    preset: options.preset ?? 'router-worker',
    header: options.header ?? {},
    restrictCalls: [],
    disposes: [],
    catalogDisposers: [],
    viewThrows: options.viewThrows === true,
    restrictImpl: options.restrictImpl,
    providerEvents: options.providerEvents,
  }

  const tools = {
    schemas: () => state.visible.map((name) => ({ name })),
    restrict: ({ deny }) => {
      state.restrictCalls.push([...deny])
      if (typeof state.restrictImpl === 'function') return state.restrictImpl(deny)
      const dispose = () => state.disposes.push('restrict')
      return dispose
    },
  }
  if (options.noView !== true) {
    tools.view = () => {
      if (state.viewThrows) throw new Error('view exploded')
      if (state.restrictable === undefined) return { visible: state.visible }
      return { visible: state.visible, restrictableNames: state.restrictable }
    }
  }
  if (options.noRestrict === true) delete tools.restrict

  const agentCtx = {
    tools,
    on(event, fn) {
      if (event === 'system-prompt/assemble') {
        state.catalogHandler = fn
        return () => state.catalogDisposers.push('catalog')
      }
      return () => {}
    },
    get(name) {
      if (name === 'agentPresets') {
        if (options.presetThrows === true) throw new Error('registry exploded')
        return { composedPreset: () => state.preset }
      }
      return undefined
    },
  }

  const session = {
    id: options.sessionId ?? 's1',
    header: state.header,
    ownEvents: () => state.providerEvents ?? [],
  }

  return { agent: { session, ctx: agentCtx }, state, tools }
}

/** 触发 coordinator-guard 的同步入口。 */
function sync(handlerCtx, agent) {
  handlerCtx.handlers.get('agent/created')({ agent })
}

// ═══════════════════════════════════════════════════════════════════════════
// coordinator-guard
// ═══════════════════════════════════════════════════════════════════════════
const KEEP = ['read', 'grep', 'glob', 'file_info', 'ticket_create', 'subagent', 'send_message']

test('coordinator：可见集全部在保留集 → deny 为空，根本不调 restrict()', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: KEEP })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [], '没有该摘的名字就不装限制')
  assert.equal(state.disposers?.length ?? 0, 0)
})

test('coordinator：可见集里的写/执行/检索类工具全部进 deny', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({
    visible: ['read', 'write', 'edit', 'bash', 'pwsh', 'web_search', 'web_fetch', 'plugin_manager'],
    restrictable: ['read', 'write', 'edit', 'bash', 'pwsh', 'web_search', 'web_fetch', 'plugin_manager'],
  })
  sync(ctx, agent)
  assert.equal(state.restrictCalls.length, 1)
  assert.deepEqual(state.restrictCalls[0].sort(), [
    'bash',
    'edit',
    'plugin_manager',
    'pwsh',
    'web_fetch',
    'web_search',
    'write',
  ])
})

test('coordinator：可见集为空 → 不装空限制，留一条「NOT engaged」告警', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [] })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [])
  assert.ok(ctx.warns.some((m) => m.includes('no tool schemas were readable')))
})

test('coordinator：出现未知工具名 → deny 策略下照常摘掉（默认已改为 warn 放行）', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { unknownToolPolicy: 'deny' })
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'brand_new_tool'], restrictable: [...KEEP, 'brand_new_tool'] })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['brand_new_tool'])
})

test('coordinator：restrictableNames 缺一项（own-scope 工具）→ 扣下不发，其余照摘，不 fail open', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({
    visible: [...KEEP, 'write', 'bash'],
    restrictable: ['write'], // bash 是 scope-local，结构上摘不掉
  })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['write'], '只下发能摘的')
  assert.ok(
    ctx.warns.some((m) => m.includes('scope-local') && m.includes('bash')),
    '必须点名哪个名字没摘掉',
  )
})

test('coordinator：restrictableNames 读不到（没有 view）→ 不筛，deny 原样下发', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'], noView: true })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['write'])
})

test('coordinator：view() 抛错 → 当作读不到 restrictableNames，deny 原样下发且不告警', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'], viewThrows: true })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['write'])
  assert.equal(ctx.warns.length, 0, '读不到事实不算错误')
})

test('coordinator：能摘的一个都没有 → 不调 restrict，但仍然告警点名', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'bash'], restrictable: [] })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [])
  assert.ok(ctx.warns.some((m) => m.includes('scope-local')))
})

test('coordinator：restrict() 抛错 → 捕获并告警（会话保留完整工具面），不抛出', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({
    visible: [...KEEP, 'write'],
    restrictImpl: () => {
      throw new Error('names unknown global tool: write')
    },
  })
  assert.doesNotThrow(() => sync(ctx, agent))
  assert.ok(ctx.warns.some((m) => m.includes('keeps the full roster')))
})

test('coordinator：restrict() 返回非函数 → 视为未确认，不记入在册表', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'], restrictImpl: () => undefined })
  sync(ctx, agent)
  assert.equal(state.restrictCalls.length, 1)
  // 未确认则不会 tracked，所以 tools/change 的全量重算不会碰它（不报错即可）
  assert.doesNotThrow(() => ctx.handlers.get('tools/change')())
})

test('coordinator：可见面里混进 run_code → 直接滤掉，绝不进 deny', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({
    visible: [...KEEP, 'run_code', 'write'],
    restrictable: [...KEEP, 'run_code', 'write'],
  })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['write'])
})

test('coordinator：子代理（origin=subagent）→ 完全不收窄', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'], header: { origin: 'subagent' } })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [])
})

test('coordinator：delegationDepth > 0 或 parentSession 非空也算子代理', () => {
  for (const header of [{ delegationDepth: 1 }, { parentSession: 'p' }, { delegationDepth: 0 }]) {
    const ctx = fakeCtx()
    applyCoordinator(ctx, {})
    const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'], header })
    sync(ctx, agent)
    const isChild = header.delegationDepth === 1 || header.parentSession === 'p'
    assert.equal(state.restrictCalls.length, isChild ? 0 : 1, JSON.stringify(header))
  }
})

test('coordinator：属于别的 preset → 不收窄；先收窄过再切走 → 解除（调用 dispose）', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'] })
  sync(ctx, agent)
  assert.equal(state.restrictCalls.length, 1)

  state.preset = 'standard'
  const handler = ctx.handlers.get('agent-preset/selected')
  handler('s1')
  assert.deepEqual(state.disposes, ['restrict'], '切走后必须卸掉限制')
  assert.ok(ctx.infos.some((m) => m.includes('released the project-manager guard')))
})

test('coordinator：composedPreset 抛错 → 退回会话头里的 agentPreset', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({
    visible: [...KEEP, 'write'],
    presetThrows: true,
    header: { agentPreset: 'router-worker' },
  })
  sync(ctx, agent)
  assert.equal(state.restrictCalls.length, 1, '用 header 的 preset 判定归属并收窄')
  assert.ok(ctx.warns.some((m) => m.includes('falling back')))
})

test('coordinator：配置 presetId 覆盖 → 只收窄匹配该 id 的会话', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { presetId: 'custom-router' })
  const a = fakeAgent({ visible: [...KEEP, 'write'], preset: 'custom-router' })
  sync(ctx, a.agent)
  assert.equal(a.state.restrictCalls.length, 1)
  const b = fakeAgent({ visible: [...KEEP, 'write'], preset: 'router-worker' })
  sync(ctx, b.agent)
  assert.equal(b.state.restrictCalls.length, 0)
})

test('coordinator：extraDeny 能把保留集里的名字也摘掉', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { extraDeny: ['send_message', '  ', 42, null] })
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'] })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0].sort(), ['send_message', 'write'], '非字符串项被忽略')
})

test('coordinator：重算时先卸旧限制再读，新注册的工具会补进 deny', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['read', 'write'] })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [['write']])

  state.visible.push('bash')
  ctx.handlers.get('tools/change')()
  assert.deepEqual(state.disposes, ['restrict'], '重算必须先卸掉上一轮的限制')
  assert.deepEqual(state.restrictCalls[1].sort(), ['bash', 'write'], '新工具被补进第二次的 deny')
})

test('coordinator：可见集重复同名 → deny 里也重复（未去重）', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['read', 'write', 'write'] })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['write', 'write'], '现状：按可见集逐项 filter，重复项不去重')
})

test('coordinator：没有 tools.restrict() → 告警且不收窄', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent({ visible: [...KEEP, 'write'], noRestrict: true })
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [])
  assert.ok(ctx.warns.some((m) => m.includes('no tools.restrict()')))
})

test('coordinator：config.enabled=false → 一个事件处理器都不注册', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { enabled: false })
  assert.equal(ctx.handlers.size, 0)
})

// ═══════════════════════════════════════════════════════════════════════════
// worker-guard
// ═══════════════════════════════════════════════════════════════════════════
const CHILD = { origin: 'subagent' }

test('worker：可见集里没有黑名单项 → restrict 不被调用（只挂目录级兜底）', async () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['read', 'bash', 'grep'], header: CHILD })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls, [], '黑名单 ∩ 可见集为空')
  assert.equal(typeof state.catalogHandler, 'function', '目录级过滤仍然挂上')
  const assembly = { tools: [{ name: 'read' }, { name: 'bash' }] }
  const out = await state.catalogHandler(assembly, {}, async () => assembly)
  assert.equal(out.tools.length, 2)
})

test('worker：deny = 黑名单 ∩ 可见集，绝不下发部署里不存在的名字', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({
    visible: ['read', 'subagent', 'subagent_ptc', 'send_message'],
    restrictable: ['read', 'subagent', 'subagent_ptc', 'send_message'],
    header: CHILD,
  })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls[0].sort(), ['subagent', 'subagent_ptc'])
})

test('worker：目录级过滤按黑名单剔除本次请求的工具目录', async () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['read', 'subagent'], header: CHILD })
  ctx.handlers.get('agent/created')({ agent })
  const assembly = { tools: [{ name: 'read' }, { name: 'subagent' }, { name: 'subagent_fork' }] }
  const out = await state.catalogHandler(assembly, {}, async () => assembly)
  assert.deepEqual(out.tools.map((t) => t.name), ['read'])
  assert.notEqual(out, assembly, '返回新对象，不改原 assembly')
})

test('worker：目录级过滤的 next() 返回非数组 tools → 原样返回，不崩', async () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['read', 'subagent'], header: CHILD })
  ctx.handlers.get('agent/created')({ agent })
  const assembly = { tools: null }
  assert.equal(await state.catalogHandler(assembly, {}, async () => assembly), assembly)
})

test('worker：restrictableNames 缺项 → 该名字只靠目录过滤，不写进 restrict 的 deny', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({
    visible: ['subagent', 'subagent_fork'],
    restrictable: ['subagent'],
    header: CHILD,
  })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls[0], ['subagent'])
  assert.ok(
    ctx.infos.some((m) => m.includes('catalog-only') && m.includes('subagent_fork')),
    '日志里要说明哪个只靠目录过滤',
  )
})

test('worker：minimal provider → 完全不接管（既不 restrict 也不挂目录过滤）', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({
    visible: ['subagent', 'read'],
    header: { parentSession: 'p' },
    providerEvents: [{ type: 'subagent/descriptor', data: { provider: 'router_worker_minimal' } }],
  })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls, [])
  assert.equal(state.catalogHandler, undefined)
})

test('worker：provider 读不到（没有 descriptor 事件）→ 照常接管', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['subagent'], header: CHILD, providerEvents: [] })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls[0], ['subagent'])
})

test('worker：非子代理（协调者）→ 一个动作都不做', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['subagent', 'read'], header: {} })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls, [])
  assert.equal(state.catalogHandler, undefined)
})

test('worker：没有 tools 服务 → 告警跳过（不影响会话）', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const agent = { session: { id: 's', header: CHILD }, ctx: {} }
  assert.doesNotThrow(() => ctx.handlers.get('agent/created')({ agent }))
  assert.ok(ctx.warns.some((m) => m.includes('WORKER-GUARD-SKIPPED reason=no-tools')))
})

test('worker：可见集为空 → 告警跳过，不装空 deny', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: [], header: CHILD })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls, [])
  assert.ok(ctx.warns.some((m) => m.includes('no-visible-surface')))
})

test('worker：run_code 即使被 extraDeny 点名也不会进 deny（传输名）', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, { extraDeny: ['run_code', 'custom_tool'] })
  const { agent, state } = fakeAgent({
    visible: ['run_code', 'custom_tool', 'read'],
    restrictable: ['run_code', 'custom_tool', 'read'],
    header: CHILD,
  })
  ctx.handlers.get('agent/created')({ agent })
  assert.deepEqual(state.restrictCalls[0], ['custom_tool'])
})

test('worker：restrict() 抛错 → 只告警一次，worker 保留 schema', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({
    visible: ['subagent'],
    header: CHILD,
    restrictImpl: () => {
      throw new Error('unknown global tool')
    },
  })
  assert.doesNotThrow(() => ctx.handlers.get('agent/created')({ agent }))
  assert.ok(ctx.warns.some((m) => m.includes('WORKER-GUARD-SKIPPED reason=restrict-threw')))
})

test('worker：同一 agent 重复 agent/created 只处理一次（handled 幂等）', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['subagent'], header: CHILD })
  ctx.handlers.get('agent/created')({ agent })
  ctx.handlers.get('agent/created')({ agent })
  assert.equal(state.restrictCalls.length, 1)
})

test('worker：agent/disposed → restrict 与目录过滤都被卸掉', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state } = fakeAgent({ visible: ['subagent'], header: CHILD })
  ctx.handlers.get('agent/created')({ agent })
  ctx.handlers.get('agent/disposed')({ agent })
  assert.deepEqual(state.disposes, ['restrict'])
  assert.deepEqual(state.catalogDisposers, ['catalog'], '目录过滤的 disposer 被调用')
})

test('worker：子 ctx 没有 on() → 只挂 restrict，不崩', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, {})
  const { agent, state, tools } = fakeAgent({ visible: ['subagent'], header: CHILD })
  agent.ctx.on = undefined
  assert.doesNotThrow(() => ctx.handlers.get('agent/created')({ agent }))
  assert.deepEqual(state.restrictCalls[0], ['subagent'])
  assert.ok(tools)
})

test('worker：config.enabled=false → 不注册处理器', () => {
  const ctx = fakeCtx()
  applyWorker(ctx, { enabled: false })
  assert.equal(ctx.handlers.size, 0)
})