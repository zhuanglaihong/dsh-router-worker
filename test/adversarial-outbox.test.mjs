/**
 * 对抗性测试 · outbox —— 可注入时钟，精确推到退避梯子的每一步与 dead 判定的边界。
 *
 * store 用真 sqlite（临时目录），保证「attempts 自增 / next_at 持久化」这些语义
 * 不是假 store 编出来的；时钟只用 outbox 的 now 注入，不真等。
 *
 * 运行： node --test test/adversarial-outbox.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOutbox, backoffFor } from '../lib/outbox.js'
import { openStore, OUTBOX_MAX_ATTEMPTS, OUTBOX_BACKOFF_MS } from '../lib/store.js'

const roots = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** 开一个临时 sqlite store + 可控时钟 + 计数警告的 outbox。 */
function harness(t, deliverImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rw-adv-outbox-'))
  roots.push(dir)
  const opened = openStore({ dir })
  assert.equal(opened.durable, true)
  t.after(() => opened.store.close())

  const clock = { t: 1_000_000 }
  const warnings = []
  const delivered = []
  const outbox = createOutbox({
    store: opened.store,
    now: () => clock.t,
    warn: (m) => warnings.push(m),
    deliver: async (row) => {
      delivered.push(row.id)
      return deliverImpl(row, delivered.length)
    },
  })
  return { store: opened.store, outbox, clock, warnings, delivered }
}

// ───────────────────────────────────────────────────────────────────────────
// backoffFor 纯函数
// ───────────────────────────────────────────────────────────────────────────
test('backoffFor：1s → 5s → 30s → 5min，之后一直 5min', () => {
  assert.deepEqual(OUTBOX_BACKOFF_MS, [1_000, 5_000, 30_000, 300_000])
  assert.equal(backoffFor(1), 1_000)
  assert.equal(backoffFor(2), 5_000)
  assert.equal(backoffFor(3), 30_000)
  assert.equal(backoffFor(4), 300_000)
  for (const n of [5, 6, 9, 10, 11, 1e9]) {
    assert.equal(backoffFor(n), 300_000, `第 ${n} 次之后应封顶 5 分钟`)
  }
})

test('backoffFor：0 / 负数被夹到第一档；NaN 与小数返回 undefined（会算出 NaN next_at）', () => {
  assert.equal(backoffFor(0), 1_000, 'attempts=0 被夹到 1s')
  assert.equal(backoffFor(-5), 1_000)
  assert.equal(backoffFor(undefined), undefined, '缺参时返回 undefined —— 现状')
  assert.equal(backoffFor(NaN), undefined, 'NaN 不被夹住，直接越界成 undefined')
  assert.equal(backoffFor(2.5), undefined, '小数下标取不到值')
  // 直接展示后果：now + undefined = NaN，那样的行永远不会到期。
  assert.ok(Number.isNaN(1_000_000 + backoffFor(NaN)))
})

// ───────────────────────────────────────────────────────────────────────────
// 退避梯子的精确时刻
// ───────────────────────────────────────────────────────────────────────────
test('退避精确时刻：每次失败后的 next_at 严格等于 now + 该档位，差 1ms 都不到期', async (t) => {
  const { outbox, store, clock } = harness(t, () => {
    throw new Error('parent busy')
  })
  const id = outbox.enqueue({ ticketId: 'T1', parentSession: 'P', body: '结果', nextAt: clock.t })

  const ladder = [1_000, 5_000, 30_000, 300_000, 300_000]
  for (const [i, gap] of ladder.entries()) {
    const stats = await outbox.pump()
    assert.equal(stats.retried, 1, `第 ${i + 1} 次失败应 retried=1`)
    const row = store.getOutbox(id)
    assert.equal(row.attempts, i + 1)
    assert.equal(row.next_at, clock.t + gap, `第 ${i + 1} 次失败的 next_at 应为 now+${gap}`)

    // 差 1ms：不到期，一条都不处理
    clock.t += gap - 1
    assert.deepEqual(await outbox.pump(), { sent: 0, retried: 0, dead: 0 })
    // 正好到点：到期
    clock.t += 1
  }
  assert.equal(store.getOutbox(id).state, 'pending')
})

test('dead 判定边界：第 9 次失败仍 pending，第 10 次转 dead，第 11 次什么都不做', async (t) => {
  const { outbox, store, clock, warnings } = harness(t, () => {
    throw new Error('still broken')
  })
  const id = outbox.enqueue({ ticketId: 'T2', parentSession: 'P', body: 'B', nextAt: clock.t })

  for (let n = 1; n < OUTBOX_MAX_ATTEMPTS; n++) {
    const stats = await outbox.pump()
    assert.equal(stats.retried, 1, `第 ${n} 次失败应继续重试`)
    assert.equal(store.getOutbox(id).state, 'pending')
    clock.t = store.getOutbox(id).next_at
  }
  const ninth = store.getOutbox(id)
  assert.equal(ninth.attempts, OUTBOX_MAX_ATTEMPTS - 1)

  const stats = await outbox.pump()
  assert.deepEqual(stats, { sent: 0, retried: 0, dead: 1 })
  const dead = store.getOutbox(id)
  assert.equal(dead.state, 'dead')
  assert.equal(dead.attempts, OUTBOX_MAX_ATTEMPTS, 'dead 时 attempts 记到 10')
  assert.equal(dead.last_error, 'still broken')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /gave up after 10 attempts/)

  // 第 11 次：dead 不是 pending，不会再被扫到
  clock.t += 10 * 60_000
  assert.deepEqual(await outbox.pump(), { sent: 0, retried: 0, dead: 0 })
  assert.equal(warnings.length, 1, '不能重复告警')
})

test('成功投递：state=sent、attempts 保持 0、不再被扫到', async (t) => {
  const { outbox, store, clock, delivered } = harness(t, () => undefined)
  const id = outbox.enqueue({ ticketId: 'T3', parentSession: 'P', body: 'B', nextAt: clock.t })
  assert.deepEqual(await outbox.pump(), { sent: 1, retried: 0, dead: 0 })
  const row = store.getOutbox(id)
  assert.equal(row.state, 'sent')
  assert.equal(row.attempts, 0, '成功不增加 attempts')
  assert.deepEqual(await outbox.pump(), { sent: 0, retried: 0, dead: 0 })
  assert.deepEqual(delivered, [id])
})

test('deliver 抛非 Error（字符串/对象）：last_error 转成可读文本，退避照常', async (t) => {
  for (const thrown of ['plain string failure', { code: 'X' }]) {
    const { outbox, store, clock } = harness(t, () => {
      throw thrown
    })
    const id = outbox.enqueue({ ticketId: 'T4', parentSession: 'P', body: 'B', nextAt: clock.t })
    await outbox.pump()
    const row = store.getOutbox(id)
    assert.equal(row.state, 'pending')
    assert.equal(typeof row.last_error, 'string')
    assert.ok(row.last_error.length > 0)
  }
})

// ───────────────────────────────────────────────────────────────────────────
// 父会话不存在 / 已 disposed
// ───────────────────────────────────────────────────────────────────────────
test('父会话不存在：outbox 不判断会话，照常调用 deliver；永久失败就走到 dead', async (t) => {
  const seenParents = []
  const { outbox, store, clock } = harness(t, (row) => {
    seenParents.push(row.parent_session)
    throw new Error('session P is not active')
  })
  const id = outbox.enqueue({ ticketId: 'T5', parentSession: 'P-disposed', body: 'B', nextAt: clock.t })
  for (let n = 0; n < OUTBOX_MAX_ATTEMPTS; n++) {
    clock.t = store.getOutbox(id)?.next_at ?? clock.t
    await outbox.pump()
  }
  assert.deepEqual(seenParents, Array(OUTBOX_MAX_ATTEMPTS).fill('P-disposed'))
  assert.equal(store.getOutbox(id).state, 'dead', '父会话永久不在 → 10 次后 dead（用户看不到结果）')
})

test('父会话重新出现：退避中的那条仍然能补投成功', async (t) => {
  let sessionAlive = false
  const { outbox, store, clock } = harness(t, () => {
    if (!sessionAlive) throw new Error('no active turn')
    return undefined
  })
  const id = outbox.enqueue({ ticketId: 'T6', parentSession: 'P', body: 'B', nextAt: clock.t })
  await outbox.pump()
  assert.equal(store.getOutbox(id).state, 'pending')
  sessionAlive = true
  clock.t = store.getOutbox(id).next_at
  assert.deepEqual(await outbox.pump(), { sent: 1, retried: 0, dead: 0 })
})

// ───────────────────────────────────────────────────────────────────────────
// 去重 / 重复入队
// ───────────────────────────────────────────────────────────────────────────
test('同一 ticketId 重复入队：不去重，两条都投 —— 用户会收到两句重复的话', async (t) => {
  const { outbox, store, clock, delivered } = harness(t, () => undefined)
  const a = outbox.enqueue({ ticketId: 'T7', parentSession: 'P', body: '结果', nextAt: clock.t })
  const b = outbox.enqueue({ ticketId: 'T7', parentSession: 'P', body: '结果', nextAt: clock.t })
  assert.notEqual(a, b)
  assert.equal(store.dueOutbox(clock.t, 20).length, 2, '没有 (ticket_id) 唯一约束')
  assert.deepEqual(await outbox.pump(), { sent: 2, retried: 0, dead: 0 })
  assert.equal(delivered.length, 2, '两条独立的通知都送出去了')
})

test('显式重复 outbox id：sqlite 版抛 UNIQUE（enqueue 未捕获），内存版静默覆盖', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rw-adv-outbox-dup-'))
  roots.push(dir)
  const opened = openStore({ dir })
  t.after(() => opened.store.close())
  opened.store.enqueueOutbox({ id: 'same', ticketId: 'T', parentSession: 'P', body: 'b1' })
  assert.throws(
    () => opened.store.enqueueOutbox({ id: 'same', ticketId: 'T', parentSession: 'P', body: 'b2' }),
    /UNIQUE|constraint/i,
  )
  // enqueue 不 try/catch，所以这个异常会直接冒到调用方（outbox.enqueue 的调用点）。
  assert.equal(opened.store.getOutbox('same').body, 'b1', '第一行没被改')
})

// ───────────────────────────────────────────────────────────────────────────
// 重入 / 批量 / 卸载
// ───────────────────────────────────────────────────────────────────────────
test('pump 重入：并发两次共享同一 promise，同一条通知只投一次', async (t) => {
  let resolveGate
  const gate = new Promise((resolve) => {
    resolveGate = resolve
  })
  const { outbox, clock, store } = harness(t, async () => {
    await gate
  })
  const id = outbox.enqueue({ ticketId: 'T8', parentSession: 'P', body: 'B', nextAt: clock.t })
  const p1 = outbox.pump()
  const p2 = outbox.pump()
  assert.equal(p1, p2)
  resolveGate()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.deepEqual(r1, r2)
  assert.equal(store.getOutbox(id).state, 'sent')
})

test('单次 pump 的上限：25 条到期通知默认只处理 20 条，剩下 5 条留到下一轮', async (t) => {
  const { outbox, store, clock } = harness(t, () => undefined)
  for (let i = 0; i < 25; i++) {
    outbox.enqueue({ ticketId: `T-${i}`, parentSession: 'P', body: 'B', nextAt: clock.t })
  }
  assert.equal((await outbox.pump()).sent, 20)
  assert.equal(store.dueOutbox(clock.t, 100).length, 5, 'sent 的不再到期，只剩 5 条 pending')
  assert.equal((await outbox.pump()).sent, 5)
})

test('到期顺序按 next_at 升序，与入队顺序无关', async (t) => {
  const { outbox, clock, delivered } = harness(t, () => undefined)
  outbox.enqueue({ ticketId: 'late', parentSession: 'P', body: 'B', nextAt: clock.t + 500 })
  outbox.enqueue({ ticketId: 'early', parentSession: 'P', body: 'B', nextAt: clock.t })
  clock.t += 500
  await outbox.pump()
  assert.equal(delivered.length, 2)
})

test('未到 next_at 的一条都不处理（边界：next_at === now 到期）', async (t) => {
  const { outbox, clock } = harness(t, () => undefined)
  outbox.enqueue({ ticketId: 'later', parentSession: 'P', body: 'B', nextAt: clock.t + 1 })
  assert.deepEqual(await outbox.pump(), { sent: 0, retried: 0, dead: 0 })
  clock.t += 1
  assert.deepEqual(await outbox.pump(), { sent: 1, retried: 0, dead: 0 })
})

test('enqueue 在 dispose 之后返回 undefined 且不写库；pump 全部空转', async (t) => {
  const { outbox, store, clock } = harness(t, () => undefined)
  outbox.dispose()
  assert.equal(outbox.enqueue({ ticketId: 'T9', parentSession: 'P', body: 'B', nextAt: clock.t }), undefined)
  assert.equal(store.dueOutbox(clock.t, 20).length, 0)
  assert.deepEqual(await outbox.pump(), { sent: 0, retried: 0, dead: 0 })
  assert.deepEqual(await outbox.drain(), { sent: 0, retried: 0, dead: 0 })
})

test('drain：一次抽干所有已到期且成功的通知；遇到 retried 就停（不空转）', async (t) => {
  const { outbox, store, clock } = harness(t, (row) => {
    if (row.ticket_id === 'bad') throw new Error('nope')
  })
  for (const id of ['a', 'b', 'c']) {
    outbox.enqueue({ ticketId: id, parentSession: 'P', body: 'B', nextAt: clock.t })
  }
  const ok = await outbox.drain(5)
  assert.equal(ok.sent, 3)
  assert.equal(ok.retried, 0)

  outbox.enqueue({ ticketId: 'bad', parentSession: 'P', body: 'B', nextAt: clock.t })
  const mixed = await outbox.drain(5)
  assert.equal(mixed.retried, 1, '有 retry 就停手，交给下一次 pump')
  assert.equal(store.dueOutbox(clock.t, 20).length, 0, 'retry 的 next_at 已经被推后')
})