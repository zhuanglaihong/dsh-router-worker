/**
 * thread_brief：store 两套实现 + 两个工具 + ticket_create 的交接前缀。
 *
 * 三块合在一个文件里，因为它们共用同一条契约：`(父会话, thread)` 一行、省略字段
 * 保留原值、前缀只在「复用已有 child」时注入且总长 ≤ 1500 字符。分开写容易各自
 * 漂移，最后对不上。
 *
 * 不碰真实宿主：ctx / globalThis 上的运行时键都是假的，用完即删。
 *
 * 运行： node --test test/thread-brief.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore, THREAD_BRIEF_MAX_PER_PARENT, THREAD_BRIEF_TTL_MS } from '../lib/store.js'
import { apply as applyNotes, BRIEF_WRITE_TOOL, BRIEF_READ_TOOL, renderThreadBriefPrefix } from '../presets/router-worker/notes-tool.mjs'
import { apply as applyTickets, TOOL_NAME as TICKET_TOOL } from '../presets/router-worker/ticket-create.mjs'
import { DEFAULT_KEEP } from '../presets/router-worker/coordinator-guard.mjs'

const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

const roots = []
after(() => {
  delete globalThis[RUNTIME_KEY]
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响结论。
    }
  }
})

/** 每个用例一个临时目录。 */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-brief-test-'))
  roots.push(dir)
  return dir
}

/** 真 sqlite store（正常路径）。 */
function sqliteStore() {
  const opened = openStore({ dir: tempDir() })
  assert.equal(opened.durable, true, '本机应能打开 sqlite')
  return opened.store
}

/** 内存实现：把 `dir` 指到一个普通文件，sqlite 建目录会失败并降级。 */
function memoryStore() {
  const blocker = join(tempDir(), 'not-a-dir')
  writeFileSync(blocker, '')
  const opened = openStore({ dir: blocker })
  assert.equal(opened.durable, false, '应降级到内存实现')
  return opened.store
}

/** 假 ctx 装 notes-tool，挂上给定 store，返回按名字索引的工具定义。 */
function notesHarness(store) {
  const registered = []
  const ctx = {
    tools: { register: (tool) => registered.push(tool) },
    logger: { info: () => {}, warn: () => {} },
  }
  applyNotes(ctx, {})
  if (store === undefined) delete globalThis[RUNTIME_KEY]
  else globalThis[RUNTIME_KEY] = { store }
  return Object.fromEntries(registered.map((tool) => [tool.name, tool]))
}

const parentAgent = { session: { id: 'parent-1' } }

/** 假 subagents 服务：ticket_create 只要求 `startActivation` 是函数（运行时入队前的前置检查）。 */
const subagentsStub = {
  startActivation: async () => ({ childId: 'child-new' }),
  resolveMaxDepth: () => 1,
  getProvider: () => ({ name: 'spawn' }),
}

/** 调一个工具，顺带把「每次新建 harness」的样板收起来。 */
async function call(tool, args, agent = parentAgent) {
  return tool.execute(args, { agent })
}

/** 真实等待几毫秒：排序断言需要不同的 `updated_at`（同毫秒只能靠插入顺序兜底）。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ───────────────────────────────────────────────────────────────────────────
// store：两套实现同一组断言
// ───────────────────────────────────────────────────────────────────────────
for (const [label, makeStore] of [['sqlite', sqliteStore], ['memory', memoryStore]]) {
  test(`[${label}] 写入后能读回五个字段与时间`, () => {
    const store = makeStore()
    const row = store.upsertThreadBrief('parent-1', 't1', {
      goal: 'g',
      decided: 'd',
      changed: 'c',
      todo: 't',
      evidence: 'e',
    })
    assert.equal(row.thread, 't1')
    assert.equal(row.goal, 'g')
    assert.equal(row.evidence, 'e')
    assert.equal(typeof row.created_at, 'number')
    assert.equal(typeof row.updated_at, 'number')
    assert.deepEqual(store.getThreadBrief('parent-1', 't1'), row)
  })

  test(`[${label}] 省略字段保留原值，空串显式清空`, () => {
    const store = makeStore()
    const first = store.upsertThreadBrief('parent-1', 't1', { goal: 'G', decided: 'D' })
    // 只更新 todo：goal / decided 必须原样保留（分字段维护的核心语义）。
    const second = store.upsertThreadBrief('parent-1', 't1', { todo: 'T' })
    assert.equal(second.goal, 'G')
    assert.equal(second.decided, 'D')
    assert.equal(second.todo, 'T')
    assert.equal(second.id, first.id, '同一线程不应产生第二行')
    assert.equal(second.created_at, first.created_at, 'created_at 只在首次写入时定')
    // 空串是显式清空，不是「没给」。
    const third = store.upsertThreadBrief('parent-1', 't1', { decided: '' })
    assert.equal(third.decided, '')
    assert.equal(third.goal, 'G')
    assert.equal(store.listThreadBriefs('parent-1').length, 1)
  })

  test(`[${label}] parent 隔离：A 会话的摘要 B 会话读不到`, () => {
    const store = makeStore()
    store.upsertThreadBrief('parent-a', 't1', { goal: 'A 的目标' })
    assert.equal(store.getThreadBrief('parent-b', 't1'), undefined)
    assert.deepEqual(store.listThreadBriefs('parent-b'), [])
  })

  test(`[${label}] listThreadBriefs 按 updated_at 倒序并支持 limit`, async () => {
    const store = makeStore()
    store.upsertThreadBrief('parent-1', 'old', { goal: '旧' })
    store.upsertThreadBrief('parent-1', 'new', { goal: '新' })
    // 隔开几毫秒再摸 old，让它变成「最近更新」—— 排序必须看 updated_at 而不是插入顺序。
    await sleep(5)
    store.upsertThreadBrief('parent-1', 'old', { todo: '先做这个' })
    const listed = store.listThreadBriefs('parent-1')
    assert.deepEqual(listed.map((entry) => entry.thread), ['old', 'new'])
    assert.equal(listed[0].goal, '旧', '列表里带 goal 摘要')
    assert.equal(store.listThreadBriefs('parent-1', 1).length, 1)
    assert.deepEqual(store.listThreadBriefs('parent-1', 1).map((entry) => entry.thread), ['old'])
  })

  test(`[${label}] 空 parent / 空 thread 不写、不读`, () => {
    const store = makeStore()
    assert.equal(store.upsertThreadBrief('', 't1', { goal: 'x' }), undefined)
    assert.equal(store.upsertThreadBrief('parent-1', '   ', { goal: 'x' }), undefined)
    assert.equal(store.getThreadBrief('parent-1', ''), undefined)
    assert.deepEqual(store.listThreadBriefs(''), [])
  })
}

test('sqlite：写完后重开库，摘要仍在（持久化而非进程内）', () => {
  const dir = tempDir()
  const first = openStore({ dir })
  first.store.upsertThreadBrief('parent-1', 't1', { goal: 'G', todo: 'T' })
  first.store.close()
  const second = openStore({ dir })
  assert.equal(second.store.getThreadBrief('parent-1', 't1').todo, 'T')
  second.store.close()
})

test('既有库迁移：thread_brief 的旧非唯一索引会被重建，重复行去重后仍可 upsert', () => {
  const dir = tempDir()
  const opened = openStore({ dir })
  opened.store.upsertThreadBrief('parent-1', 't1', { goal: 'G' })
  opened.store.close()

  // 模拟 0.2.9 之前的半成品库：同名但非唯一索引，且已经写进了重复行。
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const raw = new DatabaseSync(join(dir, 'tickets.db'))
  raw.exec('DROP INDEX IF EXISTS thread_brief_by_parent_thread')
  raw.exec('CREATE INDEX thread_brief_by_parent_thread ON thread_brief (parent_session, thread)')
  raw.exec(
    "INSERT INTO thread_brief (id, parent_session, thread, goal, decided, changed, todo, evidence, created_at, updated_at) " +
      "VALUES ('dup', 'parent-1', 't1', '旧值', '', '', '', '', 1, 1)",
  )
  raw.close()

  const reopened = openStore({ dir })
  // 唯一索引不在了就 refresh 不到 —— 能 upsert 通过本身就证明索引已重建。
  const row = reopened.store.upsertThreadBrief('parent-1', 't1', { evidence: 'E' })
  assert.equal(row.evidence, 'E')
  assert.equal(reopened.store.listThreadBriefs('parent-1').length, 1, '重复行应被去重为一行')
  reopened.store.close()
})

// ───────────────────────────────────────────────────────────────────────────
// 工具：thread_brief_write / thread_brief_read
// ───────────────────────────────────────────────────────────────────────────
test('工具：写入后按同一 thread 读回全文与 ISO 时间', async () => {
  const tools = notesHarness(sqliteStore())
  const written = await call(tools[BRIEF_WRITE_TOOL], {
    thread: 'fix-packaging',
    goal: '修 0.2.0 打包清单',
    decided: '保留 workspace:* 因为发布脚本依赖它',
    todo: '核对 files 字段',
  })
  assert.equal(written.ok, true)
  assert.equal(written.brief.thread, 'fix-packaging')
  assert.equal(written.brief.changed, '', '没给的节是空串而不是 undefined')

  const read = await call(tools[BRIEF_READ_TOOL], { thread: 'fix-packaging' })
  assert.equal(read.ok, true)
  assert.equal(read.found, true)
  assert.equal(read.brief.decided, '保留 workspace:* 因为发布脚本依赖它')
  assert.match(read.brief.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('工具：省略的节保留原值，空串清空（写入工具与 store 语义一致）', async () => {
  const tools = notesHarness(sqliteStore())
  await call(tools[BRIEF_WRITE_TOOL], { thread: 't1', goal: 'G', decided: 'D' })
  const updated = await call(tools[BRIEF_WRITE_TOOL], { thread: 't1', todo: 'T' })
  assert.equal(updated.brief.goal, 'G')
  assert.equal(updated.brief.decided, 'D')
  assert.equal(updated.brief.todo, 'T')
  const cleared = await call(tools[BRIEF_WRITE_TOOL], { thread: 't1', decided: '' })
  assert.equal(cleared.brief.decided, '')
  assert.equal(cleared.brief.goal, 'G')
})

test('工具：单节超过 240 字符被截断，并在返回值里点名被截的节', async () => {
  const tools = notesHarness(sqliteStore())
  const result = await call(tools[BRIEF_WRITE_TOOL], { thread: 't1', goal: 'x'.repeat(300), evidence: 'ok' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.truncated, ['goal'])
  assert.equal([...result.brief.goal].length, 240)
  assert.equal(result.brief.evidence, 'ok')
  assert.match(result.message, /240/)
})

test('工具：thread 超长 / 空 / 没有任何一节 → 拒绝且不写库', async () => {
  const store = sqliteStore()
  const tools = notesHarness(store)
  for (const [args, pattern] of [
    [{ thread: '   ', goal: 'g' }, /thread/],
    [{ thread: 'x'.repeat(121), goal: 'g' }, /limit/],
    [{ thread: 't1' }, /at least one/],
  ]) {
    const result = await call(tools[BRIEF_WRITE_TOOL], args)
    assert.equal(result.ok, false, `${JSON.stringify(args)} 应被拒绝`)
    assert.match(result.message, pattern)
  }
  assert.deepEqual(store.listThreadBriefs('parent-1'), [])
})

test('工具：不带 thread 时列目录（按更新时间倒序），不带任何摘要时返回空列表', async () => {
  const tools = notesHarness(sqliteStore())
  const empty = await call(tools[BRIEF_READ_TOOL], {})
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.briefs, [])

  await call(tools[BRIEF_WRITE_TOOL], { thread: 'first', goal: '一' })
  await call(tools[BRIEF_WRITE_TOOL], { thread: 'second', goal: '二' })
  await sleep(5)
  await call(tools[BRIEF_WRITE_TOOL], { thread: 'first', todo: '再动一下' })
  const listed = await call(tools[BRIEF_READ_TOOL], {})
  assert.deepEqual(listed.briefs.map((entry) => entry.thread), ['first', 'second'])
  assert.match(listed.briefs[0].updatedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('工具：读不存在的 thread → ok=true / found=false，而不是报存储故障', async () => {
  const tools = notesHarness(sqliteStore())
  const result = await call(tools[BRIEF_READ_TOOL], { thread: 'nope' })
  assert.equal(result.ok, true)
  assert.equal(result.found, false)
  assert.match(result.message, /No thread brief/)
})

test('工具：运行时不在（或 store 缺摘要方法）→ 如实拒绝，不抛异常', async () => {
  const missing = notesHarness(undefined)
  const noRuntime = await call(missing[BRIEF_WRITE_TOOL], { thread: 't1', goal: 'g' })
  assert.equal(noRuntime.ok, false)
  assert.match(noRuntime.message, /unavailable/)

  // 老运行时：store 只有笔记方法。
  const oldStore = { upsertNote() {}, getNote() {}, listNotes() { return [] } }
  const stale = notesHarness(oldStore)
  const staleResult = await call(stale[BRIEF_READ_TOOL], {})
  assert.equal(staleResult.ok, false)
  assert.match(staleResult.message, /unavailable/)
})

// ───────────────────────────────────────────────────────────────────────────
// ticket_create：复用前缀
// ───────────────────────────────────────────────────────────────────────────
/**
 * 装好 ticket_create 并挂一个假运行时；`child` 为「可复用的 child id」
 * （undefined = 该线程还没有可复用会话）。
 *
 * @returns `{ result, enqueued }` —— enqueued[0] 就是 dispatcher 将要投递的记录。
 */
async function ticketRun({ store, child }, args) {
  const registered = []
  const enqueued = []
  const ctx = {
    tools: { register: (tool) => registered.push(tool) },
    get: (name) => (name === 'subagents' ? subagentsStub : undefined),
    logger: { info: () => {}, warn: () => {} },
  }
  applyTickets(ctx, {})
  globalThis[RUNTIME_KEY] = {
    store: {
      ...store,
      latestReusableByThread: () => (child === undefined ? undefined : { worker_session: child }),
    },
    enqueue(record) {
      enqueued.push(record)
      return { ticketId: `T-${enqueued.length}` }
    },
  }
  const tool = registered.find((entry) => entry.name === TICKET_TOOL)
  const result = await tool.execute(args, { agent: parentAgent })
  return { result, enqueued }
}

test('ticket_create：复用 child 且有摘要 → 前缀拼在 brief 前，原 brief 逐字保留在尾部', async () => {
  const store = sqliteStore()
  store.upsertThreadBrief('parent-1', 't1', { goal: 'G', decided: 'D', todo: 'T' })
  const { result, enqueued } = await ticketRun({ store, child: 'child-9' }, { title: '续接', brief: '原始任务书', thread: 't1' })
  assert.equal(result.ok, true)
  const delivered = enqueued[0].brief
  assert.match(delivered, /^\[THREAD BRIEF · t1\]\n/)
  assert.match(delivered, /goal: G/)
  assert.match(delivered, /decided: D/)
  assert.match(delivered, /todo: T/)
  assert.match(delivered, /原始任务书$/)
  assert.equal(result.worker_session, 'child-9')
})

test('ticket_create：没有可复用 child / 没有摘要 → brief 逐字不变（不留空标题）', async () => {
  const seed = sqliteStore()
  seed.upsertThreadBrief('parent-1', 't1', { goal: 'G' })
  for (const entry of [
    { label: '没有 child', store: seed, child: undefined },
    { label: '没有摘要', store: sqliteStore(), child: 'child-9' },
  ]) {
    const { enqueued } = await ticketRun(entry, { title: '新开', brief: '原始任务书', thread: 't1' })
    assert.equal(enqueued[0].brief, '原始任务书', `${entry.label} 时 brief 必须逐字不变`)
  }
})

test('前缀：五节都写满时总长 ≤ 1500，空节跳过', () => {
  const brief = Object.fromEntries(['goal', 'decided', 'changed', 'todo', 'evidence'].map((field) => [field, 'x'.repeat(240)]))
  const full = renderThreadBriefPrefix('t1', brief)
  assert.ok(full.length <= 1500, `前缀 ${full.length} 字符，超过 1500 上限`)
  assert.equal((full.match(/^goal: /m) ?? []).length, 1)
  assert.doesNotMatch(renderThreadBriefPrefix('t1', { ...brief, decided: '', changed: '   ' }), /decided:/)
  assert.equal(renderThreadBriefPrefix('t1', {}), '', '五节全空 → 空串（调用方据此不拼前缀）')
})

test('协调者保留集：两个摘要工具都在 DEFAULT_KEEP 里（漏加 = 工具默认不可见且难查）', () => {
  for (const name of [BRIEF_WRITE_TOOL, BRIEF_READ_TOOL]) {
    assert.ok(DEFAULT_KEEP.includes(name), `${name} 不在 DEFAULT_KEEP 里`)
  }
  assert.equal(BRIEF_WRITE_TOOL, 'thread_brief_write')
  assert.equal(BRIEF_READ_TOOL, 'thread_brief_read')
})

// ─── 过期与容量治理 ────────────────────────────────────────────────────────
//
// 这一组的共同前提：清理只发生在**写路径**。所以每个用例都直接观察「写完之后
// 库里还剩什么」，而不是「读的时候顺手删了」——后者是这次刻意不做的行为。

const KINDS = ['sqlite', 'memory']

/** 带 logger 的 store（两套实现同一入口）；`entries` 收日志，便于断言「只 warn 一次」。 */
function recordingStore(kind, logger = undefined) {
  if (kind === 'sqlite') {
    const opened = openStore({ dir: tempDir(), logger })
    assert.equal(opened.durable, true, '本机应能打开 sqlite')
    return opened.store
  }
  const blocker = join(tempDir(), 'not-a-dir')
  writeFileSync(blocker, '')
  const opened = openStore({ dir: blocker, logger })
  assert.equal(opened.durable, false, '应降级到内存实现')
  return opened.store
}

function recordingLogger() {
  const entries = []
  const push = (level) => (message) => entries.push({ level, message })
  return { entries, logger: { info: push('info'), warn: push('warn') } }
}

test('容量：同一 parent 超过上限时按 updated_at 从旧到新淘汰，只留最新 N 条', () => {
  for (const kind of KINDS) {
    const { entries, logger } = recordingLogger()
    const store = recordingStore(kind, logger)
    const total = THREAD_BRIEF_MAX_PER_PARENT + 5
    for (let i = 0; i < total; i += 1) {
      store.upsertThreadBrief('parent-a', `t${String(i).padStart(2, '0')}`, { goal: `g${i}` })
    }
    const list = store.listThreadBriefs('parent-a', 200)
    assert.equal(list.length, THREAD_BRIEF_MAX_PER_PARENT, `${kind}: 应削到上限`)
    // 超出的 5 条恰好是最旧的那批（每次写入超限就删掉当时最旧的一条）。
    for (const gone of ['t00', 't01', 't02', 't03', 't04']) {
      assert.equal(store.getThreadBrief('parent-a', gone), undefined, `${kind}: ${gone} 应被淘汰`)
    }
    assert.equal(store.getThreadBrief('parent-a', 't05')?.goal, 'g5', `${kind}: 最旧的存活者应是 t05`)
    assert.equal(store.getThreadBrief('parent-a', `t${String(total - 1).padStart(2, '0')}`)?.goal, `g${total - 1}`)
    // 五条淘汰各留一条 info，且都点名被淘汰的 thread。
    const infos = entries.filter((it) => it.level === 'info')
    assert.equal(infos.length, 5, `${kind}: 每次淘汰应各打一条 info`)
    assert.match(infos[0].message, /thread brief pruned 1 for parent-a: t00 \(expired 0, overflow 1\)/)
    store.close()
  }
})

test('存活期：updated_at 早于 90 天的摘要会在清理时被丢掉（边界前后各一次）', () => {
  for (const kind of KINDS) {
    const store = recordingStore(kind)
    store.upsertThreadBrief('p', 'stale', { goal: 'old' })
    const nowish = Date.now()
    // TTL 边界之内 → 一条都不该删。
    const inside = store.pruneThreadBriefs('p', nowish + THREAD_BRIEF_TTL_MS - 60_000)
    assert.deepEqual(inside, { expired: [], overflow: [] }, `${kind}: 未过期不该删`)
    assert.equal(store.listThreadBriefs('p', 10).length, 1)
    // 越过 TTL → 过期清掉。
    const outside = store.pruneThreadBriefs('p', nowish + THREAD_BRIEF_TTL_MS + 60_000)
    assert.deepEqual(outside.expired, ['stale'], `${kind}: 过期应被清理`)
    assert.equal(store.getThreadBrief('p', 'stale'), undefined)
    store.close()
  }
})

test('读路径不触发清理：只 get/list 时清理函数一次都不调用', () => {
  for (const kind of KINDS) {
    const store = recordingStore(kind)
    store.upsertThreadBrief('p', 'a', { goal: 'g' })
    let calls = 0
    const real = store.pruneThreadBriefs
    // 记录调用次数：读路径要是顺手删了旧摘要，这里会 > 0。
    store.pruneThreadBriefs = (...args) => {
      calls += 1
      return real(...args)
    }
    store.getThreadBrief('p', 'a')
    store.listThreadBriefs('p', 5)
    store.listThreadBriefs('p', 1)
    assert.equal(calls, 0, `${kind}: 读路径不该触发清理`)
    store.close()
  }
})

test('清理抛错：写入仍然成功、数据可读，warn 只打一次；没有 logger 也不抛', () => {
  for (const kind of KINDS) {
    for (const withLogger of [true, false]) {
      const { entries, logger } = recordingLogger()
      const store = recordingStore(kind, withLogger ? logger : undefined)
      store.upsertThreadBrief('p', 'before', { goal: 'kept' })
      // 让清理本身炸掉：模拟「删旧数据时库被锁/磁盘满」。
      store.pruneThreadBriefs = () => {
        throw new Error('disk full')
      }
      entries.length = 0
      const saved = store.upsertThreadBrief('p', 'resilient', { todo: 'still here' })
      assert.equal(saved?.todo, 'still here', `${kind}/${withLogger}: 写入必须成功`)
      assert.equal(store.getThreadBrief('p', 'resilient')?.todo, 'still here', `${kind}/${withLogger}: 必须读得回`)
      assert.equal(store.getThreadBrief('p', 'before')?.goal, 'kept', `${kind}/${withLogger}: 旧行不受影响`)
      if (withLogger) {
        const warns = entries.filter((it) => it.level === 'warn')
        assert.equal(warns.length, 1, `${kind}: 一次失败的清理只该 warn 一次`)
        assert.match(warns[0].message, /thread brief prune failed for p: disk full/)
      } else {
        assert.equal(entries.length, 0)
      }
      store.close()
    }
  }
})

test('清理不跨 parent 误删：清 A 会话时 B 会话一条都不能少', () => {
  for (const kind of KINDS) {
    const store = recordingStore(kind)
    store.upsertThreadBrief('parent-a', 'shared', { goal: 'A' })
    store.upsertThreadBrief('parent-b', 'shared', { goal: 'B' })
    store.pruneThreadBriefs('parent-a', Date.now() + THREAD_BRIEF_TTL_MS + 60_000)
    assert.equal(store.getThreadBrief('parent-a', 'shared'), undefined, `${kind}: A 的过期行应被清`)
    assert.equal(store.getThreadBrief('parent-b', 'shared')?.goal, 'B', `${kind}: B 绝不能受牵连`)
    store.close()
  }
})

test('两套实现一致：同一次操作序列下，剩下的 thread 与被删清单逐字相同', () => {
  const scenario = (kind) => {
    const store = recordingStore(kind)
    for (let i = 0; i < THREAD_BRIEF_MAX_PER_PARENT + 3; i += 1) {
      store.upsertThreadBrief('p', `t${i}`, { goal: `g${i}` })
    }
    store.upsertThreadBrief('q', 'only', { goal: 'q' })
    const pruned = store.pruneThreadBriefs('p', Date.now() + THREAD_BRIEF_TTL_MS + 60_000)
    const snapshot = {
      p: store.listThreadBriefs('p', 200).map((row) => row.thread),
      q: store.listThreadBriefs('q', 200).map((row) => row.thread),
      pruned,
    }
    store.close()
    return snapshot
  }
  const sqlite = scenario('sqlite')
  const memory = scenario('memory')
  assert.deepEqual(memory, sqlite, '两套实现的淘汰结果必须一致')
  assert.equal(sqlite.p.length, 0, 'TTL 越过之后 p 应被清空')
  assert.deepEqual(sqlite.q, ['only'], 'q 不该被牵连')
})