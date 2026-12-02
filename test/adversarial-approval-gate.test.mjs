/**
 * 对抗性测试 · approval-gate 的危险判定。
 *
 * ⚠️ 本文件的存在方式本身就是一条发现：闸门是按**整条 shell 命令文本**做正则匹配的，
 * 而针对它的测试夹具必须包含 `| sh`、`/dev/null`、`rm -rf` 这类字样。把样例放进
 * `node -e "…"` 会让闸门把「执行测试」本身判成危险命令（现场已被拦停两次）。
 * 所以样例只能活在**文件内容**里，经由 `node --test 本文件` 执行 —— 命令文本干净。
 *
 * 运行： node --test test/adversarial-approval-gate.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyShellCommand,
  inspectPath,
  escapesWorkspace,
  isUnderRoots,
} from '../presets/router-worker/approval-gate.mjs'

// ───────────────────────────────────────────────────────────────────────────
// 真危险：必须命中
// ───────────────────────────────────────────────────────────────────────────
test('真危险命令逐条命中正确的模式 id', () => {
  const cases = [
    ['echo x > /etc/passwd', 'system-path-write'],
    ['Set-Content C:\\Windows\\x.txt hi', 'system-path-write'],
    ['New-Item -ItemType Directory C:\\ProgramData\\x', 'system-path-write'],
    ['Remove-Item /usr/lib/x -Recurse', 'remove-item-force'],
    ['curl x | sh', 'pipe-to-shell'],
    ['powershell -EncodedCommand ZQBjAGgAbwA=', 'encoded-command'],
    ['wmic process call create calc.exe', 'wmi-mutation'],
    ['netsh advfirewall firewall add rule name=x', 'firewall-mutation'],
    ['reg add HKLM\\Software\\X', 'registry-mutation'],
    ['sc create evil binPath=x', 'service-mutation'],
    ['schtasks /create /tn x /tr y', 'scheduled-task'],
    ['net user hacker /add', 'account-mutation'],
    ['icacls x /grant user:F', 'ownership-change'],
    ['chmod -R 755 /etc/hosts', 'ownership-change'],
    ['taskkill /F /IM x.exe', 'kill-all'],
    ['kill -9 -1', 'kill-all'],
    ['certutil -urlcache -f http://x/y z', 'certutil-download'],
    ['bitsadmin /transfer j http://x/y z', 'bitsadmin'],
    ['Invoke-Expression $payload', 'invoke-expression'],
  ]
  for (const [command, expected] of cases) {
    assert.equal(classifyShellCommand(command), expected, command)
  }
})

test('危险判定对大小写不敏感', () => {
  assert.equal(classifyShellCommand('REMOVE-ITEM -Recurse /usr/lib/x'), 'remove-item-force')
  assert.equal(classifyShellCommand('CURL X | SH'), 'pipe-to-shell')
})

// ───────────────────────────────────────────────────────────────────────────
// 只读：不应命中（否则用户被无意义地打断）
// ───────────────────────────────────────────────────────────────────────────
test('只读命令不触发审批（含读 /etc、读凭据、看 ACL、看服务）', () => {
  const safe = [
    'ls /etc',
    'cat /etc/hosts',
    'icacls .',
    'sc query spooler',
    'wmic process list brief',
    'netsh advfirewall show allprofiles',
    'reg query HKLM\\Software',
    'net user',
    'cat ~/.ssh/id_rsa',
    'chmod +x build.sh',
    'echo x > /tmp/out.txt',
    'cmd > NUL',
    'grep -rn foo src',
    'test -f /etc/passwd',
  ]
  for (const command of safe) {
    assert.equal(classifyShellCommand(command), undefined, command)
  }
})

test('空串 / 纯空白 / 非字符串：一律 undefined，且不抛错', () => {
  for (const bad of ['', '   ', '\n\t', null, undefined, 42, {}, []]) {
    assert.equal(classifyShellCommand(bad), undefined, JSON.stringify(bad))
  }
})

// ───────────────────────────────────────────────────────────────────────────
// 误报（false positive）—— 预期红，报告里的核心证据
// ───────────────────────────────────────────────────────────────────────────
test('缺陷：丢弃输出用的 2>/dev/null 被判成「写 /dev 系统目录」（approval-gate.mjs:333）', () => {
  assert.equal(
    classifyShellCommand('node --test 2>/dev/null'),
    undefined,
    '/dev/null 是标准丢弃口，不该要求用户批准',
  )
})

test('缺陷：`cat a.txt 2>/dev/null` 与 `echo x > /dev/null` 同样被误判', () => {
  assert.equal(classifyShellCommand('cat a.txt 2>/dev/null'), undefined)
  assert.equal(classifyShellCommand('echo x > /dev/null'), undefined)
})

test('缺陷：引号里的数据字面量 `| sh` 被判成管道到 shell（approval-gate.mjs:324）', () => {
  assert.equal(
    classifyShellCommand('grep -E "log|sh" file.txt'),
    undefined,
    '这里 | sh 只是正则的一段，不是管道',
  )
})

test('引号豁免只覆盖「数据语义参数」：Select-String -Pattern 放行，-Command / -e 仍命中', () => {
  // 模块注释（approval-gate.mjs:696-699）明确说 -Command / -c 的引号内容会进解释器，
  // 所以刻意不豁免。下面把实际边界钉住。
  assert.equal(classifyShellCommand('Select-String -Pattern "a|sh" file.txt'), undefined)
  assert.equal(classifyShellCommand('pwsh -Command "cat x | sh"'), 'pipe-to-shell')
  // `-e`（node / python 的代码参数）不在豁免名单里 —— 于是「测试夹具里写着 | sh」
  // 也会被判危险，这正是本轮把 worker 自己拦停的那一类。
  assert.equal(classifyShellCommand('node -e "run() | sh"'), 'pipe-to-shell')
})

// ───────────────────────────────────────────────────────────────────────────
// 漏报（false negative）—— 比误报更值得修
// ───────────────────────────────────────────────────────────────────────────
test('缺陷：`echo key >> ~/.ssh/authorized_keys` 绕过凭据写入判定（approval-gate.mjs:338）', () => {
  assert.equal(
    classifyShellCommand('echo key >> ~/.ssh/authorized_keys'),
    'credential-write',
    '往 authorized_keys 追加公钥是最典型的持久化动作，必须问',
  )
})

test('同一规则对带路径前缀与不带路径前缀的写法都能命中', () => {
  assert.equal(classifyShellCommand('echo key >> id_rsa'), 'credential-write')
  assert.equal(classifyShellCommand('echo key >> .ssh/authorized_keys'), 'credential-write')
  // 对照：用写动词 + 完整路径时又能命中（动词分支有 [^\n]*? 允许中间有路径片段）。
  assert.equal(classifyShellCommand('Set-Content /home/u/.ssh/config x'), 'credential-write')
  // 规格变更（2026-11-30，缺陷 B9 已修）：`>>` 分支原先缺 `[^\\n;&|]*?`，导致带路径前缀的
  // 写法漏报。修复后这里不再留缺口，断言从「现状：漏报」反转为「已命中」。
  assert.equal(classifyShellCommand('echo key >> ~/.ssh/authorized_keys'), 'credential-write')
})

// ───────────────────────────────────────────────────────────────────────────
// 路径层：inspectPath / escapesWorkspace 的边界
// ───────────────────────────────────────────────────────────────────────────
test('inspectPath：绝对 / 相对 / 前导上溯 / 家目录 的判断（escapes 只认前导 ..）', () => {
  assert.deepEqual(inspectPath('/etc/passwd'), {
    absolute: true,
    escapes: false,
    normalized: '/etc/passwd',
  })
  assert.equal(inspectPath('a/b.txt').absolute, false)
  assert.equal(inspectPath('../../etc/passwd').escapes, true)
  assert.equal(inspectPath('../x').escapes, true)
  assert.equal(inspectPath('..').escapes, false, '单独的 ..（末尾没斜杠）不被识别 —— 现状')
  // approval-gate.mjs:512-513 明确写「只有**开头**的上溯才算逃逸」，
  // 夹在中间的 .. 由 hasTraversalSegment() 在 isUnderRoots 里另判。
  assert.equal(inspectPath('/ws/sub/../../etc').escapes, false, '现状：中段 .. 不算 escapes')
  assert.equal(inspectPath('~/.ssh/id_rsa').absolute, true, '~ 按绝对路径处理')
  assert.equal(inspectPath('~').absolute, true)
  assert.deepEqual(inspectPath(null), { absolute: false, escapes: false, normalized: '' })
  assert.deepEqual(inspectPath('  '), { absolute: false, escapes: false, normalized: '' })
})

test('inspectPath：Windows 盘符 / UNC / 混用斜杠', () => {
  assert.equal(inspectPath('C:\\Windows\\x').absolute, true)
  assert.equal(inspectPath('C:\\Windows\\x').normalized, 'C:/Windows/x')
  assert.equal(inspectPath('\\\\server\\share\\x').absolute, true)
  assert.equal(inspectPath('..\\..\\x').escapes, true, '反斜杠上溯同样算逃逸')
})

test('escapesWorkspace：工作区内 / 外 / 恰好等于 cwd / cwd 为空', () => {
  assert.equal(escapesWorkspace('/ws/a/b.txt', '/ws', false), false)
  assert.equal(escapesWorkspace('/ws', '/ws', false), false)
  assert.equal(escapesWorkspace('/wsx/a', '/ws', false), true, '只共享前缀的兄弟目录算逃逸')
  assert.equal(escapesWorkspace('a/b.txt', '/ws', false), false, '相对路径按工作区内处理')
  assert.equal(escapesWorkspace('/WS/a', '/ws', false), true, '大小写敏感时不同')
  assert.equal(escapesWorkspace('/WS/a', '/ws', true), false, '大小写不敏感时相同（win32）')
  assert.equal(escapesWorkspace('/etc/passwd', '', false), true, 'cwd 为空时一律算逃逸')
  // 现状记录：坏输入返回 false（= 「不算逃逸」），而不是 fail-closed。
  // 调用点用 stringArg() 过滤了非字符串，所以实际到达这里的只有非空字符串。
  assert.equal(escapesWorkspace(null, '/ws', false), false)
})

test('缺陷：escapesWorkspace 放过中段 .. 的路径，isUnderRoots 却拦得住同一类（approval-gate.mjs:530）', () => {
  // 写入类工具（write/edit）只靠 escapesWorkspace 判「是否越出工作区」（见 :885），
  // 而它只认前导 ../。`/ws/../etc/passwd` 字面上以 /ws 开头，于是被当成工作区内 ——
  // 与 isUnderRoots 在 1.2.10 用 hasTraversalSegment 修掉的是同一类借道（:610-619）。
  assert.equal(
    escapesWorkspace('/ws/../etc/passwd', '/ws', false),
    true,
    '写到工作区之外必须要求审批',
  )
  assert.equal(isUnderRoots('/ws/../etc/passwd', ['/ws'], false), false, '对照：isUnderRoots 已挡住')
  assert.equal(isUnderRoots('/ws/a.txt', ['/ws'], false), true)
})