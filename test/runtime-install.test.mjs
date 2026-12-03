/**
 * `installRuntime` 装配路径的回归测试。
 *
 * ── 这一组测的是哪个事故 ──────────────────────────────────────────────────────
 *
 * 现场：宿主插件声明的是 `inject = []`，而 `installRuntime` 里用 `ctx.timer` 直接读
 * 属性。cordis 对未 inject 的服务做了代理，属性读取会**同步抛**
 * `cannot get property "timer" without inject` —— 于是整个装配在 `createWatchdog`
 * 那一行断掉，`globalThis[RUNTIME_KEY]` 永远没被写入。表现是一串看起来互不相关的
 * 故障：`ticket_create` 拿不到句柄（走降级直派、工单不落库）、notes 工具报
 * "Notes are unavailable"、侧栏读不到工单数据。
 *
 * 所以这里的核心用例**不是**「timer 存在时能装」，而是「timer 属性读取抛错时也能装成」。
 *
 * 运行： node --test test/runtime-install.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installRuntime, RUNTIME_KEY } from '../lib/runtime.js'

/** 每个用例都把进程级句柄摘干净，免得污染别的测试文件（它们共享同一个 globalThis）。 */
test.afterEach(() => {
  delete globalThis[RUNTIME_KEY]
})

/** 建一个临时 stateDir；sqlite 库文件落在里面，别写进用户主目录。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-runtime-'))
}

/**
 * 最小宿主 ctx。
 *
 * `timer` 用 getter 模拟 cordis 的真实行为（读就抛），`get(name)` 与真实实现一致
 * ——未注册的服务返回 undefined，不抛。
 *
 * @returns `{ ctx, warnings }`；warnings 收集本 ctx 上打过的每条 warn。
 */
function makeCtx() {
  const warnings = []
  const ctx = {
    logger: {
      info() {},
      warn(message) {
        warnings.push(message)
      },
    },
    get timer() {
      throw new Error('cannot get property "timer" without inject')
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
  }
  return { ctx, warnings }
}

/** 卸干净：句柄自己关库，再把临时目录删掉。 */
function cleanup(handle, dir) {
  try {
    handle?.dispose?.()
  } finally {
    delete globalThis[RUNTIME_KEY]
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('timer 属性读取抛错时 installRuntime 仍然装成功，并写入全局句柄', () => {
  const dir = tempDir()
  const { ctx, warnings } = makeCtx()
  let handle
  try {
    handle = installRuntime(ctx, { stateDir: dir })

    // 核心断言：装配没被 timer 打断。
    assert.ok(handle !== undefined, 'installRuntime 应当返回句柄，而不是抛错后被降级成 undefined')
    assert.equal(globalThis[RUNTIME_KEY], handle, '全局句柄必须写入，否则 ticket_create / 侧栏都拿不到')

    // 句柄上的 store 就是 notes 的落点：`notes-tool.mjs` 的 `storeOf()` 走的是同一条路。
    assert.equal(typeof handle.store.upsertNote, 'function')
    assert.equal(typeof handle.store.listNotes, 'function')
    // `notes-tool.mjs` 的 `storeOf()` 同时要求这三个方法，缺一个就报 "Notes are unavailable"。
    assert.equal(typeof handle.store.getNote, 'function')
    handle.store.upsertNote('parent-1', 'k', 'v')
    const [note] = handle.store.listNotes('parent-1')
    assert.equal(note.key, 'k')
    assert.equal(note.excerpt, 'v')

    // timer 缺失只降级：句柄上没有 timer 字段，也不该因为「缺"它」而抛。
    assert.equal(handle.timer, undefined)
    assert.deepEqual(warnings, [], 'timer 是可选项，缺失不该产生告警')
  } finally {
    cleanup(handle, dir)
  }
})

test('没有 timer 服务时两个泵与 watchdog 都安静降级（调用不抛）', async () => {
  const dir = tempDir()
  const { ctx } = makeCtx()
  let handle
  try {
    handle = installRuntime(ctx, { stateDir: dir })
    // watchdog.start() 在无 timer 时只是不挂定时；pump 走的是「恢复门闩 + 派发一次」。
    handle.wake()
    const stats = await handle.pump()
    assert.equal(typeof stats, 'object')
    assert.doesNotThrow(() => handle.list('parent-1'))
    assert.deepEqual(handle.list('parent-1'), [])
  } finally {
    cleanup(handle, dir)
  }
})

test('ctx.get 本身抛错（服务一律拒绝）也不会把装配装崩', () => {
  const dir = tempDir()
  const { ctx } = makeCtx()
  // 比真实 cordis 更狠：连 `get` 都抛。`serviceOf` 的 try/catch 必须把它吃成 undefined。
  ctx.get = () => {
    throw new Error('cannot get service without inject')
  }
  let handle
  try {
    handle = installRuntime(ctx, { stateDir: dir })
    assert.ok(handle !== undefined)
    assert.equal(globalThis[RUNTIME_KEY], handle)
  } finally {
    cleanup(handle, dir)
  }
})

test('timer 可用时兜底定时器仍然挂上（证明安全读取没把可选服务一起丢掉）', () => {
  const dir = tempDir()
  const intervals = []
  const { ctx } = makeCtx()
  // timer 服务从 `ctx.get('timer')` 取（这里正是修复后的读取路径，而不是那个会抛的属性）。
  // 属性 `timer` 仍然保持「读就抛」——它证明装配没有偷偷回退去读属性。
  const timerService = {
    interval(fn, ms) {
      intervals.push(ms)
      return () => {}
    },
  }
  ctx.get = (name) => (name === 'timer' ? timerService : undefined)
  let handle
  try {
    handle = installRuntime(ctx, { stateDir: dir })
    assert.ok(intervals.includes(2_000), `兜底泵的 2s 节拍应当挂上，实际：${intervals.join(',')}`)
    assert.ok(intervals.length >= 2, 'watchdog 的巡检节拍也应当挂上')
  } finally {
    cleanup(handle, dir)
  }
})

test('装配中途抛错：原样抛出、关闭已打开的 store、不登记全局句柄', () => {
  let closed = 0
  const fakeStore = {
    close() {
      closed += 1
    },
  }
  const warnings = []
  const ctx = {
    logger: {
      // 第一处日志（"ticket store ready at …"）就抛：模拟「store 已打开、后面某步失败」。
      info() {
        throw new Error('boom while logging the store path')
      },
      warn(message) {
        warnings.push(message)
      },
    },
    get: () => undefined,
    on: () => () => {},
  }

  try {
    assert.throws(
      () =>
        installRuntime(ctx, {
          stateDir: '/nonexistent-for-test',
          openStore: () => ({ store: fakeStore, durable: true, file: '/tmp/fake-tickets.db' }),
        }),
      /boom while logging the store path/,
      '安装失败必须原样抛出（调用方靠它决定降级），不能静默吞掉',
    )
  } finally {
    delete globalThis[RUNTIME_KEY]
  }

  assert.equal(closed, 1, '抛错前必须 close 已打开的 store，否则 sqlite 句柄就泄漏了')
  assert.equal(globalThis[RUNTIME_KEY], undefined, '安装没完成就不该登记句柄')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /tickets are NOT written to tickets\.db/)
  assert.match(warnings[0], /notes tool stays unavailable/)
  assert.match(warnings[0], /install at \S+:\d+ \(/, '失败点要带「文件:行」，否则排查还得顺着调用栈猜')
  assert.match(warnings[0], /\[ROUTER-RUNTIME-INSTALL-FAILED\]/)
})

test('logger.warn 自己也抛时，安装的原始错误仍然抛出', () => {
  const ctx = {
    logger: {
      info() {},
      warn() {
        throw new Error('logger is broken')
      },
    },
    get: () => undefined,
    on: () => () => {},
  }
  try {
    assert.throws(
      () =>
        installRuntime(ctx, {
          stateDir: '/nonexistent-for-test',
          openStore: () => ({
            store: { close() {} },
            durable: false, // 非持久化分支：openStore 之后第一件事就是 warn
            file: null,
          }),
        }),
      /logger is broken/,
      '告警失败不能盖掉更重要的「为什么装不上」',
    )
  } finally {
    delete globalThis[RUNTIME_KEY]
  }
})