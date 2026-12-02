/**
 * 对抗性测试 · watchdog —— 阈值边界、时钟回拨、内部表增长、以及「回调本身抛错」。
 *
 * 已有 test/watchdog.test.mjs 覆盖了正常路径；本文件刻意只压边界与异常路径。
 *
 * 运行： node --test test/adversarial-watchdog.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createWatchdog,
  WATCHDOG_STUCK_MS,
  WATCHDOG_QUEUED_WARN_MS,
  STUCK_REASON,
  LOST_REASON,
} from '../lib/watchdog.js'

/** 与已有测试同款的最小假 store。 */
function fakeStore(initial = []) {
  const rows = initial.map((r) => ({ ...r }))
  return {
    rows,
    throwOnList: false,
    listByStatus(status) {
      if (this.throwOnList) throw new Error('store is gone')
      return rows.filter((r) => r.status === status).map((r) => ({ ...r }))
    },
    getTicket(id) {
      const r = rows.find((x) => x.id === id)
      return r === undefined ? undefined : { ...r }
    },
    markFailed(id, error) {
      const r = rows.find((x) => x.id === id)
      if (r !== undefined) {
        r.status = 'failed'
        r.error = error
      }
    },
    setStatus(id, status) {
      const r = rows.find((x) => x.id === id)
      if (r !== undefined) r.status = status
    },
  }
}

function running(id, sid, at, extra = {}) {
  return {
    id,
    title: `工单-${id}`,
    parent_session: 'parent-1',
    worker_session: sid,
    status: 'running',
    created_at: at,
    started_at: at,
    updated_at: at,
    ...extra,
  }
}

function queued(id, at, extra = {}) {
  return {
    id,
    title: `排队-${id}`,
    parent_session: 'parent-1',
    worker_session: null,
    status: 'queued',
    created_at: at,
    updated_at: at,
    ...extra,
  }
}

/** 一个「不再被判死」的看门狗，专门用来观察 healthy / boundary。 */
function idler(store, clock, extra = {}) {
  return createWatchdog({
    store,
    now: () => clock.t,
    notify: () => {},
    interrupt: async () => {},
    isAlive: async () => true,
    ...extra,
  })
}

// ───────────────────────────────────────────────────────────────────────────
// 阈值边界
// ───────────────────────────────────────────────────────────────────────────
test('静默正好 15 分钟 → 判死（比较是 >=，不是 >）', async () => {
  const clock = { t: 1_000_000 }
  const store = fakeStore([running('A', 'cA', clock.t)])
  const wd = idler(store, clock)
  wd.touch('cA')
  clock.t += WATCHDOG_STUCK_MS
  const r = await wd.sweep()
  assert.equal(r.stuck, 1, '正好等于阈值就动手')
  assert.equal(store.getTicket('A').status, 'failed')
  assert.equal(store.getTicket('A').error, STUCK_REASON)
  wd.dispose()
})

test('静默阈值差 1ms → 健康；多 1ms → 判死', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const wd = idler(store, clock)
  wd.touch('cA')
  clock.t = WATCHDOG_STUCK_MS - 1
  assert.equal((await wd.sweep()).healthy, 1)
  assert.equal(store.getTicket('A').status, 'running')

  clock.t = WATCHDOG_STUCK_MS + 1
  assert.equal((await wd.sweep()).stuck, 1)
  wd.dispose()
})

test('自定义 stuckMs：阈值可被注入，边界语义不变', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const wd = createWatchdog({
    store,
    now: () => clock.t,
    stuckMs: 100,
    notify: () => {},
    interrupt: async () => {},
    isAlive: async () => true,
  })
  wd.touch('cA')
  clock.t = 99
  assert.equal((await wd.sweep()).healthy, 1)
  clock.t = 100
  assert.equal((await wd.sweep()).stuck, 1)
  wd.dispose()
})

test('一轮里多张卡死工单：全部中标，互不影响', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0), running('B', 'cB', 0), running('C', 'cC', 0)])
  const notified = []
  const wd = createWatchdog({
    store,
    now: () => clock.t,
    notify: (ticket) => notified.push(ticket.id),
    interrupt: async () => {},
    isAlive: async () => true,
  })
  for (const sid of ['cA', 'cB', 'cC']) wd.touch(sid)
  clock.t = WATCHDOG_STUCK_MS
  const r = await wd.sweep()
  assert.equal(r.stuck, 3)
  assert.deepEqual(notified.sort(), ['A', 'B', 'C'])
  for (const id of ['A', 'B', 'C']) assert.equal(store.getTicket(id).status, 'failed')
  wd.dispose()
})

// ───────────────────────────────────────────────────────────────────────────
// 时钟回拨
// ───────────────────────────────────────────────────────────────────────────
test('时钟回拨（now 变小）：silentFor 为负 → 判健康，不误杀', async () => {
  const clock = { t: 10_000_000 }
  const store = fakeStore([running('A', 'cA', clock.t)])
  const wd = idler(store, clock)
  wd.touch('cA')
  clock.t -= 5 * 60_000 // 系统时间被校正回去 5 分钟
  const r = await wd.sweep()
  assert.equal(r.stuck, 0)
  assert.equal(store.getTicket('A').status, 'running')
  wd.dispose()
})

test('时钟回拨后 touch 会把心跳写成更小的值，等于重新给满宽限期', async () => {
  const clock = { t: 10_000_000 }
  const store = fakeStore([running('A', 'cA', clock.t)])
  const wd = idler(store, clock)
  wd.touch('cA')
  clock.t -= 60_000
  wd.touch('cA')
  assert.equal(wd.lastActivityOf('cA'), clock.t, '心跳跟随回拨后的时钟')
  clock.t += WATCHDOG_STUCK_MS - 1
  assert.equal((await wd.sweep()).healthy, 1)
  wd.dispose()
})

test('时间跳变（now 剧增）会立刻判死 —— 没有「一次最多推进一个阈值」的保护', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const wd = idler(store, clock)
  wd.touch('cA')
  clock.t = 24 * 3600_000 // 机器休眠 24 小时后醒来
  const r = await wd.sweep()
  assert.equal(r.stuck, 1, '休眠唤醒会把其实还活着的 worker 判死（现状）')
  wd.dispose()
})

// ───────────────────────────────────────────────────────────────────────────
// 内部表增长 / 清理
// ───────────────────────────────────────────────────────────────────────────
test('脉搏表不随无关会话无界增长：一轮巡检后未在跑的 sid 全被清掉', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const wd = idler(store, clock)
  for (let i = 0; i < 1000; i++) wd.touch(`ghost-${i}`)
  wd.touch('cA')
  assert.equal(wd.lastActivityOf('ghost-999'), 0)
  await wd.sweep()
  for (const i of [0, 1, 500, 999]) {
    assert.equal(wd.lastActivityOf(`ghost-${i}`), undefined, '无关 sid 必须被收敛掉')
  }
  assert.notEqual(wd.lastActivityOf('cA'), undefined, '在跑的 sid 保留')
  wd.dispose()
})

test('工单结束后（不再是 running）对应脉搏条目被清掉', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const wd = idler(store, clock)
  wd.touch('cA')
  await wd.sweep()
  store.setStatus('A', 'succeeded')
  await wd.sweep()
  assert.equal(wd.lastActivityOf('cA'), undefined)
  wd.dispose()
})

test('touch 只认非空字符串：undefined / 空串 / 数字都不会变成 Map 的键', async () => {
  const clock = { t: 0 }
  const wd = idler(fakeStore([]), clock)
  for (const bad of [undefined, null, '', 0, 42, {}, []]) wd.touch(bad)
  assert.equal(wd.lastActivityOf(undefined), undefined)
  assert.equal(wd.lastActivityOf(''), undefined)
  assert.equal(wd.lastActivityOf('42'), undefined)
  wd.dispose()
})

test('判死之后同一轮里脉搏条目即被删除（不会留下已死会话的残留）', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const wd = idler(store, clock)
  wd.touch('cA')
  clock.t = WATCHDOG_STUCK_MS
  await wd.sweep()
  assert.equal(wd.lastActivityOf('cA'), undefined)
  wd.dispose()
})

// ───────────────────────────────────────────────────────────────────────────
// 回调抛错
// ───────────────────────────────────────────────────────────────────────────
test('notify 抛错：整轮巡检被外层 catch 吞掉，后面的工单不再处理（一次坏的投递阻断整轮）', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0), running('B', 'cB', 0)])
  const warns = []
  const wd = createWatchdog({
    store,
    now: () => clock.t,
    notify: () => {
      throw new Error('outbox closed')
    },
    interrupt: async () => {},
    isAlive: async () => true,
    warn: (m) => warns.push(m),
  })
  wd.touch('cA')
  wd.touch('cB')
  clock.t = WATCHDOG_STUCK_MS
  const r = await wd.sweep()
  assert.equal(r.stuck, 1, 'A 记账了')
  assert.equal(store.getTicket('A').status, 'failed')
  assert.equal(store.getTicket('B').status, 'running', 'B 被跳过 —— notify 抛错中断了循环')
  assert.ok(warns.some((m) => m.includes('watchdog sweep failed')))
  // 副作用：B 的脉搏还在（清理段没跑到），下一轮它是「有记录且已超时」→ 会继续处理。
  assert.notEqual(wd.lastActivityOf('cB'), undefined, '清理段没执行，条目残留到下一轮')
  wd.dispose()
})

test('interrupt 返回 rejected promise：判失败方向不变，只多一条 warn', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const warns = []
  const wd = createWatchdog({
    store,
    now: () => clock.t,
    notify: () => {},
    interrupt: async () => {
      throw new Error('interrupt refused')
    },
    isAlive: async () => true,
    warn: (m) => warns.push(m),
  })
  wd.touch('cA')
  clock.t = WATCHDOG_STUCK_MS
  await wd.sweep()
  assert.equal(store.getTicket('A').status, 'failed')
  assert.match(warns[0], /ROUTER-WATCHDOG-INTERRUPT-FAILED/)
  wd.dispose()
})

test('isAlive 返回真值但不是 true（如 1 / "yes"）：被当作「不在了」——严格 === true', async () => {
  for (const truthy of [1, 'yes', {}, []]) {
    const clock = { t: 0 }
    const store = fakeStore([running('A', 'cA', 0)])
    let interrupted = 0
    const wd = createWatchdog({
      store,
      now: () => clock.t,
      notify: () => {},
      interrupt: async () => {
        interrupted++
      },
      isAlive: async () => truthy,
    })
    wd.touch('cA')
    clock.t = WATCHDOG_STUCK_MS
    await wd.sweep()
    assert.equal(interrupted, 0, '非布尔真值 → 认为已失联，省掉 interrupt')
    assert.equal(store.getTicket('A').error, LOST_REASON, '原因被写成「失联」')
    wd.dispose()
  }
})

test('isAlive 抛错：按「还活着」处理，仍会尝试 interrupt 并判 STUCK', async () => {
  const clock = { t: 0 }
  const store = fakeStore([running('A', 'cA', 0)])
  const calls = []
  const wd = createWatchdog({
    store,
    now: () => clock.t,
    notify: () => {},
    interrupt: async (sid) => calls.push(sid),
    isAlive: async () => {
      throw new Error('subagents service down')
    },
  })
  wd.touch('cA')
  clock.t = WATCHDOG_STUCK_MS
  await wd.sweep()
  assert.deepEqual(calls, ['cA'])
  assert.equal(store.getTicket('A').error, STUCK_REASON)
  wd.dispose()
})

test('store.listByStatus 抛错：sweep 不抛、返回全 0、留一条 warn', async () => {
  const store = fakeStore([])
  store.throwOnList = true
  const warns = []
  const wd = createWatchdog({ store, now: () => 0, notify: () => {}, warn: (m) => warns.push(m) })
  const r = await wd.sweep()
  assert.deepEqual(r, { checked: 0, stuck: 0, warned: 0, healthy: 0, skipped: 0 })
  assert.match(warns[0], /watchdog sweep failed/)
  wd.dispose()
})

// ───────────────────────────────────────────────────────────────────────────
// queued 告警边界
// ───────────────────────────────────────────────────────────────────────────
test('queued 等待正好 30 分钟 → 告警；差 1ms → 不告警', async () => {
  const clock = { t: 5_000_000 }
  const store = fakeStore([queued('Q', clock.t - WATCHDOG_QUEUED_WARN_MS + 1)])
  const warns = []
  const wd = createWatchdog({ store, now: () => clock.t, notify: () => {}, warn: (m) => warns.push(m) })
  assert.equal((await wd.sweep()).warned, 0)
  clock.t += 1
  assert.equal((await wd.sweep()).warned, 1)
  assert.equal(warns.length, 1)
  wd.dispose()
})

test('queued 的 created_at 在未来（时钟回拨）：waited 为负，不告警也不崩', async () => {
  const clock = { t: 1_000 }
  const store = fakeStore([queued('Q', clock.t + 60 * 60_000)])
  const warns = []
  const wd = createWatchdog({ store, now: () => clock.t, notify: () => {}, warn: (m) => warns.push(m) })
  const r = await wd.sweep()
  assert.equal(r.warned, 0)
  assert.equal(warns.length, 0)
  wd.dispose()
})

test('queued 缺 created_at：用 now 兜底，不告警', async () => {
  const clock = { t: 9_000_000 }
  const store = fakeStore([{ id: 'Q', title: '无时间', parent_session: 'p', status: 'queued' }])
  const wd = createWatchdog({ store, now: () => clock.t, notify: () => {}, warn: () => assert.fail('不该告警') })
  const r = await wd.sweep()
  assert.equal(r.warned, 0)
  wd.dispose()
})

test('queued 离开队列再回来：warn 状态被清掉，会重新告警一次', async () => {
  const clock = { t: 5_000_000 }
  const store = fakeStore([queued('Q', clock.t - WATCHDOG_QUEUED_WARN_MS)])
  const warns = []
  const wd = createWatchdog({ store, now: () => clock.t, notify: () => {}, warn: (m) => warns.push(m) })
  assert.equal((await wd.sweep()).warned, 1)
  store.setStatus('Q', 'running')
  await wd.sweep()
  store.setStatus('Q', 'queued')
  assert.equal((await wd.sweep()).warned, 1, '重新排队会再提醒一次（现状：按「是否仍在 queued」收敛）')
  assert.equal(warns.length, 2)
  wd.dispose()
})

test('queued 与 running 同时存在：两类规则互不干扰', async () => {
  const clock = { t: 5_000_000 }
  const store = fakeStore([
    running('A', 'cA', clock.t),
    queued('Q', clock.t - WATCHDOG_QUEUED_WARN_MS - 1),
  ])
  const wd = idler(store, clock, { warn: () => {} })
  wd.touch('cA')
  const r = await wd.sweep()
  assert.equal(r.checked, 1)
  assert.equal(r.healthy, 1)
  assert.equal(r.warned, 1)
  assert.equal(store.getTicket('Q').status, 'queued', '排队只告警，绝不改状态')
  wd.dispose()
})

// ───────────────────────────────────────────────────────────────────────────
// 定时器
// ───────────────────────────────────────────────────────────────────────────
test('timer 服务没有 interval 方法：start() 安静降级，手动 sweep 照常可用', async () => {
  const wd = createWatchdog({ store: fakeStore([]), timer: {}, now: () => 0, notify: () => {} })
  assert.doesNotThrow(() => wd.start())
  const r = await wd.sweep()
  assert.equal(r.checked, 0)
  wd.dispose()
})

test('interval 抛错：start() 不抛，看门狗退化为「只能手动 sweep」', async () => {
  const timer = {
    interval() {
      throw new Error('timer service unavailable')
    },
  }
  const wd = createWatchdog({ store: fakeStore([]), timer, now: () => 0, notify: () => {} })
  assert.doesNotThrow(() => wd.start())
  assert.equal((await wd.sweep()).checked, 0)
  wd.dispose()
})

test('start() 重复调用只挂一个定时器；dispose() 之后再 start 不挂', async () => {
  let count = 0
  const timer = {
    interval() {
      count++
      return () => {}
    },
  }
  const wd = createWatchdog({ store: fakeStore([]), timer, now: () => 0, notify: () => {} })
  wd.start()
  wd.start()
  assert.equal(count, 1)
  wd.dispose()
  wd.start()
  assert.equal(count, 1)
})

test('stopTimer 返回带 dispose() 的对象（不是函数）：dispose 也能卸掉', () => {
  let disposed = 0
  const timer = {
    interval() {
      return { dispose: () => disposed++ }
    },
  }
  const wd = createWatchdog({ store: fakeStore([]), timer, now: () => 0, notify: () => {} })
  wd.start()
  wd.dispose()
  assert.equal(disposed, 1)
})