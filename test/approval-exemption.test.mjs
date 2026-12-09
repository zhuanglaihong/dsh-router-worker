/**
 * 回归测试 · approval-gate 的临时根豁免、`rmdir /s` 与凭据写入判定。
 *
 * ⚠️ 本文件与 `adversarial-approval-gate.test.mjs` 分开是刻意的：那个文件记录的是
 * **已知缺陷的现状**（其中 B14 仍为红），而这里只钉住本次修复后的新行为，增删互不干扰。
 *
 * 运行： node --test test/approval-exemption.test.mjs
 *
 * 注意：样例里出现 `rm` / `rmdir` / `/etc/passwd` 这类字样是**数据**，本文件只被
 * `node --test` 读取执行，不会把它们拼进任何一条 shell 命令行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apply,
  classifyShellCommand,
  classifyExecution,
  confinedToRoots,
  isUnderRoots,
} from '../presets/router-worker/approval-gate.mjs'

/** `classifyExecution` 需要的最小选项集合。 */
const executionOptions = (tempRoots, platform = process.platform) => ({
  shellTools: new Set(['bash']),
  fileTools: new Set(['write']),
  cwd: '/ws',
  caseInsensitive: false,
  tempRoots,
  // 平台显式给出来：临时根的 `/private/var` 折叠只在 darwin 成立，靠宿主平台隐式判定
  // 会让这条用例在 ubuntu / windows 的 CI 上红（实测 run 20 就是这么红的）。
  platform,
})

// ───────────────────────────────────────────────────────────────────────────
// 缺陷 1 · macOS 临时根豁免（/var ↔ /private/var）
// ───────────────────────────────────────────────────────────────────────────
test('缺陷 1：/private/var/folders 与 /var/folders 被视为同一个临时根（darwin）', () => {
  const roots = ['/var/folders/9x/abc123/T']
  const command = 'rmdir /private/var/folders/9x/abc123/T/tee-probe.7f3'
  assert.equal(
    confinedToRoots(command, roots, false, 'darwin'),
    true,
    'TMPDIR 写 /var/folders，命令里是真实路径 /private/var/folders —— 这正是实测被拦的那条',
  )
  // 反向写法（根是真实路径、命令用符号链接写法）同样成立：折叠对两侧都做。
  assert.equal(
    confinedToRoots('rmdir /var/folders/9x/abc123/T/tee-probe.7f3', ['/private/var/folders/9x/abc123/T'], false, 'darwin'),
    true,
  )
  // 非 darwin 不做这条折叠：`/private/var` 只在 macOS 上是符号链接写法。
  assert.equal(confinedToRoots(command, roots, false, 'linux'), false)
})

test('缺陷 1：不在临时根之下的路径不被豁免（含 /private/etc 与 /private/var/db）', () => {
  const roots = ['/var/folders/9x/abc123/T']
  assert.equal(confinedToRoots('rmdir /private/var/folders/other/T/x', roots, false, 'darwin'), false)
  assert.equal(isUnderRoots('/private/etc/passwd', roots, false, 'darwin'), false)
  // `/private/var/db` 折叠成 `/var/db`，仍不落在 `/var/folders/…` 之下。
  assert.equal(isUnderRoots('/private/var/db/x', roots, false, 'darwin'), false)
  // 根目录本身与根下的路径都算「在根下」。
  assert.equal(isUnderRoots('/private/var/folders/9x/abc123/T', roots, false, 'darwin'), true)
  assert.equal(isUnderRoots('/private/var/folders/9x/abc123/T/x', roots, false, 'darwin'), true)
})

test('缺陷 1：清理临时目录不再要求审批，根外路径仍命中', () => {
  const tempRoots = ['/var/folders/9x/abc123/T']
  const cleanup = 'rm -rf /private/var/folders/9x/abc123/T/tee-probe.7f3'
  assert.equal(
    classifyExecution({ name: 'bash', arguments: { command: cleanup } }, executionOptions(tempRoots, 'darwin')),
    undefined,
    '子代理清理自己刚建的探针目录是草稿行为',
  )
  // 对照：同一命令在非 darwin 上不做 `/private/var` 折叠，因此不该被豁免。
  assert.equal(
    classifyExecution({ name: 'bash', arguments: { command: cleanup } }, executionOptions(tempRoots, 'linux'))?.pattern,
    'rm-recursive-force',
    '豁免来自 darwin 的路径折叠，而不是「删除命令一律放行」',
  )

  // 同一命令、临时根**不**包含该路径 → 照旧命中（豁免没有变成「全放行」）。
  const outside = classifyExecution(
    { name: 'bash', arguments: { command: 'rm -rf /private/var/folders/zz/other/T/x' } },
    executionOptions(tempRoots),
  )
  assert.equal(outside?.pattern, 'rm-recursive-force')

  // 借道上溯（`..`）不得靠折叠后的前缀混进豁免。
  const traversal = classifyExecution(
    { name: 'bash', arguments: { command: 'rm -rf /private/var/folders/9x/abc123/T/../../../../etc' } },
    executionOptions(tempRoots),
  )
  assert.equal(traversal?.pattern, 'rm-recursive-force')
})

test('缺陷 1：/private/var 折叠不污染 system-path-write 与工作区越界判定', () => {
  assert.equal(classifyShellCommand('echo x > /private/etc/passwd'), 'system-path-write')
  assert.equal(classifyShellCommand('echo x > /etc/passwd'), 'system-path-write')
  // 写工具的目标仍在工作区之外 —— 折叠只发生在临时根比较里，不改 escapesWorkspace。
  const outside = classifyExecution(
    { name: 'write', arguments: { file_path: '/private/etc/passwd' } },
    executionOptions(['/var/folders/9x/abc123/T']),
  )
  assert.equal(outside?.pattern, 'write-outside-workspace')
})

// ───────────────────────────────────────────────────────────────────────────
// 缺陷 2 · `cmd-rmdir-recursive` 把路径里的 `/folders` 当成 `/s` 开关
// ───────────────────────────────────────────────────────────────────────────
test('缺陷 2：POSIX 绝对路径里的目录段不再被当成 Windows 的 /s 开关', () => {
  assert.equal(classifyShellCommand('rmdir /private/var/folders/a/b'), undefined)
  assert.equal(classifyShellCommand('rmdir /Users/x/Documents'), undefined)
  // 对照：其它目录段的写法同样不该命中。
  assert.equal(classifyShellCommand('rmdir /tmp/scratch'), undefined)
})

test('缺陷 2：真正的 Windows 递归删除仍然命中', () => {
  assert.equal(classifyShellCommand('rmdir /s /q C:\\foo'), 'cmd-rmdir-recursive')
  assert.equal(classifyShellCommand('rd /s C:\\foo'), 'cmd-rmdir-recursive')
  assert.equal(classifyShellCommand('rmdir /s C:\\foo'), 'cmd-rmdir-recursive')
  // 开关顺序与紧凑写法（`/s/q`）也要覆盖：Windows 上两种都常见。
  assert.equal(classifyShellCommand('rmdir /q /s C:\\foo'), 'cmd-rmdir-recursive')
  assert.equal(classifyShellCommand('rmdir /s/q C:\\foo'), 'cmd-rmdir-recursive')
})

// ───────────────────────────────────────────────────────────────────────────
// 缺陷 3 · credential-write 的路径白名单
// ───────────────────────────────────────────────────────────────────────────
test('缺陷 3：写动词落在新增的凭据文件上必须命中', () => {
  assert.equal(classifyShellCommand('tee ~/.netrc'), 'credential-write')
  assert.equal(classifyShellCommand('echo k >> ~/.pgpass'), 'credential-write')
  assert.equal(classifyShellCommand('cp k ~/.kube/config'), 'credential-write')
  assert.equal(classifyShellCommand('rm ~/id_ecdsa'), 'credential-write')
  // 另外两种同样被实测漏拦的写法。
  assert.equal(classifyShellCommand('tee ~/.docker/config.json'), 'credential-write')
  assert.equal(classifyShellCommand('rm ~/.config/gh/hosts.yml'), 'credential-write')
  assert.equal(classifyShellCommand('cp k ~/id_dsa'), 'credential-write')
})

test('缺陷 3：读凭据仍然不问（读不具破坏性）', () => {
  assert.equal(classifyShellCommand('cat ~/.netrc'), undefined)
  assert.equal(classifyShellCommand('grep x ~/.pgpass'), undefined)
  assert.equal(classifyShellCommand('cat ~/.kube/config'), undefined)
  assert.equal(classifyShellCommand('cat ~/.config/gh/hosts.yml'), undefined)
})

test('缺陷 3：非家目录下的同名文件不命中（不引入误报）', () => {
  assert.equal(classifyShellCommand('tee /tmp/.netrc'), undefined)
  assert.equal(classifyShellCommand('tee mynetrc.txt'), undefined)
  assert.equal(classifyShellCommand('tee foo/netrc'), undefined)
  // 项目里的同名路径很常见，按家目录收窄后不该被问。
  assert.equal(classifyShellCommand('cp k foo/.kube/config'), undefined)
  assert.equal(classifyShellCommand('cp k app/.config/gh/hosts.yml'), undefined)
})

test('缺陷 3：既有凭据写法没有回退', () => {
  assert.equal(classifyShellCommand('echo key >> ~/.ssh/authorized_keys'), 'credential-write')
  assert.equal(classifyShellCommand('Set-Content /home/u/.ssh/config x'), 'credential-write')
  assert.equal(classifyShellCommand('echo key >> id_rsa'), 'credential-write')
  // `$HOME` / Windows 家目录写法同样锚得住。
  assert.equal(classifyShellCommand('tee $HOME/.netrc'), 'credential-write')
  assert.equal(classifyShellCommand('tee C:\\Users\\u\\.pgpass'), 'credential-write')
})

// ───────────────────────────────────────────────────────────────────────────
// 附加 · `unavailable`（无人应答）不再静默
// ───────────────────────────────────────────────────────────────────────────
/** 搭一个只够 `apply()` 转呈路径跑起来的假上下文。 */
function fakeApprovalContext(outcome) {
  const handlers = new Map()
  const warns = []
  const infos = []
  const rootAgent = { id: 'root1', session: { id: 'root1', header: {} } }
  const services = {
    approval: {
      effectivePolicy: () => 'ask',
      request: async () => outcome,
    },
    agents: { get: (id) => (id === 'root1' ? rootAgent : undefined) },
  }
  const ctx = {
    get: (name) => services[name],
    on: (event, handler) => {
      handlers.set(event, handler)
    },
    logger: {
      warn: (message) => warns.push(message),
      info: (message) => infos.push(message),
    },
  }
  return { ctx, handlers, warns, infos }
}

test('附加：审批结果为 unavailable 时留下可 grep 的 warn，且返回值不变', async () => {
  const { ctx, handlers, warns } = fakeApprovalContext('unavailable')
  apply(ctx, { classify: false })
  const handler = handlers.get('approval/request')
  assert.equal(typeof handler, 'function')

  const child = { session: { id: 'child-1234567890', header: { origin: 'subagent', parentSession: 'root1' } } }
  const outcome = await handler(
    { agent: child, toolName: 'bash', reason: 'rm -rf x', signal: new AbortController().signal },
    async () => 'downstream',
  )
  assert.equal(outcome, 'unavailable', 'fail-closed 的返回值不能被改写')
  const warning = warns.find((message) => message.includes('[ROUTER-APPROVAL-NOANSWER]'))
  assert.ok(warning, '无人应答必须留下可 grep 的 warn')
  assert.match(warning, /no answerer/i)
  assert.match(warning, /NOT the user's choice/i)
})

test('附加：正常拿到用户决定时不产生 NOANSWER 警告', async () => {
  const { ctx, handlers, warns } = fakeApprovalContext('allowed-once')
  apply(ctx, { classify: false })
  const handler = handlers.get('approval/request')
  const child = { session: { id: 'child-1234567890', header: { origin: 'subagent', parentSession: 'root1' } } }
  const outcome = await handler(
    { agent: child, toolName: 'bash', reason: 'rm -rf x', signal: new AbortController().signal },
    async () => 'downstream',
  )
  assert.equal(outcome, 'allowed-once')
  assert.equal(warns.some((message) => message.includes('ROUTER-APPROVAL-NOANSWER')), false)
})