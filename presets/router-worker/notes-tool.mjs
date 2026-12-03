/**
 * router-worker-notes — 把「任务状态」写到上下文之外的一组工具。
 *
 * ── 它解决什么问题 ────────────────────────────────────────────────────────────
 *
 * Router 模式的价值是「主对话只留高价值信息」，可长任务总有几类东西既**不属于**
 * 当前这一轮、又**不能丢**：
 *
 *   · 做了一半的结论（「第 3 个用例失败是因为 A，先绕过改了 B」）；
 *   · 用户明确交代过的偏好与硬约束（「不要动 lib/client.js」「测试必须 0 fail」）；
 *   · 跨多轮才需要回看的状态（已改了哪几个文件、还差哪一步）。
 *
 * 把它们留在对话里，每一轮请求都要为它们重付一次 token；而上下文一压缩，最先被
 * 摘要掉的恰恰是这类细节。所以给它一条**上下文之外**的通道：`note_save` 写、
 * `note_read` 按需读。这正是 Codex 的 notes/history 思路 —— 状态不塞在活跃窗口里，
 * 而是存在一个可寻址的地方，需要时再取。
 *
 * ── 它与 todo / 工单的分工 ────────────────────────────────────────────────────
 *
 *   · `todo_write` 是**当前这一轮**的进度表，随任务结束而失去意义；
 *   · 工单是**派出去的工作**，有状态机、有结果投递；
 *   · 笔记是**一段备忘**：没有状态、没有调度，只有一个 key 和一段正文。
 *
 * 所以它刻意不写进任何提示词去「强制」使用 —— 判断「这条值不值得记」是模型自己的
 * 事，工具的 description 里写清适用场景就够了。
 *
 * ── 作用域：按**会话**隔离，这是刻意的 ──────────────────────────────────────
 *
 * 每条笔记归当前会话（`exec.agent` 的 session id）。于是：
 *
 *   · 协调者的笔记只有协调者读得到；
 *   · 某个 worker 的笔记只有那个 worker 读得到 —— 协调者 `note_read` **看不到**它。
 *
 * 这不是缺陷，而是与「上下文隔离」同一个取向：worker 的中途状态属于 worker 自己，
 * 要跨会话传递就应该写在**回报**里，而不是让协调者去翻别人的草稿。两个工具的描述
 * 都写明了这一点，免得模型以为写进笔记就等于「通知了协调者」。
 *
 * ── 为什么零 import（本包预设内模块的硬约定）────────────────────────────────
 *
 * `file-info.mjs` / `ticket-create.mjs` 等同目录模块都不做相对 import：相对 import
 * 不继承入口的 `?v=N` query，改文本后会取回旧模块且不报错；而 import 一个
 * `@deepseek-ai/*` 包又会把整份 preset 的挂载绑在别人的发布节奏上。本模块照做，
 * 代价只是几个常量要自己留一份。
 *
 * ── 存储从哪来 ───────────────────────────────────────────────────────────────
 *
 * 持久层在宿主平面的 `lib/runtime.js`（sqlite + 内存两套实现），本模块在 preset
 * 内部的另一个 context，拿不到它的服务。两边约定了一个**进程级** `Symbol.for` 键
 * （与 `ticket-create.mjs` 用的是同一个）—— 不受挂载树与模块缓存键影响。
 *
 * 运行时没装（`runtime: false`）或 store 里没有笔记方法时，两个工具都**如实拒绝**，
 * 而不是假装写成功：一个「存了但读不回来」的笔记比没有笔记更糟。
 *
 * ── 长度上限 ─────────────────────────────────────────────────────────────────
 *
 * `body` 上限 8000 字符（按码点计，不是 UTF-16 码元）。超了**截断并明说**，而不是
 * 拒绝整条或静默丢尾巴 —— 拒绝会让模型反复重试，静默丢尾巴会让它以为记全了。
 * `key` 上限 120 字符，**超了直接拒**：截断一个 key 会与另一条笔记撞名，那是最难
 * 查的一种串味。
 *
 * @module dsh-router-worker/presets/router-worker/notes-tool
 */

/** Cordis 插件名，用于 loader 诊断。 */
export const name = 'router-worker-notes'

/** 只要工具注册表；持久层走进程级全局键，不走服务注入。 */
export const inject = ['tools']

/** 两个工具名 —— 必须与 `coordinator-guard.mjs` 的 `DEFAULT_KEEP` 逐字一致。 */
export const SAVE_TOOL = 'note_save'
export const READ_TOOL = 'note_read'

/**
 * Router 运行时在 `globalThis` 上的键。
 *
 * ⚠️ 必须与 `lib/runtime.js` 的 `RUNTIME_KEY` 逐字一致（同一个 `Symbol.for` 描述符），
 * 理由见文件头「存储从哪来」。
 */
const ROUTER_RUNTIME_KEY = Symbol.for('dsh-router-worker.router-runtime')

/** 正文上限（字符 / 码点）。约 2000 个汉字，足够装一段中期结论，又不至于顶掉上下文。 */
const MAX_BODY_CHARS = 8000

/** key 上限（字符）。超了拒绝，不截断 —— 截断会造成两条笔记撞名。 */
const MAX_KEY_CHARS = 120

/**
 * `note_save` 的参数表。
 *
 * `required` 是**数组**（这里交的是原始 JSON Schema，不是 `defineTool` 的 DSL）。
 */
const SAVE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: {
      type: 'string',
      description:
        'A short, stable name for this note (1-120 characters), e.g. "decisions", "user-preferences", "step-3-status". ' +
        'Keys are exact (case-sensitive) and scoped to this session: saving again under the same key overwrites that note ' +
        'instead of adding a second one. Reuse a key when you are updating the same piece of state.',
    },
    body: {
      type: 'string',
      description:
        'The note text (Markdown is fine; up to 8000 characters). Put durable state here: mid-task conclusions, ' +
        'user-stated preferences and hard constraints, what has already been changed, what remains. ' +
        'Not for one-off results you are about to report anyway.',
    },
  },
  required: ['key', 'body'],
}

/** `note_read` 的参数表：`key` 可选（不给就列目录）。 */
const READ_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: {
      type: 'string',
      description:
        'The exact key to read in full. Omit it to list every note saved in this session (key, excerpt, size, last update) ' +
        'so you can decide which one to open.',
    },
  },
}

const NOTE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: { type: 'string' },
    body: { type: 'string', description: 'Full note text.' },
    chars: { type: 'integer', description: 'Length of the full note in characters.' },
    createdAt: { type: 'string', description: 'ISO timestamp of the first save.' },
    updatedAt: { type: 'string', description: 'ISO timestamp of the last save.' },
  },
  required: ['key', 'body', 'chars', 'createdAt', 'updatedAt'],
}

const NOTE_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: { type: 'string' },
    excerpt: { type: 'string', description: 'First 200 characters of the note.' },
    chars: { type: 'integer', description: 'Length of the full note in characters.' },
    updatedAt: { type: 'string', description: 'ISO timestamp of the last save.' },
  },
  required: ['key', 'excerpt', 'chars', 'updatedAt'],
}

/**
 * 两个工具共用的输出 schema。
 *
 * `additionalProperties: false` 在**输出**方向上是硬约束（上游会校验 `execute` 的
 * 返回值），所以这里列出的字段必须与下面实际产出的逐字一致；用不到的字段整个缺席，
 * 而不是填 `null` —— `null` 会被读成「有一个值为空」，缺席才是「没有这一项」。
 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'False only when the call was refused or the store failed.' },
    message: { type: 'string', description: 'Human-readable result, or the exact refusal.' },
    key: { type: 'string', description: 'The note key, when the call targeted one.' },
    chars: { type: 'integer', description: 'Characters in the body as supplied by the caller.' },
    storedChars: { type: 'integer', description: 'Characters actually stored (differs when truncated).' },
    truncated: { type: 'boolean', description: 'True when the body exceeded the limit and was cut.' },
    found: { type: 'boolean', description: 'Keyed read only: whether that note exists.' },
    note: NOTE_SCHEMA,
    notes: {
      type: 'array',
      description: 'List mode: one summary per note, most recently updated first.',
      items: NOTE_SUMMARY_SCHEMA,
    },
  },
  required: ['ok', 'message'],
}

/**
 * 每次进程只警告一次的记录器（与本目录其余模块同款）。
 *
 * @param ctx - 插件上下文。
 * @returns 记录函数。
 */
function warnOnceFactory(ctx) {
  const seen = new Set()
  return (message) => {
    if (seen.has(message)) return
    seen.add(message)
    try {
      ctx.logger?.warn?.(`dsh-router-worker/notes-tool: ${message}`)
    } catch {
      // 日志通道不可用不能反过来炸掉会话。
    }
  }
}

/**
 * 取会话 id。
 *
 * 形状随宿主版本略有差异（`agent.session.id` / `agent.session.header.id` /
 * `agent.sessionId`），逐层试；取不到就返回 undefined，由调用方给出可读的拒绝。
 *
 * ⚠️ 这里取的是**当前会话**，不是父会话：笔记归写下它的人，不与工单的
 * `parent_session` 混用（那会变成「worker 往协调者的笔记本里写」）。
 *
 * @param agent - 调用本工具的 Agent。
 * @returns 会话 id，或 undefined。
 */
function sessionIdOf(agent) {
  for (const candidate of [agent?.session?.id, agent?.session?.header?.id, agent?.sessionId]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}

/**
 * 按**字符**（码点）截断，绝不劈开代理对。
 *
 * @param text  - 原文。
 * @param limit - 最多保留多少个字符。
 * @returns `{ text, chars, truncated }`；`chars` 是原文长度。
 */
function cutChars(text, limit) {
  const characters = [...text]
  if (characters.length <= limit) return { text, chars: characters.length, truncated: false }
  return { text: characters.slice(0, limit).join(''), chars: characters.length, truncated: true }
}

/** 毫秒时间戳 → ISO 字符串；拿不到合法数字时返回空串（schema 要求 string）。 */
function isoOf(value) {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : ''
}

/**
 * 装载本模块：注册 `note_save` 与 `note_read`。
 *
 * @param ctx - preset scope 的插件上下文。
 * @param config - `{ enabled }`（见 `composition.mjs` 那一行）。
 */
export function apply(ctx, config) {
  if (config?.enabled === false) return

  const warn = warnOnceFactory(ctx)

  /**
   * 取笔记存储。
   *
   * 运行时句柄在 `globalThis` 的进程级符号上（见文件头）。除了「有没有」之外还
   * 检查三个方法是否存在：老版本运行时 / 热替换到一半的实例可能只有一个不完整的
   * store，那种情况下调用会变成 `TypeError`，离根因很远。
   *
   * @returns 可用的 store，或 undefined。
   */
  const storeOf = () => {
    const handle = globalThis[ROUTER_RUNTIME_KEY]
    if (handle === undefined || handle === null || typeof handle !== 'object') return undefined
    const store = handle.store
    if (store === undefined || store === null || typeof store !== 'object') return undefined
    if (typeof store.upsertNote !== 'function') return undefined
    if (typeof store.getNote !== 'function' || typeof store.listNotes !== 'function') return undefined
    return store
  }

  /**
   * 统一的「取 store + 取会话」前置。
   *
   * @returns `{ store, session }`，或 `{ error }`（一条可直接返回的拒绝）。
   */
  const contextOf = (exec) => {
    const store = storeOf()
    if (store === undefined) {
      return {
        error: {
          ok: false,
          message:
            'Notes are unavailable: the router runtime (and its store) is not installed in this deployment. ' +
            'Do not retry; keep the state in your reply instead.',
        },
      }
    }
    const session = sessionIdOf(exec?.agent)
    if (session === undefined) {
      return {
        error: {
          ok: false,
          message: 'Notes are unavailable: this tool could not resolve the current session id (exec.agent was undefined).',
        },
      }
    }
    return { store, session }
  }

  /**
   * `note_save`：写入/覆盖当前会话的一条笔记。
   *
   * @param args - `{ key, body }`。
   * @param exec - 工具执行输入（含 `agent`）。
   * @returns 输出对象。
   */
  const save = (args, exec) => {
    const rawKey = typeof args?.key === 'string' ? args.key.trim() : ''
    if (rawKey === '') {
      return { ok: false, message: 'A non-empty `key` is required: it is how you will read this note back later.' }
    }
    if ([...rawKey].length > MAX_KEY_CHARS) {
      return {
        ok: false,
        message:
          `The key is ${[...rawKey].length} characters, over the ${MAX_KEY_CHARS} limit. ` +
          'Use a short stable name (e.g. "decisions", "step-3-status"); a truncated key would overwrite a different note.',
      }
    }
    if (typeof args?.body !== 'string' || args.body.trim() === '') {
      return {
        ok: false,
        message: 'A non-empty `body` is required. Notes are for durable state worth re-reading, not for empty markers.',
      }
    }

    const ready = contextOf(exec)
    if (ready.error !== undefined) return ready.error

    const cut = cutChars(args.body, MAX_BODY_CHARS)
    try {
      ready.store.upsertNote(ready.session, rawKey, cut.text)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`saving note "${rawKey}" failed: ${message} [NOTES-SAVE-FAILED]`)
      return { ok: false, key: rawKey, message: `Saving the note failed: ${message}` }
    }

    const message = cut.truncated
      ? `Saved note "${rawKey}" (kept the first ${MAX_BODY_CHARS} of ${cut.chars} characters; the tail was dropped).`
      : `Saved note "${rawKey}" (${cut.chars} characters).`
    return {
      ok: true,
      key: rawKey,
      chars: cut.chars,
      storedChars: [...cut.text].length,
      truncated: cut.truncated,
      message,
    }
  }

  /**
   * `note_read`：给 key 读全文，不给 key 列目录。
   *
   * @param args - `{ key? }`。
   * @param exec - 工具执行输入（含 `agent`）。
   * @returns 输出对象。
   */
  const read = (args, exec) => {
    const ready = contextOf(exec)
    if (ready.error !== undefined) return ready.error

    const hasKey = args?.key !== undefined && args?.key !== null
    if (!hasKey) {
      let notes
      try {
        notes = ready.store.listNotes(ready.session)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        warn(`listing notes failed: ${message} [NOTES-READ-FAILED]`)
        return { ok: false, message: `Listing notes failed: ${message}` }
      }
      const rows = Array.isArray(notes) ? notes : []
      if (rows.length === 0) {
        return { ok: true, notes: [], message: 'No notes saved in this session yet. Use note_save to write one.' }
      }
      return {
        ok: true,
        notes: rows.map((row) => ({
          key: String(row.key ?? ''),
          excerpt: String(row.excerpt ?? ''),
          chars: Number.isFinite(row.chars) ? row.chars : 0,
          updatedAt: isoOf(row.updated_at),
        })),
        message: `${rows.length} note(s) in this session, most recently updated first. Call note_read with a key for the full text.`,
      }
    }

    if (typeof args.key !== 'string' || args.key.trim() === '') {
      return { ok: false, message: '`key` must be a non-empty string; omit it entirely to list all notes.' }
    }
    const key = args.key.trim()
    let row
    try {
      row = ready.store.getNote(ready.session, key)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`reading note "${key}" failed: ${message} [NOTES-READ-FAILED]`)
      return { ok: false, key, message: `Reading the note failed: ${message}` }
    }
    if (row === undefined || row === null) {
      // 「没这条」不是工具坏了，所以 ok 保持 true、用 found 说明 —— 否则模型会以为
      // 存储出错而放弃，而不是换一个 key 或直接写一条。
      return {
        ok: true,
        found: false,
        key,
        notes: [],
        message: `No note named "${key}" in this session. Call note_read without a key to list what exists.`,
      }
    }
    const body = String(row.body ?? '')
    return {
      ok: true,
      found: true,
      key,
      note: {
        key,
        body,
        chars: [...body].length,
        createdAt: isoOf(row.created_at),
        updatedAt: isoOf(row.updated_at),
      },
      message: `Note "${key}" (${[...body].length} characters, updated ${isoOf(row.updated_at)}).`,
    }
  }

  /**
   * 注册一个工具。两个工具的形状只差参数表与 execute，抽出来避免复制粘贴时漏改。
   *
   * @param tool - `{ name, description, parameters, render, execute }`。
   */
  const register = (tool) => {
    try {
      ctx.tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output: { schema: OUTPUT_SCHEMA, render: tool.render },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          return tool.execute(args, exec)
        },
      })
    } catch (error) {
      warn(
        `registering "${tool.name}" failed: ${error instanceof Error ? error.message : String(error)} [NOTES-SKIPPED reason=register-threw]`,
      )
    }
  }

  register({
    name: SAVE_TOOL,
    description:
      'Save (or overwrite) one named note for THIS session, outside the conversation context. ' +
      'Write a note when the state must survive many turns or a context compaction: a mid-task conclusion you will need later, ' +
      'a preference or hard constraint the user stated, what you have already changed and what remains. ' +
      'Do NOT write one-off results you are about to report anyway, or things you can re-derive cheaply. ' +
      'Notes are session-scoped: a delegated worker\'s notes are NOT visible to the coordinator, so report conclusions back explicitly. ' +
      'Saving again under the same key replaces that note (createdAt is preserved, updatedAt is refreshed).',
    parameters: SAVE_PARAMETERS,
    render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    execute: save,
  })

  register({
    name: READ_TOOL,
    description:
      'Read a note by exact key (full text), or omit the key to list every note saved in this session (key, excerpt, size, last update). ' +
      'Use it when a task resumes after a long gap or a compaction, or before deciding whether a conclusion is already written down. ' +
      'It never returns notes from other sessions: your own notes only.',
    parameters: READ_PARAMETERS,
    render: (_args, value) => {
      const message = String(value?.message ?? '')
      if (value?.ok !== true) return [{ type: 'text', text: message }]
      if (value.note !== undefined) {
        return [{ type: 'text', text: `${message}\n\n${value.note.body}` }]
      }
      const notes = Array.isArray(value.notes) ? value.notes : []
      if (notes.length === 0) return [{ type: 'text', text: message }]
      const lines = notes.map((note) => `- ${note.key} (${note.chars} chars, updated ${note.updatedAt}): ${note.excerpt}`)
      return [{ type: 'text', text: `${message}\n\n${lines.join('\n')}` }]
    },
    execute: read,
  })

  ctx.logger?.info?.(
    `dsh-router-worker: registered "${SAVE_TOOL}" and "${READ_TOOL}" \u2014 task state can live outside the context window [NOTES-ENGAGED]`,
  )
}