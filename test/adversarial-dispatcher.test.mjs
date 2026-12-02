/**
 * 对抗性测试 · dispatcher —— 只用假 store + 假 startActivation 驱动，
 * 目标是把「拒绝错误码分类」「重入」「FIFO 同毫秒」这些边界的真实行为钉下来。
 *
 * 运行： node --test test/adversarial-dispatcher.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDispatcher, isCapacityError, providerOf } from '../lib/dispatcher.js'
import { openStore } from '../lib/store.js'

const roots = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-rw-adv-disp-${label}-`))
  roots.push(dir)
  return dir
}

/**
 * 一个只实现 dispatcher 用到的那几个方法的假 store。
 * rows 按插入顺序保存，nextQueued 取 created_at 最小者（同值取插入顺序，即「稳定」）。
 */
function fakeStore(rows = []) {
  const state = rows.map((row) => ({ ...row }))
  const calls = []
  return {
    rows: state,
    calls,
    nextQueued() {
      const queued = state.filter((r) => r.status === 'queued')
      if (queued.length === 0) return undefined
      queued.sort((a, b) => a.created_at - b.created_at)
      return { ...queued[0] }
    },
    markRunning(id, childId) {
      calls.push(['markRunning', id, childId])
      const row = state.find((r) => r.id === id)
      if (row) {
        row.status = 'running'
        row.worker_session = childId
        row.attempts = (row.attempts ?? 0) + 1
      }
    },
    markFailed(id, error) {
      calls.push(['markFailed', id, error])
      const row = state.find((r) => r.id === id)
      if (row) {
        row.status = 'failed'
        row.error = error
      }
    },
    listByStatus(status) {
      return state.filter((r) => r.status === status).map((r) => ({ ...r }))
    },
  }
}

function ticket(id, at, extra = {}) {
  return {
    id,
    title: `工单-${id}`,
    brief: `brief-${id}`,
    worker: 'subagent',
    parent_session: 'parent-1',
    status: 'queued',
    attempts: 0,
    created_at: at,
    updated_at: at,
    started_at: null,
    worker_session: null,
    ...extra,
  }
}

/** 造一个记录调用参数的假 startActivation。 */
function recorder(impl) {
  const calls = []
  const fn = async (request) => {
    calls.push(request)
    return impl(request, calls.length)
  }
  return { fn, calls }
}

// ───────────────────────────────────────────────────────────────────────────
// isCapacityError
// ───────────────────────────────────────────────────────────────────────────
test('isCapacityError：只认两个码（code 或 message 中出现），其余一律 false', () => {
  assert.equal(isCapacityError({ code: 'ACTIVATION_LIMIT_REACHED' }), true)
  assert.equal(isCapacityError({ code: 'subagent/delivery-unavailable' }), true)
  assert.equal(isCapacityError(new Error('x ACTIVATION_LIMIT_REACHED y')), true)
  assert.equal(isCapacityError(new Error('subagent/delivery-unavailable')), true)

  for (const bad of [
    new Error('limit must be less than or equal to 2000'),
    new Error('ACTIVATION_LIMIT_REACHEDX'), // 前缀不算？实际是 includes，见下一条
    { code: 'ECONNRESET' },
    { code: 'LIMIT_EXCEEDED' },
    { code: 'subagent/depth-exceeded' },
    { code: 429 },
    null,
    undefined,
    0,
  ]) {
    // ACTIVATION_LIMIT_REACHEDX 里包含原文，因此它会**被**当成容量错误；
    // 这条不是期望语义，是钉住 includes 的宽松性，见下面的显式断言。
    if (bad instanceof Error && bad.message === 'ACTIVATION_LIMIT_REACHEDX') continue
    assert.equal(isCapacityError(bad), false, `不应把 ${JSON.stringify(bad)} 当成容量拒绝`)
  }
  // 宽松匹配：只差一个字符的码也会命中（因为用的是 includes）。
  assert.equal(
    isCapacityError(new Error('ACTIVATION_LIMIT_REACHEDX')),
    true,
    '现状：includes 匹配，码后面多出字符也算容量拒绝',
  )
  assert.equal(isCapacityError({ code: 42, message: 'boom' }), false)
})

// ───────────────────────────────────────────────────────────────────────────
// 拒绝分类
// ───────────────────────────────────────────────────────────────────────────
test('容量拒绝：工单留在 queued、不记账、下一次 pump 立刻重试（无内部冷却）', async () => {
  const store = fakeStore([ticket('A', 1000)])
  const attempts = []
  const started = recorder(() => {
    attempts.push(Date.now())
    const error = new Error('At capacity')
    error.code = 'ACTIVATION_LIMIT_REACHED'
    throw error
  })
  const d = createDispatcher({ store, startActivation: started.fn })

  const first = await d.pump()
  assert.deepEqual(first, { dispatched: 0, failed: 0, capacity: true })
  assert.equal(store.rows[0].status, 'queued')
  assert.equal(store.rows[0].attempts, 0, '容量拒绝不消耗重试次数')
  assert.equal(store.calls.length, 0, '不该 markRunning / markFailed')

  // 立刻再 pump：照旧再撞一次（说明没有退避，这是设计）
  const second = await d.pump()
  assert.equal(second.capacity, true)
  assert.equal(started.calls.length, 2)
  assert.equal(d.pending(), 1)
})

test('非容量错误：立刻 markFailed，且不阻塞后面的工单', async () => {
  const store = fakeStore([ticket('A', 1000), ticket('B', 1001), ticket('C', 1002)])
  const seen = []
  const started = recorder((request) => {
    seen.push(request.label)
    if (request.label === '工单-A') throw new Error('provider exploded')
    return { childId: `child-${request.label}` }
  })
  const d = createDispatcher({ store, startActivation: started.fn })
  const stats = await d.pump(8)
  assert.deepEqual(stats, { dispatched: 2, failed: 1, capacity: false })
  assert.equal(store.rows[0].status, 'failed')
  assert.match(store.rows[0].error, /dispatch failed: provider exploded/)
  assert.equal(store.rows[1].status, 'running')
  assert.equal(store.rows[2].status, 'running')
  assert.deepEqual(seen, ['工单-A', '工单-B', '工单-C'])
})

test('派发返回无 childId（含 undefined / 空串 / 非字符串）：markFailed 而不是留 running', async () => {
  for (const bad of [undefined, {}, { childId: '' }, { childId: 42 }]) {
    // 注意：空串是 string，会被当成合法 childId —— 只有非字符串被拒。
    const store = fakeStore([ticket('A', 1000)])
    const d = createDispatcher({ store, startActivation: async () => bad })
    const stats = await d.pump()
    if (typeof bad?.childId === 'string') {
      assert.equal(stats.dispatched, 1, '空串 childId 被接受（现状）')
      assert.equal(store.rows[0].worker_session, '')
    } else {
      assert.equal(stats.failed, 1)
      assert.match(store.rows[0].error, /no child session id/)
    }
  }
})

test('startActivation 同步抛异常与返回 rejected promise：两种都走同一条失败通道', async () => {
  for (const mode of ['sync-throw', 'rejected']) {
    const store = fakeStore([ticket('A', 1000)])
    const boom = new Error(`${mode} boom`)
    const startActivation =
      mode === 'sync-throw'
        ? () => {
            throw boom
          }
        : async () => {
            throw boom
          }
    const d = createDispatcher({ store, startActivation })
    const stats = await d.pump()
    assert.equal(stats.failed, 1, `${mode} 应被捕获`)
    assert.match(store.rows[0].error, new RegExp(`${mode} boom`))
    assert.equal(store.rows[0].status, 'failed')
  }
})

test('同步抛出的容量错误同样留队（不要求是 async 函数）', async () => {
  const store = fakeStore([ticket('A', 1000)])
  const d = createDispatcher({
    store,
    startActivation: () => {
      throw new Error('ACTIVATION_LIMIT_REACHED')
    },
  })
  const stats = await d.pump()
  assert.equal(stats.capacity, true)
  assert.equal(store.rows[0].status, 'queued')
})

// ───────────────────────────────────────────────────────────────────────────
// provider 映射
// ───────────────────────────────────────────────────────────────────────────
test('worker 类型 → provider 名：四类正确，未知/空值退化为 spawn', async () => {
  assert.equal(providerOf('subagent'), 'spawn')
  assert.equal(providerOf('subagent_fork'), 'fork')
  assert.equal(providerOf('subagent_ptc'), 'router_worker_ptc')
  assert.equal(providerOf('subagent_minimal'), 'router_worker_minimal')
  for (const weird of ['SUBAGENT', 'spawn', '', null, undefined, 0, {}, 'subagent ']) {
    assert.equal(providerOf(weird), 'spawn', `${JSON.stringify(weird)} 应退化为 spawn`)
  }
})

test('pump 把映射后的 provider 名交给 startActivation，而不是裸 worker 列', async () => {
  const store = fakeStore([
    ticket('A', 1000, { worker: 'subagent_ptc' }),
    ticket('B', 1001, { worker: 'subagent_fork' }),
    ticket('C', 1002, { worker: 'nonsense' }),
  ])
  const started = recorder(() => ({ childId: 'c' }))
  const d = createDispatcher({ store, startActivation: started.fn })
  await d.pump()
  assert.deepEqual(
    started.calls.map((c) => c.provider),
    ['router_worker_ptc', 'fork', 'spawn'],
  )
  assert.equal(started.calls[0].label, '工单-A', '短名作为 label 原样下发')
  assert.equal(started.calls[0].delivery, 'parent')
  // 规格变更（2026-11-30）：任务字段从嵌套 `request` 改为顶层，见 dispatch-contract.test.mjs
  assert.deepEqual(started.calls[0].prompt, [{ type: 'text', text: 'brief-A' }])
})

test('resolveMaxDepth：抛错时不带 maxDepth 仍能派；返回 undefined 也不带', async () => {
  for (const resolveMaxDepth of [
    () => {
      throw new Error('no config')
    },
    () => undefined,
  ]) {
    const store = fakeStore([ticket('A', 1000)])
    const started = recorder(() => ({ childId: 'c1' }))
    const d = createDispatcher({ store, startActivation: started.fn, resolveMaxDepth })
    await d.pump()
    // 规格变更（2026-11-30）：任务字段从嵌套 `request` 改为顶层，见 dispatch-contract.test.mjs
    assert.equal(Object.hasOwn(started.calls[0], 'maxDepth'), false)
    assert.equal(store.rows[0].status, 'running')
  }
  const store = fakeStore([ticket('A', 1000)])
  const started = recorder(() => ({ childId: 'c1' }))
  const d = createDispatcher({ store, startActivation: started.fn, resolveMaxDepth: (n) => n })
  await d.pump()
  // 规格变更（2026-11-30）：任务字段从嵌套 `request` 改为顶层，见 dispatch-contract.test.mjs
  assert.equal(started.calls[0].maxDepth, 1)
})

// ───────────────────────────────────────────────────────────────────────────
// 重入 / 并发
// ───────────────────────────────────────────────────────────────────────────
test('pump 重入：并发两次拿到同一个 promise，工单只派一次', async () => {
  const store = fakeStore([ticket('A', 1000)])
  const started = recorder(() => ({ childId: 'c1' }))
  const d = createDispatcher({ store, startActivation: started.fn })
  const p1 = d.pump()
  const p2 = d.pump()
  assert.equal(p1, p2, '重入必须共享同一个 in-flight promise')
  const [r1, r2] = await Promise.all([p1, p2])
  assert.deepEqual(r1, r2)
  assert.equal(started.calls.length, 1, '同一张工单不能被派两次')
  assert.equal(store.rows[0].attempts, 1)
})

test('直接并发调用 start(同一张票)：第二次返回 queued，语义与「容量不够」混淆', async () => {
  const store = fakeStore([ticket('A', 1000)])
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const started = recorder(async () => {
    await gate
    return { childId: 'c1' }
  })
  const d = createDispatcher({ store, startActivation: started.fn })
  const first = d.start({ ...store.rows[0] })
  const second = await d.start({ ...store.rows[0] })
  assert.equal(second, 'queued', '第二次拿到 queued —— 与「名额满」同值，调用方无法区分')
  release()
  assert.equal(await first, 'dispatched')
  assert.equal(started.calls.length, 1)
})

test('dispose 后 pump 立即返回空统计；进行中的那一张仍会被标记为 running', async () => {
  const store = fakeStore([ticket('A', 1000), ticket('B', 1001)])
  const started = recorder(() => ({ childId: 'c1' }))
  const d = createDispatcher({ store, startActivation: started.fn })
  d.dispose()
  assert.deepEqual(await d.pump(), { dispatched: 0, failed: 0, capacity: false })
  assert.equal(started.calls.length, 0)

  const store2 = fakeStore([ticket('A', 1000), ticket('B', 1001)])
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const started2 = recorder(async () => {
    await gate
    return { childId: 'c1' }
  })
  const d2 = createDispatcher({ store: store2, startActivation: started2.fn })
  const running = d2.pump()
  d2.dispose()
  release()
  const stats = await running
  assert.equal(stats.dispatched, 1, '已经发出去的那张照常记账')
  assert.equal(store2.rows[1].status, 'queued', 'dispose 后不再派第二张')
})

// ───────────────────────────────────────────────────────────────────────────
// FIFO
// ───────────────────────────────────────────────────────────────────────────
test('FIFO：按 created_at 最老者优先，哪怕它是最后插入的', async () => {
  const store = fakeStore([ticket('new', 3000), ticket('old', 1000), ticket('mid', 2000)])
  const started = recorder(() => ({ childId: 'c' }))
  const d = createDispatcher({ store, startActivation: started.fn })
  await d.pump()
  assert.deepEqual(
    started.calls.map((c) => c.label),
    ['工单-old', '工单-mid', '工单-new'],
  )
})

test('FIFO：created_at 完全相同（同毫秒）时，dispatcher 只信 store 给的顺序，不自己重排', async () => {
  const store = fakeStore([ticket('A', 5000), ticket('B', 5000), ticket('C', 5000)])
  const started = recorder(() => ({ childId: 'c' }))
  const d = createDispatcher({ store, startActivation: started.fn })
  await d.pump()
  assert.deepEqual(
    started.calls.map((c) => c.label),
    ['工单-A', '工单-B', '工单-C'],
    '同毫秒下顺序由 store 决定（假 store 这里是插入顺序）',
  )
})

test('FIFO：真 sqlite 在同毫秒 created_at 下的实际顺序（钉住 SQL 未定义排序的真相）', async (t) => {
  const dir = tempDir('tie')
  const opened = openStore({ dir })
  t.after(() => opened.store.close())
  const store = opened.store
  const ids = ['A', 'B', 'C'].map((id) =>
    store.createTicket({ id, parentSession: 'p', title: `tie-${id}`, brief: 'B' }),
  )
  // 把三张票的 created_at 强行改成同一个值，制造排序并列。
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const raw = new DatabaseSync(opened.file)
  raw.exec('UPDATE ticket SET created_at = 7777')
  raw.close()
  store.close()

  const reopened = openStore({ dir })
  t.after(() => reopened.store.close())
  const order = []
  for (let i = 0; i < 3; i++) {
    const next = reopened.store.nextQueued()
    assert.ok(next, `第 ${i + 1} 次必须还能取到票`)
    order.push(next.id)
    reopened.store.markRunning(next.id, `child-${i}`)
  }
  assert.deepEqual([...order].sort(), [...ids].sort(), '三张都要被派到，不重不漏')
  assert.equal(reopened.store.nextQueued(), undefined)
  // 现状：SQLite 在索引键相同时按 rowid 升序给出，因此等于插入顺序。
  assert.deepEqual(order, ['A', 'B', 'C'], '本机 sqlite 在同毫秒时按插入顺序（未在 SQL 里声明）')
})

// ───────────────────────────────────────────────────────────────────────────
// 与真 store 的联动：attempts 记账
// ───────────────────────────────────────────────────────────────────────────
test('pump 与真 store：markRunning 会让 attempts +1、写入 worker_session 与 started_at', async (t) => {
  const dir = tempDir('real')
  const opened = openStore({ dir })
  t.after(() => opened.store.close())
  const id = opened.store.createTicket({ parentSession: 'p', title: '真票', brief: 'B' })
  const d = createDispatcher({ store: opened.store, startActivation: async () => ({ childId: 'child-1' }) })
  await d.pump()
  const row = opened.store.getTicket(id)
  assert.equal(row.status, 'running')
  assert.equal(row.worker_session, 'child-1')
  assert.equal(row.attempts, 1)
  assert.ok(row.started_at !== null)
  assert.equal(d.pending(), 0)
})