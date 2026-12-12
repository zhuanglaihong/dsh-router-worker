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
 * 文本字段归一：**丢弃 NUL 字节**（U+0000），其余原样。
 *
 * 为什么必须在这里做，而不是交给 sqlite：`node:sqlite` 把 JS 字符串绑定成 TEXT 时，
 * 各版本对 NUL 的处理并不一致 —— Node 24 的构包在首个 NUL 处**截断**（`'head\0tail'`
 * 读回来是 `'head'`），Node 26 则完整保留。同一份代码在 24 上悄悄丢掉 brief 的后半段、
 * 在 26 上完好无损，是那种「本机能过、CI 全红」的差异，也是真实的数据损坏路径：
 * 工单的任务书从中间被截断，worker 却照常执行前半段。
 *
 * 选择「丢弃」而不是「拒绝」：store 的既有不变量是「任何写入都不抛」（id、状态给垃圾
 * 也只返回 0 / undefined），抛错会推翻 ticket_create「工单照常入队」的承诺；而 NUL 在
 * 文本里没有任何语义，丢掉它既不改变可读内容，也不会像截断那样把后面的正文一起吞掉。
 *
 * @param value - 任意值（与原来 `String(...)` 的口径一致，非字符串先转成字符串）。
 * @returns 去掉 NUL 之后的字符串。
 */
function textValue(value) {
  const text = String(value)
  return text.includes('\u0000') ? text.replaceAll('\u0000', '') : text
}

/**
 * 线程摘要的线程名归一：去掉首尾空白，空白串视为没给。
 *
 * 不复用上面的 `threadKey()`：那个是 ticket 表的语义（原样存，`'  '` 也算一个
 * thread），而摘要的键要与 `ticket_create` 的线程名对齐 —— 两边都 trim 之后，
 * 「协调者写摘要时多打了一个空格」不会变成一条永远读不到的孤儿摘要。
 */
function briefTopic(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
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

/**
 * 笔记表 —— 把「任务状态」写到上下文之外，需要时再读回来。
 *
 * 与 ticket / outbox 一样按 `parent_session` 归属，但语义完全不同：工单是**动作**
 * （有人在跑、结果要投递），笔记是**备忘**（一段文字 + 一个 key，没有任何状态机）。
 * 所以它不需要 attempts / next_at 之类的字段，也不需要来源守卫。
 *
 * `key` 是 SQLite 的关键字。SQLite 允许它在多数位置裸用，但这里**一律加引号** ——
 * 换解析器或换到别的引擎时，裸关键字是最先炸的那种写法。
 *
 * `parent_session` 同样刻意可空（口径与 ticket 一致），但本模块的写入方法**不接受**
 * 无父会话：没有会话就没有「谁的笔记」，写一个查不回来的孤儿行只会让 `note_read`
 * 永远看不到它。读侧遇到无父会话一律返回空。
 *
 * 迁移方式就是 `CREATE TABLE IF NOT EXISTS`：这是**新表**，老库里根本没有它，不存在
 * 「旧列 → 新列」要搬的数据（与 `ensureThreadColumn` 那种补列场景不同）。反过来说，
 * 老库升级时这一句与建新库时走的完全是同一条路径，不会出现半旧结构。
 */
const NOTE_DDL = `CREATE TABLE IF NOT EXISTS note (
     id             TEXT PRIMARY KEY,
     parent_session TEXT,
     "key"          TEXT NOT NULL,
     body           TEXT NOT NULL,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL
   )`

/**
 * 笔记索引：`(parent_session, "key")` 唯一。
 *
 * **必须唯一**，两个理由：
 *   1. `upsertNote()` 用 `ON CONFLICT(parent_session, "key")` 覆盖写入 —— SQLite 要求
 *      冲突目标对应一条唯一索引，否则整条语句直接报错；
 *   2. 「同 key 覆盖、不产生重复行」这条承诺由**库**来保证，而不是靠调用方每次都记得
 *      先查再写（那中间有一段可被并发插队的窗口）。
 */
const NOTE_INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS note_by_parent_key ON note (parent_session, "key")`,
  /**
   * 列表查询的排序索引：`listNotes()` 是
   * `WHERE parent_session = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`。
   * 只有 `(parent_session, "key")` 那一支时，sqlite 得把该父会话的所有笔记都翻出来
   * 再排序（笔记攒到几百条就是每次列表都全表扫描 + 排序）。补上
   * `(parent_session, updated_at DESC)` 后，过滤 + 主排序都能走索引，剩下的只是
   * 同毫秒内的 rowid 兜底排序。
   *
   * 注意：**不是唯一索引**，也不进 SCHEMA —— 既存库要补，走
   * `ensureNoteUpdatedIndex()`（同名但列不对的索引要被替换）。
   */
  `CREATE INDEX IF NOT EXISTS note_by_parent_updated ON note (parent_session, updated_at DESC)`,
]

/**
 * 线程交接摘要（thread brief）—— 同一条 thread 里「上一段工作留下的状态」。
 *
 * 为什么需要一张独立的表，而不是再往 `note` 里塞几个 key：线程摘要的**形状是固定的**
 * （goal / decided / changed / todo / evidence），读写两侧都要按字段取，`note` 的
 * 「key + 一段自由文本」表达不了；而且它由**复用路径**机器消费（见
 * `ticket-create.mjs` 的投递前缀），字段一旦自由化，那段渲染就没法稳定。
 *
 * `thread` 与 `parent_session` 一起构成归属：线程短名只在父会话内有意义，两个协调者
 * 都用 `status` 当线程名是完全正常的，不能互相覆盖。
 *
 * 迁移方式同样是 `CREATE TABLE IF NOT EXISTS`：新表，老库里没有，不存在补列。
 */
const THREAD_BRIEF_DDL = `CREATE TABLE IF NOT EXISTS thread_brief (
     id             TEXT PRIMARY KEY,
     parent_session TEXT,
     thread         TEXT NOT NULL,
     goal           TEXT NOT NULL DEFAULT '',
     decided        TEXT NOT NULL DEFAULT '',
     changed        TEXT NOT NULL DEFAULT '',
     todo           TEXT NOT NULL DEFAULT '',
     evidence       TEXT NOT NULL DEFAULT '',
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL
   )`

/**
 * 线程摘要的索引：`(parent_session, thread)` 唯一 —— 与 `note` 同一套理由
 * （`ON CONFLICT` 需要它；「同线程只有一条摘要」由库保证）。
 *
 * 与 note 一样**不**在 SCHEMA 里建，交给 `ensureUniqueThreadBriefIndex()`：万一将来
 * 有人先用同名非唯一索引建过库，`CREATE UNIQUE INDEX IF NOT EXISTS` 会静默跳过，
 * 留下一个让 upsert 永久失败的库。
 */
const THREAD_BRIEF_INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS thread_brief_by_parent_thread ON thread_brief (parent_session, thread)`,
  `CREATE INDEX IF NOT EXISTS thread_brief_by_parent_updated ON thread_brief (parent_session, updated_at DESC)`,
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
  NOTE_DDL,
  // 注意：`note` 的唯一索引**不**在这里建 —— 见 `ensureUniqueNoteIndex()`。
  // `CREATE UNIQUE INDEX IF NOT EXISTS` 遇到同名非唯一索引会静默跳过，留下一个
  // 让 `ON CONFLICT` 失效的库。必须先校验再决定重建。
  THREAD_BRIEF_DDL,
  // 同上：唯一索引由 `ensureUniqueThreadBriefIndex()` 校验后建。
]

/**
 * 确保 `note_by_parent_key` 是**唯一**索引，且正好建在 `(parent_session, key)` 上。
 *
 * 为什么不能只写一条 `CREATE UNIQUE INDEX IF NOT EXISTS`：早期版本曾经用同名但
 * **非唯一**的索引建过库，`IF NOT EXISTS` 见到同名索引就静默跳过，库最终留着非
 * 唯一索引。随后 `upsertNote()` 的 `ON CONFLICT(parent_session, "key")` 找不到可
 * 对应的唯一约束，整条语句抛错，`openStore()` 把整个 store 降级成内存实现 ——
 * 历史工单从看板消失，只留一条 warn。
 *
 * 所以先读 `PRAGMA index_list` / `PRAGMA index_info`：同名、`unique=1`、列序也
 * 对得上才放行；否则先 `DROP INDEX IF EXISTS` 再重建。
 *
 * 重建前还要处理「非唯一索引期间可能写进来的重复行」：按 `updated_at` 最新（同
 * 毫秒再按 `rowid` 最大）保留一行、删掉旧的。这与 `upsertNote()`「同 key 覆盖、
 * 只留一行」的语义一致，保留的是最新正文，不会丢用户最后写的内容。
 *
 * @returns 是否真的重建了索引（用于测试与诊断）。
 */
function ensureUniqueNoteIndex(db) {
  return ensureUniqueIndex(db, {
    table: 'note',
    index: 'note_by_parent_key',
    columns: ['parent_session', 'key'],
    orderBy: 'updated_at DESC, rowid DESC',
  })
}

/**
 * 线程摘要表的同一套「校验 + 重建」迁移。
 *
 * 走的是与 note 完全相同的低层函数（`ensureUniqueIndex`），所以「同名非唯一索引 →
 * 静默跳过 → upsert 永久失败」那条坑在这里也一并躲掉了。新库上它只做一次 PRAGMA
 * 查询就返回 false。
 *
 * @returns 是否真的重建了索引（用于测试与诊断）。
 */
function ensureUniqueThreadBriefIndex(db) {
  return ensureUniqueIndex(db, {
    table: 'thread_brief',
    index: 'thread_brief_by_parent_thread',
    columns: ['parent_session', 'thread'],
    orderBy: 'updated_at DESC, rowid DESC',
  })
}

/**
 * 确保某张表上的某条索引存在、**唯一**、且正好建在给定列上。
 *
 * 这是 `ensureUniqueNoteIndex()` 与 `ensureUniqueThreadBriefIndex()` 共用的那一半：
 * 两处判断若各写一遍，改一处忘一处是迟早的事。`table` / `index` / `columns` 都来自
 * 本模块的常量（不是用户输入），所以可以拼进 SQL —— 标识符本来也无法参数绑定。
 *
 * @param db   - sqlite 句柄。
 * @param spec - `{ table, index, columns, orderBy }`；`orderBy` 用于去重时决定留哪一行。
 * @returns 是否真的重建了索引。
 */
function ensureUniqueIndex(db, spec) {
  const existing = db.prepare(`PRAGMA index_list(${spec.table})`).all()
    .find((row) => row.name === spec.index)
  if (existing !== undefined && Number(existing.unique) === 1) {
    const columns = db.prepare(`PRAGMA index_info(${spec.index})`).all()
      .sort((a, b) => Number(a.seqno) - Number(b.seqno))
      .map((row) => row.name)
    const same = columns.length === spec.columns.length && columns.every((name, at) => name === spec.columns[at])
    if (same) return false
  }
  db.exec(`DROP INDEX IF EXISTS ${spec.index}`)
  // 只有「曾被非唯一索引覆盖」的库才可能有重复行；新库/健康库这里是空操作。
  const partition = spec.columns.map((name) => `"${name}"`).join(', ')
  db.exec(
    `DELETE FROM ${spec.table} WHERE rowid NOT IN (
       SELECT rowid FROM (
         SELECT rowid, ROW_NUMBER() OVER (
           PARTITION BY ${partition} ORDER BY ${spec.orderBy}
         ) AS rn FROM ${spec.table}
       ) WHERE rn = 1
     )`,
  )
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${spec.index} ON ${spec.table} (${spec.columns.map((name) => `"${name}"`).join(', ')})`,
  )
  return true
}

/**
 * 确保 `note` 上有 `(parent_session, updated_at DESC)` 索引（`listNotes` 的排序查询）。
 *
 * 和 `ensureThreadColumn()` 一样是「既存库补一点结构、新库空跑」的幂等迁移：
 * 新库在 `SCHEMA` 之后由本函数建一次，老库同样由本函数补上，走的完全是同一条路径，
 * 不会出现「新库有、老库没有」的分叉。
 *
 * 为什么要先查 `PRAGMA index_list` 而不是直接 `CREATE INDEX IF NOT EXISTS`：
 * 同名索引若列不对（早期试验版本留下的），`IF NOT EXISTS` 会静默跳过，留下一个
 * 排序查询根本用不上的索引 —— 与 `ensureUniqueNoteIndex()` 踩过的是同一类坑。
 *
 * @returns 是否真的新建了索引（用于测试与诊断）。
 */
function ensureNoteUpdatedIndex(db) {
  const existing = db.prepare('PRAGMA index_list(note)').all()
    .find((row) => row.name === 'note_by_parent_updated')
  if (existing !== undefined) {
    const columns = db.prepare('PRAGMA index_info(note_by_parent_updated)').all()
      .sort((a, b) => Number(a.seqno) - Number(b.seqno))
      .map((row) => row.name)
    if (columns.length === 2 && columns[0] === 'parent_session' && columns[1] === 'updated_at') return false
    db.exec('DROP INDEX IF EXISTS note_by_parent_updated')
  }
  db.exec(NOTE_INDEXES[1])
  return true
}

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
 * 笔记 key 归一：**非空字符串**去掉首尾空白后保留，其余一律 `null`。
 *
 * 与 `parentKey` / `threadKey` 同一口径。key 是笔记的检索键，空白 key 读不回来、
 * 也没法用 `note_read(key)` 点名要它，所以写入口直接拒绝，而不是落一个像 key 的字符串。
 */
function noteKey(value) {
  if (typeof value !== 'string') return null
  const key = value.trim()
  return key === '' ? null : key
}

/** `listNotes()` 默认返回多少条；以及硬上限（防止一次调用把整库吐出来）。 */
const NOTE_LIST_DEFAULT_LIMIT = 20
const NOTE_LIST_MAX_LIMIT = 200

/** 列表里每条笔记最多展示多少个**字符**。 */
const NOTE_EXCERPT_CHARS = 200

/**
 * 归一 `listNotes()` 的条数：非法值退回默认，超上限夹到上限。
 *
 * 不直接信任调用方传进来的数字（模型可以给 `Infinity` / 负数 / 字符串），
 * 也不把非法值当成「全都要」—— 那等于给了一条一次拉全库的路。
 */
function noteLimit(limit) {
  if (!Number.isInteger(limit) || limit <= 0) return NOTE_LIST_DEFAULT_LIMIT
  return Math.min(limit, NOTE_LIST_MAX_LIMIT)
}

/**
 * 笔记列表行：**只给摘要**，不给全文。
 *
 * 为什么摘要按「字符」而不是按 `String#slice` 的 UTF-16 码元切：后者会把 emoji 与
 * 其它代理对劈成两个半个字符，读回来是乱码。`[...body]` 按码点展开，切在哪里都
 * 是一个完整的字符。
 *
 * `chars` 是全文长度 —— 让调用方一眼看出「这条摘要背后还有多少字」，据此决定要不
 * 要用 `getNote()` 取全文，而不是把 8000 字的正文全塞进列表里。
 */
function noteSummary(row) {
  const characters = [...String(row.body ?? '')]
  return {
    key: String(row.key),
    excerpt: characters.slice(0, NOTE_EXCERPT_CHARS).join(''),
    chars: characters.length,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/**
 * 内存实现里的笔记行 → 对外形状（剥掉内部的 `_seq`）。
 *
 * sqlite 版返回的行天然只有表里的列，内存版多一个 `_seq` 用于同毫秒的排序兜底；
 * 两者对外必须逐字相同，否则「同一段测试换个实现就跑不过」。
 */
function noteRow(row) {
  return {
    id: row.id,
    parent_session: row.parent_session,
    key: row.key,
    body: row.body,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/**
 * 线程摘要的五个正文字段，**顺序也固定** —— 工具层渲染投递前缀时按这个顺序出段
 * （goal → decided → changed → todo → evidence），两处必须一致。
 */
const BRIEF_FIELDS = ['goal', 'decided', 'changed', 'todo', 'evidence']

/**
 * 合并线程摘要的写入字段：**省略（或非字符串）= 保留原值**。
 *
 * 为什么不像 `note` 那样「整段替换」：线程摘要是分字段维护的，模型常常只更新
 * `todo`（又做完一项）或只补 `evidence`（测试数变了）。若每次都要求把另外四段原样
 * 再抄一遍，抄漏一段就等于**静默清空**了它 —— 这种损失在摘要里最难发现，因为
 * 读回来只是少了一节，看起来像「本来就没写」。
 *
 * 想显式清空某一节就传空字符串（`''` 是字符串，会被采用）。
 *
 * @param existing - 库里已有的行（可能 undefined）。
 * @param fields   - 调用方给的 `{ goal?, decided?, changed?, todo?, evidence? }`。
 * @returns 五段都齐的普通对象。
 */
function mergeBriefFields(existing, fields) {
  const merged = {}
  for (const name of BRIEF_FIELDS) {
    const provided = fields?.[name]
    merged[name] = typeof provided === 'string' ? provided : String(existing?.[name] ?? '')
  }
  return merged
}

/** 列表里 `goal` 最多展示多少个字符（goal 是「一句话」，超了基本是模型把整段塞进来了）。 */
const BRIEF_GOAL_EXCERPT_CHARS = 200

/**
 * 每个父会话最多留多少条线程摘要。
 *
 * 为什么要有上限：摘要跟着 `parent_session` 走，而一个长期使用的会话会开几十上百条
 * 线程；不设上限，`thread_brief` 会变成「谁都不会删、也没人读完」的长期记忆库。
 * 50 的依据是「一条线程对应一个持续在做的事」—— 超过 50 条仍活跃的线程，人类自己也
 * 盯不过来，更可能的情况是旧线程已经结束了。
 */
export const THREAD_BRIEF_MAX_PER_PARENT = 50

/**
 * 线程摘要的存活期：`updated_at` 超过这么久没动过，就在下一次写入时顺手清掉。
 *
 * 90 天：足以覆盖「一个季度里断断续续在推进」的项目，又不至于让半年前的一次
 * 交接摘要永远占着位置（那时它的 `todo` 几乎肯定已经过期，留着比删掉更危险）。
 */
export const THREAD_BRIEF_TTL_MS = 90 * 24 * 60 * 60 * 1000

/**
 * 执行一次「过期 + 限额」清理，返回被淘汰的 thread 名。
 *
 * 两套 store 共用这一段：`ops` 只提供四个原语（查过期、查最旧、计数、按名删），
 * 语义（先过期、再按 `updated_at` 从旧到新淘汰到剩 `THREAD_BRIEF_MAX_PER_PARENT` 条）
 * 只写一遍 —— 否则「换个实现就多删/少删几条」这种偏差只在用户机器上才暴露。
 *
 * @param ops - `{ stale(parent, before), oldest(parent, limit), count(parent), remove(parent, thread) }`。
 * @param parent - 已归一化的父会话 id。
 * @param at - 当前时刻（毫秒）。
 * @returns `{ expired, overflow }`，两者都是 thread 名数组。
 */
function pruneThreadBriefsFor(ops, parent, at) {
  const expired = ops.stale(parent, at - THREAD_BRIEF_TTL_MS)
  for (const thread of expired) ops.remove(parent, thread)
  const excess = ops.count(parent) - THREAD_BRIEF_MAX_PER_PARENT
  const overflow = excess > 0 ? ops.oldest(parent, excess) : []
  for (const thread of overflow) ops.remove(parent, thread)
  return { expired, overflow }
}

/**
 * 打日志但绝不因为日志本身出错而影响主流程。
 *
 * store 拿到的 `logger` 是宿主服务，形状不保证（测试里常常只给半个）；清理是附带的
 * 善后工作，它不能把一次成功的写入变成失败。
 */
function safeLog(log, level, message) {
  try {
    const write = log?.[level]
    if (typeof write === 'function') write.call(log, message)
  } catch {
    // 日志写不出去就算了 —— 主流程的结果比这条日志重要。
  }
}

/**
 * 把一次清理的结果说清楚：谁被淘汰、为什么（过期还是超限）、父会话前 8 位。
 *
 * 只在真删了东西时打一条 info。每次写入都打一条「清理了 0 条」会把日志淹掉，
 * 也会让人误以为出了什么事。
 */
function reportThreadBriefPrune(log, parent, pruned) {
  const evicted = [...pruned.expired, ...pruned.overflow]
  if (evicted.length === 0) return
  safeLog(
    log,
    'info',
    `thread brief pruned ${evicted.length} for ${parent.slice(0, 8)}: ` +
      `${evicted.join(', ')} (expired ${pruned.expired.length}, overflow ${pruned.overflow.length})`,
  )
}

/**
 * 线程摘要的列表行：`thread + goal + 时间`。
 *
 * 与 `noteSummary()` 同一个取向 —— 列表的用途是「我这条线程写过什么」，
 * 把五段正文一起吐出来，一次 `thread_brief_read()` 就会吃掉几千 token。
 */
function threadBriefSummary(row) {
  const goal = [...String(row.goal ?? '')]
  return {
    thread: String(row.thread),
    goal: goal.slice(0, BRIEF_GOAL_EXCERPT_CHARS).join(''),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/** 内存实现里的线程摘要行 → 对外形状（剥掉内部的 `_seq`）。 */
function threadBriefRow(row) {
  return {
    id: row.id,
    parent_session: row.parent_session,
    thread: row.thread,
    goal: row.goal,
    decided: row.decided,
    changed: row.changed,
    todo: row.todo,
    evidence: row.evidence,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/**
 * 初始化库结构：日志模式、schema、以及各条既存库迁移。
 *
 * 单独拆成函数是为了让调用方能用 try/catch 包住它 —— 这几步是唯一会因为「tickets.db 是
 * 垃圾内容」而抛的地方（垃圾文件在第一条 `db.exec` 就失败），捕获后关掉句柄再抛，才不
 * 泄漏 sqlite 连接。拆出来也避免把 700 行的查询体整体缩进一层。
 *
 * @param db - 已构造的 `DatabaseSync`。
 */
function initializeDatabase(db) {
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
  // 校验并（必要时）重建 note 的唯一索引 —— 同名非唯一索引会让 upsertNote 永久失败。
  ensureUniqueNoteIndex(db)
  // 既存库补「列表排序」索引（新库同样走这一条，保证两边结构一致）。
  ensureNoteUpdatedIndex(db)
  // 线程摘要：唯一索引校验 + 列表排序索引。两张表走同一套低层迁移，语义一一对应。
  ensureUniqueThreadBriefIndex(db)
  db.exec(THREAD_BRIEF_INDEXES[1])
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
  try {
    initializeDatabase(db)
  } catch (error) {
    // 建库/迁移失败必须**先关句柄再抛**：`new DatabaseSync()` 已经把文件打开了，抛错前
    // 不关就漏一个句柄到进程里。后果在 Windows 上是可观测的 —— 临时目录删不掉
    // （rmSync 报 EPERM，CI 的 windows job 就是这么红的）；在生产里则是每次启动遇到一个
    // 损坏的 tickets.db 就泄漏一个连接，直到进程退出。
    try {
      db.close()
    } catch {
      // 关不掉也不能掩盖原始错误：调用方要收到的是「为什么降级」。
    }
    throw error
  }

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
    // 复用判定专用：**只看已经挂上子会话的票**。
    // 派单/入队时当前这张票已经入库、`worker_session` 还是空的，用「最近一张」会被它
    // 自己挡住（恒不复用）—— 所以这里把空 worker_session 的行整类排除掉。
    latestReusableByThread: db.prepare(
      `SELECT * FROM ticket
        WHERE parent_session = ? AND thread = ?
          AND worker_session IS NOT NULL AND worker_session <> ''
        ORDER BY created_at DESC LIMIT 1`,
    ),
    listByStatus: db.prepare('SELECT * FROM ticket WHERE status = ? ORDER BY created_at ASC'),
    listAll: db.prepare('SELECT * FROM ticket ORDER BY created_at DESC LIMIT ?'),
    nextQueued: db.prepare(`SELECT * FROM ticket WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`),
    countRunning: db.prepare(`SELECT COUNT(*) AS n FROM ticket WHERE status = 'running'`),
    countRunningByParent: db.prepare(`SELECT COUNT(*) AS n FROM ticket WHERE status = 'running' AND parent_session = ?`),
    // 笔记：写入走 upsert（同 (父会话, key) 覆盖），读分「取一条全文」与「列摘要」两种。
    // `updated_at DESC, rowid DESC`：同毫秒内写下的两条也有稳定顺序（rowid 是插入序），
    // 否则列表顺序会随 sqlite 的执行计划漂移 —— 测试会间歇性失败，人也看不出规律。
    upsertNote: db.prepare(
      `INSERT INTO note (id, parent_session, "key", body, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(parent_session, "key") DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    ),
    getNote: db.prepare('SELECT * FROM note WHERE parent_session = ? AND "key" = ?'),
    listNotes: db.prepare(
      'SELECT * FROM note WHERE parent_session = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?',
    ),
    deleteNote: db.prepare('DELETE FROM note WHERE parent_session = ? AND "key" = ?'),
    // 线程摘要：一条线程只有一行，写入即整行覆盖（合并语义在 upsertThreadBrief 里做，
    // 这样 SQL 保持静态，两套实现也共用同一段「省略字段=保留原值」的判断）。
    upsertThreadBrief: db.prepare(
      `INSERT INTO thread_brief (id, parent_session, thread, goal, decided, changed, todo, evidence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(parent_session, thread) DO UPDATE SET
         goal = excluded.goal,
         decided = excluded.decided,
         changed = excluded.changed,
         todo = excluded.todo,
         evidence = excluded.evidence,
         updated_at = excluded.updated_at`,
    ),
    getThreadBrief: db.prepare('SELECT * FROM thread_brief WHERE parent_session = ? AND thread = ?'),
    listThreadBriefs: db.prepare(
      'SELECT * FROM thread_brief WHERE parent_session = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?',
    ),
    // 清理用的三条：先按存活期捞过期的，再按「旧 → 新」捞超限的。排序里带 rowid，
    // 好让同毫秒写入的两条也有确定的淘汰顺序（与列表的 rowid 兜底同一个理由）。
    staleThreadBriefs: db.prepare(
      'SELECT thread FROM thread_brief WHERE parent_session = ? AND updated_at < ? ORDER BY updated_at ASC, rowid ASC',
    ),
    oldestThreadBriefs: db.prepare(
      'SELECT thread FROM thread_brief WHERE parent_session = ? ORDER BY updated_at ASC, rowid ASC LIMIT ?',
    ),
    countThreadBriefs: db.prepare('SELECT COUNT(*) AS n FROM thread_brief WHERE parent_session = ?'),
    deleteThreadBrief: db.prepare('DELETE FROM thread_brief WHERE parent_session = ? AND thread = ?'),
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

  /** 清理线程摘要时打日志用；宿主不保证给了 logger，所以只取不校验。 */
  const log = options?.logger
  /** 线程摘要清理的四个原语（语义在 `pruneThreadBriefsFor()` 里，只写一遍）。 */
  const briefOps = {
    stale: (parent, before) => sql.staleThreadBriefs.all(parent, before).map((row) => row.thread),
    oldest: (parent, limit) => sql.oldestThreadBriefs.all(parent, limit).map((row) => row.thread),
    count: (parent) => Number(sql.countThreadBriefs.get(parent)?.n ?? 0),
    remove: (parent, thread) => sql.deleteThreadBrief.run(parent, thread),
  }

  const store = {
    durable: true,
    file,

    createTicket(record) {
      const id = typeof record?.id === 'string' && record.id !== '' ? record.id : randomUUID()
      const at = now()
      sql.insertTicket.run(
        id,
        parentKey(record?.parentSession),
        record.parentRequest ?? null,
        textValue(record.title),
        textValue(record.brief),
        textValue(record.worker ?? 'subagent'),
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

    /**
     * 取 (父会话, thread) 下**最近一张已经带上 `worker_session` 的票** —— thread 复用的
     * 判定依据（`latestByThread` 会在当前这张刚入库、还没派发的票上返回它自己，
     * 于是复用永远判不出来）。
     *
     * 无父会话、无 thread、或历史上没有挂上子会话的票时返回 undefined。
     */
    latestReusableByThread(parentSession, thread) {
      const parent = parentKey(parentSession)
      const topic = threadKey(thread)
      if (parent === null || topic === null) return undefined
      return plain(sql.latestReusableByThread.get(parent, topic))
    },

    listByStatus(status) {
      return sql.listByStatus.all(String(status)).map(plain)
    },

    listAll(limit = 200) {
      return sql.listAll.all(limit).map(plain)
    },

    /**
     * 写入/覆盖一条笔记。
     *
     * 同一个 `(父会话, key)` 永远只有一行：命中唯一索引就更新 `body` 与 `updated_at`，
     * `id` / `created_at` 保持首次写入的值（「这条笔记是什么时候开始存在的」比
     * 「上一次什么时候改的」更不容易被覆盖写破坏）。
     *
     * @param parentSession - 归属会话；无父会话时**不写**（写进去也读不回来）。
     * @param key           - 笔记键；空白键不写。
     * @param body          - 正文，原样保存（长度上限由工具层负责）。
     * @returns 写入后的整行（含全文），或 undefined（参数被拒）。
     */
    upsertNote(parentSession, key, body) {
      const parent = parentKey(parentSession)
      const name = noteKey(key)
      if (parent === null || name === null) return undefined
      const at = now()
      const text = textValue(typeof body === 'string' ? body : (body ?? ''))
      sql.upsertNote.run(randomUUID(), parent, name, text, at, at)
      return plain(sql.getNote.get(parent, name))
    },

    /** 取一条笔记的**全文**；不存在（或参数为空）返回 undefined。 */
    getNote(parentSession, key) {
      const parent = parentKey(parentSession)
      const name = noteKey(key)
      if (parent === null || name === null) return undefined
      return plain(sql.getNote.get(parent, name))
    },

    /**
     * 列某个会话的笔记摘要，按 `updated_at` 倒序（最近改过的在前）。
     *
     * 只给 `key + excerpt + chars + 时间`：列表的用途是「我写过哪些笔记」，
     * 把全文一起吐出来会让一次 `note_read()` 烧掉几千 token —— 那正是本功能要避免的。
     */
    listNotes(parentSession, limit) {
      const parent = parentKey(parentSession)
      if (parent === null) return []
      return sql.listNotes.all(parent, noteLimit(limit)).map(noteSummary)
    },

    /**
     * 删除一条笔记。
     * @returns 真正删掉的行数（0 = 本来就没有，或参数为空）。
     */
    deleteNote(parentSession, key) {
      const parent = parentKey(parentSession)
      const name = noteKey(key)
      if (parent === null || name === null) return 0
      return Number(sql.deleteNote.run(parent, name).changes ?? 0)
    },

    /**
     * 写入/覆盖一条**线程交接摘要**。
     *
     * 同一 `(父会话, thread)` 永远只有一行；覆盖时 `id` / `created_at` 保持首次写入
     * 的值（与 `upsertNote()` 同一口径：「这条摘要从什么时候开始存在」不该被一次
     * 局部更新改写）。
     *
     * 字段合并规则见 `mergeBriefFields()`：**省略 = 保留原值**，空串 = 清空该节。
     *
     * @param parentSession - 归属会话；无父会话时不写（写进去也读不回来）。
     * @param thread        - 线程短名；空白不写。
     * @param fields        - `{ goal?, decided?, changed?, todo?, evidence? }`。
     * @returns 写入后的整行，或 undefined（参数被拒）。
     */
    upsertThreadBrief(parentSession, thread, fields) {
      const parent = parentKey(parentSession)
      const topic = briefTopic(thread)
      if (parent === null || topic === null) return undefined
      const existing = plain(sql.getThreadBrief.get(parent, topic))
      const merged = mergeBriefFields(existing, fields)
      const at = now()
      sql.upsertThreadBrief.run(
        randomUUID(),
        parent,
        topic,
        merged.goal,
        merged.decided,
        merged.changed,
        merged.todo,
        merged.evidence,
        at,
        at,
      )
      // 清理只挂在**写路径**上（读必须无副作用）：先落库，再顺手淘汰过期的与本会话
      // 超限的摘要。清理失败不影响这次写入 —— 见 `pruneAfterBriefWrite()`。
      store.pruneAfterBriefWrite(parent)
      return plain(sql.getThreadBrief.get(parent, topic))
    },

    /**
     * 写入后的善后（内部用）：跑一次清理，并把「删了什么」说清楚。
     *
     * 关键点是它**吞掉自己的异常**：摘要已经存进去了，清理是附带工作 —— 让一次删旧
     * 数据时的失败把刚写成功的交接摘要变成「写入失败」，是最坏的一种取舍。失败只留
     * 一条 warn（parent 前 8 位 + 原因），不做重试（下次写入会再顺手清一遍）。
     */
    pruneAfterBriefWrite(parent) {
      try {
        reportThreadBriefPrune(log, parent, store.pruneThreadBriefs(parent))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        safeLog(log, 'warn', `thread brief prune failed for ${parent.slice(0, 8)}: ${reason}`)
      }
    },

    /**
     * 清掉一个父会话下**过期或超限**的线程摘要（只清这一个会话，绝不跨会话）。
     *
     * 平时由 `upsertThreadBrief()` 在写成功后自动调用；单独暴露出来是为了让测试
     * （以及将来的「手动整理」入口）能直接触发，而不必先构造一次写入。
     *
     * @returns `{ expired, overflow }`：被删掉的 thread 名。
     */
    pruneThreadBriefs(parentSession, at = now()) {
      const parent = parentKey(parentSession)
      if (parent === null) return { expired: [], overflow: [] }
      return pruneThreadBriefsFor(briefOps, parent, at)
    },

    /** 取一条线程摘要（五个字段 + 时间）；不存在（或参数为空）返回 undefined。 */
    getThreadBrief(parentSession, thread) {
      const parent = parentKey(parentSession)
      const topic = briefTopic(thread)
      if (parent === null || topic === null) return undefined
      return plain(sql.getThreadBrief.get(parent, topic))
    },

    /**
     * 列某个会话下所有线程摘要的**摘要**（thread + goal + 时间），按 `updated_at` 倒序。
     *
     * 排序口径与 `listNotes()` 完全一致（含同毫秒的 rowid 兜底），这样两个列表在前端
     * 或以同样的测试断言时表现一致。
     */
    listThreadBriefs(parentSession, limit) {
      const parent = parentKey(parentSession)
      if (parent === null) return []
      return sql.listThreadBriefs.all(parent, noteLimit(limit)).map(threadBriefSummary)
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
        textValue(record.body),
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

  return store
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
function openMemoryStore(options = {}) {
  /** @type {Map<string, object>} */
  const tickets = new Map()
  /** @type {Map<string, object>} */
  const outbox = new Map()
  /** @type {Map<string, object>} 键是 `${parent}\u0000${key}`，与 sqlite 的唯一索引同义。 */
  const notes = new Map()
  /** 插入序号：仅在**首次插入**时递增，作为同毫秒写入的排序兜底（对齐 sqlite 的 rowid）。 */
  let noteSeq = 0
  /** @type {Map<string, object>} 线程摘要，键同 `notes`：`${parent}\u0000${thread}`。 */
  const briefs = new Map()
  /** 同 `noteSeq`，给线程摘要列表做同毫秒排序兜底。 */
  let briefSeq = 0
  const now = () => Date.now()
  /** 清理时打日志用（与 sqlite 版同一取向：宿主给什么用什么）。 */
  const log = options?.logger
  /** 一个父会话下的摘要行，按「旧 → 新」排（`_seq` 兜底同毫秒）。 */
  const briefRowsOldestFirst = (parent) =>
    [...briefs.values()]
      .filter((row) => row.parent_session === parent)
      .sort((a, b) => a.updated_at - b.updated_at || a._seq - b._seq)
  /** 线程摘要清理的四个原语 —— 与 sqlite 版同名同义，语义共享 `pruneThreadBriefsFor()`。 */
  const briefOps = {
    stale: (parent, before) => briefRowsOldestFirst(parent).filter((row) => row.updated_at < before).map((row) => row.thread),
    oldest: (parent, limit) => briefRowsOldestFirst(parent).slice(0, limit).map((row) => row.thread),
    count: (parent) => briefRowsOldestFirst(parent).length,
    remove: (parent, thread) => briefs.delete(`${parent}\u0000${thread}`),
  }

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

  const store = {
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
        title: textValue(record.title),
        brief: textValue(record.brief),
        worker: textValue(record.worker ?? 'subagent'),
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
      // 倒序后第一个才是「最近一张」（早先取的是 rows[rows.length - 1]，那是**最旧**一张，
      // 与 sqlite 的 ORDER BY … DESC LIMIT 1 语义相反）。
      const row = rows[0]
      return row === undefined ? undefined : { ...row }
    },

    /** 与 sqlite 版逐字同义：只返回挂上了 `worker_session` 的最近一张票。 */
    latestReusableByThread(parentSession, thread) {
      const parent = parentKey(parentSession)
      const topic = threadKey(thread)
      if (parent === null || topic === null) return undefined
      const row = [...tickets.values()]
        .filter(
          (entry) =>
            entry.parent_session === parent &&
            entry.thread === topic &&
            typeof entry.worker_session === 'string' &&
            entry.worker_session !== '',
        )
        .sort((a, b) => b.created_at - a.created_at)[0]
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

    /**
     * 写入/覆盖一条笔记 —— 语义与 sqlite 版逐字一致。
     *
     * Map 的键把 `parent` 与 `key` 拼在一起（中间用 NUL 分隔，任何正常输入里都不会
     * 出现），等价于 sqlite 的 `(parent_session, "key")` 唯一索引：同键覆盖，不新增行。
     * 覆盖时 `id` / `created_at` / `_seq` 都不动，只改 `body` 与 `updated_at` ——
     * 与 sqlite 的 upsert（`DO UPDATE SET body, updated_at`）保持同一形状。
     */
    upsertNote(parentSession, key, body) {
      const parent = parentKey(parentSession)
      const name = noteKey(key)
      if (parent === null || name === null) return undefined
      const at = now()
      const text = textValue(typeof body === 'string' ? body : (body ?? ''))
      const mapKey = `${parent}\u0000${name}`
      const existing = notes.get(mapKey)
      if (existing !== undefined) {
        existing.body = text
        existing.updated_at = at
        return noteRow(existing)
      }
      const row = {
        id: randomUUID(),
        parent_session: parent,
        key: name,
        body: text,
        created_at: at,
        updated_at: at,
        _seq: (noteSeq += 1),
      }
      notes.set(mapKey, row)
      return noteRow(row)
    },

    getNote(parentSession, key) {
      const parent = parentKey(parentSession)
      const name = noteKey(key)
      if (parent === null || name === null) return undefined
      const row = notes.get(`${parent}\u0000${name}`)
      return row === undefined ? undefined : noteRow(row)
    },

    listNotes(parentSession, limit) {
      const parent = parentKey(parentSession)
      if (parent === null) return []
      return [...notes.values()]
        .filter((row) => row.parent_session === parent)
        .sort((a, b) => b.updated_at - a.updated_at || b._seq - a._seq)
        .slice(0, noteLimit(limit))
        .map(noteSummary)
    },

    deleteNote(parentSession, key) {
      const parent = parentKey(parentSession)
      const name = noteKey(key)
      if (parent === null || name === null) return 0
      return notes.delete(`${parent}\u0000${name}`) ? 1 : 0
    },

    /**
     * 写入/覆盖一条线程摘要 —— 语义与 sqlite 版逐字一致（省略字段保留原值、
     * `id` / `created_at` / `_seq` 不动、只改五段正文与 `updated_at`）。
     */
    upsertThreadBrief(parentSession, thread, fields) {
      const parent = parentKey(parentSession)
      const topic = briefTopic(thread)
      if (parent === null || topic === null) return undefined
      const mapKey = `${parent}\u0000${topic}`
      const existing = briefs.get(mapKey)
      const merged = mergeBriefFields(existing, fields)
      const at = now()
      if (existing !== undefined) {
        Object.assign(existing, merged, { updated_at: at })
        store.pruneAfterBriefWrite(parent)
        return threadBriefRow(existing)
      }
      const row = {
        id: randomUUID(),
        parent_session: parent,
        thread: topic,
        ...merged,
        created_at: at,
        updated_at: at,
        _seq: (briefSeq += 1),
      }
      briefs.set(mapKey, row)
      store.pruneAfterBriefWrite(parent)
      return threadBriefRow(row)
    },

    /**
     * 清掉一个父会话下**过期或超限**的线程摘要（只清这一个会话，绝不跨会话）。
     *
     * 与 sqlite 版同签名同语义：平时由写入触发，单独暴露给测试与将来的手动整理入口。
     *
     * @returns `{ expired, overflow }`：被删掉的 thread 名。
     */
    pruneThreadBriefs(parentSession, at = now()) {
      const parent = parentKey(parentSession)
      if (parent === null) return { expired: [], overflow: [] }
      return pruneThreadBriefsFor(briefOps, parent, at)
    },

    /**
     * 写入后的善后（内部用）：跑一次清理，并把「删了什么」说清楚。
     *
     * 关键点是它**吞掉自己的异常**：摘要已经存进去了，清理是附带工作 —— 让一次删旧
     * 数据时的失败把刚写成功的交接摘要变成「写入失败」，是最坏的一种取舍。失败只留
     * 一条 warn（parent 前 8 位 + 原因），不做重试（下次写入会再顺手清一遍）。
     */
    pruneAfterBriefWrite(parent) {
      try {
        reportThreadBriefPrune(log, parent, store.pruneThreadBriefs(parent))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        safeLog(log, 'warn', `thread brief prune failed for ${parent.slice(0, 8)}: ${reason}`)
      }
    },

    getThreadBrief(parentSession, thread) {
      const parent = parentKey(parentSession)
      const topic = briefTopic(thread)
      if (parent === null || topic === null) return undefined
      const row = briefs.get(`${parent}\u0000${topic}`)
      return row === undefined ? undefined : threadBriefRow(row)
    },

    listThreadBriefs(parentSession, limit) {
      const parent = parentKey(parentSession)
      if (parent === null) return []
      return [...briefs.values()]
        .filter((row) => row.parent_session === parent)
        .sort((a, b) => b.updated_at - a.updated_at || b._seq - a._seq)
        .slice(0, noteLimit(limit))
        .map(threadBriefSummary)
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
        body: textValue(record.body),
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
      notes.clear()
      briefs.clear()
    },
  }

  return store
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
    const store = openSqliteStore({ dir, logger: options.logger })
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
    return { store: openMemoryStore({ logger: options.logger }), durable: false, file: null }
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
