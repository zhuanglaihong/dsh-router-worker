/**
 * thread 复用 —— 同一主题短名下的后续工单复用同一个子会话（sendMessage），而非每次新建。
 *
 * 不依赖真实会话 / 宿主：store 用真 sqlite（临时目录，验收「thread 列 + latestByThread」），
 * dispatcher 用假 startActivation / 假 sendMessage（验收调度决策本身）。
 *
 * 运行： node --test test/thread-reuse.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../lib/store.js'
import { createDispatcher } from '../lib/dispatcher.js'

const roots = []
after(() => {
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