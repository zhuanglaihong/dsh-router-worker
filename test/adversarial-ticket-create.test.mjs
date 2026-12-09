/**
 * 对抗性测试 · ticket_create 的参数校验 —— 直接 apply() 后取 register 到的工具定义调用 execute()。
 *
 * 不碰宿主：ctx.get / ctx.tools.register / globalThis 上的运行时键全是假的。
 * 运行时键用完即删，不污染其它测试文件。
 *
 * 运行： node --test test/adversarial-ticket-create.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'

import { apply, TOOL_NAME } from '../presets/router-worker/ticket-create.mjs'

const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

after(() => {
  delete globalThis[RUNTIME_KEY]
})

/** 造一个装好 ticket_create 的假 ctx，返回工具定义 + 各类调用记录。 */
function harness(options = {}) {
  const registered = []
  const enqueued = []
  const starts = []
  const infos = []
  const warns = []

  const subagents = options.noService === true ? undefined : {
    startActivation: async (request) => {
      starts.push(request)
      return options.activation ?? { childId: 'child-1' }
    },
    resolveMaxDepth: () => 1,
    getProvider: () => ({ name: 'spawn' }),
    ...(options.subagents ?? {}),
  }
  if (options.noStart === true) delete subagents.startActivation

  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
      },
    },
    get(name) {
      return name === 'subagents' ? subagents : undefined
    },
    logger: {
      info: (m) => infos.push(m),
      warn: (m) => warns.push(m),
    },
  }

  apply(ctx, options.config ?? {})

  if (options.runtime !== null) {
    const runtime = options.runtime ?? {
      enqueue(record) {
        enqueued.push(record)
        return { ticketId: `T-${enqueued.length}` }
      },
    }
    globalThis[RUNTIME_KEY] = runtime
  } else {
    delete globalThis[RUNTIME_KEY]
  }

  const tool = registered.find((entry) => entry.name === TOOL_NAME)
  return { tool, registered, enqueued, starts, infos, warns, subagents }
}

/** 一个普通协调者 agent（不带任何「我是子代理」的信号）。 */
function coordinator(header = {}) {
  return { session: { id: 'parent-session-1', header } }
}

async function run(args, exec = {}) {
  const h = harness(exec.options)
  const result = await h.tool.execute(args, { agent: coordinator(), ...exec })
  return { ...h, result }
}

// ───────────────────────────────────────────────────────────────────────────
// title 存在性 / 类型
// ───────────────────────────────────────────────────────────────────────────
test('title 缺失、null、数字、布尔、数组、对象 → 拒绝，且提示 title 必填', async () => {
  for (const args of [
    {},
    { title: null, brief: 'b' },
    { title: 42, brief: 'b' },
    { title: true, brief: 'b' },
    { title: ['a', 'b'], brief: 'b' },
    { title: { text: 'x' }, brief: 'b' },
    { brief: 'b' },
    undefined,
    null,
  ]) {
    const { result } = await run(args)
    assert.equal(result.ok, false, `${JSON.stringify(args)} 必须被拒绝`)
    assert.match(result.message, /title/)
  }
})

test('title 缺失优先于 brief 缺失报错（先校验 title）', async () => {
  const { result } = await run({})
  assert.match(result.message, /title/)
  assert.doesNotMatch(result.message, /brief/)
})

// ───────────────────────────────────────────────────────────────────────────
// title 长度边界（口径：码点）
// ───────────────────────────────────────────────────────────────────────────
test('title 长度边界：1 字拒绝，2 字通过，40 字通过，41 字拒绝', async () => {
  const tooShort = await run({ title: '核', brief: 'b' })
  assert.equal(tooShort.result.ok, false)
  assert.match(tooShort.result.message, /too short \(1 character\)/)

  const min = await run({ title: '核对', brief: 'b' })
  assert.equal(min.result.ok, true, '2 字是合法下限')

  const max = await run({ title: '核'.repeat(40), brief: 'b' })
  assert.equal(max.result.ok, true, '40 字是合法上限')

  const tooLong = await run({ title: '核'.repeat(41), brief: 'b' })
  assert.equal(tooLong.result.ok, false)
  assert.match(tooLong.result.message, /41 characters, over the 40 limit/)
})

test('长度按**码点**而不是 UTF-16 码元：单个星形平面字符算 1 个字，因此被拒', async () => {
  // '𠀀' 是 U+20000，UTF-16 长度 2，码点长度 1。
  assert.equal('𠀀'.length, 2)
  assert.equal([...'𠀀'].length, 1)
  const { result } = await run({ title: '𠀀', brief: 'b' })
  assert.equal(result.ok, false)
  assert.match(result.message, /1 character/)
})

test('长度按码点而不是字素簇：单个 emoji（1 码点）被拒；带 ZWJ 的家庭 emoji 算 5 个字', async () => {
  assert.equal([...'😀'].length, 1)
  const smile = await run({ title: '😀', brief: 'b' })
  assert.equal(smile.result.ok, false, '单个 emoji 标题被当「1 个字」拒绝')

  const family = '👨‍👩‍👧'
  assert.equal([...family].length, 5, '👨 ZWJ 👩 ZWJ 👧 = 5 个码点')
  const fam = await run({ title: family, brief: 'b' })
  assert.equal(fam.result.ok, true, '一个家庭 emoji 就算 5 个字，通过')
})

test('全角中文 2 字通过；1000 字被拒且报出真实字数', async () => {
  const ok = await run({ title: '核对', brief: 'b' })
  assert.equal(ok.result.ok, true)
  const huge = await run({ title: '长'.repeat(1000), brief: 'b' })
  assert.equal(huge.result.ok, false)
  assert.match(huge.result.message, /1000 characters/)
})

// ───────────────────────────────────────────────────────────────────────────
// title 规范化（trim + 空白折叠）
// ───────────────────────────────────────────────────────────────────────────
test('标题首尾空白被去掉、内部连续空白折成一个空格（含换行 / 制表符 / 全角空格）', async () => {
  const cases = [
    ['  核对   版本  ', '核对 版本'],
    ['核对\n\t版本', '核对 版本'],
    ['核对\u3000\u3000版本', '核对 版本'],
    ['a\r\nb', 'a b'],
  ]
  for (const [raw, expected] of cases) {
    const { result, enqueued } = await run({ title: raw, brief: 'b' })
    assert.equal(result.ok, true, `${JSON.stringify(raw)} 应通过`)
    assert.equal(enqueued[0].title, expected, `${JSON.stringify(raw)} 应规范化为 ${expected}`)
  }
})

test('纯空白 title（空格 / 换行 / 制表 / 全角空格）→ 拒绝', async () => {
  for (const raw of ['', '   ', '\n\n', '\t', '\u3000\u3000', ' \n\t\u3000 ']) {
    const { result } = await run({ title: raw, brief: 'b' })
    assert.equal(result.ok, false, `${JSON.stringify(raw)} 应被拒绝`)
    assert.match(result.message, /title/)
  }
})

test('纯数字 title 通过（不因「不像名字」被拒）', async () => {
  const { result, enqueued } = await run({ title: '12345', brief: 'b' })
  assert.equal(result.ok, true)
  assert.equal(enqueued[0].title, '12345')
})

test('规范化发生在长度校验**之前**：41 字去掉首尾空格后仍是 41；40 字加空格后仍合法', async () => {
  const paddedOk = await run({ title: `  ${'核'.repeat(40)}  `, brief: 'b' })
  assert.equal(paddedOk.result.ok, true, '先 trim 再看长度')
  const paddedBad = await run({ title: `  ${'核'.repeat(41)}  `, brief: 'b' })
  assert.equal(paddedBad.result.ok, false)
})

// ───────────────────────────────────────────────────────────────────────────
// brief
// ───────────────────────────────────────────────────────────────────────────
test('brief 缺失 / 非字符串 / 纯空白 → 拒绝，且提示 brief 必填', async () => {
  for (const brief of [undefined, null, 42, {}, ['x'], '', '   ', '\n\t ']) {
    const { result } = await run({ title: '核对', brief })
    assert.equal(result.ok, false, `brief=${JSON.stringify(brief)}`)
    assert.match(result.message, /brief/)
  }
})

test('brief 里的 NUL 与孤立代理对：工具层原样交给运行时（清洗落在 store 写入口）', async () => {
  // 分层口径：ticket_create 只做「说得清」的校验（缺失、纯空白、超长），不替用户改写
  // 正文；真正与引擎相关的归一只有一处 —— store 的 textValue() 丢弃 NUL（node:sqlite
  // 各版本对 NUL 的处理不一致，见 test/adversarial-store.test.mjs）。孤立代理对不改写。
  const brief = 'head\u0000mid\uD800tail'
  const { result, enqueued } = await run({ title: '核对', brief })
  assert.equal(result.ok, true)
  assert.equal(enqueued[0].brief, brief)
})

test('1MB brief 被接受并原样交给运行时', async () => {
  const brief = 'x'.repeat(1024 * 1024)
  const { result, enqueued } = await run({ title: '大任务书', brief })
  assert.equal(result.ok, true)
  assert.equal(enqueued[0].brief.length, brief.length)
})

// ───────────────────────────────────────────────────────────────────────────
// worker 参数
// ───────────────────────────────────────────────────────────────────────────
test('worker 缺失 / null / 空串 / 拼错 / 数字：静默退化为 subagent（不拒绝）', async () => {
  for (const worker of [undefined, null, '', 'SUBAGENT', 'spawn', 'subagent-fork', 42, true, {}]) {
    const h = harness({
      subagents: { getProvider: () => ({ name: 'spawn' }) },
    })
    const result = await h.tool.execute({ title: '核对', brief: 'b', worker }, { agent: coordinator() })
    assert.equal(result.ok, true, `worker=${JSON.stringify(worker)} 应退化而不是报错`)
    assert.equal(h.enqueued[0].worker, 'subagent')
  }
})

test('四类合法 worker 原样写入运行时', async () => {
  for (const worker of ['subagent', 'subagent_fork', 'subagent_ptc', 'subagent_minimal']) {
    const h = harness({ subagents: { getProvider: () => ({ name: 'x' }) } })
    const result = await h.tool.execute({ title: '核对', brief: 'b', worker }, { agent: coordinator() })
    assert.equal(result.ok, true)
    assert.equal(h.enqueued[0].worker, worker)
  }
})

test('未知字段被忽略：additionalProperties=false 只存在于 schema，execute 不校验', async () => {
  const h = harness({ subagents: { getProvider: () => ({ name: 'x' }) } })
  const result = await h.tool.execute(
    { title: '核对', brief: 'b', priority: 'high', maxActive: 99, __proto__x: 1 },
    { agent: coordinator() },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(Object.keys(h.enqueued[0]).sort(), ['brief', 'parentRequest', 'parentSession', 'thread', 'title', 'worker'])
})

// ───────────────────────────────────────────────────────────────────────────
// 调用者身份 / 服务可用性
// ───────────────────────────────────────────────────────────────────────────
test('exec.agent 缺失 → 拒绝（工具必须由 Agent 调用）', async () => {
  const h = harness({ subagents: { getProvider: () => ({}) } })
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, {})
  assert.equal(result.ok, false)
  assert.match(result.message, /calling Agent/)
})

test('被委派的子代理再开票 → 拒绝，并说明深度固定为 1', async () => {
  for (const header of [{ origin: 'subagent' }, { parentSession: 'p' }, { delegationDepth: 1 }]) {
    const h = harness({ subagents: { getProvider: () => ({}) } })
    const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator(header) })
    assert.equal(result.ok, false, JSON.stringify(header))
    assert.match(result.message, /delegation depth is fixed at 1/)
  }
})

test('subagents 服务缺失或没有 startActivation → 明确拒绝', async () => {
  for (const options of [{ noService: true }, { noStart: true }]) {
    const h = harness(options)
    const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
    assert.equal(result.ok, false)
    assert.match(result.message, /subagent service is unavailable/)
  }
})

test('provider 未注册 → 拒绝并给出改派建议（点名具体 worker 类型）', async () => {
  const h = harness({ subagents: { getProvider: () => undefined } })
  const result = await h.tool.execute(
    { title: '核对', brief: 'b', worker: 'subagent_ptc' },
    { agent: coordinator() },
  )
  assert.equal(result.ok, false)
  assert.match(result.message, /subagent_ptc/)
  assert.match(result.message, /router_worker_ptc/)
})

test('getProvider 抛错 → 不挡，交给 startActivation 去判（有运行时时直接入队）', async () => {
  const h = harness({
    subagents: {
      getProvider: () => {
        throw new Error('registry unavailable')
      },
    },
  })
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
  assert.equal(result.ok, true)
  assert.equal(h.enqueued.length, 1)
})

// ⚠️ 缺陷用例（预期红）：源码把「getProvider 不存在」的返回值（undefined）与
// 「provider 确实没注册」混为一谈，于是没有 getProvider 的宿主上**每一张工单**都被拒。
test('缺陷：subagents 服务没有 getProvider 时，所有工单被拒（连运行时入队都到不了）', async () => {
  const h = harness({ subagents: { getProvider: undefined } }) // 有 startActivation，没有 getProvider
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
  assert.equal(result.ok, true, '期望：读不到 provider 表时交给 startActivation / 运行时去判')
  assert.equal(h.enqueued.length, 1)
})

// ───────────────────────────────────────────────────────────────────────────
// 入队 / 直接派发两条路径
// ───────────────────────────────────────────────────────────────────────────
test('有运行时：入队并返回 ticketId，不上报 subagentId', async () => {
  const h = harness({ subagents: { getProvider: () => ({}) } })
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
  assert.equal(result.ok, true)
  assert.equal(result.ticketId, 'T-1')
  assert.equal(result.subagentId, undefined, '入队路径此时还没有子会话')
  assert.match(result.message, /worker slot is free/)
  assert.equal(h.starts.length, 0, '入队时不该直接 startActivation')
})

test('入队记录带 parentSession 与 parentRequest（来自 exec.requestId）', async () => {
  const h = harness({ subagents: { getProvider: () => ({}) } })
  await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator(), requestId: 'req-9' })
  assert.equal(h.enqueued[0].parentSession, 'parent-session-1')
  assert.equal(h.enqueued[0].parentRequest, 'req-9')
})

test('会话 id 只能从 session.header.id 取到时也能入队', async () => {
  const h = harness({ subagents: { getProvider: () => ({}) } })
  const agent = { session: { header: { id: 'header-only-session' } } }
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent })
  assert.equal(result.ok, true)
  assert.equal(h.enqueued[0].parentSession, 'header-only-session')
})

test('运行时 enqueue 抛错 → 退回直接 startActivation，仍返回 ok', async () => {
  const h = harness({
    subagents: { getProvider: () => ({}) },
    runtime: {
      enqueue() {
        throw new Error('ticket table is broken')
      },
    },
  })
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
  assert.equal(result.ok, true)
  assert.equal(result.subagentId, 'child-1')
  assert.equal(h.starts.length, 1)
  assert.ok(h.warns.some((m) => m.includes('falling back to a direct dispatch')))
})

test('没有运行时：直接 startActivation，带 provider / label / delivery / maxDepth', async () => {
  const h = harness({ subagents: { getProvider: () => ({}) }, runtime: null })
  const result = await h.tool.execute(
    { title: '  核对   版本  ', brief: 'b', worker: 'subagent_minimal' },
    { agent: coordinator(), signal: 'sig' },
  )
  assert.equal(result.ok, true)
  assert.equal(result.subagentId, 'child-1')
  assert.match(result.message, /child-1/)
  const call = h.starts[0]
  assert.equal(call.provider, 'router_worker_minimal')
  assert.equal(call.label, '核对 版本', 'label 是规范化后的短名')
  assert.equal(call.delivery, 'parent')
  assert.equal(call.signal, 'sig')
  // 规格变更（2026-11-30）：任务字段从嵌套 `request` 改为顶层，见 dispatch-contract.test.mjs
  assert.equal(call.maxDepth, 1)
  assert.deepEqual(call.prompt, [{ type: 'text', text: 'b' }])
  assert.equal(call.parent.session.id, 'parent-session-1')
})

test('直接派发返回无 childId → ok:false（不返回假成功）', async () => {
  for (const activation of [{}, { childId: 7 }, { childId: '' }]) {
    const h = harness({ subagents: { getProvider: () => ({}) }, runtime: null, activation })
    const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
    if (typeof activation.childId === 'string') {
      assert.equal(result.ok, true, '空串 childId 被当成合法 id（现状）')
    } else {
      assert.equal(result.ok, false)
      assert.match(result.message, /returned no subagent id/)
    }
  }
})

test('直接派发 startActivation 抛错 → ok:false，并把原因带出来', async () => {
  const h = harness({
    subagents: {
      getProvider: () => ({}),
      startActivation: async () => {
        throw new Error('ACTIVATION_LIMIT_REACHED')
      },
    },
    runtime: null,
  })
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
  assert.equal(result.ok, false)
  assert.match(result.message, /ACTIVATION_LIMIT_REACHED/)
  assert.ok(h.warns.some((m) => m.includes('TICKET-CREATE-SKIPPED')))
})

test('resolveMaxDepth 抛错 → 请求里不带 maxDepth，但仍派发成功', async () => {
  const h = harness({
    subagents: {
      getProvider: () => ({}),
      resolveMaxDepth: () => {
        throw new Error('no config')
      },
    },
    runtime: null,
  })
  const result = await h.tool.execute({ title: '核对', brief: 'b' }, { agent: coordinator() })
  assert.equal(result.ok, true)
  // 规格变更（2026-11-30）：任务字段从嵌套 `request` 改为顶层，见 dispatch-contract.test.mjs
  assert.equal(Object.hasOwn(h.starts[0], 'maxDepth'), false)
})

test('config.enabled=false → 不注册工具', () => {
  const h = harness({ config: { enabled: false } })
  assert.equal(h.registered.length, 0)
})

test('工具定义本身：schema 里 title/brief 为 required，且没有长度约束（校验只在 execute）', () => {
  const { tool } = harness({})
  assert.equal(tool.name, 'ticket_create')
  assert.deepEqual(tool.parameters.required, ['title', 'brief'])
  assert.equal(tool.parameters.properties.title.maxLength, undefined, 'schema 不设长度，只有 execute 管')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.properties.worker.enum, [
    'subagent',
    'subagent_minimal',
    'subagent_ptc',
    'subagent_fork',
  ])
})