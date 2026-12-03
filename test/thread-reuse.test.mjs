/**
 * thread 复用 —— 同一主题短名下的后续工单复用同一个子会话（sendMessage），而非每次新建。
 *
 * 不依赖真实会话 / 宿主：store 用真 sqlite（临时目录，验收「thread 列 + 复用查询」），
 * dispatcher 用假 startActivation / 假 sendMessage（验收调度决策本身）。
 *
 * 运行： node --test test/thread-reuse.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../lib/store.js'
import { createDispatcher } from '../lib/dispatcher.js'
import { apply, TOOL_NAME } from '../presets/router-worker/ticket-create.mjs'

const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

const roots = []
after(() => {
  delete globalThis[RUNTIME_KEY]
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* 目录可能已被清掉 */
    }
  }
})

function tempDir(label = 'thread') {
  const dir = mkdtempSync(join(tmpdir(), `dsh-rw-${label}-`))
  roots.push(dir)
  return dir
}

/**
 * 开一个**内存** store：把一个普通文件当目录传进去，`mkdirSync(recursive)` 会抛
 * EEXIST，`openStore` 于是降级到内存实现 —— 这样无需为测试新增导出。
 */
function openMemory() {
  const dir = tempDir('memory')
  const notADir = join(dir, 'not-a-directory')
  writeFileSync(notADir, 'x')
  const opened = openStore({ dir: notADir, warn: () => {} })
  assert.equal(opened.durable, false, '文件当目录 → 必须降级成内存 store')
  return opened.store
}

// ───────────────────────────────────────────────────────────────────────────
// 假 store（dispatcher 只用到这些方法）
// ───────────────────────────────────────────────────────────────────────────

/**
 * 造一个只实现 dispatcher 用到方法的假 store。`threads` 决定 `latestByThread` 的返回值：
 * 传函数 `(parent, thread) => row|undefined`，或传 `Map<`${parent}\u0000${thread}`, row>`。
 */
function fakeStore(threads) {
  const resolve =
    typeof threads === 'function' ? threads : (parent, thread) => (threads ?? new Map()).get(`${parent}\u0000${thread}`)
  const running = new Map() // id -> childId
  const failed = new Map() // id -> error
  const orphaned = new Set()
  return {
    resolve,
    running,
    failed,
    orphaned,
    latestByThread(parentSession, thread) {
      return resolve(parentSession, thread)
    },
    latestReusableByThread(parentSession, thread) {
      return resolve(parentSession, thread)
    },
    markRunning(id, childId) {
      running.set(id, childId)
    },
    markFailed(id, error) {
      failed.set(id, error)
    },
    setStatus(id, status) {
      if (status === 'orphaned') orphaned.add(id)
    },
  }
}

/** 造一张工单行。 */
function makeTicket(overrides = {}) {
  return {
    id: 'ticket-1',
    parent_session: 'parent-1',
    title: 'T',
    brief: 'brief',
    worker: 'subagent',
    worker_provider: 'spawn',
    thread: undefined,
    ...overrides,
  }
}

/** 记录调用参数的假 startActivation。 */
function recordingStart(records) {
  return async (spec) => {
    records.push(spec)
    return { childId: 'child-new' }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// dispatcher 层
// ───────────────────────────────────────────────────────────────────────────

test('同一 thread 复用：第二次派单走 sendMessage、不新建 child，且复用票记到同一个 child', async () => {
  const prior = { id: 'ticket-a', parent_session: 'parent-1', thread: 'topic', worker_session: 'child-1' }
  const started = []
  const messaged = []
  const store = fakeStore((parent, thread) => (parent === 'parent-1' && thread === 'topic' ? prior : undefined))
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
    sendMessage: async (childId, parent, brief) => {
      messaged.push({ childId, parent, brief })
    },
  })

  const result = await d.start(makeTicket({ id: 'ticket-b', thread: 'topic', brief: '续接任务' }))
  assert.equal(result, 'dispatched')
  assert.equal(started.length, 0, '复用路径不应走 startActivation')
  assert.equal(messaged.length, 1, '应恰好 sendMessage 一次')
  assert.equal(messaged[0].childId, 'child-1', '应复用旧 child 而非新建')
  assert.equal(messaged[0].brief, '续接任务')
  assert.equal(store.running.get('ticket-b'), 'child-1', '复用票应记到同一个 child')
})

test('不同 thread 各自独立：都走 startActivation，互不复用', async () => {
  const started = []
  const messaged = []
  const store = fakeStore(() => undefined)
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
    sendMessage: async () => {
      messaged.push(1)
    },
  })

  await d.start(makeTicket({ id: 't1', thread: 'a' }))
  await d.start(makeTicket({ id: 't2', thread: 'b' }))
  assert.equal(started.length, 2, '两个不同 thread 都应新建')
  assert.equal(messaged.length, 0, '没有任何 sendMessage')
})

test('无 thread：行为与今天一致（仍 startActivation）', async () => {
  const started = []
  const messaged = []
  const store = fakeStore(() => {
    throw new Error('无 thread 的票不应查询 latestByThread')
  })
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
    sendMessage: async () => {
      messaged.push(1)
    },
  })

  const result = await d.start(makeTicket({ thread: undefined }))
  assert.equal(result, 'dispatched')
  assert.equal(started.length, 1)
  assert.equal(messaged.length, 0)
})

test('复用撞容量：回 queued，不判失败、也不记 running', async () => {
  const prior = { id: 'ticket-a', worker_session: 'child-1' }
  const store = fakeStore((parent, thread) => prior)
  const d = createDispatcher({
    store,
    startActivation: async () => {
      throw new Error('复用路径不该走 startActivation')
    },
    sendMessage: async () => {
      throw new Error('ACTIVATION_LIMIT_REACHED')
    },
  })

  const result = await d.start(makeTicket({ id: 'ticket-b', thread: 'topic' }))
  assert.equal(result, 'queued')
  assert.equal(store.running.size, 0, '容量不够不得记 running')
  assert.equal(store.failed.size, 0, '容量不够不算失败')
})

test('sendMessage 未注入（宿主不支持）：即便有 thread 与先例也退回 startActivation，而不是判死', async () => {
  const prior = { id: 'ticket-a', worker_session: 'child-1' }
  const started = []
  const store = fakeStore((parent, thread) => prior)
  // 不注入 sendMessage
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
  })

  const result = await d.start(makeTicket({ id: 'ticket-b', thread: 'topic' }))
  assert.equal(result, 'dispatched')
  assert.equal(started.length, 1, '没有 sendMessage 就退回新建')
  assert.equal(store.running.get('ticket-b'), 'child-new')
})

test('同 thread 但先例没有 worker_session：不可复用，退回 startActivation', async () => {
  const prior = { id: 'ticket-a', worker_session: null }
  const started = []
  const store = fakeStore((parent, thread) => prior)
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
    sendMessage: async () => {
      throw new Error('先例无 worker_session，不应 sendMessage')
    },
  })

  const result = await d.start(makeTicket({ id: 'ticket-b', thread: 'topic' }))
  assert.equal(result, 'dispatched')
  assert.equal(started.length, 1)
})

// ───────────────────────────────────────────────────────────────────────────
// store 层（真 sqlite，验收 thread 列 + latestByThread + 迁移）
// ───────────────────────────────────────────────────────────────────────────

test('store：createTicket 持久化 thread，latestByThread 按 (parent, thread) 取最近一张', async (t) => {
  const dir = tempDir('durable')
  const opened = openStore({ dir })
  assert.equal(opened.durable, true, '临时目录里的 sqlite 必须真能打开')
  t.after(() => opened.store.close())
  const store = opened.store

  const a = store.createTicket({ title: 'A', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread: 'topic' })
  await new Promise((r) => setTimeout(r, 5)) // 保证 created_at 严格递增
  const b = store.createTicket({ title: 'B', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread: 'topic' })

  assert.equal(store.getTicket(a).thread, 'topic', 'thread 应回读一致')
  assert.equal(store.getTicket(b).thread, 'topic')

  const latest = store.latestByThread('parent-1', 'topic')
  assert.equal(latest.id, b, '应返回最近一张（B）')

  assert.equal(store.latestByThread('parent-1', 'other'), undefined, '不同 thread 查不到')
  assert.equal(store.latestByThread('parent-2', 'topic'), undefined, '不同 parent 查不到')
  assert.equal(store.latestByThread('parent-1', undefined), undefined, '无 thread 不是「查 undefined 字符串」')
  assert.equal(store.latestByThread(undefined, 'topic'), undefined, '无 parent 同理')

  const c = store.createTicket({ title: 'C', brief: 'b', worker: 'subagent', parentSession: 'parent-1' })
  assert.equal(store.getTicket(c).thread, null, '缺省 thread 应归一成 null')
})

test('迁移：既存库缺 thread 列时，openStore 自动补列并可用', (t) => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const dir = tempDir('migrate')
  const file = join(dir, 'tickets.db')
  const db = new DatabaseSync(file)
  // 旧版 DDL：有 nullable 的 parent_session，但没有 thread 列。
  db.exec(`CREATE TABLE ticket (
    id TEXT PRIMARY KEY,
    parent_session TEXT,
    parent_request TEXT,
    worker_session TEXT,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    worker TEXT NOT NULL,
    status TEXT NOT NULL,
    result TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  )`)
  db.close()

  const opened = openStore({ dir })
  assert.equal(opened.durable, true, '补列后的既存库必须能打开')
  t.after(() => opened.store.close())

  const id = opened.store.createTicket({ title: 'migrated', brief: 'b', worker: 'subagent', parentSession: 'p', thread: 'topic' })
  assert.equal(opened.store.getTicket(id).thread, 'topic', '迁移后 thread 列可用')
})

// ───────────────────────────────────────────────────────────────────────────
// 回归（2026-12-03）：复用判定不能被「当前这张刚入库的票」挡住
// ───────────────────────────────────────────────────────────────────────────

/** 先建一张带 worker_session 的票，再建同一 thread 的当前票；返回两行的 id。 */
async function seedPriorAndCurrent(store) {
  const priorId = store.createTicket({
    title: 'A', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread: 'topic',
  })
  store.markRunning(priorId, 'child-1')
  await new Promise((r) => setTimeout(r, 5)) // 保证 created_at 严格递增
  const currentId = store.createTicket({
    title: 'B', brief: '续接任务', worker: 'subagent', parentSession: 'parent-1', thread: 'topic',
  })
  return { priorId, currentId }
}

for (const [label, open] of [
  ['sqlite', () => openStore({ dir: tempDir('regression') }).store],
  ['内存', () => openMemory()],
]) {
  test(`回归 · ${label}：当前票（worker_session 为空）不挡路，复用查询取到更早那张带 child 的票`, async (t) => {
    const store = open()
    t.after(() => store.close())
    const { priorId, currentId } = await seedPriorAndCurrent(store)

    // 「坑」本身要成立：通用查询命中的正是当前这张空票。
    assert.equal(store.latestByThread('parent-1', 'topic').id, currentId, 'latestByThread 会命中当前票')
    assert.equal(store.latestReusableByThread('parent-1', 'topic').id, priorId, '复用查询必须跳过当前票')
    assert.equal(store.latestReusableByThread('parent-1', 'topic').worker_session, 'child-1')
    assert.equal(store.latestReusableByThread('parent-1', 'other'), undefined, '不同 thread 查不到')
    assert.equal(store.latestReusableByThread('parent-2', 'topic'), undefined, '不同 parent 查不到')
    assert.equal(store.latestReusableByThread('parent-1', undefined), undefined, '无 thread 不是查 "undefined"')
    assert.equal(store.latestReusableByThread(undefined, 'topic'), undefined, '无 parent 同理')
  })

  test(`回归 · ${label}：历史票的 worker_session 为 null / 空串时不参与复用`, async (t) => {
    const store = open()
    t.after(() => store.close())
    for (const [index, bad] of [null, ''].entries()) {
      const thread = `bad-${index}`
      const priorId = store.createTicket({
        title: 'A', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread,
      })
      // markRunning 只接受真实 child id；null/空串要靠 patch 直接写，模拟历史脏数据。
      if (bad === null) store.markRunning(priorId, null)
      else store.markRunning(priorId, bad)
      await new Promise((r) => setTimeout(r, 5))
      store.createTicket({ title: 'B', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread })
      assert.equal(store.latestReusableByThread('parent-1', thread), undefined, `${JSON.stringify(bad)} 不应被复用`)
    }
  })
}

test('回归 · 派单：当前票已入库时，第二张同 thread 的票走 sendMessage 复用旧 child', async (t) => {
  const opened = openStore({ dir: tempDir('dispatch') })
  t.after(() => opened.store.close())
  const store = opened.store
  const { currentId } = await seedPriorAndCurrent(store)

  const started = []
  const messaged = []
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
    sendMessage: async (childId, parent, brief) => {
      messaged.push({ childId, parent, brief })
    },
  })

  const result = await d.start(store.getTicket(currentId))
  assert.equal(result, 'dispatched')
  assert.equal(started.length, 0, '必须复用，不能再 startActivation 新建')
  assert.equal(messaged.length, 1)
  assert.equal(messaged[0].childId, 'child-1', '复用的必须是更早那张票的 child')
  assert.equal(messaged[0].brief, '续接任务')
  assert.equal(store.getTicket(currentId).worker_session, 'child-1', '这张票应挂到复用的 child 上')
  assert.equal(store.getTicket(currentId).status, 'running')
})

test('回归 · 派单：同一 thread 只有当前这一张票时，不复用、走新建', async (t) => {
  const opened = openStore({ dir: tempDir('noprior') })
  t.after(() => opened.store.close())
  const store = opened.store
  const currentId = store.createTicket({
    title: 'first', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread: 'fresh',
  })

  const started = []
  const messaged = []
  const d = createDispatcher({
    store,
    startActivation: recordingStart(started),
    sendMessage: async () => {
      messaged.push(1)
    },
  })

  const result = await d.start(store.getTicket(currentId))
  assert.equal(result, 'dispatched')
  assert.equal(messaged.length, 0, '没有历史票就不该 sendMessage')
  assert.equal(started.length, 1, '应走 startActivation 新建')
  assert.equal(store.getTicket(currentId).worker_session, 'child-new')
})

test('回归 · ticket_create 回填：当前票已入库（worker_session 为空）时仍返回更早那张的 child id', async (t) => {
  const opened = openStore({ dir: tempDir('backfill') })
  t.after(() => opened.store.close())
  const store = opened.store
  const priorId = store.createTicket({
    title: 'A', brief: 'b', worker: 'subagent', parentSession: 'parent-1', thread: 'topic',
  })
  store.markRunning(priorId, 'child-1')
  await new Promise((r) => setTimeout(r, 5))

  const registered = []
  const ctx = {
    tools: { register: (tool) => registered.push(tool) },
    get: (name) =>
      name === 'subagents'
        ? { startActivation: async () => ({ childId: 'child-new' }), getProvider: () => ({ name: 'spawn' }) }
        : undefined,
    logger: { info: () => {}, warn: () => {} },
  }
  apply(ctx, {})
  globalThis[RUNTIME_KEY] = {
    // 与真实 runtime.enqueue 同序：先落库（worker_session 为空），再返回 ticketId。
    enqueue(record) {
      const ticketId = store.createTicket(record)
      return { ok: true, ticketId, message: 'queued' }
    },
    store,
  }
  try {
    const tool = registered.find((entry) => entry.name === TOOL_NAME)
    const result = await tool.execute(
      { title: '核对版本号', brief: '续接', thread: 'topic' },
      { agent: { session: { id: 'parent-1', header: {} } }, signal: new AbortController().signal },
    )
    assert.equal(result.ok, true)
    assert.equal(result.worker_session, 'child-1', '回填必须拿到更早那张票的 child，而不是当前这张空票')
  } finally {
    delete globalThis[RUNTIME_KEY]
  }
})