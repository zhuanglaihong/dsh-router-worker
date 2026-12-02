/**
 * 守卫未知工具三态策略（BUG A）—— DEFAULT_STRIP 黑名单 + unknownToolPolicy。
 *
 * 两套入口：
 *   - 纯函数 `computeDeny(visible, {keep,strip,extraDeny}, policy)`：唯一求 deny 的地方；
 *   - `apply()` + 假 ctx 驱动的 sync()：验证策略接线与日志（warn / allow / deny）。
 *
 * 运行： node --test test/guard-unknown-policy.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apply as applyCoordinator,
  computeDeny,
  DEFAULT_STRIP,
  DEFAULT_KEEP,
} from '../presets/router-worker/coordinator-guard.mjs'

// ═══════════════════════════════════════════════════════════════════════════
// computeDeny（纯函数）
// ═══════════════════════════════════════════════════════════════════════════

test('computeDeny：strip 命中的名字在任何策略下都进 deny', () => {
  const tables = { keep: ['read'], strip: ['bash', 'write'], extraDeny: [] }
  for (const policy of ['allow', 'warn', 'deny']) {
    const { deny } = computeDeny(['read', 'bash', 'write'], tables, policy)
    assert.deepEqual([...deny].sort(), ['bash', 'write'], `policy=${policy}`)
  }
})

test('computeDeny：keep 优先于 strip（同时在两张表里的名字不摘）', () => {
  const tables = { keep: ['bash'], strip: ['bash', 'write'], extraDeny: [] }
  const { deny, unknown } = computeDeny(['bash', 'write'], tables, 'deny')
  assert.deepEqual(deny, ['write'], 'write 摘、bash 保留（keep 覆盖 strip）')
  assert.deepEqual(unknown, [], 'keep 命中者不算未知')
})

test('computeDeny：extraDeny 优先于 keep（强制摘除例外）', () => {
  const tables = { keep: ['read'], strip: [], extraDeny: ['read'] }
  const { deny } = computeDeny(['read', 'bash'], tables, 'warn')
  assert.deepEqual(deny, ['read'], 'extraDeny 里的 read 即便在 keep 也摘')
})

test('computeDeny：unknown 三态 —— allow/warn 不摘，deny 摘', () => {
  const visible = ['read', 'brand_new_tool']
  const tables = { keep: ['read'], strip: [], extraDeny: [] }
  assert.deepEqual(computeDeny(visible, tables, 'allow').deny, [], 'allow 不摘未知')
  assert.deepEqual(computeDeny(visible, tables, 'warn').deny, [], 'warn 不摘未知')
  assert.deepEqual(computeDeny(visible, tables, 'deny').deny, ['brand_new_tool'], 'deny 摘未知')
})

test('computeDeny：unknown 只含「既不 keep 也不 strip 也不 extraDeny」的名字', () => {
  const visible = ['read', 'bash', 'forced', 'brand_new_tool']
  const tables = { keep: ['read'], strip: ['bash'], extraDeny: ['forced'] }
  const { denied, unknown } = computeDeny(visible, tables, 'warn')
  assert.deepEqual([...denied].sort(), ['bash', 'forced'])
  assert.deepEqual([...unknown].sort(), ['brand_new_tool'])
})

test('computeDeny：policy 传垃圾值按 warn 处理（不摘 unknown）', () => {
  const { deny } = computeDeny(['read', 'brand_new_tool'], { keep: ['read'], strip: [], extraDeny: [] }, 'typo')
  assert.deepEqual(deny, [])
})

test('DEFAULT_STRIP 与 DEFAULT_KEEP 互不相交（默认名单不会自相矛盾）', () => {
  const keep = new Set(DEFAULT_KEEP)
  const overlap = DEFAULT_STRIP.filter((name) => keep.has(name))
  assert.deepEqual(overlap, [], '默认配置下不该有任何名字同时在两张表里')
})

test('DEFAULT_STRIP：a2ui_render / a2ui_ask 已被剔除（应放行的第三方工具）', () => {
  assert.ok(!DEFAULT_STRIP.includes('a2ui_render'), 'a2ui_render 不在黑名单里')
  assert.ok(!DEFAULT_STRIP.includes('a2ui_ask'), 'a2ui_ask 不在黑名单里')
})

test('DEFAULT_STRIP：关键有害工具族都在黑名单里', () => {
  const mustHave = ['bash', 'write', 'edit', 'web_search', 'web_fetch', 'read_image']
  for (const name of mustHave) {
    assert.ok(DEFAULT_STRIP.includes(name), `${name} 必须在 strip 里`)
  }
  assert.ok(DEFAULT_STRIP.some((n) => n.startsWith('hydro_')), 'hydro_* 家族')
  assert.ok(DEFAULT_STRIP.some((n) => n.startsWith('remote_ssh_')), 'remote_ssh_* 家族')
  assert.ok(DEFAULT_STRIP.some((n) => n.startsWith('acp_')), 'acp_* 家族')
})

// ═══════════════════════════════════════════════════════════════════════════
// apply() + sync() 的策略接线
// ═══════════════════════════════════════════════════════════════════════════

function fakeCtx() {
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
    get() {
      return undefined
    },
    logger: {
      warn: (m) => warns.push(m),
      info: (m) => infos.push(m),
    },
  }
}

function fakeAgent(visible) {
  const state = { restrictCalls: [] }
  const tools = {
    schemas: () => visible.map((name) => ({ name })),
    view: () => ({ visible, restrictableNames: visible }),
    restrict: ({ deny }) => {
      state.restrictCalls.push([...deny])
      return () => {}
    },
  }
  const agentCtx = {
    tools,
    on() {
      return () => {}
    },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'router-worker' }
      return undefined
    },
  }
  const session = { id: 's1', header: {} }
  return { agent: { session, ctx: agentCtx }, state }
}

function sync(handlerCtx, agent) {
  handlerCtx.handlers.get('agent/created')({ agent })
}

test('默认（未配置 unknownToolPolicy）→ warn：未知工具可见，打一条点名告警', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent(['read', 'brand_new_tool'])
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [], '未知工具不摘（默认 warn 放行）')
  assert.ok(
    ctx.warns.some((m) => m.includes('unknown to the coordinator guard') && m.includes('brand_new_tool')),
    '必须点名未知工具并给出 extraDeny 写法',
  )
})

test('policy=allow：未知工具可见，且不记任何 warn', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { unknownToolPolicy: 'allow' })
  const { agent, state } = fakeAgent(['read', 'brand_new_tool'])
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [])
  assert.ok(!ctx.warns.some((m) => m.includes('brand_new_tool')), 'allow 不点名未知工具')
})

test('policy=deny：未知工具进 deny（等价修复前的旧行为）', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { unknownToolPolicy: 'deny' })
  const { agent, state } = fakeAgent(['read', 'brand_new_tool'])
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['brand_new_tool'])
})

test('strip 命中者：即便 policy=allow 也永远被摘', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { unknownToolPolicy: 'allow' })
  const { agent, state } = fakeAgent(['read', 'bash'])
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0], ['bash'])
})

test('keep 优先于 strip：config.keep 把一个 strip 名字加进保留集后不摘', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { keep: ['bash'] })
  const { agent, state } = fakeAgent(['read', 'bash'])
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls, [], 'bash 被 keep 覆盖，不摘')
})

test('extraDeny 优先于 keep：extraDeny 点名一个 keep 成员仍摘', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, { extraDeny: ['read'] })
  const { agent, state } = fakeAgent(['read', 'bash'])
  sync(ctx, agent)
  assert.deepEqual(state.restrictCalls[0].sort(), ['bash', 'read'])
})

test('info 日志只在 deny 内容变化时记一次，重复 sync 不再刷', () => {
  const ctx = fakeCtx()
  applyCoordinator(ctx, {})
  const { agent, state } = fakeAgent(['read', 'bash', 'write'])
  sync(ctx, agent)
  const engaged = () => ctx.infos.filter((m) => m.includes('coordinator scope engaged'))
  assert.equal(engaged().length, 1, '第一次记一次')
  ctx.handlers.get('tools/change')()
  assert.equal(engaged().length, 1, 'deny 内容没变，不重复记')
})