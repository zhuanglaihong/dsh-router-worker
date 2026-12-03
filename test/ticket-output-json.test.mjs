/**
 * 回归测试 · `ticket_create` 的返回值必须是**无损 JSON**。
 *
 * 背景（2026-12-03 线上故障）：宿主对 `output` 的校验是 “lossless JSON”，值为
 * `undefined` 的对象字段会被 `JSON.stringify` 静默丢掉，于是整次调用被判失败：
 *
 *   tool "ticket_create" returned invalid output: value is not lossless JSON
 *
 * 根因是入队分支无条件写了 `worker_session: undefined`（同 thread 无先例时）。
 * 本文件把「两条路径的返回值都能 JSON 往返、且递归无 undefined」钉成断言。
 *
 * 不碰真宿主：ctx.get / ctx.tools.register / globalThis 运行时键全是假的。
 * 运行： node --test test/ticket-output-json.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'

import { apply, TOOL_NAME } from '../presets/router-worker/ticket-create.mjs'

const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

after(() => {
  delete globalThis[RUNTIME_KEY]
})

/**
 * 造一个装好 ticket_create 的假 ctx。
 *
 * @param options.runtime - 运行时句柄；`null` 表示运行时不可用（走降级直派）。
 * @param options.activation - 假 startActivation 的返回。
 */
function harness(options = {}) {
  const registered = []
  const enqueued = []
  const starts = []

  const subagents = {
    startActivation: async (request) => {
      starts.push(request)
      return options.activation ?? { childId: 'child-1' }
    },
    resolveMaxDepth: () => 1,
    getProvider: () => ({ name: 'spawn' }),
  }

  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
      },
    },
    get(name) {
      return name === 'subagents' ? subagents : undefined
    },
    logger: { info: () => {}, warn: () => {} },
  }

  apply(ctx, {})

  if (options.runtime !== null) {
    const runtime = options.runtime ?? {
      enqueue(record) {
        enqueued.push(record)
        return { ok: true, ticketId: `T-${enqueued.length}`, message: 'queued' }
      },
      store: { latestByThread: () => undefined },
    }
    globalThis[RUNTIME_KEY] = runtime
  } else {
    delete globalThis[RUNTIME_KEY]
  }

  const tool = registered.find((entry) => entry.name === TOOL_NAME)
  return { tool, enqueued, starts }
}

function coordinator() {
  return { session: { id: 'parent-session-1', header: {} } }
}

async function run(args, options) {
  const h = harness(options)
  try {
    const result = await h.tool.execute(args, { agent: coordinator(), signal: new AbortController().signal })
    return { ...h, result }
  } finally {
    delete globalThis[RUNTIME_KEY]
  }
}

/** 递归断言：对象键的值、数组元素都不是 undefined（宿主拒收的就是它）。 */
function assertNoUndefined(value, path = '$') {
  assert.notEqual(value, undefined, `${path} 不能是 undefined`)
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoUndefined(entry, `${path}[${index}]`))
    return
  }
  if (value !== null && typeof value === 'object') {
    assert.equal(value instanceof Date, false, `${path} 不能是 Date 对象（时间戳必须是 ISO 字符串）`)
    for (const [key, entry] of Object.entries(value)) {
      assert.notEqual(entry, undefined, `${path}.${key} 不能是 undefined`)
      assertNoUndefined(entry, `${path}.${key}`)
    }
  }
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} 不能是 NaN / Infinity`)
  }
}

/** 三项一起查：JSON 往返相等、递归无 undefined、无非法数值。 */
function assertLossless(result) {
  assertNoUndefined(result)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
}

// ───────────────────────────────────────────────────────────────────────────
// 入队路径
// ───────────────────────────────────────────────────────────────────────────

test('入队 · 新建（无 thread / 无先例）：返回值 JSON 往返相等，且不含 worker_session 键', async () => {
  const { result } = await run({ title: '核对版本号', brief: 'b' })
  assert.equal(result.ok, true)
  assert.equal(result.ticketId, 'T-1')
  assertLossless(result)
  assert.equal(Object.hasOwn(result, 'worker_session'), false, '缺值必须省略，不能写 undefined')
  assert.equal(Object.hasOwn(result, 'subagentId'), false, '入队路径此时没有 childId')
})

test('入队 · 复用（带 thread 且已有 worker_session）：worker_session 是字符串，整体无损', async () => {
  const { result } = await run(
    { title: '核对版本号', brief: 'b', thread: '打包清单' },
    {
      runtime: {
        enqueue: () => ({ ok: true, ticketId: 'T-9', message: 'queued' }),
        store: { latestByThread: (parent, thread) => (parent === 'parent-session-1' && thread === '打包清单' ? { worker_session: 'child-old' } : undefined) },
      },
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.worker_session, 'child-old')
  assertLossless(result)
})

test('入队 · 有 thread 但先例的 worker_session 为 null / 空串：键被省略而不是 undefined', async () => {
  for (const prior of [{ worker_session: null }, { worker_session: '' }, undefined]) {
    const { result } = await run(
      { title: '核对版本号', brief: 'b', thread: 'topic' },
      {
        runtime: {
          enqueue: () => ({ ok: true, ticketId: 'T-2', message: 'queued' }),
          store: { latestByThread: () => prior },
        },
      },
    )
    assert.equal(result.ok, true)
    assert.equal(Object.hasOwn(result, 'worker_session'), false, `${JSON.stringify(prior)} 时应省略该键`)
    assertLossless(result)
  }
})

test('入队 · 运行时 enqueue 的 ticketId 缺失也不产生 undefined 字段（ok 仍为 true）', async () => {
  const { result } = await run(
    { title: '核对版本号', brief: 'b' },
    { runtime: { enqueue: () => ({}), store: { latestByThread: () => undefined } } },
  )
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(result, 'ticketId'), false)
  assertLossless(result)
})

// ───────────────────────────────────────────────────────────────────────────
// 降级路径（运行时不可用 → 直接 startActivation）
// ───────────────────────────────────────────────────────────────────────────

test('降级 · 运行时不可用：直接派发的返回值同样无损，且带 subagentId', async () => {
  const { result, starts } = await run({ title: '核对版本号', brief: 'b' }, { runtime: null, activation: { childId: 'child-1' } })
  assert.equal(result.ok, true)
  assert.equal(result.subagentId, 'child-1')
  assert.equal(starts.length, 1, '降级路径必须真的直接派发')
  assert.equal(Object.hasOwn(result, 'worker_session'), false, '降级路径没有复用语义，不写该键')
  assertLossless(result)
})

// ───────────────────────────────────────────────────────────────────────────
// 拒绝路径（形状也要守同一条约束）
// ───────────────────────────────────────────────────────────────────────────

test('拒绝路径（title 过短 / brief 缺失 / 无调用者）的返回值同样无损', async () => {
  const cases = [
    [{ title: '核', brief: 'b' }, {}],
    [{ title: '核对', brief: '  ' }, {}],
    [{ title: '核对', brief: 'b' }, { agent: undefined }],
  ]
  for (const [args, override] of cases) {
    const h = harness({})
    try {
      const result = await h.tool.execute(args, { agent: coordinator(), ...override })
      assert.equal(result.ok, false)
      assertLossless(result)
    } finally {
      delete globalThis[RUNTIME_KEY]
    }
  }
})

// 说明：不做「源码里不许出现 ': undefined'」的文本守卫 —— 入队 record 里的
// `parentRequest: … ? exec.requestId : undefined` 是给 store 的输入（不是工具返回值），
// 属于合法写法；按文本一刀切会把这类正常代码判红。返回值的约束由上面逐路径的行为断言覆盖。