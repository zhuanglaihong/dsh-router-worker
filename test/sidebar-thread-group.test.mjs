/**
 * 侧栏「按 thread 分组」回归测试 —— 与 sidebar-structure 同款零依赖做法：
 * node:test + node:assert/strict + node:vm，直接驱动真实 `lib/client.js`，
 * 用一个只实现 client.js 用到的那部分 DOM 的 stub（不需要 Electron / jsdom）。
 *
 * 覆盖需求：
 *   1. 连续同 thread 的子会话收进一个 group（组头含主题名 / 条数 / 最近摘要 / 聚合状态）；
 *   2. 无 thread 的子会话收进固定的「未分类（历史会话）」组：默认收起、固定排最后、
 *      空时不渲染，且收起键与 thread 组互不污染；
 *   3. 摘要缺失时组头照画、只是不显示摘要段；
 *   4. 组展开/收起状态在重画（MutationObserver 路径 / 宿主重画）后保持；
 *   5. 工单轮询在有活时保持 2.5s，全闲或页面隐藏时退避到 4 倍。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const CLIENT_URL = new URL('../lib/client.js', import.meta.url)
const src = fs.readFileSync(CLIENT_URL, 'utf8')

/* ── 极简 DOM stub（与 sidebar-structure.test.mjs 同一套，按需补了 style）── */
class El {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {};
    this.style = {}; this.textContent = ''; this._listeners = {};
    this.parentNode = null; this.isConnected = true;
  }
  /* 渲染安全探针：client.js 只允许 textContent / createElement 组 DOM。
     任何 innerHTML / outerHTML / insertAdjacentHTML 都视为潜在 XSS 注入，立刻
     抛错 —— 否则实现即使改成 innerHTML 拼接，textContent 断言也可能照样通过，
     安全断言等于不存在。 */
  get innerHTML() { return this._innerHTML ?? ''; }
  set innerHTML(v) {
    this._innerHTML = String(v);
    this.__unsafeHtml = String(v);
    throw new Error('innerHTML assignment is forbidden in client.js rendering: ' + String(v).slice(0, 80));
  }
  get outerHTML() { return ''; }
  set outerHTML(v) {
    this.__unsafeHtml = String(v);
    throw new Error('outerHTML assignment is forbidden in client.js rendering');
  }
  insertAdjacentHTML(_pos, html) {
    this.__unsafeHtml = String(html);
    throw new Error('insertAdjacentHTML is forbidden in client.js rendering');
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  hasAttribute(k) { return this.attrs[k] != null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) {
    if (c.parentNode) c.parentNode.children = c.parentNode.children.filter(x => x !== c);
    c.parentNode = this; this.children.push(c); return c;
  }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.children = c.parentNode.children.filter(x => x !== c);
    c.parentNode = this;
    const i = this.children.indexOf(ref);
    this.children.splice(i < 0 ? this.children.length : i, 0, c);
    return c;
  }
  insertAdjacentElement(_pos, c) {
    const p = this.parentNode;
    if (p) {
      if (c.parentNode) c.parentNode.children = c.parentNode.children.filter(x => x !== c);
      const i = p.children.indexOf(this);
      c.parentNode = p; p.children.splice(i + 1, 0, c);
    }
    return c;
  }
  addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); }
  remove() {
    if (this.parentNode) {
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
    }
    this.parentNode = null; this.isConnected = false;
    for (const c of this.children) c.isConnected = false;
  }
  querySelector(sel) { return qsa(sel, this).filter(n => n !== this)[0] ?? null; }
  querySelectorAll(sel) { return qsa(sel, this).filter(n => n !== this); }
  get firstChild() { return this.children[0] ?? null; }
  get parentElement() { return this.parentNode; }
  get offsetLeft() { return 30; }
  get offsetWidth() { return 16; }
}
function walk(node, out = []) { out.push(node); for (const c of node.children) walk(c, out); return out; }
function qsa(sel, root) {
  const all = walk(root);
  if (sel.startsWith('[data-row-key^="session:"]'))
    return all.filter(n => (n.getAttribute('data-row-key') || '').startsWith('session:'));
  const m = sel.match(/^\[([^\]=]+)\]$/);
  if (m) return all.filter(n => n.getAttribute(m[1]) != null);
  return [];
}
/** 节点是否在某个带指定属性的祖先内部。 */
function inside(node, attr) {
  for (let p = node.parentNode; p; p = p.parentNode) if (p.hasAttribute?.(attr)) return true;
  return false;
}
function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

const baseById = () => ({
  c1: { id: 'c1', origin: 'subagent', parentId: 'p1', displayTitle: 'worker one', running: true, createdAt: 1 },
  c2: { id: 'c2', origin: 'subagent', parentId: 'p1', displayTitle: 'worker two', running: false, createdAt: 2 },
  c3: { id: 'c3', origin: 'subagent', parentId: 'p1', displayTitle: 'worker three', running: false, createdAt: 3 },
});

function mkEnv({ payload, payloads, byId = baseById(), config, waiting } = {}) {
  const body = new El('body'), head = new El('head'), listRoot = new El('div');
  body.appendChild(listRoot);
  const rows = {};
  for (const id of ['p1', 'p2', 'p3']) {
    const r = new El('div'); r.setAttribute('data-row-key', 'session:' + id);
    const title = new El('span'); title.textContent = '会话 ' + id; r.appendChild(title);
    listRoot.appendChild(r);
    rows[id] = r;
  }
  const snapshot = {
    byId,
    projectionsBySession: {
      p1: { values: { subagentCatalog: [
        { id: 'c1', label: '核对版本号' }, { id: 'c2', label: '统计行数' }, { id: 'c3', label: '整理清单' },
      ] } },
    },
  };
  const subs = [];
  const sessions = {
    list: { getSnapshot: () => snapshot, subscribe: (fn) => { subs.push(fn); return () => {}; } },
    open: () => {},
  };
  const documentStub = {
    baseURI: 'dsh-app://app/', head, body, documentElement: body,
    getElementById: (id) => walk(body).find(n => n.attrs.id === id) ?? null,
    createElement: (t) => new El(t),
    createElementNS: () => new El('svg'),
    querySelectorAll: (sel) => qsa(sel, body),
    querySelector: (sel) => qsa(sel, body)[0] ?? null,
  };
  let registration = null;
  const window = { __ModuleLoader__: { load: (r) => { registration = r; } } };
  const reactStub = { createElement: () => ({}), useSyncExternalStore: (_s, g) => g(), useState: (i) => [i, () => {}], useEffect: () => {} };
  const requireStub = (n) => n === 'react' ? reactStub : (() => { throw new Error('unexpected require ' + n); })();
  const queue = Array.isArray(payloads) ? [...payloads] : null;
  const fetchStub = async () => {
    const next = queue
      ? (queue.length > 1 ? queue.shift() : queue[0])
      : (payload ?? { ok: true, value: [], threads: [] });
    return { json: async () => next };
  };
  const store = memoryStorage();
  /**
   * 轮询用的 setTimeout：把 tick 自己的重排回调与**它申请的间隔**一起收起来。
   * 间隔要能断言，否则「闲时退避」这条需求在测试里等于没写。
   */
  const timers = [];
  const sandbox = {
    window, require: requireStub, document: documentStub, console,
    localStorage: store, fetch: fetchStub,
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    setTimeout: (fn, ms) => { if (typeof fn === 'function') timers.push({ fn, ms }); return 0; },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    MutationObserver: class { observe() {} disconnect() {} },
    URL, Symbol, Object, Array, Map, Set, Number, String, JSON, Date, Math, parseInt, Boolean, RegExp, Error, TypeError,
    HTMLElement: El,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const module = registration.factory(requireStub);
  /**
   * 插件配置（configForms）的可选替身。命名空间不认识就直接抛错 —— 否则实现
   * 换成随便哪个命名空间去读上限，测试也照样通过，等于没验。
   */
  const configForms = config === undefined ? undefined : {
    get: (ns) => {
      if (ns !== 'router-worker') throw new Error('unexpected config namespace: ' + String(ns));
      return { getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: config }) };
    },
  };
  /**
   * uiSession 的可选替身：`waiting` 形如 `{ c1: 'approval' }`，只够让
   * childWaitingKind 认出来（等待确认的组必须永远不被上限折掉）。
   */
  const statusMap = new Map(Object.entries(waiting ?? {}).map(([id, kind]) => [
    id, { running: true, pendingInteraction: { kind, key: kind + ':1', sessionId: id }, completionUnread: false },
  ]));
  const uiSession = waiting === undefined ? undefined : {
    sessionStatus: { getSnapshot: () => statusMap, subscribe: () => () => {} },
  };
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: () => {}, bind: () => (k) => k },
    slots: { inject: () => () => {}, register: () => () => {} },
    get: (n) => n === 'sessions' ? sessions
      : n === 'configForms' ? configForms
      : n === 'uiSession' ? uiSession
      : undefined,
    inject: () => ({}),
    sessions,
  };
  let applyErr = null;
  try { module.apply(ctx); } catch (e) { applyErr = e; }
  return {
    body, listRoot, rows, applyErr, store, snapshot, subs, timers, documentStub,
    settle: () => new Promise(r => setTimeout(r, 60)),
    /** 手动触发下一次轮询（真实环境里由 setTimeout 排期）。 */
    poll: async () => {
      const entry = timers.shift();
      if (entry) await entry.fn();
      await new Promise(r => setTimeout(r, 60));
    },
    redraw: () => { for (const fn of subs) fn(); },
  };
}

function inspect(env) {
  const all = walk(env.body);
  return {
    applyErr: env.applyErr,
    groups: all.filter(n => n.hasAttribute('data-dsh-router-worker-group')),
    heads: all.filter(n => n.hasAttribute('data-dsh-router-worker-group-head')),
    bodies: all.filter(n => n.hasAttribute('data-dsh-router-worker-group-body')),
    names: all.filter(n => n.hasAttribute('data-dsh-router-worker-group-name')),
    counts: all.filter(n => n.hasAttribute('data-dsh-router-worker-group-count')),
    summaries: all.filter(n => n.hasAttribute('data-dsh-router-worker-group-summary')),
    statuses: all.filter(n => n.hasAttribute('data-dsh-router-worker-group-status')),
    childRows: all.filter(n => n.hasAttribute('data-dsh-router-worker-row')),
    /** 「更早的 N 条会话」这一行（顶层条目上限的折叠入口）。 */
    overflow: all.filter(n => n.hasAttribute('data-dsh-router-worker-overflow')),
  };
}

/**
 * 造 count 条子会话，每条一个**独立 thread**（= 侧栏里 count 个顶层组），
 * 另外可选 `loose: n` 条不带 thread 的（进未分类组）。
 * @returns {{ byId: object, threads: object }}
 */
function manyChildren(count, { loose = 0, overrides = {} } = {}) {
  const byId = {};
  const threads = [];
  const pad = (i) => 'w' + String(i).padStart(2, '0');
  for (let i = 1; i <= count; i += 1) {
    byId[pad(i)] = { id: pad(i), origin: 'subagent', parentId: 'p1',
      displayTitle: '工单' + i, running: false, createdAt: i, ...(overrides[pad(i)] || {}) };
    threads.push({ id: 't' + pad(i), parent: 'p1', title: '摘要' + i, status: 'succeeded',
      session: pad(i), thread: '工单' + i });
  }
  for (let i = 1; i <= loose; i += 1) {
    const id = 'x' + i;
    byId[id] = { id, origin: 'subagent', parentId: 'p1', displayTitle: '历史' + i, running: false, createdAt: count + i };
  }
  return { byId, threads: { ok: true, value: [], threads } };
}

const threadPayload = () => ({
  ok: true,
  value: [
    { id: 't2', parent: 'p1', title: '最近一条摘要', status: 'queued', worker_session: 'c2', thread: '打包清单' },
    { id: 't1', parent: 'p1', title: '第一份摘要', status: 'running', worker_session: 'c1', thread: '打包清单' },
  ],
  threads: [
    { parent: 'p1', session: 'c2', thread: '打包清单', summary: '最近一条摘要' },
    { parent: 'p1', session: 'c1', thread: '打包清单', summary: '第一份摘要' },
  ],
});

test('有 thread：连续两条收进一组，组头显示主题名/条数/最近摘要/运行中', async () => {
  const env = mkEnv({ payload: threadPayload() });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null);
  assert.equal(r.groups.length, 2, 'c1+c2 同 thread → 一个 thread 组 + 一个未分类组');
  assert.equal(r.groups[0].getAttribute('data-thread'), '打包清单');
  assert.equal(r.groups[0].getAttribute('data-running'), 'true', '任一成员 running → 组头显示运行中');
  assert.equal(r.names[0].textContent, '打包清单');
  assert.equal(r.counts[0].textContent, '2 条');
  assert.equal(r.summaries.length, 1, '有摘要时画摘要段');
  assert.equal(r.summaries[0].textContent, '最近一条摘要', '取组内最近一条（c2）的摘要');
  assert.equal(r.statuses[0].textContent, '运行中');
  assert.equal(r.childRows.length, 3, '组内 2 条 + 未分类组里的 c3');
  const groupedRows = r.childRows.filter(n => inside(n, 'data-dsh-router-worker-group'));
  assert.equal(groupedRows.length, 3, '三条子会话都在组里（thread 组 2 条 + 未分类组 1 条）');
  const flatRows = r.childRows.filter(n => !inside(n, 'data-dsh-router-worker-group'));
  assert.equal(flatRows.length, 0, '不再有平铺行：c3 进未分类组，不混进打包清单组');
  // c3 明确在未分类组里，而不是打包清单那组。
  assert.equal(inside(r.childRows[2], 'data-dsh-router-worker-ungrouped'), true, 'c3 归入未分类组');
  assert.deepEqual(r.names.map(n => n.textContent), ['打包清单', '未分类（历史会话）'], '未分类组固定排最后');
  assert.equal(r.counts[1].textContent, '1 条');
  assert.equal(r.heads[1].getAttribute('aria-expanded'), 'false', '未分类组默认收起');
  assert.equal(r.bodies[1].style.display, 'none', '默认收起 → 组内子行隐藏');
});

test('无 thread：全部收进未分类组，默认收起、组头带条数', async () => {
  const env = mkEnv({ payload: { ok: true, value: [], threads: [] } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null);
  assert.equal(r.groups.length, 1, '三条都没有 thread → 恰好一个未分类组');
  assert.equal(r.heads.length, 1);
  assert.equal(r.groups[0].getAttribute('data-dsh-router-worker-ungrouped'), '1');
  assert.equal(r.groups[0].hasAttribute('data-thread'), false, '未分类组不冒充 thread 组');
  assert.equal(r.names[0].textContent, '未分类（历史会话）');
  assert.equal(r.counts[0].textContent, '3 条', '组头显示条数');
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false', '默认收起');
  assert.equal(r.bodies[0].style.display, 'none');
  assert.equal(r.childRows.length, 3, '三条子会话都在组内（收起只是 display:none）');
  assert.equal(r.childRows.filter(n => inside(n, 'data-dsh-router-worker-ungrouped')).length, 3);
  const flat = r.childRows.filter(n => !inside(n, 'data-dsh-router-worker-group'));
  assert.equal(flat.length, 0, '不再有默认铺开的历史行');
});

test('摘要缺失：组头照画，只是不显示摘要段', async () => {
  const payload = threadPayload();
  payload.threads = payload.threads.map((t) => ({ ...t, summary: '' }));
  payload.value = payload.value.map((t) => ({ ...t, title: '' }));
  const env = mkEnv({ payload });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.groups.length, 2, '一个 thread 组 + 一个未分类组（c3）');
  assert.equal(r.summaries.length, 0, '取不到摘要就不画摘要段');
  assert.equal(r.names[0].textContent, '打包清单', '主题名仍在');
  assert.equal(r.childRows.filter(n => inside(n, 'data-dsh-router-worker-group')).length, 3);
});

test('展开状态保持：点组头收起 → 重画后仍是收起，且写进 localStorage', async () => {
  const env = mkEnv({ payload: threadPayload() });
  await env.settle();
  let r = inspect(env);
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'true', '默认展开');
  assert.notEqual(r.bodies[0].style.display, 'none');

  const click = r.heads[0]._listeners.click?.[0];
  assert.equal(typeof click, 'function');
  click({ preventDefault() {}, stopPropagation() {} });

  r = inspect(env);
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false');
  assert.equal(r.bodies[0].style.display, 'none', '收起后组内子行隐藏');
  const saved = JSON.parse(env.store.getItem('dsh-router-worker:group-collapsed'));
  assert.deepEqual(saved, { 'p1\u0000#c1': true }, '键是「父会话 + thread 最早成员 id」，thread 改名不丢收起态');
  assert.equal(env.store.getItem('dsh-router-worker:ungrouped-expanded'), null, '未分类组的状态不写进 thread 键');

  // 模拟宿主重画：会话状态变化 → 订阅回调 → 整棵树重建（可见成员不变）。
  env.snapshot.byId.c1.running = false;
  env.redraw();

  r = inspect(env);
  assert.equal(r.groups.length, 2, '重画后组还在（thread 组 + 未分类组）');
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false', '重画后仍保持收起');
  assert.equal(r.bodies[0].style.display, 'none');
  assert.equal(r.counts[0].textContent, '2 条', '重画后成员数不变');
});

test('老接口没有 threads / thread 字段：全部进未分类组，不抛错', async () => {
  const env = mkEnv({ payload: { ok: true, value: [
    { id: 't1', parent: 'p1', title: '旧工单', status: 'running', worker_session: 'c1' },
  ] } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null);
  assert.equal(r.groups.length, 1, '拿不到任何 thread → 只有一个未分类组');
  assert.equal(r.names[0].textContent, '未分类（历史会话）');
  assert.equal(r.counts[0].textContent, '3 条');
  assert.equal(r.childRows.length, 3);
});

test('安全：thread 名与摘要按纯文本渲染，不产生可执行标签', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const env = mkEnv({ payload: {
    ok: true,
    value: [{ id: 't1', parent: 'p1', title: evil, status: 'running', worker_session: 'c1', thread: evil }],
    threads: [{ parent: 'p1', session: 'c1', thread: evil, summary: evil }],
  } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null, '渲染不得因恶意字符串抛错');
  assert.equal(r.groups.length, 2, '恶意 thread 归一组，其余两条进未分类组');
  // textContent 逐字等于原字符串：说明它是文本节点，而不是被解析出的 HTML。
  assert.equal(r.names[0].textContent, evil, 'thread 名必须作为纯文本');
  assert.equal(r.summaries[0].textContent, evil, '摘要必须作为纯文本');
  assert.equal(r.groups[0].getAttribute('data-thread'), evil, '属性里存原文，不是 HTML');
  const all = walk(env.body);
  assert.equal(all.some(n => n.tag === 'img'), false, '不得凭空生成 img 元素');
  assert.equal(all.some(n => n.__unsafeHtml !== undefined), false, '不得走 innerHTML / insertAdjacentHTML');
});

test('同一 thread 非相邻（A、B、A）→ 仍合成一组，组按首次出现位置排序', async () => {
  const env = mkEnv({ payload: {
    ok: true,
    value: [],
    threads: [
      { parent: 'p1', session: 'c1', thread: '甲', summary: '一' },
      { parent: 'p1', session: 'c2', thread: '乙', summary: '二' },
      { parent: 'p1', session: 'c3', thread: '甲', summary: '三' },
    ],
  } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null);
  assert.equal(r.groups.length, 2, '甲、乙各一组，不能因为非相邻把甲拆成两组');
  assert.deepEqual(r.names.map(n => n.textContent), ['甲', '乙'], '组按该 thread 首次出现的顺序排列');
  const bodies = r.bodies.map(b => b.children.filter(c => c.hasAttribute('data-dsh-router-worker-row')).length);
  assert.deepEqual(bodies, [2, 1], '甲组的 c1 与 c3 收在一起（组内保持原时间顺序）');
  const flat = r.childRows.filter(n => !inside(n, 'data-dsh-router-worker-group'));
  assert.equal(flat.length, 0, '三个子会话都有 thread，不应有平铺行');
  // 组内成员顺序仍是 c1（先）→ c3（后）。
  const firstGroupRows = r.bodies[0].children.filter(c => c.hasAttribute('data-dsh-router-worker-row'));
  assert.deepEqual(
    firstGroupRows.map(row => walk(row).find(n => n.hasAttribute('data-dsh-router-worker-label'))?.textContent),
    ['#1 核对版本号', '#3 整理清单'],
  );
});

test('轮询出错（空信封带 note）→ 保留上一次分组，不闪回平铺', async () => {
  const env = mkEnv({ payloads: [
    threadPayload(),
    { ok: true, value: [], threads: [], note: 'database is locked' },
  ] });
  await env.settle();
  assert.equal(inspect(env).groups.length, 2, '第一轮先正常分组（thread 组 + 未分类组）');

  await env.poll();
  const r = inspect(env);
  assert.equal(r.groups.length, 2, '出错的一轮不得把已分好的组打回平铺');
  assert.equal(r.childRows.length, 3, '组内子行仍在');
  assert.equal(r.names[0].textContent, '打包清单');
});

test('轮询响应缺 threads 字段 → 保留上一次映射，不清空分组', async () => {
  const env = mkEnv({ payloads: [
    threadPayload(),
    { ok: true, value: [] }, // 老宿主 / 字段缺失：没有 threads
  ] });
  await env.settle();
  assert.equal(inspect(env).groups.length, 2, 'thread 组 + 未分类组');

  await env.poll();
  const r = inspect(env);
  assert.equal(r.groups.length, 2, '缺字段时保留上一次分组');
  assert.equal(r.childRows.length, 3);
});

test('未分类组空时不渲染：每条都有 thread 就没有这个组', async () => {
  const env = mkEnv({ payload: {
    ok: true,
    value: [],
    threads: [
      { parent: 'p1', session: 'c1', thread: '甲' },
      { parent: 'p1', session: 'c2', thread: '乙' },
      { parent: 'p1', session: 'c3', thread: '丙' },
    ],
  } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.groups.length, 3, '三条各成一组');
  assert.equal(
    r.groups.some(g => g.hasAttribute('data-dsh-router-worker-ungrouped')),
    false,
    '没有无 thread 的行时，不画空壳未分类组',
  );
  assert.deepEqual(r.names.map(n => n.textContent), ['甲', '乙', '丙'], '组按首次出现位置排序');
});

test('未分类组与 thread 组：展开/收起键互不污染，重画后各自保持', async () => {
  const env = mkEnv({ payload: threadPayload() });
  await env.settle();
  let r = inspect(env);
  assert.equal(r.groups.length, 2);
  const click = (head) => head._listeners.click?.[0]?.({ preventDefault() {}, stopPropagation() {} });

  // 展开未分类组：只动 UNGROUPED_KEY。
  click(r.heads[1]);
  r = inspect(env);
  assert.equal(r.heads[1].getAttribute('aria-expanded'), 'true', '点一下展开');
  assert.notEqual(r.bodies[1].style.display, 'none');
  assert.deepEqual(JSON.parse(env.store.getItem('dsh-router-worker:ungrouped-expanded')), { p1: true });
  assert.equal(env.store.getItem('dsh-router-worker:group-collapsed'), null, '展开未分类组不该写 thread 键');

  // 再收起 thread 组：只动 GROUP_KEY。
  click(r.heads[0]);
  r = inspect(env);
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false');
  assert.deepEqual(JSON.parse(env.store.getItem('dsh-router-worker:group-collapsed')), { 'p1\u0000#c1': true });
  assert.deepEqual(
    JSON.parse(env.store.getItem('dsh-router-worker:ungrouped-expanded')),
    { p1: true },
    '收起 thread 组不该污染未分类键',
  );

  env.redraw();
  r = inspect(env);
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false', 'thread 组：收起态跨重画保持');
  assert.equal(r.heads[1].getAttribute('aria-expanded'), 'true', '未分类组：展开态跨重画保持');
});

test('thread 改名不丢收起态：键用 thread 最早成员 id，不是 thread 名', async () => {
  const renamed = threadPayload();
  renamed.threads = renamed.threads.map(t => ({ ...t, thread: '打包清单（改名后）' }));
  const env = mkEnv({ payloads: [threadPayload(), renamed] });
  await env.settle();
  const head = inspect(env).heads[0];
  head._listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
  assert.equal(inspect(env).heads[0].getAttribute('aria-expanded'), 'false');

  await env.poll(); // 这一轮 thread 换了名字，成员还是 c1/c2
  const r = inspect(env);
  assert.equal(r.names[0].textContent, '打包清单（改名后）', '组名跟着改名');
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false', '收起态不因改名丢失');
  assert.equal(r.bodies[0].style.display, 'none');
});

test('轮询退避：有 running 保持 2.5s，全闲 / 页面隐藏退避到 10s', async () => {
  const running = threadPayload();
  const idle = { ok: true, value: [], threads: [] };
  const env = mkEnv({ payloads: [running, idle, running] });
  await env.settle();
  assert.ok(env.timers.length >= 1, '第一轮之后应有排期');
  assert.equal(env.timers[0].ms, 2500, '有 running 工单 → 原间隔');

  await env.poll(); // 第二轮：全闲
  assert.equal(env.timers[0].ms, 10000, '全部结束 → 退避到 4 倍');

  env.documentStub.visibilityState = 'hidden';
  await env.poll(); // 第三轮：又有 running，但页面隐藏
  assert.equal(env.timers[0].ms, 10000, '页面隐藏 → 即使有 running 也退避');
  delete env.documentStub.visibilityState;

  await env.poll(); // 第四轮：可见 + running → 回到原间隔
  assert.equal(env.timers[0].ms, 2500, '回到前台且有活 → 恢复原间隔');
});

// ── 顶层条目上限（maxVisibleSessions）────────────────────────────────────────
// 上限只折**渲染**，一条数据都不删；超过的部分收进一行「更早的 N 条会话」。
// 关键前提：子对话那一层默认只画 3 条（MAX_VISIBLE），所以真实场景里用户
// 必须先点开「还有 N 条更早的子对话」，组才会多到需要这一层上限 —— 这里
// 用 expandAll() 复现那个状态。

/** 把 p1 的「显示全部更早的子对话」打开（等价于用户点过那一行）。 */
async function expandAll(env) {
  // 先等首轮轮询把 thread 映射落下来 —— 映射来自工单接口，不是会话快照，
  // 没过这一轮所有子会话都还是「未分类」。
  await env.settle();
  env.store.setItem('dsh-router-worker:expanded', JSON.stringify({ p1: true }));
  env.redraw();
}

/** 点一下某个可点节点（宿主的 El 替身把监听器按事件名收着）。 */
function click(node) {
  node._listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
}

const clickOverflow = (env) => click(inspect(env).overflow[0]);

test('顶层上限：默认 20 条，超出的折成「更早的 N 条会话」且 N 与被折数一致', async () => {
  const { byId, threads } = manyChildren(22, { loose: 1 });
  const env = mkEnv({ byId, payload: threads });
  await expandAll(env);
  const r = inspect(env);

  assert.equal(r.overflow.length, 1, '超过 20 条必须出现折叠行');
  assert.equal(r.overflow[0].textContent, '更早的 2 条会话', 'N = 22 个 thread 组 - 20 条上限');
  assert.equal(r.overflow[0].getAttribute('aria-expanded'), 'false', '默认收起');
  // 最新的 20 个 thread 组 + 未分类组（永远可见）
  assert.equal(r.groups.length, 21);
  assert.deepEqual(r.names.map(n => n.textContent), [
    ...Array.from({ length: 20 }, (_, i) => '工单' + (i + 3)),
    '未分类（历史会话）',
  ]);
  // 折掉的组不画子行；它们的子会话一行都没删，展开后回来
  assert.equal(r.childRows.length, 21);
});

test('顶层上限：展开「更早的 N 条会话」后条目总数不变，再点收起回到上限内', async () => {
  const { byId, threads } = manyChildren(22, { loose: 1 });
  const env = mkEnv({ byId, payload: threads });
  await expandAll(env);
  assert.equal(inspect(env).groups.length, 21, '收起态先确认基线');

  clickOverflow(env);
  const open = inspect(env);
  assert.equal(open.groups.length, 23, '展开后 22 个 thread 组 + 未分类组，一条不少');
  assert.equal(open.childRows.length, 23, '子行也一条不少（只影响渲染，不删数据）');
  assert.equal(open.overflow.length, 1, '这一行仍在 —— 它同时是收起的入口');
  assert.equal(open.overflow[0].textContent, '收起更早的 2 条会话');
  assert.equal(open.overflow[0].getAttribute('aria-expanded'), 'true');
  assert.deepEqual(open.names.map(n => n.textContent), [
    ...Array.from({ length: 22 }, (_, i) => '工单' + (i + 1)),
    '未分类（历史会话）',
  ], '展开后按原顺序铺全');

  clickOverflow(env);
  const closed = inspect(env);
  assert.equal(closed.groups.length, 21, '再点一下收回上限内');
  assert.equal(closed.overflow[0].textContent, '更早的 2 条会话');
  assert.equal(closed.overflow[0].getAttribute('aria-expanded'), 'false');
});

test('顶层上限豁免：运行中 / 待确认的组永远不被折，未分类组始终可见', async () => {
  // w01 运行中、w02 在等审批 —— 两条都在「更早」的一端，都必须留下。
  const { byId, threads } = manyChildren(24, {
    loose: 1,
    overrides: { w01: { running: true } },
  });
  const env = mkEnv({ byId, payload: threads, waiting: { w02: 'approval' } });
  await expandAll(env);
  const r = inspect(env);
  const names = r.names.map(n => n.textContent);

  assert.equal(r.overflow.length, 1);
  assert.equal(r.overflow[0].textContent, '更早的 2 条会话', '24 个组 - 2 个豁免 - 20 条上限 = 折 2 条');
  assert.ok(names.includes('工单1'), '运行中的组必须可见');
  assert.ok(names.includes('工单2'), '待确认的组必须可见');
  assert.ok(!names.includes('工单3') && !names.includes('工单4'), '被折的是它们之后的组');
  assert.ok(names.includes('未分类（历史会话）'), '未分类组不占名额、也永远可见');
  assert.equal(r.groups.length, 23);
});

test('顶层上限从插件配置读：maxVisibleSessions 生效，读不到 / 读不懂一律回落 20', async () => {
  const { byId, threads } = manyChildren(22, { loose: 1 });

  // 配成 2：非豁免的组只留最新 2 个；未分类组豁免且不占名额
  const small = mkEnv({ byId, payload: threads, config: { maxVisibleSessions: 2 } });
  await expandAll(small);
  const r = inspect(small);
  assert.equal(r.overflow[0].textContent, '更早的 20 条会话');
  assert.deepEqual(r.names.map(n => n.textContent), ['工单21', '工单22', '未分类（历史会话）']);

  // 配置存在但没有这个字段 → 默认 20
  const missing = mkEnv({ byId, payload: threads, config: { subagentModels: [] } });
  await expandAll(missing);
  assert.equal(inspect(missing).overflow[0].textContent, '更早的 2 条会话', '字段缺席 → 回落 20');

  // 配成垃圾值（0 / 负数 / 字符串）→ 同样回落 20，且绝不报错
  for (const bad of [0, -5, 'abc', null]) {
    const env = mkEnv({ byId, payload: threads, config: { maxVisibleSessions: bad } });
    await expandAll(env);
    assert.equal(env.applyErr, null);
    assert.equal(inspect(env).overflow[0].textContent, '更早的 2 条会话', '坏值 ' + String(bad) + ' → 回落 20');
  }
});

test('顶层上限：条目没超上限时不出现折叠行（老行为不变）', async () => {
  const { byId, threads } = manyChildren(3);
  const env = mkEnv({ byId, payload: threads });
  await expandAll(env);
  const r = inspect(env);
  assert.equal(r.overflow.length, 0);
  assert.equal(r.groups.length, 3);
});