/**
 * 外部笔记（`note` 表 + `note_save` / `note_read`）的行为测试。
 *
 * 三件事分开钉：
 *
 *   1. **store 层**：`lib/store.js` 的 `upsertNote / getNote / listNotes / deleteNote`。
 *      sqlite 与内存两套实现跑**同一组**断言 —— 两套实现对外的行形状、排序、覆盖
 *      语义必须逐字一致，否则「换一个实现就换一种行为」会在用户机器上才暴露。
 *   2. **工具层**：`notes-tool.mjs` 的参数校验、长度上限、会话隔离、列表模式。
 *   3. **边角**：无运行时、空 key、超长 key、emoji（码点截断）。
 *
 * 只碰 `os.tmpdir()` 下的独立目录，绝不读写真实 `$DSH_HOME`。
 *
 * 运行： node --test test/notes.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { openStore } from '../lib/store.js'
import { apply as applyNotes, SAVE_TOOL, READ_TOOL, BRIEF_WRITE_TOOL, BRIEF_READ_TOOL } from '../presets/router-worker/notes-tool.mjs'

const RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

const roots = []
after(() => {
  delete globalThis[RUNTIME_KEY]
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* 目录可能已经不在了 */
    }
  }
})

function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-rw-notes-${label}-`))
  roots.push(dir)
  return dir
}

/** 真的落到 sqlite 上。 */
function durableStore() {
  return openStore({ dir: tempDir('durable') })
}

/**
 * 强制走内存降级：把 state 目录的位置占成一个**普通文件**，sqlite 必然打不开。
 *
 * 这是 `openStore()` 真实的降级路径（不是另造一个实现），所以内存实现的笔记方法
 * 走的是用户真会遇到的那条路。
 */
function memoryStore() {
  const dir = tempDir('memory')
  const asFile = join(dir, 'state.db')
  writeFileSync(asFile, 'not a directory', 'utf8')
  const opened = openStore({ dir: asFile, warn: () => {} })
  assert.equal(opened.durable, false, '占用路径后必须降级到内存')
  return opened
}

// ───────────────────────────────────────────────────────────────────────────
// 1. store 层 —— 两套实现同一组断言
// ───────────────────────────────────────────────────────────────────────────

for (const [label, open] of [
  ['sqlite', durableStore],
  ['memory', memoryStore],
]) {
  test(`store[${label}]：写入后能读回完整正文`, () => {
    const { store } = open()
    const saved = store.upsertNote('session-a', 'decisions', '用 A 方案，因为 B 会破坏线程复用')
    assert.ok(saved, 'upsertNote 必须返回写入后的行')
    assert.equal(saved.key, 'decisions')
    assert.equal(saved.parent_session, 'session-a')
    assert.equal(saved.body, '用 A 方案，因为 B 会破坏线程复用')
    assert.equal(typeof saved.created_at, 'number')
    assert.equal(typeof saved.updated_at, 'number')

    const read = store.getNote('session-a', 'decisions')
    assert.ok(read)
    assert.equal(read.body, '用 A 方案，因为 B 会破坏线程复用')
    store.close?.()
  })

  test(`store[${label}]：同 key 覆盖不产生重复行，created_at 不变`, () => {
    const { store } = open()
    const first = store.upsertNote('session-a', 'status', 'v1')
    const second = store.upsertNote('session-a', 'status', 'v2')
    assert.ok(first && second)
    assert.equal(first.id, second.id, '覆盖写必须复用同一行（同一个 id）')
    assert.equal(second.body, 'v2')
    assert.equal(second.created_at, first.created_at, 'created_at 是「什么时候开始存在」，不该被覆盖写刷新')
    assert.ok(second.updated_at >= first.updated_at)

    const rows = store.listNotes('session-a')
    assert.equal(rows.length, 1, '同 key 只能有一行')
    assert.equal(rows[0].key, 'status')
    store.close?.()
  })

  test(`store[${label}]：按 parent 隔离（A 的笔记 B 读不到）`, () => {
    const { store } = open()
    store.upsertNote('session-a', 'shared', 'A 的内容')
    assert.equal(store.getNote('session-b', 'shared'), undefined, 'B 不该读到 A 的笔记')
    assert.deepEqual(store.listNotes('session-b'), [], 'B 的列表必须为空')
    assert.equal(store.listNotes('session-a').length, 1)

    // 两个会话用同一个 key 各存各的，互不覆盖。
    store.upsertNote('session-b', 'shared', 'B 的内容')
    assert.equal(store.getNote('session-a', 'shared').body, 'A 的内容')
    assert.equal(store.getNote('session-b', 'shared').body, 'B 的内容')
    store.close?.()
  })

  test(`store[${label}]：列表按 updated_at 倒序，且摘要截到 200 字符`, () => {
    const { store } = open()
    store.upsertNote('session-a', 'alpha', 'a')
    store.upsertNote('session-a', 'beta', 'b')
    store.upsertNote('session-a', 'gamma', 'c')

    const rows = store.listNotes('session-a')
    assert.deepEqual(
      rows.map((row) => row.key),
      ['gamma', 'beta', 'alpha'],
      '最近写入的在最前（同毫秒时由插入顺序兜底）',
    )

    const long = '字'.repeat(300)
    store.upsertNote('session-a', 'long', long)
    const top = store.listNotes('session-a')[0]
    assert.equal(top.key, 'long')
    assert.equal(top.chars, 300, 'chars 是全文长度，不是摘要长度')
    assert.equal([...top.excerpt].length, 200, '摘要只保留前 200 个字符')
    assert.equal(top.excerpt, long.slice(0, 200))
    store.close?.()
  })

  test(`store[${label}]：limit 生效且非法值退回默认`, () => {
    const { store } = open()
    for (let i = 0; i < 5; i += 1) store.upsertNote('session-a', `k${i}`, `body ${i}`)
    assert.equal(store.listNotes('session-a', 2).length, 2)
    for (const bad of [0, -1, 1.5, 'many', NaN, undefined]) {
      const rows = store.listNotes('session-a', bad)
      assert.equal(rows.length, 5, `非法 limit=${String(bad)} 必须退回默认而不是全都要或报错`)
    }
    store.close?.()
  })

  test(`store[${label}]：空 parent / 空 key 一律不写、不抛`, () => {
    const { store } = open()
    assert.equal(store.upsertNote('', 'k', 'b'), undefined)
    assert.equal(store.upsertNote('session-a', '   ', 'b'), undefined)
    assert.equal(store.upsertNote(undefined, 'k', 'b'), undefined)
    assert.equal(store.getNote('', 'k'), undefined)
    assert.deepEqual(store.listNotes(''), [])
    assert.equal(store.deleteNote('session-a', ''), 0)
    store.close?.()
  })

  test(`store[${label}]：deleteNote 返回删除行数`, () => {
    const { store } = open()
    store.upsertNote('session-a', 'gone', 'x')
    assert.equal(store.deleteNote('session-a', 'gone'), 1)
    assert.equal(store.getNote('session-a', 'gone'), undefined)
    assert.equal(store.deleteNote('session-a', 'gone'), 0, '重复删除返回 0 而不是报错')
    store.close?.()
  })
}

// ───────────────────────────────────────────────────────────────────────────
// 1b. 迁移与上限 —— 只针对 sqlite 落盘路径
// ───────────────────────────────────────────────────────────────────────────

/** 直接造一个「本轮早期版本」形态的库：note 表 + **同名非唯一**索引。 */
function makeLegacyNoteDb(dir) {
  const db = new DatabaseSync(join(dir, 'tickets.db'))
  db.exec(`CREATE TABLE note (
    id             TEXT PRIMARY KEY,
    parent_session TEXT,
    "key"          TEXT NOT NULL,
    body           TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  )`)
  db.exec('CREATE INDEX note_by_parent_key ON note (parent_session, "key")')
  // 非唯一索引期间写进去的重复行（旧 rowid 在前、新正文在后）。
  db.prepare('INSERT INTO note VALUES (?, ?, ?, ?, ?, ?)').run('old', 'session-a', 'k', '旧正文', 1, 1)
  db.prepare('INSERT INTO note VALUES (?, ?, ?, ?, ?, ?)').run('new', 'session-a', 'k', '新正文', 2, 2)
  db.close()
}

test('迁移：同名非唯一索引的既存库 → 重建为唯一索引，upsertNote 可用', () => {
  const dir = tempDir('legacy-index')
  makeLegacyNoteDb(dir)

  const opened = openStore({ dir })
  assert.equal(opened.durable, true, '非唯一索引不能把整个 store 打回内存实现')

  // 打开时就地重建了唯一索引（DROP INDEX 后 CREATE UNIQUE INDEX）。
  const check = new DatabaseSync(join(dir, 'tickets.db'))
  const index = check.prepare('PRAGMA index_list(note)').all()
    .find((row) => row.name === 'note_by_parent_key')
  assert.ok(index, '索引必须存在')
  assert.equal(Number(index.unique), 1, '同名索引必须最终是唯一索引')
  check.close()

  // 重复行按「保留最新」收敛成一行（与覆盖写语义一致）。
  assert.equal(opened.store.listNotes('session-a').length, 1, '重复 key 只保留一行')
  assert.equal(opened.store.getNote('session-a', 'k').body, '新正文', '保留 updated_at 最新的正文')

  const saved = opened.store.upsertNote('session-a', 'k', '覆盖后的正文')
  assert.equal(saved.body, '覆盖后的正文', 'ON CONFLICT 现在能正常覆盖')
  assert.equal(opened.store.listNotes('session-a').length, 1)
  opened.store.close?.()
})

/**
 * `listNotes()` 实际发出的那条查询（`lib/store.js` 里的 SQL 未导出，这里逐字照抄）。
 * 用它取 `EXPLAIN QUERY PLAN`，验证补上的排序索引真的被用上了 —— 只断言「索引存在」
 * 是不够的：索引存在但查询计划用不上，照样是全表扫描。
 */
const LIST_NOTES_SQL = 'EXPLAIN QUERY PLAN SELECT * FROM note WHERE parent_session = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?'

/** 某个索引的列顺序（按 seqno 排）。 */
function indexColumns(db, name) {
  return db.prepare(`PRAGMA index_info(${name})`).all()
    .sort((a, b) => Number(a.seqno) - Number(b.seqno))
    .map((row) => row.name)
}

test('note 排序索引：新建库就有 (parent_session, updated_at DESC)，且 listNotes 的查询走它', () => {
  const dir = tempDir('note-sort-index')
  const opened = openStore({ dir })
  assert.equal(opened.durable, true)
  opened.store.upsertNote('session-a', 'k1', '一')
  opened.store.upsertNote('session-a', 'k2', '二')
  opened.store.close?.()

  const db = new DatabaseSync(join(dir, 'tickets.db'))
  const index = db.prepare('PRAGMA index_list(note)').all()
    .find((row) => row.name === 'note_by_parent_updated')
  assert.ok(index, '排序索引必须存在')
  assert.equal(Number(index.unique), 0, '不是唯一索引 —— 它只服务排序，不约束唯一性')
  assert.deepEqual(indexColumns(db, 'note_by_parent_updated'), ['parent_session', 'updated_at'])

  const plan = db.prepare(LIST_NOTES_SQL).all('session-a', 10).map((row) => row.detail)
  assert.ok(
    plan.some((d) => d.includes('USING INDEX note_by_parent_updated')),
    `过滤与主排序应走排序索引，实际计划：${plan.join(' / ')}`,
  )
  assert.equal(plan.some((d) => d.startsWith('SCAN note')), false, '不得退化成全表扫描')
  db.close()

  // 幂等：再开一次不报错、索引不重复、笔记还在。
  const again = openStore({ dir })
  assert.equal(again.durable, true)
  assert.equal(again.store.listNotes('session-a').length, 2, '重开后笔记仍在')
  again.store.close?.()
  const db2 = new DatabaseSync(join(dir, 'tickets.db'))
  assert.equal(
    db2.prepare('PRAGMA index_list(note)').all().filter((row) => row.name === 'note_by_parent_updated').length,
    1,
    '索引只有一份，重开不会叠加',
  )
  db2.close()
})

test('迁移：既存库缺排序索引 → 打开时补上，笔记与唯一索引都不受影响', () => {
  const dir = tempDir('legacy-sort-index')
  makeLegacyNoteDb(dir) // 只有 note 表 + 同名非唯一索引，没有排序索引

  const opened = openStore({ dir })
  assert.equal(opened.durable, true)
  assert.equal(opened.store.listNotes('session-a').length, 1, '重复 key 仍按保留最新收敛')
  opened.store.close?.()

  const db = new DatabaseSync(join(dir, 'tickets.db'))
  assert.deepEqual(indexColumns(db, 'note_by_parent_updated'), ['parent_session', 'updated_at'], '打开时补上了排序索引')
  const legacy = db.prepare('PRAGMA index_list(note)').all()
    .find((row) => row.name === 'note_by_parent_key')
  assert.equal(Number(legacy?.unique), 1, '唯一索引的重建逻辑不受影响')
  db.close()

  const twice = openStore({ dir })
  assert.equal(twice.durable, true, '第二次打开同样幂等')
  twice.store.close?.()
})

test('迁移：同名但列不对的排序索引 → 替换为 (parent_session, updated_at DESC)', () => {
  const dir = tempDir('legacy-sort-index-wrong')
  const db = new DatabaseSync(join(dir, 'tickets.db'))
  db.exec(`CREATE TABLE note (
    id             TEXT PRIMARY KEY,
    parent_session TEXT,
    "key"          TEXT NOT NULL,
    body           TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  )`)
  // 早期试验版本留下的同名索引：只有 updated_at，pad 不进 parent_session。
  db.exec('CREATE INDEX note_by_parent_updated ON note (updated_at)')
  db.prepare('INSERT INTO note VALUES (?, ?, ?, ?, ?, ?)').run('n1', 'session-a', 'k', '正文', 1, 1)
  db.close()

  const opened = openStore({ dir })
  assert.equal(opened.durable, true)
  assert.equal(opened.store.getNote('session-a', 'k').body, '正文', '既存笔记不受影响')
  opened.store.close?.()

  const check = new DatabaseSync(join(dir, 'tickets.db'))
  assert.deepEqual(
    indexColumns(check, 'note_by_parent_updated'),
    ['parent_session', 'updated_at'],
    '列不对的同名索引必须被换掉（IF NOT EXISTS 会静默跳过）',
  )
  check.close()
})

test('迁移幂等：同一目录连续 openStore 两次，笔记仍在且还能继续写', () => {
  const dir = tempDir('reopen')
  const first = openStore({ dir })
  assert.equal(first.durable, true)
  first.store.upsertNote('session-a', 'k', '第一次')
  first.store.close?.()

  const second = openStore({ dir })
  assert.equal(second.durable, true, '第二次打开不能因为索引已存在而失败')
  assert.equal(second.store.getNote('session-a', 'k').body, '第一次', '已有笔记必须还在')
  second.store.upsertNote('session-a', 'k2', '第二次')
  assert.equal(second.store.listNotes('session-a').length, 2)
  second.store.close?.()
})

test('listNotes：limit 超过硬上限时夹到 200（两套实现一致）', () => {
  for (const [label, open] of [
    ['sqlite', durableStore],
    ['memory', memoryStore],
  ]) {
    const { store } = open()
    for (let i = 0; i < 205; i += 1) store.upsertNote('session-a', `k${i}`, `body ${i}`)
    assert.equal(store.listNotes('session-a', 10_000).length, 200, `${label}: 上限夹到 200`)
    assert.equal(store.listNotes('session-a', 200).length, 200, `${label}: 恰好 200 不额外截断`)
    assert.equal(store.listNotes('session-a', 201).length, 200, `${label}: 201 也夹到 200`)
    store.close?.()
  }
})

// ───────────────────────────────────────────────────────────────────────────
// 2. 工具层 —— apply() 后取 register 到的定义直接调 execute()
// ───────────────────────────────────────────────────────────────────────────

/**
 * 造一个装好两个笔记工具的假 ctx。
 *
 * `runtime` 默认给内存 store（工具测试不关心持久化）；传 `runtime: null` 演练
 * 「运行时没装」的分支。全局符号在 after() 里清掉，但每个用例也自己恢复原值。
 */
function harness(options = {}) {
  const registered = []
  const warns = []
  const infos = []
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
      },
    },
    logger: {
      info: (message) => infos.push(message),
      warn: (message) => warns.push(message),
    },
  }

  applyNotes(ctx, options.config ?? {})

  const previous = globalThis[RUNTIME_KEY]
  if (options.runtime === null) {
    delete globalThis[RUNTIME_KEY]
  } else {
    globalThis[RUNTIME_KEY] = options.runtime ?? { store: options.store ?? memoryStore().store }
  }

  const save = registered.find((tool) => tool.name === SAVE_TOOL)
  const read = registered.find((tool) => tool.name === READ_TOOL)
  const restore = () => {
    if (previous === undefined) delete globalThis[RUNTIME_KEY]
    else globalThis[RUNTIME_KEY] = previous
  }
  return { save, read, registered, warns, infos, restore }
}

/** 某个会话的 agent（工具只看 `agent.session.id`）。 */
function agentOf(sessionId) {
  return { session: { id: sessionId } }
}

async function call(tool, args, sessionId = 'session-a') {
  return tool.execute(args, { agent: agentOf(sessionId) })
}

test('工具层：注册了四个工具（笔记 + 线程摘要），名字与 DEFAULT_KEEP 一致', () => {
  const h = harness()
  try {
    assert.deepEqual(
      h.registered.map((tool) => tool.name),
      [SAVE_TOOL, READ_TOOL, BRIEF_WRITE_TOOL, BRIEF_READ_TOOL],
    )
    assert.equal(SAVE_TOOL, 'note_save')
    assert.equal(READ_TOOL, 'note_read')
    assert.equal(BRIEF_WRITE_TOOL, 'thread_brief_write')
    assert.equal(BRIEF_READ_TOOL, 'thread_brief_read')
    // 参数表是原始 JSON Schema：required 必须是数组，模型侧才能正确校验。
    assert.deepEqual(h.save.parameters.required, ['key', 'body'])
    assert.equal(h.read.parameters.required, undefined, 'note_read 的 key 是可选的')
    assert.ok(h.save.output?.schema, '输出必须带 schema')
    assert.ok(h.infos.some((line) => line.includes('NOTES-ENGAGED')))
  } finally {
    h.restore()
  }
})

test('工具层：note_save 写入后 note_read(key) 读回全文', async () => {
  const h = harness()
  try {
    const saved = await call(h.save, { key: 'decisions', body: '先改 store，再改工具层' })
    assert.equal(saved.ok, true)
    assert.equal(saved.key, 'decisions')
    assert.equal(saved.truncated, false)
    assert.equal(saved.chars, '先改 store，再改工具层'.length)
    assert.equal(saved.storedChars, saved.chars)

    const read = await call(h.read, { key: 'decisions' })
    assert.equal(read.ok, true)
    assert.equal(read.found, true)
    assert.equal(read.note.body, '先改 store，再改工具层')
    assert.equal(read.note.key, 'decisions')
    assert.match(read.note.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    h.restore()
  }
})

test('工具层：同 key 再存是覆盖，不是新增', async () => {
  const h = harness()
  try {
    await call(h.save, { key: 'status', body: 'v1' })
    await call(h.save, { key: 'status', body: 'v2' })
    const list = await call(h.read, {})
    assert.equal(list.notes.length, 1)
    assert.equal(list.notes[0].key, 'status')
    const read = await call(h.read, { key: 'status' })
    assert.equal(read.note.body, 'v2')
  } finally {
    h.restore()
  }
})

test('工具层：笔记按会话隔离，B 读不到 A 写的', async () => {
  const h = harness()
  try {
    await call(h.save, { key: 'private', body: 'A 的状态' }, 'session-a')
    const foreign = await call(h.read, { key: 'private' }, 'session-b')
    assert.equal(foreign.ok, true, '「没有这条」不是工具故障')
    assert.equal(foreign.found, false)
    assert.equal(foreign.note, undefined)

    const foreignList = await call(h.read, {}, 'session-b')
    assert.deepEqual(foreignList.notes, [])

    const own = await call(h.read, { key: 'private' }, 'session-a')
    assert.equal(own.found, true)
  } finally {
    h.restore()
  }
})

test('工具层：超长 body 截断到 8000 字符并明确说明', async () => {
  const h = harness()
  try {
    const body = 'x'.repeat(9000)
    const saved = await call(h.save, { key: 'huge', body })
    assert.equal(saved.ok, true)
    assert.equal(saved.truncated, true)
    assert.equal(saved.chars, 9000, 'chars 报的是调用方给的长度')
    assert.equal(saved.storedChars, 8000)
    assert.match(saved.message, /8000/)

    const read = await call(h.read, { key: 'huge' })
    assert.equal([...read.note.body].length, 8000, '存下来的确实是前 8000 个字符')
  } finally {
    h.restore()
  }
})

test('工具层：8000 字符刚好不截断；emoji 按码点截断不劈半', async () => {
  const h = harness()
  try {
    const exact = await call(h.save, { key: 'exact', body: 'y'.repeat(8000) })
    assert.equal(exact.truncated, false)
    assert.equal(exact.storedChars, 8000)

    // emoji 是代理对：按 UTF-16 截断会留下半个字符（乱码）。9000 个 emoji = 9000 码点，
    // 但 UTF-16 长度是 18000 —— 用 `.slice(0, 8000)` 截会正好劈在第 4000 个字符中间。
    const emoji = '🙂'.repeat(9000)
    const cut = await call(h.save, { key: 'emoji', body: emoji })
    assert.equal(cut.truncated, true)
    assert.equal(cut.chars, 9000)
    assert.equal(cut.storedChars, 8000)
    const read = await call(h.read, { key: 'emoji' })
    assert.equal([...read.note.body].length, 8000)
    assert.equal(read.note.body, '🙂'.repeat(8000), '不能出现半个代理对')
  } finally {
    h.restore()
  }
})

test('工具层：key 的空值 / 超长被拒，且不落库', async () => {
  const h = harness()
  try {
    for (const key of ['', '   ', undefined, 42]) {
      const result = await call(h.save, { key, body: 'x' })
      assert.equal(result.ok, false, `key=${String(key)} 必须被拒`)
    }
    const tooLong = await call(h.save, { key: 'k'.repeat(121), body: 'x' })
    assert.equal(tooLong.ok, false)
    assert.match(tooLong.message, /120/)
    const emptyBody = await call(h.save, { key: 'k', body: '   ' })
    assert.equal(emptyBody.ok, false)

    const list = await call(h.read, {})
    assert.deepEqual(list.notes, [], '被拒的调用不该留下任何行')
  } finally {
    h.restore()
  }
})

test('工具层：note_read 不带 key 时返回 key + 摘要 + 更新时间（倒序）', async () => {
  const h = harness()
  try {
    const empty = await call(h.read, {})
    assert.equal(empty.ok, true)
    assert.deepEqual(empty.notes, [])
    assert.match(empty.message, /No notes saved/)

    await call(h.save, { key: 'first', body: 'z'.repeat(250) })
    await call(h.save, { key: 'second', body: 'b' })
    const list = await call(h.read, {})
    assert.deepEqual(
      list.notes.map((note) => note.key),
      ['second', 'first'],
    )
    const first = list.notes.find((note) => note.key === 'first')
    assert.equal(first.chars, 250)
    assert.equal([...first.excerpt].length, 200, '列表只给摘要，不给全文')
    assert.equal(first.body, undefined, '列表项不该带全文')
    assert.match(first.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    h.restore()
  }
})

test('工具层：运行时缺席时如实拒绝，而不是假装写成功', async () => {
  const h = harness({ runtime: null })
  try {
    const saved = await call(h.save, { key: 'k', body: 'x' })
    assert.equal(saved.ok, false)
    assert.match(saved.message, /unavailable/)
    const read = await call(h.read, {})
    assert.equal(read.ok, false)
    assert.match(read.message, /unavailable/)
  } finally {
    h.restore()
  }
})

test('工具层：store 抛错时返回 ok:false，不把异常抛给会话', async () => {
  const broken = {
    upsertNote() {
      throw new Error('database is locked')
    },
    getNote() {
      throw new Error('database is locked')
    },
    listNotes() {
      throw new Error('database is locked')
    },
  }
  const h = harness({ runtime: { store: broken } })
  try {
    for (const result of [
      await call(h.save, { key: 'k', body: 'x' }),
      await call(h.read, { key: 'k' }),
      await call(h.read, {}),
    ]) {
      assert.equal(result.ok, false)
      assert.match(result.message, /database is locked/)
    }
    assert.ok(h.warns.some((line) => line.includes('NOTES-SAVE-FAILED')))
  } finally {
    h.restore()
  }
})

test('工具层：禁止并发不安全 —— isConcurrencySafe 为 true', () => {
  const h = harness()
  try {
    for (const tool of h.registered) {
      assert.equal(tool.isConcurrencySafe(), true, '笔记是纯本地写入，不需要独占')
    }
  } finally {
    h.restore()
  }
})