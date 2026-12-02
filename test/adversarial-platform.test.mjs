/**
 * 对抗性测试 · platform —— 用难看的真实路径把 isPathWithin 的边界钉住。
 *
 * platform.js 的所有判断都靠显式 platform 参数注入，因此这里不需要 mock
 * process.platform（那是刻意的设计，见模块头注释）；本文件在三平台取值下各跑一遍。
 *
 * 运行： node --test test/adversarial-platform.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isWindows,
  isCaseInsensitive,
  normalizeSlashes,
  isPathWithin,
  tempRoots,
  shellTools,
} from '../lib/platform.js'

const ALL = ['win32', 'darwin', 'linux']

// ───────────────────────────────────────────────────────────────────────────
// UNC
// ───────────────────────────────────────────────────────────────────────────
test('UNC 路径：normalizeSlashes 会吃掉开头的双反斜杠（\\\\server\\share → /server/share）', () => {
  assert.equal(normalizeSlashes('\\\\server\\share\\dir'), '/server/share/dir')
  // 这不是笔误：`/\/{2,}/g` 会把开头的 `\\`→`//` 折叠成 `/`。
  assert.equal(normalizeSlashes('//server/share'), '/server/share')
})

test('UNC 根下的路径判为「在根内」（两侧同样被折叠，所以结论仍然对）', () => {
  for (const p of ALL) {
    assert.equal(isPathWithin('\\\\server\\share\\a\\b.txt', '\\\\server\\share', p), true, p)
  }
})

test('UNC 折叠的后果：本地 POSIX 路径 /server/share 与 UNC 根无法区分（别名风险）', () => {
  assert.equal(
    isPathWithin('/server/share/secret', '\\\\server\\share', 'win32'),
    true,
    '一个本地 /server/share 路径会被判成落在 UNC 共享根之内',
  )
  assert.equal(isPathWithin('/server/share/secret', '//server/share', 'linux'), true)
})

test('只差一个字符的 UNC 共享名不匹配（前缀要求 / 边界）', () => {
  assert.equal(isPathWithin('\\\\server\\share2\\a', '\\\\server\\share', 'win32'), false)
  assert.equal(isPathWithin('\\\\server\\share', '\\\\server\\share2', 'win32'), false)
})

// ───────────────────────────────────────────────────────────────────────────
// POSIX 根
// ───────────────────────────────────────────────────────────────────────────
test('POSIX 根 "/" 作为 root：一切路径都判 false（去尾斜杠把根去空了）', () => {
  for (const p of ALL) {
    assert.equal(
      isPathWithin('/tmp/x', '/', p),
      false,
      `${p}：root='/' 被 replace(/\\/+$/,'') 变成空串，直接 fail-closed`,
    )
  }
  assert.equal(isPathWithin('/', '/', 'linux'), false, '连根自身都不在里面')
})

test('Windows 盘符根 C:\\ 作为 root：能匹配（去尾斜杠后还剩 C:）', () => {
  assert.equal(isPathWithin('C:\\Users\\a', 'C:\\', 'win32'), true)
  assert.equal(isPathWithin('C:\\', 'C:\\', 'win32'), true)
  assert.equal(isPathWithin('D:\\a', 'C:\\', 'win32'), false)
})

test('相对路径当 root：纯词法前缀仍然成立（可能误判）', () => {
  assert.equal(isPathWithin('ws/a', 'ws', 'linux'), true)
  assert.equal(isPathWithin('wsx/a', 'ws', 'linux'), false)
  assert.equal(isPathWithin('ws', '', 'linux'), false, '空 root 一律 false')
})

// ───────────────────────────────────────────────────────────────────────────
// 盘符与大小写
// ───────────────────────────────────────────────────────────────────────────
test('盘符大小写：win32 折叠大小写后匹配；darwin / linux 大小写敏感，不匹配', () => {
  assert.equal(isPathWithin('c:/Users/A', 'C:/Users', 'win32'), true)
  assert.equal(isPathWithin('c:/Users/A', 'C:/Users', 'darwin'), false)
  assert.equal(isPathWithin('c:/Users/A', 'C:/Users', 'linux'), false)
})

test('大小写折叠只发生在 win32：同名不同大小写的目录不算同一棵', () => {
  assert.equal(isPathWithin('/WS/a', '/ws', 'win32'), true)
  assert.equal(isPathWithin('/WS/a', '/ws', 'linux'), false)
})

test('未知平台字符串不会退化成 Windows 语义（isWindows 精确匹配 win32）', () => {
  for (const weird of ['WIN32', 'Win32', 'windows', '', null, undefined, 0, {}]) {
    assert.equal(isWindows(weird), false)
    assert.equal(isCaseInsensitive(weird), false)
  }
  assert.equal(isPathWithin('/WS/a', '/ws', 'WIN32'), false, '大写平台名 → 大小写敏感')
})

// ───────────────────────────────────────────────────────────────────────────
// 斜杠混用 / 尾斜杠
// ───────────────────────────────────────────────────────────────────────────
test('反斜杠与正斜杠混用：两侧都规范化后能匹配', () => {
  assert.equal(isPathWithin('C:\\ws/sub\\a', 'C:/ws/sub', 'win32'), true)
  assert.equal(isPathWithin('/ws\\sub/a', '/ws/sub', 'linux'), true)
})

test('尾斜杠：path 带尾斜杠 / root 带一个或多个尾斜杠，结果不变', () => {
  assert.equal(isPathWithin('/ws/', '/ws', 'linux'), true)
  assert.equal(isPathWithin('/ws/a/', '/ws/', 'linux'), true)
  assert.equal(isPathWithin('/ws/a', '/ws///', 'linux'), true)
  assert.equal(isPathWithin('/ws//a', '/ws', 'linux'), true, '连续斜杠被折叠')
})

test('只有斜杠的 path 与空串：一律 false，不抛错', () => {
  for (const bad of ['', '   ', '/', '///', '\\\\']) {
    assert.equal(isPathWithin(bad, '/ws', 'linux'), false, `path=${JSON.stringify(bad)}`)
  }
  assert.equal(isPathWithin('/ws/a', '   ', 'linux'), false)
})

// ───────────────────────────────────────────────────────────────────────────
// .. 穿越
// ───────────────────────────────────────────────────────────────────────────
test('.. 穿越不被拦：纯词法前缀判断会把 /ws/../etc/passwd 判成在 /ws 内', () => {
  assert.equal(
    isPathWithin('/ws/../etc/passwd', '/ws', 'linux'),
    true,
    '文档明确说这里只做词法比较（策略层另拦），此断言是把风险钉住',
  )
  assert.equal(isPathWithin('C:\\ws\\..\\Windows\\System32', 'C:\\ws', 'win32'), true)
})

test('.. 出现在前面时也能绕过：/ws/sub/../../etc 仍以 /ws/ 开头', () => {
  assert.equal(isPathWithin('/ws/sub/../../etc', '/ws', 'linux'), true)
})

// ───────────────────────────────────────────────────────────────────────────
// 非 ASCII / 空格 / 超长
// ───────────────────────────────────────────────────────────────────────────
test('非 ASCII（中文、emoji、组合字符）与空格路径正常匹配', () => {
  assert.equal(isPathWithin('/用户/张 三/文件.txt', '/用户/张 三', 'linux'), true)
  assert.equal(isPathWithin('/ws/👨‍👩‍👧/a', '/ws/👨‍👩‍👧', 'linux'), true)
  assert.equal(isPathWithin('/ws/e\u0301/a', '/ws/é', 'linux'), false, '组合 vs 预组合不相等（不做 NFC 归一）')
})

test('目录名末尾的空格会被 trim 掉（POSIX 上合法的目录名因此匹配错）', () => {
  assert.equal(normalizeSlashes('/ws /a').endsWith('/ws /a'), true)
  // root 的尾部空格被 trim ⇒ '/ws ' 变成 '/ws'，于是 '/ws /a' 不再以 '/ws/' 开头。
  assert.equal(isPathWithin('/ws /a', '/ws ', 'linux'), false, '名字带尾空格的 root 直接失效')
  assert.equal(isPathWithin('/ws/ a', '/ws', 'linux'), true, '子项里的空格不受影响')
})

test('超长路径（>260）不截断：最长的那个仍能匹配，差一个字符就不匹配', () => {
  const deep = '/ws/' + 'd'.repeat(300)
  assert.equal(isPathWithin(deep, '/ws', 'linux'), true)
  assert.equal(isPathWithin(`${deep}x`, deep, 'linux'), false, '前缀相同但没有 / 边界')
  assert.equal(isPathWithin(`${deep}/f`, deep, 'linux'), true)
  const longRoot = '/ws/' + 'r'.repeat(3000)
  assert.equal(isPathWithin(`${longRoot}/f`, longRoot, 'linux'), true, '3000 字也不截断')
})

test('Windows 长路径前缀 \\\\?\\C:\\... 规范化后与普通根不匹配（known landmine）', () => {
  const extended = '\\\\?\\C:\\ws\\a.txt'
  assert.equal(normalizeSlashes(extended), '/?/C:/ws/a.txt', '前缀变成 /?/')
  assert.equal(isPathWithin(extended, 'C:\\ws', 'win32'), false)
})

// ───────────────────────────────────────────────────────────────────────────
// 相邻前缀陷阱
// ───────────────────────────────────────────────────────────────────────────
test('同级但只共享前缀的目录不算在内（要求 / 边界）', () => {
  assert.equal(isPathWithin('/workspace/a', '/work', 'linux'), false)
  assert.equal(isPathWithin('/work', '/workspace', 'linux'), false)
  assert.equal(isPathWithin('C:\\Users\\ab', 'C:\\Users\\a', 'win32'), false)
})

test('root 是 path 的父级多段时仍成立', () => {
  assert.equal(isPathWithin('/a/b/c/d', '/a/b', 'linux'), true)
  assert.equal(isPathWithin('/a/bc/d', '/a/b', 'linux'), false)
})

// ───────────────────────────────────────────────────────────────────────────
// 其余导出：三平台一致性
// ───────────────────────────────────────────────────────────────────────────
test('shellTools / tempRoots：三平台分支正确且互斥', () => {
  assert.deepEqual(shellTools('win32'), { pwshDisabled: false, bashDisabled: true })
  for (const p of ['darwin', 'linux']) {
    assert.deepEqual(shellTools(p), { pwshDisabled: true, bashDisabled: false })
    assert.deepEqual(tempRoots(p), ['/tmp', '/var/tmp'])
  }
  assert.deepEqual(tempRoots('win32'), ['%LOCALAPPDATA%\\Temp', 'C:\\Windows\\Temp', '/tmp'])
  assert.equal(shellTools('win32').bashDisabled, !shellTools('win32').pwshDisabled, '两者必须相反')
})

test('tempRoots 里 win32 的条目是**提示**不是真实路径（未展开 %LOCALAPPDATA%）', () => {
  const roots = tempRoots('win32')
  assert.ok(roots.some((r) => r.includes('%LOCALAPPDATA%')))
  assert.ok(!roots.some((r) => r.includes(process.env.LOCALAPPDATA ?? '\u0000unset')), '不读环境变量')
})