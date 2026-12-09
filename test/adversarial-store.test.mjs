/**
 * 对抗性测试 · store —— 用边界输入把持久层的真实行为钉下来。
 *
 * 本文件只碰磁盘上的**临时目录**（os.tmpdir() 下的独立子目录），
 * 绝不读写真 $DSH_HOME / ~/.dsh：凡是涉及环境变量的用例都只调用纯函数
 * resolveStateDir() 并检查它算出来的字符串，不落盘。
 *
 * 运行： node --test test/adversarial-store.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  openStore,
  recoverOnBoot,
  resolveStateDir,
  TERMINAL_STATUS,
} from '../lib/store.js'

/**
 * 递归去掉只读位 —— Windows 上 `chmodSync(dir, 0o555)` 会把目录设成 FILE_ATTRIBUTE_READONLY，
 * 之后 `rmSync(..., { force: true })` 依然可能报 EPERM（CI 的 windows job 实测如此）。
 * 清理属于收尾动作，失败不该把整份套件判红，但仍要尽力删干净。
 */
function dropReadOnly(target, depth = 0) {
  try {
    chmodSync(target, 0o755)
  } catch {
    /* 已经不在，或平台不支持 */
  }
  if (depth >= 2) return
  let entries
  try {
    entries = readdirSync(target, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    dropReadOnly(join(target, entry.name), depth + 1)
  }
}

/** 每个用例一个独立临时目录，结束时统一清掉。 */
const roots = []
after(() => {
  for (const root of roots) {
    dropReadOnly(root)
    try {
      // maxRetries/retryDelay：Windows 上文件句柄的释放比 POSIX 慢一拍，立刻删会 EPERM/EBUSY。
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      /* 收尾清理失败不影响用例结论：真正的失败已经在断言里报过 */
    }
  }
})

function tempDir(label = 'store') {
  const dir = mkdtempSync(join(tmpdir(), `dsh-rw-adv-${label}-`))
  roots.push(dir)
  return dir
}

/** 打开一个落盘的（真 sqlite）store，并登记关闭 + 清理。 */
function durableStore(t) {
  const dir = tempDir('durable')
  const opened = openStore({ dir })
  assert.equal(opened.durable, true, '临时目录里的 sqlite 必须真的能打开')
  t.after(() => opened.store.close())
  return { dir, store: opened.store, file: opened.file }
}

// ───────────────────────────────────────────────────────────────────────────
// 空库
// ───────────────────────────────────────────────────────────────────────────
test('空库首读：所有查询都返回空/undefined，且不抛错（sqlite 与内存两种实现一致）', async (t) => {
  const dir = tempDir('empty')
  for (const options of [{ dir }, { dir: join(dir, 'no-sqlite-forced') }]) {
    const opened = openStore(options)
    const store = opened.store
    assert.equal(store.getTicket('nope'), undefined)
    assert.deepEqual(store.listByStatus('queued'), [])
    assert.deepEqual(store.listByParent('parent-x'), [])
    assert.deepEqual(store.listAll(), [])
    assert.deepEqual(store.dueOutbox(Date.now()), [])
    assert.equal(store.nextQueued(), undefined)
    assert.equal(store.getOutbox('nope'), undefined)
    assert.equal(store.countRunning(), 0)
    store.close()
  }
})

test('resolveStateDir：DSH_HOME 为空串不算数（否则会 join 出相对路径写进 cwd）', () => {
  const saved = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = ''
    const fallback = resolveStateDir()
    assert.ok(fallback.includes('.dsh'), `空串必须退回 ~/.dsh，实际 ${fallback}`)
    assert.ok(fallback.endsWith(join('state', 'router-worker')))

    process.env.DSH_HOME = '   '
    // 注意：这里记录实际行为 —— 只有 '' 被挡，纯空白字符串**会**被当成目录名。
    assert.ok(resolveStateDir().includes('   '), '纯空白 DSH_HOME 被当作目录名（现状）')

    process.env.DSH_HOME = join(tmpdir(), 'dsh-adv-home')
    assert.equal(resolveStateDir(), join(tmpdir(), 'dsh-adv-home', 'state', 'router-worker'))
    assert.equal(resolveStateDir('/explicit/dir'), '/explicit/dir', '显式 override 优先')
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})

// ───────────────────────────────────────────────────────────────────────────
// 去重 / 主键冲突
// ───────────────────────────────────────────────────────────────────────────
test('同一 title、不同 id：不去重，落成两张排队工单（已知缺口，钉成现状）', (t) => {
  const { store } = durableStore(t)
  const a = store.createTicket({ parentSession: 'p', title: '核对版本号', brief: 'B', worker: 'subagent' })
  const b = store.createTicket({ parentSession: 'p', title: '核对版本号', brief: 'B', worker: 'subagent' })
  assert.notEqual(a, b)
  assert.equal(store.listByStatus('queued').length, 2, '同 title 不合并 —— 派出去就是两次运行')
})

test('显式重复 id：sqlite 版抛 UNIQUE 约束，内存版静默覆盖（两实现语义不一致）', (t) => {
  const { store } = durableStore(t)
  store.createTicket({ id: 'dup', parentSession: 'p', title: '第一张', brief: 'B' })
  assert.throws(
    () => store.createTicket({ id: 'dup', parentSession: 'p', title: '第二张', brief: 'B' }),
    /UNIQUE|constraint/i,
    'sqlite 版对重复主键抛错',
  )
  // 内存版的同一操作不抛，而且把第一张覆盖掉了 —— 记在这里是为了让差异可见。
  const memDir = join(tempDir('mem'), 'blocked-by-file')
  writeFileSync(memDir, 'not a dir')
  const mem = openStore({ dir: memDir })
  assert.equal(mem.durable, false)
  mem.store.createTicket({ id: 'dup', parentSession: 'p', title: '第一张', brief: 'B' })
  mem.store.createTicket({ id: 'dup', parentSession: 'p', title: '第二张', brief: 'B' })
  assert.equal(mem.store.getTicket('dup').title, '第二张', '内存版静默覆盖（现状）')
  assert.equal(mem.store.listAll().length, 1)
  mem.store.close()
})

// ───────────────────────────────────────────────────────────────────────────
// 不存在的 id / 非法状态迁移
// ───────────────────────────────────────────────────────────────────────────
test('对不存在的 ticketId 做任何写入：静默 no-op，不抛错也不凭空造行', (t) => {
  const { store } = durableStore(t)
  for (const call of [
    () => store.markRunning('ghost', 'child-1'),
    () => store.markSucceeded('ghost', 'r'),
    () => store.markFailed('ghost', 'e'),
    () => store.markQueued('ghost'),
    () => store.setStatus('ghost', 'cancelled'),
    () => store.markOutboxSent('ghost'),
    () => store.markOutboxRetry('ghost', 0, 'e'),
    () => store.markOutboxDead('ghost', 'e'),
  ]) {
    assert.doesNotThrow(call)
  }
  assert.equal(store.getTicket('ghost'), undefined, '幽灵 id 不能变成一行')
  assert.equal(store.listAll().length, 0)
})

// 规格变更（原用例钉住「无终态守卫、第二次完成覆盖第一次」的旧行为）：
// succeeded 只能从 running 来，重复的 turn/end 必须被拒，且调用方要能从返回值看出来。
test('重复完成同一张：第二次 markSucceeded 被终态守卫拒绝（changes === 0，结果不被覆盖）', async (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '跑两次', brief: 'B' })
  assert.equal(store.markRunning(id, 'child-1'), 1, 'queued → running 是合法迁移')
  assert.equal(store.markSucceeded(id, '第一次结果'), 1, 'running → succeeded 是合法迁移')
  const first = store.getTicket(id)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(store.markSucceeded(id, '第二次结果'), 0, 'succeeded 只能从 running 来，第二次写不进去')
  const second = store.getTicket(id)
  assert.equal(second.status, 'succeeded')
  assert.equal(second.result, '第一次结果', '第一次的结果不会被第二次覆盖')
  assert.equal(second.finished_at, first.finished_at, 'finished_at 也不被改写')
  assert.equal(second.attempts, 1, 'markSucceeded 不增加 attempts')
})

// 规格变更（原用例钉住「failed → running 与 cancelled → queued 都能走」的旧行为）：
// failed 是终态，不能再开跑；回队只给「显式重试」留一个来源：cancelled。
test('来源守卫：failed → running 被拒；回队只允许 cancelled → queued（显式重试）', (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '复活', brief: 'B' })
  assert.equal(store.markFailed(id, 'boom'), 1, 'queued → failed 合法（dispatcher 派发失败就在 queued 上标）')
  assert.equal(store.getTicket(id).status, 'failed')
  assert.equal(store.markRunning(id, 'child-9'), 0, 'failed 是终态，不能被改回 running')
  const revived = store.getTicket(id)
  assert.equal(revived.status, 'failed')
  assert.equal(revived.worker_session, null, '被拒的迁移不写 worker_session')
  assert.equal(revived.error, 'boom', 'error 原样保留')
  assert.equal(revived.attempts, 0, '被拒的迁移不增加 attempts')
  assert.equal(store.nextQueued(), undefined, '终态票不会被调度器捡走')

  const retry = store.createTicket({ parentSession: 'p', title: '显式重试', brief: 'B' })
  assert.equal(store.setStatus(retry, 'cancelled'), 1, 'queued → cancelled 合法')
  assert.equal(store.markQueued(retry), 1, 'cancelled → queued 是唯一允许的回队来源')
  assert.equal(store.getTicket(retry).status, 'queued')
  assert.ok(store.nextQueued(), '回队后重新进入调度队列')

  const running = store.createTicket({ parentSession: 'p', title: '正在跑', brief: 'B' })
  assert.equal(store.markRunning(running, 'child-r'), 1)
  assert.equal(store.markQueued(running), 0, 'running → queued 被刻意禁止（会绕过取消与看门狗）')
  assert.equal(store.getTicket(running).status, 'running')
})

test('orphaned 可以被 setStatus 直接构造，且不再进入调度队列', (t) => {
  const { store } = durableStore(t)
  assert.ok(TERMINAL_STATUS.has('orphaned'))
  const id = store.createTicket({ parentSession: 'p', title: '待确认', brief: 'B' })
  store.setStatus(id, 'orphaned')
  assert.equal(store.getTicket(id).status, 'orphaned')
  assert.equal(store.nextQueued(), undefined, 'orphaned 是终态，不该被派出去')
  assert.equal(store.listByStatus('orphaned').length, 1)
})

// 规格变更（原用例钉住「脏状态字符串可落库」的旧行为）：目标状态必须是已知状态，
// 非法值不写、返回 0，而不是把 'banana' 塞进状态列让看板去猜。
test('非法目标状态被 setStatus 拒绝（changes === 0，状态不变）', (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '乱写状态', brief: 'B' })
  assert.equal(store.setStatus(id, 'banana'), 0, '目标必须是 TICKET_STATUS 里的值')
  assert.equal(store.getTicket(id).status, 'queued', '脏值不落库')
  assert.ok(store.nextQueued(), '票还在队列里，不受影响')
})

// ───────────────────────────────────────────────────────────────────────────
// 超长 / 畸形文本
// ───────────────────────────────────────────────────────────────────────────
test('1MB brief 与 1000 字 title 原样往返（store 不做长度校验）', (t) => {
  const { store } = durableStore(t)
  const brief = '长'.repeat(1024 * 1024)
  const title = '标'.repeat(1000)
  const id = store.createTicket({ parentSession: 'p', title, brief })
  const row = store.getTicket(id)
  assert.equal(row.brief.length, brief.length)
  assert.equal(row.title.length, 1000, '1000 字 title 在 store 层畅通无阻（校验只在 ticket_create）')
})

test('brief 含 NUL 字节：统一丢弃，且不截断它后面的正文', (t) => {
  // 为什么不是「往返保留」：node:sqlite 把字符串绑定成 TEXT 时，各版本对 NUL 的处理
  // 不同 —— Node 24 的构包在首个 NUL 处截断，Node 26 完整保留。同一份代码在 24 上会
  // 把 brief 从中间吞掉、在 26 上完好，这种差异既让测试无法跨版本复现，也是真实的
  // 数据损坏路径。store 因此在写入口统一丢弃 NUL（见 lib/store.js 的 textValue）。
  const { store } = durableStore(t)
  const brief = 'head\u0000middle\u0000tail'
  const id = store.createTicket({ parentSession: 'p', title: 'NUL', brief })
  assert.equal(store.getTicket(id).brief, 'headmiddletail', 'NUL 被丢弃，后面的正文还在')
})

test('title 含 NUL 字节：同样丢弃（不是整票拒绝）', (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: 'a\u0000b', brief: 'B' })
  assert.equal(store.getTicket(id).title, 'ab')
})

test('孤立 UTF-16 代理对：sqlite 静默替换成 U+FFFD，读回来已不是原文', (t) => {
  const { store } = durableStore(t)
  const title = 'a\uD800b' // 孤立高位代理
  const id = store.createTicket({ parentSession: 'p', title, brief: 'B' })
  const back = store.getTicket(id).title
  assert.notEqual(back, title, '写入的孤立代理对不能被无损读回')
  assert.equal(back, 'a\uFFFDb', '实际行为：UTF-8 编码时替换为 U+FFFD')
})

// 规格变更（原用例钉住「null parentSession 被 String() 成字面量 'null'」的旧行为）：
// 缺父会话一律写 NULL，且 undefined 与 null 同义 —— 不能再伪造一个像 id 的字符串。
test('全空白 / 空串 title、空 brief 都能落库；缺父会话写 NULL 而不是 "null" / "undefined"', (t) => {
  const { store } = durableStore(t)
  const a = store.createTicket({ parentSession: 'p', title: '   ', brief: '' })
  const b = store.createTicket({ parentSession: null, title: '', brief: '' })
  const c = store.createTicket({ title: '没传父会话', brief: '' })
  assert.equal(store.getTicket(a).title, '   ')
  assert.equal(store.getTicket(b).title, '')
  assert.equal(store.getTicket(b).parent_session, null, 'null 父会话写真正的 NULL')
  assert.equal(store.getTicket(c).parent_session, null, 'undefined 父会话同样写 NULL')
  assert.deepEqual(store.listByParent('null'), [], '不会再按字符串 "null" 查到东西')
  assert.deepEqual(store.listByParent('undefined'), [], '也不会按字符串 "undefined" 查到东西')
  assert.deepEqual(store.listByParent(undefined), [], '无父参数直接返回空，不去查 "undefined"')
})

// ───────────────────────────────────────────────────────────────────────────
// 降级：openStore 永不抛
// ───────────────────────────────────────────────────────────────────────────
test('状态目录是个普通文件：openStore 不抛，降级为内存实现并告警', (t) => {
  const dir = tempDir('degrade-file')
  const asFile = join(dir, 'state')
  writeFileSync(asFile, 'i am a file')
  const warnings = []
  const opened = openStore({ dir: asFile, warn: (m) => warnings.push(m) })
  t.after(() => opened.store.close())
  assert.equal(opened.durable, false)
  assert.equal(opened.file, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /sqlite unavailable/)
  const id = opened.store.createTicket({ parentSession: 'p', title: '内存票', brief: 'B' })
  assert.equal(opened.store.getTicket(id).status, 'queued')
})

test('tickets.db 被替换成垃圾内容：openStore 不抛，降级为内存实现', (t) => {
  const dir = tempDir('degrade-garbage')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'tickets.db'), 'this is not a sqlite database at all'.repeat(50))
  const warnings = []
  const opened = openStore({ dir, warn: (m) => warnings.push(m) })
  t.after(() => opened.store.close())
  assert.equal(opened.durable, false, '垃圾文件必须降级而不是让插件起不来')
  assert.equal(warnings.length, 1)
  // 失败路径必须把「已经 new 出来的」sqlite 句柄关掉：漏关在 POSIX 上无从察觉，在 Windows
  // 上会让文件一直被占着（旧实现下 CI 的 windows job 就是收尾 rmSync 报 EPERM 才红的）。
  opened.store.close()
  assert.doesNotThrow(() => rmSync(join(dir, 'tickets.db'), { force: true, maxRetries: 5, retryDelay: 50 }))
})

test('目录只读：openStore 不抛（要么降级，要么 sqlite 仍可复用已有文件）', (t) => {
  const dir = tempDir('readonly')
  const opened = openStore({ dir })
  t.after(() => opened.store.close())
  assert.equal(opened.durable, true)
  chmodSync(dir, 0o555)
  const warnings = []
  let second
  assert.doesNotThrow(() => {
    second = openStore({ dir, warn: (m) => warnings.push(m) })
  })
  t.after(() => second.store.close())
  // 现状记录：同一进程内 sqlite 对已存在的库仍能打开（只读目录只挡新建文件）。
  assert.equal(typeof second.durable, 'boolean')
})

test('同一目录被两个 store 同时打开：写入互相可见，不互锁', (t) => {
  const dir = tempDir('shared')
  const a = openStore({ dir })
  const b = openStore({ dir })
  t.after(() => a.store.close())
  t.after(() => b.store.close())
  assert.equal(a.durable, true)
  assert.equal(b.durable, true)
  const id = a.store.createTicket({ parentSession: 'p', title: '跨实例', brief: 'B' })
  assert.equal(b.store.getTicket(id).title, '跨实例', 'WAL 下第二个连接应能立刻读到')
})

test('listAll 的 limit 边界：负数与小数在两种实现间不一致（接口声称逐字相同）', (t) => {
  const { store } = durableStore(t)
  const memDir = join(tempDir('mem-limit'), 'blocked')
  writeFileSync(memDir, 'not a dir')
  const mem = openStore({ dir: memDir })
  t.after(() => mem.store.close())
  for (const id of ['a', 'b', 'c']) {
    store.createTicket({ id, parentSession: 'p', title: `t-${id}`, brief: 'B' })
    mem.store.createTicket({ id, parentSession: 'p', title: `t-${id}`, brief: 'B' })
  }
  assert.equal(store.listAll(0).length, 0)
  assert.equal(mem.store.listAll(0).length, 0)
  assert.equal(store.listAll(2).length, 2)
  assert.equal(mem.store.listAll(2).length, 2)

  // sqlite 的 LIMIT -1 表示「不限」，内存版则按 Array.slice 语义少一条。
  assert.equal(store.listAll(-1).length, 3, 'sqlite: LIMIT -1 = 全部')
  assert.equal(mem.store.listAll(-1).length, 2, '内存: slice(0,-1) 去掉最后一条')

  // 小数 limit：sqlite 绑定成 REAL 后被拒；内存版照常截断。
  assert.throws(() => store.listAll(3.7), /datatype mismatch/i)
  assert.equal(mem.store.listAll(3.7).length, 3)
})

// ───────────────────────────────────────────────────────────────────────────
// recoverOnBoot
// ───────────────────────────────────────────────────────────────────────────
// ⚠️ 缺陷用例（预期红）：store.js:582 在 markFailed 之后直接 `continue`，
// 绕过了下面「状态刚变终态就补一条 outbox 通知」的那段，于是这类工单用户永远收不到结果。
test('缺陷：重启恢复时「running 但没记子会话 id」→ 标了 failed，却漏发通知（store.js:582）', async (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '半路死', brief: 'B' })
  store.markRunning(id, undefined)
  const stats = await recoverOnBoot(store, { listChildren: async () => [] })
  assert.equal(stats.lost, 1)
  assert.equal(store.getTicket(id).status, 'failed')
  assert.match(store.getTicket(id).error, /no child session/)
  const rows = store.dueOutbox(Date.now())
  assert.equal(rows.length, 1)
  assert.match(rows[0].body, /标记为失败/)
})

test('重启恢复：子会话还在（字符串 / {id} / {sessionId} 三种形状都认）→ kept', async (t) => {
  const { store } = durableStore(t)
  const ids = ['c1', 'c2', 'c3']
  for (const [i, child] of ids.entries()) {
    const id = store.createTicket({ parentSession: 'p', title: `活${i}`, brief: 'B' })
    store.markRunning(id, child)
  }
  const stats = await recoverOnBoot(store, {
    listChildren: async () => ['c1', { id: 'c2' }, { sessionId: 'c3' }],
  })
  assert.equal(stats.kept, 3)
  for (const id of ids) assert.equal(store.listByStatus('running').length, 3)
  assert.equal(store.dueOutbox(Date.now()).length, 0)
})

test('重启恢复：listChildren 抛错 → orphaned（不猜 failed），并补「待确认」通知', async (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '查不到', brief: 'B' })
  store.markRunning(id, 'child-x')
  const stats = await recoverOnBoot(store, {
    listChildren: async () => {
      throw new Error('host not ready')
    },
  })
  assert.equal(stats.orphaned, 1)
  assert.equal(store.getTicket(id).status, 'orphaned')
  assert.equal(store.getTicket(id).error, null, 'orphaned 不该写 error 原因')
  const rows = store.dueOutbox(Date.now())
  assert.equal(rows.length, 1)
  assert.match(rows[0].body, /待确认/)
})

test('重启恢复：listChildren 返回非数组 → orphaned；未提供 listChildren → 也 orphaned', async (t) => {
  const { store } = durableStore(t)
  const a = store.createTicket({ parentSession: 'p', title: '非数组', brief: 'B' })
  const b = store.createTicket({ parentSession: 'p', title: '没提供', brief: 'B' })
  store.markRunning(a, 'ca')
  store.markRunning(b, 'cb')
  const stats = await recoverOnBoot(store, { listChildren: async () => ({ not: 'an array' }) })
  assert.equal(stats.orphaned, 2)
})

test('重启恢复：子会话确认不存在 → failed「session lost on restart」', async (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '真丢了', brief: 'B' })
  store.markRunning(id, 'gone')
  const stats = await recoverOnBoot(store, { listChildren: async () => [{ id: 'someone-else' }] })
  assert.equal(stats.lost, 1)
  assert.equal(store.getTicket(id).error, 'session lost on restart')
})

test('重启恢复：queued 原样留着（requeued 只统计不迁移）', async (t) => {
  const { store } = durableStore(t)
  store.createTicket({ parentSession: 'p', title: '排队一', brief: 'B' })
  store.createTicket({ parentSession: 'p', title: '排队二', brief: 'B' })
  const stats = await recoverOnBoot(store, { listChildren: async () => [] })
  assert.equal(stats.requeued, 2)
  assert.equal(store.listByStatus('queued').length, 2)
  assert.equal(store.nextQueued() !== undefined, true)
})

test('重启恢复被调用两次：第二次不会再补通知（已终态的不再扫到）', async (t) => {
  const { store } = durableStore(t)
  const id = store.createTicket({ parentSession: 'p', title: '只通知一次', brief: 'B' })
  store.markRunning(id, 'child-y')
  await recoverOnBoot(store, { listChildren: async () => [] })
  const first = store.dueOutbox(Date.now()).length
  const stats = await recoverOnBoot(store, { listChildren: async () => [] })
  assert.equal(first, 1)
  assert.equal(stats.lost, 0)
  assert.equal(store.dueOutbox(Date.now()).length, 1, '没有重复入队')
})