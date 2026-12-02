/**
 * store — 工单与投递队列的持久层。
 *
 * ── 它解决什么问题 ────────────────────────────────────────────────────────────
 *
 * Phase 1 的工单表是 `ticket-create.mjs` 里的一个进程内 `Map`。它能证明「起名 →
 * 侧栏显示」这条路走得通，但一按 ⌘Q 就全没了：重启后没人知道刚才派出去过什么，
 * 更没法回答「那张工单后来怎么样了」。而 Router 模式的价值恰恰在于「用户可以
 * 离开，回来还看得见」，所以工单必须落在磁盘上。
 *
 * 两张表，职责不重叠：
 *
 *   ticket  —— 一张工单的一生（排队 / 运行 / 成功 / 失败 / 取消）。这是**状态**。
 *   outbox  —— 还没送到父会话的结果通知。这是**动作**，它带重试与退避。
 *
 * 分开的理由：状态是幂等的（同一张工单被标三次 failed 还是 failed），而动作不是
 * （同一条通知投两次，用户会看到两句重复的话）。混在一张表里迟早会出现「状态已终态
 * 但通知没送出去，于是整行再也不会被扫到」——那是最难查的一类丢消息。
 *
 * ── 为什么是裸 `node:sqlite` 而不是宿主的 `storageDomain` ────────────────────
 *
 * 宿主有 `ctx.storageDomain.open(spec)`，用它能省掉自己管连接与 WAL。代价是它要求
 * 用 `defineDomain` + `domainTable` + zod schema 把表声明一遍，也就是**多一个运行时
 * 依赖 + 学一套 DDL 之外的语言**。本插件的两张表总共 8 个索引列，用裸 sqlite 是
 * 30 行 DDL 的事。
 *
 * 所以这里先用裸 `node:sqlite`，但把接口收成一个扁平的对象（`createTicket` /
 * `markFailed` / …）—— 日后要换 storageDomain，只要再写一个实现同一接口的对象即可，
 * 调用方一行都不用改。**接口选择在这里，实现选择不在。**
 *
 * ── 降级：sqlite 不可用时怎么办 ─────────────────────────────────────────────
 *
 * `node:sqlite` 在 Node 22 上要 `--experimental-sqlite`，Electron 各版本捆绑的 Node
 * 也各不相同。让它「不可用 ⇒ 整个 Router 模式挂掉」是不可接受的：工单丢失是数据问题，
 * 而插件装不上是可用性问题，后者严重得多。
 *
 * 所以 `openStore()` **永不抛错**：sqlite 打不开就退回内存实现，功能全在、只是重启
 * 即失忆，并通过一条 warn 把这件事说清楚。调用方不需要知道当前用的是哪一个 —— 但
 * `store.durable` 会如实回答，好让设置页/看板能提示「当前不持久」。
 *
 * @module dsh-router-worker/lib/store
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 工单状态。顺序即看板的展示顺序，也是「越靠后越终态」的粗略排序。
 *
 * - `queued`   已登记，等一个执行名额。
 * - `running`  子会话已创建，正在干活。
 * - `succeeded` 子代理正常结束。
 * - `failed`   子代理报错、被杀，或重启后确认会话已丢失。
 * - `cancelled` 用户在看板上取消。
 * - `orphaned` 重启后既找不到子会话、又找不到失败证据 —— 诚实地说「不知道」，
 *              而不是猜成 failed（猜错会让用户去重跑一个其实还活着的活）。
 */
export const TICKET_STATUS = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'orphaned']

/** 终态集合：这些状态不会再被调度器捡起来。 */
export const TERMINAL_STATUS = new Set(['succeeded', 'failed', 'cancelled', 'orphaned'])

/**
 * 状态迁移的**合法来源**表 —— 每条状态写都必须先过这一关。
 *
 * 早先的语句是裸 `UPDATE ... WHERE id = ?`，于是 `cancelled → running`（已取消的工单
 * 被真派出去跑）与 `succeeded → failed`（成功被看门狗覆盖成失败）都能写进去。表里每一行
 * 都是对调用方的**承诺**，不是「大概能走」的猜测：
 *
 *   - `running`   ← `queued`：只有调度器能开跑，而它取票只经 `nextQueued()`。
 *   - `succeeded` ← `running`：`runtime.js` 判完状态才写，重复的 `turn/end` 不该改写结果。
 *   - `failed`    ← `queued` | `running`：`queued` 这一来源**必须保留** ——
 *     `dispatcher.js:124/131` 在票还排队时就判派发失败；若只允许 `running`，那条失败
 *     会静默丢掉 error，票留在 queued 被下一轮 pump 无限重派。
 *   - `cancelled` ← `queued` | `running`：用户只能取消还没结束的票；给一张已成功的票
 *     「取消」只会掩盖真实结果。
 *   - `orphaned`  ← `queued` | `running`：`recoverOnBoot` 扫的是 running；允许 queued
 *     是为了看板/手工恢复也能把一张查不清的票标成「不知道」。
 *   - `queued`（回队）← `queued` | `cancelled`：**只给显式重试**留的门。
 *     刻意**不接受** `running → queued`：那等于绕过取消与看门狗，把一张可能还在跑的票
 *     重新排队，结果是同一张票被派两次、两份结果互相覆盖。想重跑请新建一张票。
 */
const STATUS_SOURCES = {
  queued: ['queued', 'cancelled'],
  running: ['queued'],
  succeeded: ['running'],
  failed: ['queued', 'running'],
  cancelled: ['queued', 'running'],
  orphaned: ['queued', 'running'],
}

/**
 * 父会话 id 归一：**只有非空字符串才算有父**，其余（`undefined` / `null` / 空串 /
 * 数字……）一律 `null`。
 *
 * 旧实现无条件 `String(record.parentSession)`，于是缺父会话时写进库里的字面量是
 * `'undefined'` / `'null'`。后果是连锁的：`listByParent(realId)` 永远查不到（侧栏看板
 * 缺行）、`recoverOnBoot` 拿 `'undefined'` 去 `listChildren` 必然抛错（于是所有这类票
 * 一律被判 orphaned）、outbox 把结果投给一个不存在的会话，退避满 10 次判 dead。
 *
 * 选 `NULL` 而不是「拒绝创建」的理由：上游 `ticket-create.mjs` 的 `sessionIdOf()` 明确
 * 允许取不到父会话（「工单照常入队」），拒绝创建会推翻这个承诺。`NULL` 是诚实的
 * 「没有父会话」，读侧只需跳过，不会伪造出一个像 id 的字符串。
 */
function parentKey(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 把 `thread`（协调者给的主题短名）归一成可入库的值。
 *
 * 与 `parentKey` 同一口径：非空字符串原样保留，其余一律 `null`。`thread` 只是
 * 「把相关工单串到同一个子会话」的软提示，空串与缺省等价 —— 「没有主题」不等于
 * 「主题叫 undefined」，更不能落成字面量 `'undefined'` 去参与按 thread 的查询。
 */
function threadKey(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 取某个目标状态的合法来源。
 *
 * 必须走 `Object.hasOwn`：直接 `STATUS_SOURCES[target]` 遇到 `'__proto__'` /
 * `'constructor'` 这类键会拿到原型上的东西（不是数组），后面的 `.includes` 会抛
 * TypeError —— 而 store 的既有不变量是「任何写入（哪怕 id/状态是垃圾）都不抛」。
 *
 * @returns 合法来源数组；目标不是已知状态时 undefined。
 */
function legalSources(target) {
  return Object.hasOwn(STATUS_SOURCES, target) ? STATUS_SOURCES[target] : undefined
}

/** outbox 行状态。`pending` 会被投递，`sent` / `dead` 是终态。 */
export const OUTBOX_STATE = ['pending', 'sent', 'dead']

/**
 * 退避梯子（毫秒）：1s → 5s → 30s → 5min，之后一直是 5min。
 *
 * 前三级很短是因为「父会话刚好在忙」这种失败几秒后就好了；封顶 5min 是为了让一台
 * 睡了一夜的机器醒来后不至于每分钟被叫醒一次去投一条已经过时的通知。
 */
export const OUTBOX_BACKOFF_MS = [1_000, 5_000, 30_000, 300_000]

/** 一条 outbox 行最多尝试几次就判死（`state='dead'`）。 */
export const OUTBOX_MAX_ATTEMPTS = 10

/**
 * 解析 DSH 状态目录。
 *
 * 判据与宿主其它插件一致：`DSH_HOME` **非空**才算数（否则退回 `~/.dsh`）。
 * 注意 `DSH_HOME=''` 不能当作「根目录」—— 那是空字符串，join 出来是相对路径，
 * 会写到进程 cwd 里去，而 cwd 在桌面端是不可预测的。
 *
 * @param override - 显式指定的目录（测试用）；不传则按上面的规则算。
 * @returns 绝对路径。
 */
export function resolveStateDir(override) {
  if (typeof override === 'string' && override.trim() !== '') return override
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') return join(home, 'state', 'router-worker')
  return join(homedir(), '.dsh', 'state', 'router-worker')
}

/**
 * 工单表的列清单 —— 迁移时按名字逐列搬运，不做 `SELECT *`（列顺序变了就会静默错位）。
 */
const TICKET_COLUMNS = [
  'id',
  'parent_session',
  'parent_request',
  'worker_session',
  'title',
  'brief',
  'worker',
  'thread',
  'status',
  'result',
  'error',
  'attempts',
  'created_at',
  'updated_at',
  'started_at',
  'finished_at',
].join(', ')

/**
 * 工单表的建表语句。
 *
 * `parent_session` 刻意**可空**：缺陷 3 修好之后，「没有父会话」写 `NULL` 而不是字面量
 * `'undefined'`。旧版 DDL 是 `TEXT NOT NULL`，写 NULL 会直接抛 `NOT NULL constraint
 * failed`，所以老库需要 `relaxParentNullability()` 搬一次家。
 */
const TICKET_DDL = `CREATE TABLE IF NOT EXISTS ticket (
     id             TEXT PRIMARY KEY,
     parent_session TEXT,
     parent_request TEXT,
     worker_session TEXT,
     title          TEXT NOT NULL,
     brief          TEXT NOT NULL,
     worker         TEXT NOT NULL,
     thread         TEXT,
     status         TEXT NOT NULL,
     result         TEXT,
     error          TEXT,
     attempts       INTEGER NOT NULL DEFAULT 0,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL,
     started_at     INTEGER,
     finished_at    INTEGER
   )`

const TICKET_INDEXES = [
  `CREATE INDEX IF NOT EXISTS ticket_by_parent ON ticket (parent_session, created_at)`,
  `CREATE INDEX IF NOT EXISTS ticket_by_status ON ticket (status, created_at)`,
]

/** 建表 DDL。`IF NOT EXISTS` 让「升级安装」不需要迁移脚本。 */
const SCHEMA = [
  TICKET_DDL,
  ...TICKET_INDEXES,
  `CREATE TABLE IF NOT EXISTS outbox (
     id             TEXT PRIMARY KEY,
     ticket_id      TEXT NOT NULL,
     parent_session TEXT NOT NULL,
     body           TEXT NOT NULL,
     state          TEXT NOT NULL,
     attempts       INTEGER NOT NULL DEFAULT 0,
     next_at        INTEGER NOT NULL,
     last_error     TEXT,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS outbox_due ON outbox (state, next_at)`,
]

/**
 * 把老库的 `ticket.parent_session` 从 `NOT NULL` 放宽成可空 —— 一次性、事务内完成。
 *
 * SQLite 没有 `ALTER COLUMN`，只能「改名 → 建新表 → 搬数据 → 删旧表 → 重建索引」。
 * 注意顺序：索引必须在**删掉旧表之后**再建，否则旧索引名还在，`IF NOT EXISTS` 会把
 * 新建语句静默跳过，新表就丢了索引。
 *
 * 只在检测到旧结构时才动手；新库建出来本来就是可空的，这一步直接返回 false。
 * 失败时抛错交给 `openStore()` 的降级路径（宁可这次不持久，也不能让插件起不来）；
 * 事务保证搬家中途出错时老数据原样还在。
 *
 * @returns 是否真的迁移过。
 */
function relaxParentNullability(db) {
  const columns = db.prepare('PRAGMA table_info(ticket)').all()
  const column = columns.find((it) => it.name === 'parent_session')
  if (column === undefined || Number(column.notnull) === 0) return false

  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('ALTER TABLE ticket RENAME TO ticket_parent_migration')
    db.exec(TICKET_DDL)
    db.exec(
      `INSERT INTO ticket (${TICKET_COLUMNS}) SELECT ${TICKET_COLUMNS} FROM ticket_parent_migration`,
    )
    // 旧表带着两个索引一起消失，正好给下面重建索引腾出名字。
    db.exec('DROP TABLE ticket_parent_migration')
    for (const statement of TICKET_INDEXES) db.exec(statement)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 回滚失败没有补救手段，抛原始错误更有用。
    }
    throw error
  }
  return true
}

/**
 * 给既存库补 `thread` 列 —— 一次性的轻量迁移，比 `relaxParentNullability` 温和得多。
 *
 * 新库（用当前 `TICKET_DDL` 建成）自带的列在 `PRAGMA table_info` 里就在，这里直接
 * 返回 false；只有「用旧版 DDL 建好、还没有 thread」的库才会走 `ALTER TABLE`。旧列仓
 * 的 `parent_session` 是否还是 NOT NULL 交给后面的 `relaxParentNullability` 单独判断，
 * 两者互不干扰：**必须先补 thread 再放宽 parent**，否则放宽那次「改名 → 建新表 → 按
 * `TICKET_COLUMNS` 搬数据」会引用老表里还不存在的 `thread` 列，当场炸掉。
 *
 * `ALTER TABLE ... ADD COLUMN thread TEXT` 是 SQLite 原生的轻量操作（新列默认 NULL），
 * 不重写整张表，已有的 `created_at` / 索引都不受影响。
 *
 * @returns 是否真的补过列。
 */
function ensureThreadColumn(db) {
  const columns = db.prepare('PRAGMA table_info(ticket)').all()
  if (columns.some((it) => it.name === 'thread')) return false
  db.exec('ALTER TABLE ticket ADD COLUMN thread TEXT')
  return true
}

/**
 * 把 sqlite 的 `null` 原生对象转成普通对象。
 *
 * `DatabaseSync` 默认返回 null-prototype 对象（`[Object: null prototype] {...}`）。
 * 它本身能用，但一旦被 `JSON.stringify` 以外的方式处理（例如 `Object.assign`、
 * 展开运算、某些序列化器）就会出现「属性明明在却拿不到」的怪事。这里统一转成
 * 普通对象，把差异挡在存储层。
 *
 * @param row - sqlite 返回的行，或 undefined。
 * @returns 普通对象，或 undefined。
 */
function plain(row) {
  return row === undefined || row === null ? undefined : { ...row }
}

/**
 * 打开一个 sqlite 工单库。
 *
 * @param options - `{ dir, logger }`。
 * @returns 实现了本模块接口的对象；**打不开时抛错**（由 `openStore` 捕获并降级）。
 */
function openSqliteStore(options) {
  // 延迟到函数内部 require，好让「模块不存在」在 try/catch 的保护范围内发生。
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')

  const dir = options.dir
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'tickets.db')

  const db = new DatabaseSync(file)
  // WAL 让「一边写工单一边被看板读」不会互相阻塞；`journal_mode` 是持久设置，
  // 但它每次都返回一行结果，必须用 exec 而不是 prepare().run()。
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA busy_timeout = 5000')
  } catch {
    // 个别平台/文件系统不支持 WAL（例如某些网络盘）。退回默认日志模式仍能用，
    // 只是并发读写会互相等一下 —— 不值得为此拒绝启动。
  }
  for (const statement of SCHEMA) db.exec(statement)
  // 既存库补 thread 列（新库已带，这里空跑）；必须在放宽 parent 之前 —— 见 ensureThreadColumn 注释。
  ensureThreadColumn(db)
  // 老库（0.2.3 及更早）的 ticket.parent_session 是 NOT NULL，写 NULL 会抛约束错误。
  // 新库建出来已经是可空的，这一步只对旧结构生效。
  relaxParentNullability(db)

  /** 预编译语句缓存：DDL 之后表结构就固定了，重复 prepare 是纯浪费。 */
  const sql = {
    insertTicket: db.prepare(
      `INSERT INTO ticket (id, parent_session, parent_request, title, brief, worker, thread, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    ),
    getTicket: db.prepare('SELECT * FROM ticket WHERE id = ?'),
    listByParent: db.prepare('SELECT * FROM ticket WHERE parent_session = ? ORDER BY created_at DESC'),
    latestByThread: db.prepare(
      `SELECT * FROM ticket WHERE parent_session = ? AND thread = ? ORDER BY created_at DESC LIMIT 1`,
    ),
    listByStatus: db.prepare('SELECT * FROM ticket WHERE status = ? ORDER BY created_at ASC'),
    listAll: db.prepare('SELECT * FROM ticket ORDER BY created_at DESC LIMIT ?'),
    nextQueued: db.prepare(`SELECT * FROM ticket WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`),
    countRunning: db.prepare(`SELECT COUNT(*) AS n FROM ticket WHERE status = 'running'`),
    countRunningByParent: db.prepare(`SELECT COUNT(*) AS n FROM ticket WHERE status = 'running' AND parent_session = ?`),
    // 状态写不在这里预编译：它们的 SET 子句随 patch 形状与来源集合变化，
    // 统一由下面 guardedStatement() 按 (目标, 来源集合, patch 字段) 拼出来并缓存。
    insertOutbox: db.prepare(
      `INSERT INTO outbox (id, ticket_id, parent_session, body, state, attempts, next_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ),
    dueOutbox: db.prepare(
      `SELECT * FROM outbox WHERE state = 'pending' AND next_at <= ? ORDER BY next_at ASC LIMIT ?`,
    ),
    getOutbox: db.prepare('SELECT * FROM outbox WHERE id = ?'),
    markOutboxSent: db.prepare(`UPDATE outbox SET state = 'sent', updated_at = ? WHERE id = ?`),
    markOutboxRetry: db.prepare(
      `UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
    ),
    markOutboxDead: db.prepare(
      `UPDATE outbox SET state = 'dead', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?`,
    ),
  }

  const now = () => Date.now()

  /**
   * `transition()` 的 patch 允许改哪些列。**白名单**而不是直接拼 `Object.keys(patch)`：
   * 列名不进 SQL 参数绑定，只有经过这张表的键才可能出现在语句里。
   */
  const PATCH_COLUMNS = {
    result: 'result',
    error: 'error',
    workerSession: 'worker_session',
    startedAt: 'started_at',
    finishedAt: 'finished_at',
  }

  /** 守卫语句缓存：key = 目标 | 来源集合 | patch 字段（排序后）。 */
  const guarded = new Map()

  /**
   * 取（或建）一条带来源守卫的 UPDATE 语句。
   *
   * @param to    - 目标状态。
   * @param from  - 合法来源集合（已按 STATUS_SOURCES 收窄过）。
   * @param patch - `{ result?, error?, workerSession?, startedAt?, finishedAt?, bumpAttempts? }`。
   * @returns `{ statement, fields, bump }`。
   */
  function guardedStatement(to, from, patch) {
    const fields = Object.keys(patch ?? {})
      .filter((key) => Object.hasOwn(PATCH_COLUMNS, key))
      .sort()
    const bump = patch?.bumpAttempts === true
    const key = `${to}|${from.join(',')}|${fields.join(',')}|${bump ? '+' : ''}`
    const cached = guarded.get(key)
    if (cached !== undefined) return cached

    const sets = ['status = ?', 'updated_at = ?']
    for (const field of fields) sets.push(`${PATCH_COLUMNS[field]} = ?`)
    if (bump) sets.push('attempts = attempts + 1')
    const placeholders = from.map(() => '?').join(', ')
    const statement = db.prepare(
      `UPDATE ticket SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`,
    )
    const entry = { statement, fields, bump }
    guarded.set(key, entry)
    return entry
  }

  /**
   * 执行一次受守卫的状态迁移，返回**真正写入的行数**（0 或 1）。
   *
   * 0 表示「这次没写进去」：票不存在、或它当前状态不在 `from` 里。调用方必须把 0
   * 当作「我的判断已经过时」，而不是当作写库失败 —— 这两件事的处置完全不同
   * （例如 watchdog 遇到 0 应当闭嘴，而不是重试或报错）。
   *
   * @returns 写入行数。
   */
  function runTransition(id, from, to, patch) {
    const sources = Array.isArray(from) ? from : [from]
    if (sources.length === 0) return 0
    const entry = guardedStatement(to, sources, patch)
    const values = [to, now()]
    for (const field of entry.fields) values.push(patch?.[field] ?? null)
    values.push(String(id))
    values.push(...sources)
    return Number(entry.statement.run(...values).changes ?? 0)
  }

  return {
    durable: true,
    file,

    createTicket(record) {
      const id = typeof record?.id === 'string' && record.id !== '' ? record.id : randomUUID()
      const at = now()
      sql.insertTicket.run(
        id,
        parentKey(record?.parentSession),
        record.parentRequest ?? null,
        String(record.title),
        String(record.brief),
        String(record.worker ?? 'subagent'),
        threadKey(record?.thread),
        at,
        at,
      )
      return id
    },

    getTicket(id) {
      return plain(sql.getTicket.get(String(id)))
    },

    listByParent(parentSession) {
      // 没有父会话就没有「按父会话查」这回事。旧实现会把 undefined 变成 'undefined'
      // 再拿去查，结果是一个永远为空但看起来正常的列表 —— 看板缺行时最难查的那种。
      const parent = parentKey(parentSession)
      if (parent === null) return []
      return sql.listByParent.all(parent).map(plain)
    },

    /**
     * 取 (父会话, thread) 下最近一张工单 —— thread 复用的判定依据。
     *
     * 返回整行（不只是 worker_session）：调度器要拿它判断「是否已有可复用的子会话」，
     * 也便于将来按状态（如「上一张还在 running 就别复用」）收紧判断。
     * 无父会话或无 thread 都不是「查一个名字叫 undefined 的字符串」，直接返回 undefined。
     */
    latestByThread(parentSession, thread) {
      const parent = parentKey(parentSession)
      const topic = threadKey(thread)
      if (parent === null || topic === null) return undefined
      return plain(sql.latestByThread.get(parent, topic))
    },

    listByStatus(status) {
      return sql.listByStatus.all(String(status)).map(plain)
    },

    listAll(limit = 200) {
      return sql.listAll.all(limit).map(plain)
    },

    nextQueued() {
      return plain(sql.nextQueued.get())
    },

    countRunning(parentSession) {
      // 不传参 = 全库运行中（看板/限流用）。
      if (parentSession === undefined) return Number(sql.countRunning.get()?.n ?? 0)
      // 传了父会话就必须按 `parentKey()` 归一再去比：旧实现 `String(parentSession)`
      // 会把 `null` 变成字面量 `'null'`，而库里存的是真正的 `NULL`，于是
      // `countRunning(null)` 永远返回 0 —— 一个看起来正常、其实恒假的计数。
      // 口径与 createTicket / listByParent / enqueueOutbox 一致：无父即「没有这回事」。
      const parent = parentKey(parentSession)
      if (parent === null) return 0
      return Number(sql.countRunningByParent.get(parent)?.n ?? 0)
    },

    /**
     * 开跑。只接受 `queued` 来源 —— 已取消 / 已成功的票不能被「顺手派出去」。
     * @returns 写入行数（0 = 这张票当前不在 queued，调用方应当放弃本次派发）。
     */
    markRunning(id, workerSession) {
      const at = now()
      return runTransition(id, STATUS_SOURCES.running, 'running', {
        workerSession,
        startedAt: at,
        bumpAttempts: true,
      })
    },

    /** 成功。只接受 `running` 来源；第二次 `turn/end` 不会再覆盖结果。 */
    markSucceeded(id, result) {
      const at = now()
      return runTransition(id, STATUS_SOURCES.succeeded, 'succeeded', { result, finishedAt: at })
    },

    /** 失败。接受 `queued`（派发就失败了）与 `running`（跑到一半失败）两个来源。 */
    markFailed(id, error) {
      const at = now()
      return runTransition(id, STATUS_SOURCES.failed, 'failed', { error, finishedAt: at })
    },

    /**
     * 把一张工单退回 `queued` —— **只给显式重试**用。
     * 合法来源是 `queued`（幂等）与 `cancelled`（取消后重试）；刻意不接受 `running`，
     * 理由见 STATUS_SOURCES 的注释。
     */
    markQueued(id) {
      return runTransition(id, STATUS_SOURCES.queued, 'queued', {})
    },

    /**
     * 直接设成某个具名状态 —— 给 `cancelled` / `orphaned` 这类没有专用方法的迁移用。
     * 目标必须是 TICKET_STATUS 里的值；非法目标一律不写（返回 0），而不是把脏值落库
     * 让看板去猜。
     */
    setStatus(id, status) {
      const target = String(status)
      const sources = legalSources(target)
      if (sources === undefined) return 0
      return runTransition(id, sources, target, {})
    },

    /**
     * 通用受守卫迁移。供 watchdog / 恢复路径用：它们需要一个「来源不对就什么都别做」
     * 的原子动作，而不是先查再改（查与改之间的 await 窗口正是 TOCTOU 的来源）。
     *
     * @param id    - 工单 id。
     * @param from  - 调用方认为它当前所处的状态（字符串或数组）；只会取与
     *                STATUS_SOURCES 的交集，交集为空则直接返回 0。
     * @param to    - 目标状态（必须是已知状态）。
     * @param patch - `{ result?, error?, workerSession?, startedAt?, finishedAt?, bumpAttempts? }`。
     * @returns 写入行数（0 = 没写进去：票不在预期来源状态、或目标非法）。
     */
    transition(id, from, to, patch = {}) {
      const target = String(to)
      const sources = legalSources(target)
      if (sources === undefined) return 0
      const requested = Array.isArray(from) ? from : [from]
      const allowed = requested.map(String).filter((state) => sources.includes(state))
      if (allowed.length === 0) return 0
      return runTransition(id, allowed, target, patch)
    },

    enqueueOutbox(record) {
      // 没有父会话就没有收件人。旧实现会把 undefined 写成 'undefined'，于是 outbox
      // 朝一个不存在的会话重试 10 次再判 dead —— 用户永远收不到结果，日志里还看不出
      // 是「没人可送」还是「送不进去」。这里直接不入队，返回 undefined。
      //
      // 为什么不写一行 parent_session = NULL 的 pending 行：投递侧（runtime.js 的
      // deliver）会对 NULL 调用 sessions.prompt(null, …)，必然抛错，然后照样退避到
      // dead。投递侧不在本次可改范围内，所以只能在写入口就把这条无主通知拦下来。
      const parent = parentKey(record?.parentSession)
      if (parent === null) return undefined
      const id = typeof record?.id === 'string' && record.id !== '' ? record.id : randomUUID()
      const at = now()
      sql.insertOutbox.run(
        id,
        String(record.ticketId),
        parent,
        String(record.body),
        typeof record.nextAt === 'number' ? record.nextAt : at,
        at,
        at,
      )
      return id
    },

    dueOutbox(at, limit = 20) {
      return sql.dueOutbox.all(at, limit).map(plain)
    },

    getOutbox(id) {
      return plain(sql.getOutbox.get(String(id)))
    },

    markOutboxSent(id) {
      sql.markOutboxSent.run(now(), String(id))
    },

    markOutboxRetry(id, nextAt, error) {
      sql.markOutboxRetry.run(nextAt, error ?? null, now(), String(id))
    },

    markOutboxDead(id, error) {
      sql.markOutboxDead.run(error ?? null, now(), String(id))
    },

    close() {
      try {
        db.close()
      } catch {
        // 关闭失败没有补救手段，也不值得在退出路径上抛错。
      }
    },
  }
}

/**
 * 内存实现 —— 接口与 sqlite 版**逐字相同**，只是不落盘。
 *
 * 刻意不合并成「一个实现 + 可选持久化」：两者的查询语义（排序、`next_at` 比较）
 * 一模一样，但写在一起会让每个方法都多一个 `if (durable)`，而这段代码是崩溃恢复
 * 的关键路径，能少一个分支就少一个。
 *
 * @returns 实现了本模块接口的对象。
 */
function openMemoryStore() {
  /** @type {Map<string, object>} */
  const tickets = new Map()
  /** @type {Map<string, object>} */
  const outbox = new Map()
  const now = () => Date.now()

  const sortByCreated = (a, b) => a.created_at - b.created_at

  /**
   * 内存版的受守卫迁移 —— 语义与 sqlite 版逐字一致：来源不匹配、目标非法、票不存在，
   * 一律返回 0 且**一个字段都不改**（尤其不能顺手把 status 改了）。
   *
   * @returns 0 或 1。
   */
  const applyTransition = (row, to, sources, patch) => {
    if (row === undefined || !sources.includes(row.status)) return 0
    const at = now()
    row.status = to
    row.updated_at = at
    if (Object.hasOwn(patch, 'result')) row.result = patch.result ?? null
    if (Object.hasOwn(patch, 'error')) row.error = patch.error ?? null
    if (Object.hasOwn(patch, 'workerSession')) row.worker_session = patch.workerSession ?? null
    if (Object.hasOwn(patch, 'startedAt')) row.started_at = patch.startedAt ?? null
    if (Object.hasOwn(patch, 'finishedAt')) row.finished_at = patch.finishedAt ?? null
    if (patch.bumpAttempts === true) row.attempts += 1
    return 1
  }

  /** 与 sqlite 版同名的来源收窄逻辑，避免两实现各写一套。 */
  const sourcesFor = (to, from) => {
    const sources = legalSources(String(to))
    if (sources === undefined) return undefined
    const requested = Array.isArray(from) ? from : [from]
    const allowed = requested.map(String).filter((state) => sources.includes(state))
    return allowed.length === 0 ? undefined : allowed
  }

  return {
    durable: false,
    file: null,

    createTicket(record) {
      const id = typeof record?.id === 'string' && record.id !== '' ? record.id : randomUUID()
      const at = now()
      tickets.set(id, {
        id,
        parent_session: parentKey(record?.parentSession),
        parent_request: record.parentRequest ?? null,
        worker_session: null,
        title: String(record.title),
        brief: String(record.brief),
        worker: String(record.worker ?? 'subagent'),
        thread: threadKey(record?.thread),
        status: 'queued',
        result: null,
        error: null,
        attempts: 0,
        created_at: at,
        updated_at: at,
        started_at: null,
        finished_at: null,
      })
      return id
    },

    getTicket(id) {
      const row = tickets.get(String(id))
      return row === undefined ? undefined : { ...row }
    },

    listByParent(parentSession) {
      // 与 sqlite 版一致：无父会话不是「查一个叫 undefined 的字符串」。
      const parent = parentKey(parentSession)
      if (parent === null) return []
      return [...tickets.values()]
        .filter((row) => row.parent_session === parent)
        .sort((a, b) => b.created_at - a.created_at)
        .map((row) => ({ ...row }))
    },

    latestByThread(parentSession, thread) {
      // 与 sqlite 版一致：无父会话/无主题都直接返回 undefined，绝不拿 'undefined' 去比。
      const parent = parentKey(parentSession)
      const topic = threadKey(thread)
      if (parent === null || topic === null) return undefined
      const rows = [...tickets.values()]
        .filter((row) => row.parent_session === parent && row.thread === topic)
        .sort((a, b) => b.created_at - a.created_at)
      const row = rows[rows.length - 1]
      return row === undefined ? undefined : { ...row }
    },

    listByStatus(status) {
      return [...tickets.values()]
        .filter((row) => row.status === String(status))
        .sort(sortByCreated)
        .map((row) => ({ ...row }))
    },

    listAll(limit = 200) {
      return [...tickets.values()]
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, limit)
        .map((row) => ({ ...row }))
    },

    nextQueued() {
      const row = [...tickets.values()].filter((it) => it.status === 'queued').sort(sortByCreated)[0]
      return row === undefined ? undefined : { ...row }
    },

    countRunning(parentSession) {
      const running = [...tickets.values()].filter((row) => row.status === 'running')
      if (parentSession === undefined) return running.length
      // 与 sqlite 版同一口径：先 parentKey 归一，无父就是 0（不把 null 变成 'null'
      // 去比一个永远不存在的字符串）。
      const parent = parentKey(parentSession)
      if (parent === null) return 0
      return running.filter((row) => row.parent_session === parent).length
    },

    markRunning(id, workerSession) {
      const at = now()
      return applyTransition(tickets.get(String(id)), 'running', STATUS_SOURCES.running, {
        workerSession,
        startedAt: at,
        bumpAttempts: true,
      })
    },

    markSucceeded(id, result) {
      const at = now()
      return applyTransition(tickets.get(String(id)), 'succeeded', STATUS_SOURCES.succeeded, {
        result,
        finishedAt: at,
      })
    },

    markFailed(id, error) {
      const at = now()
      return applyTransition(tickets.get(String(id)), 'failed', STATUS_SOURCES.failed, {
        error,
        finishedAt: at,
      })
    },

    markQueued(id) {
      return applyTransition(tickets.get(String(id)), 'queued', STATUS_SOURCES.queued, {})
    },

    setStatus(id, status) {
      const target = String(status)
      const sources = legalSources(target)
      if (sources === undefined) return 0
      return applyTransition(tickets.get(String(id)), target, sources, {})
    },

    transition(id, from, to, patch = {}) {
      const target = String(to)
      const sources = sourcesFor(target, from)
      if (sources === undefined) return 0
      return applyTransition(tickets.get(String(id)), target, sources, patch)
    },

    enqueueOutbox(record) {
      // 与 sqlite 版一致：没有父会话就没有收件人，不造一条注定投不出去的行。
      const parent = parentKey(record?.parentSession)
      if (parent === null) return undefined
      const id = typeof record?.id === 'string' && record.id !== '' ? record.id : randomUUID()
      const at = now()
      outbox.set(id, {
        id,
        ticket_id: String(record.ticketId),
        parent_session: parent,
        body: String(record.body),
        state: 'pending',
        attempts: 0,
        next_at: typeof record.nextAt === 'number' ? record.nextAt : at,
        last_error: null,
        created_at: at,
        updated_at: at,
      })
      return id
    },

    dueOutbox(at, limit = 20) {
      return [...outbox.values()]
        .filter((row) => row.state === 'pending' && row.next_at <= at)
        .sort((a, b) => a.next_at - b.next_at)
        .slice(0, limit)
        .map((row) => ({ ...row }))
    },

    getOutbox(id) {
      const row = outbox.get(String(id))
      return row === undefined ? undefined : { ...row }
    },

    markOutboxSent(id) {
      const row = outbox.get(String(id))
      if (row === undefined) return
      row.state = 'sent'
      row.updated_at = now()
    },

    markOutboxRetry(id, nextAt, error) {
      const row = outbox.get(String(id))
      if (row === undefined) return
      row.attempts += 1
      row.next_at = nextAt
      row.last_error = error ?? null
      row.updated_at = now()
    },

    markOutboxDead(id, error) {
      const row = outbox.get(String(id))
      if (row === undefined) return
      row.state = 'dead'
      row.attempts += 1
      row.last_error = error ?? null
      row.updated_at = now()
    },

    close() {
      tickets.clear()
      outbox.clear()
    },
  }
}

/**
 * 打开工单库 —— **本函数永不抛错**。
 *
 * @param options - `{ dir?: string, logger?, warn? }`。
 * @returns `{ store, durable }`；`store` 一定可用。
 */
export function openStore(options = {}) {
  const dir = resolveStateDir(options.dir)
  const warn = typeof options.warn === 'function' ? options.warn : () => {}

  try {
    const store = openSqliteStore({ dir })
    // `file` 必须一起交上去：调用方要拿它打日志、也要在「为什么没持久化」的
    // 告警里指路。早先漏了这一个字段，日志打成 `ticket store ready at undefined`，
    // 排查时看不出工单究竟落在哪个目录。
    return { store, durable: true, file: store.file ?? null }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // 这条 warn 必须说清「功能全在、只是重启即失忆」，否则用户会以为插件坏了。
    warn(
      `sqlite unavailable (${reason}) — tickets fall back to in-memory storage, ` +
        'so they will not survive a restart',
    )
    return { store: openMemoryStore(), durable: false, file: null }
  }
}

/**
 * 启动恢复：把上次进程遗留的中间状态推到确定的终态。
 *
 * **这是整个 Phase 2 最要紧的一段**，因为它是唯一无法靠「正常流程」覆盖的路径：
 * 用户 ⌘Q 的时候，库里一定躺着若干 `running` 与若干 `queued`。不处理它们，看板就会
 * 永远显示「运行中」，而用户永远等不到结果。
 *
 * 三段判断：
 *
 *   1. `running` 且子会话还活着 → 保持 `running`（宿主会继续跑并通知）。
 *      `running` 但子会话没了 → `failed`，原因写 `session lost on restart`。
 *      `running` 但根本没记子会话 id → 同样 `failed`，原因写
 *      `... no child session was recorded`。
 *      查不到（`listChildren` 抛错）→ `orphaned`，**不猜**。
 *   2. 刚被标成终态的工单 → 各排一条 outbox 通知，让用户知道结果。
 *   3. `queued` → 什么都不用做，调度器启动后自然会捞。
 *
 * @param store - `openStore()` 返回的 store。
 * @param options - `{ listChildren, now? }`；`listChildren(parentSession)` 返回子会话 id 数组。
 * @returns `{ kept, lost, orphaned, requeued, notified }` 的统计。
 */
export async function recoverOnBoot(store, options = {}) {
  const listChildren = options.listChildren
  const stats = { kept: 0, lost: 0, orphaned: 0, requeued: 0, notified: 0 }

  /**
   * 补一条「结果通知」到 outbox —— 由所有「本次把票从 running 推到终态」的分支共用。
   *
   * 抽出来的原因就是缺陷 B12：早先三条终态路径里有一条（没记子会话 id）在 `markFailed`
   * 之后直接 `continue`，把这段绕过去了，于是那类工单永远收不到任何说明。
   *
   * `notified` 只统计**真入队**的那条：父会话为 NULL 时 enqueueOutbox 返回 undefined
   * （没有收件人），这时如实不计数，而不是报一个「通知了但实际没发」的数字。
   */
  const notifyOutbox = (ticket, body) => {
    const notified = store.enqueueOutbox({
      ticketId: ticket.id,
      parentSession: ticket.parent_session,
      body,
    })
    if (notified !== undefined) stats.notified += 1
  }

  const running = store.listByStatus('running')
  for (const ticket of running) {
    const worker = ticket.worker_session
    if (typeof worker !== 'string' || worker === '') {
      // 恰好死在「已标 running 但子会话 id 还没写回」的那一瞬。诚实标 failed。
      // 标完**不能** `continue` 走人：这条票同样是从「运行中」掉进终态，宿主的完成
      // 通知随进程一起没了，必须和下面两条终态路径一样补一条（缺陷 B12）。
      store.markFailed(ticket.id, 'ticket was marked running but no child session was recorded')
      stats.lost += 1
      notifyOutbox(ticket, `工单「${ticket.title}」在重启时没有记录子会话 id，已标记为失败。`)
      continue
    }
    let alive = undefined
    // 父会话为 NULL 时**不调** listChildren：宿主拿到 null 大概率抛错，旧实现那正是
    // 「所有这类票一律判 orphaned」的来源。没有父会话本来也无从查起 —— 直接保留
    // alive === undefined，走下面的 orphaned 分支，诚实地写「不知道」。
    const parent = parentKey(ticket.parent_session)
    if (parent !== null && typeof listChildren === 'function') {
      try {
        const children = await listChildren(parent)
        if (Array.isArray(children)) {
          // `subagents.listChildren()` 交回来的是子代理记录（对象），不是裸 id 字符串 ——
          // 两种形状都认，否则每次重启都会把活着的工单误判成「丢失」。
          alive = children.some((child) =>
            typeof child === 'string'
              ? child === worker
              : child !== null && typeof child === 'object' && (child.id === worker || child.sessionId === worker),
          )
        }
      } catch {
        // 宿主还没就绪（或父会话已归档）—— 不猜，标 orphaned。
        alive = undefined
      }
    }
    if (alive === true) {
      stats.kept += 1
      continue
    }
    if (alive === false) {
      store.markFailed(ticket.id, 'session lost on restart')
      stats.lost += 1
    } else {
      store.setStatus(ticket.id, 'orphaned')
      stats.orphaned += 1
    }
    // 状态刚从「运行中」变成终态，用户不会收到宿主的完成通知（那个通知随进程一起
    // 没了），所以这里补一条。入队与计数统一走 notifyOutbox。
    notifyOutbox(
      ticket,
      alive === false
        ? `工单「${ticket.title}」在重启时丢失了正在运行的子会话，已标记为失败。`
        : `工单「${ticket.title}」在重启后无法确认结果，已标记为待确认。`,
    )
  }

  // `queued` 不需要迁移：调度器每次 pump 都会重新捞最老的 queued。
  for (const ticket of store.listByStatus('queued')) void ticket.id
  stats.requeued = store.listByStatus('queued').length

  return stats
}
