/**
 * CI 单测入口 —— 跑 `node --test`，失败时把**失败用例名**打成 GitHub annotation。
 *
 * 为什么需要它：`npm test` 直接跑 `node --test` 时，job 页面上的 annotation 只有一句
 * 「Process completed with exit code 1.」，而原始日志必须登录才能下载。于是「哪个用例
 * 在 ubuntu / windows 上失败」这件事，在没登录的浏览器里完全看不到 —— 修 CI 只能靠猜。
 *
 * 这里把 TAP 输出里的 `not ok` 行与紧随其后的 error/expected/actual 行转成
 * `::error::`（工作流命令），它们会出现在 Actions 的 annotation 里，本机/匿名都能读。
 *
 * 只用标准库、不用 shell 语法，三个平台（bash / pwsh）行为一致。
 */
import { spawnSync } from 'node:child_process'

/** 把任意文本转义成 workflow command 可接受的形式（% 与换行必须转义）。 */
function escapeCommand(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '').replaceAll('\n', '%0A')
}

// 用 TAP 而不是默认 reporter：默认 reporter 是给人看的，`not ok` 这种稳定前缀只有 TAP 有。
const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], { encoding: 'utf8' })
const output = `${run.stdout ?? ''}${run.stderr ?? ''}`

if (run.status === 0) {
  // 通过时也原样打印：失败与通过的判定逻辑不变，输出仍是完整 TAP。
  process.stdout.write(output)
  process.exit(0)
}

const lines = output.split('\n')
const failures = []
for (const raw of lines) {
  const line = raw.trimEnd()
  if (line.startsWith('not ok ')) {
    failures.push(line)
    continue
  }
  // TAP 的细节行：以 `  error:` / `  expected:` 等开头，紧跟在失败的 not ok 之后。
  const detail = line.trim()
  if (/^(error|expected|actual|operator|location|stack):/.test(detail)) {
    failures.push(`  ${detail}`)
  }
}

if (failures.length === 0) {
  // 没有 not ok 却非零退出（例如进程被杀、语法错误）：把尾巴打出来，别静默。
  console.log(`::error::单元测试非零退出（code=${String(run.status)}），但没有解析到 not ok 行`)
  process.stdout.write(lines.slice(-60).join('\n'))
  process.exit(1)
}

// GitHub 单 job 的 annotation 有数量上限，取前 40 条足够定位；完整输出仍打印在日志里。
for (const failure of failures.slice(0, 40)) {
  console.log(`::error::${escapeCommand(failure)}`)
}
console.log(`--- 完整 TAP 输出（末尾 200 行）---`)
process.stdout.write(lines.slice(-200).join('\n'))
process.exit(1)