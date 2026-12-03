/**
 * 侧栏「按 thread 分组」回归测试 —— 与 sidebar-structure 同款零依赖做法：
 * node:test + node:assert/strict + node:vm，直接驱动真实 `lib/client.js`，
 * 用一个只实现 client.js 用到的那部分 DOM 的 stub（不需要 Electron / jsdom）。
 *
 * 覆盖四条需求：
 *   1. 连续同 thread 的子会话收进一个 group（组头含主题名 / 条数 / 最近摘要 / 聚合状态）；
 *   2. 无 thread 的子会话维持平铺（不产生空 group）；
 *   3. 摘要缺失时组头照画、只是不显示摘要段；
 *   4. 组展开/收起状态在重画（MutationObserver 路径 / 宿主重画）后保持。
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

function mkEnv({ payload, payloads, byId = baseById() } = {}) {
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
  /** 轮询用的 setTimeout 只拿到 tick 自己的重排回调，收起来供 `poll()` 手动触发。 */
  const timers = [];
  const sandbox = {
    window, require: requireStub, document: documentStub, console,
    localStorage: store, fetch: fetchStub,
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    setTimeout: (fn) => { if (typeof fn === 'function') timers.push(fn); return 0; },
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
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: () => {}, bind: () => (k) => k },
    slots: { inject: () => () => {}, register: () => () => {} },
    get: (n) => n === 'sessions' ? sessions : undefined,
    inject: () => ({}),
    sessions,
  };
  let applyErr = null;
  try { module.apply(ctx); } catch (e) { applyErr = e; }
  return {
    body, listRoot, rows, applyErr, store, snapshot, subs,
    settle: () => new Promise(r => setTimeout(r, 60)),
    /** 手动触发下一次轮询（真实环境里由 setTimeout 排期）。 */
    poll: async () => {
      const fn = timers.shift();
      if (fn) await fn();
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
  };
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
  assert.equal(r.groups.length, 1, 'c1+c2 同 thread → 恰好一个 group');
  assert.equal(r.groups[0].getAttribute('data-thread'), '打包清单');
  assert.equal(r.groups[0].getAttribute('data-running'), 'true', '任一成员 running → 组头显示运行中');
  assert.equal(r.names[0].textContent, '打包清单');
  assert.equal(r.counts[0].textContent, '2 条');
  assert.equal(r.summaries.length, 1, '有摘要时画摘要段');
  assert.equal(r.summaries[0].textContent, '最近一条摘要', '取组内最近一条（c2）的摘要');
  assert.equal(r.statuses[0].textContent, '运行中');
  assert.equal(r.childRows.length, 3, '组内 2 条 + 无 thread 的 c3 仍平铺');
  const groupedRows = r.childRows.filter(n => inside(n, 'data-dsh-router-worker-group'));
  assert.equal(groupedRows.length, 2, '只有同 thread 的两条进组');
  const flatRows = r.childRows.filter(n => !inside(n, 'data-dsh-router-worker-group'));
  assert.equal(flatRows.length, 1, 'c3 保持平铺，不被吞进组里');
});

test('无 thread：完全维持原平铺行为，不产生空 group', async () => {
  const env = mkEnv({ payload: { ok: true, value: [], threads: [] } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null);
  assert.equal(r.groups.length, 0, '没有 thread 数据时不能出现空组');
  assert.equal(r.heads.length, 0);
  assert.equal(r.childRows.length, 3, '三条子会话照旧平铺');
});

test('摘要缺失：组头照画，只是不显示摘要段', async () => {
  const payload = threadPayload();
  payload.threads = payload.threads.map((t) => ({ ...t, summary: '' }));
  payload.value = payload.value.map((t) => ({ ...t, title: '' }));
  const env = mkEnv({ payload });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.groups.length, 1);
  assert.equal(r.summaries.length, 0, '取不到摘要就不画摘要段');
  assert.equal(r.names[0].textContent, '打包清单', '主题名仍在');
  assert.equal(r.childRows.filter(n => inside(n, 'data-dsh-router-worker-group')).length, 2);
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
  assert.deepEqual(saved, { 'p1\u0000打包清单': true });

  // 模拟宿主重画：会话状态变化 → 订阅回调 → 整棵树重建（可见成员不变）。
  env.snapshot.byId.c1.running = false;
  env.redraw();

  r = inspect(env);
  assert.equal(r.groups.length, 1, '重画后组还在');
  assert.equal(r.heads[0].getAttribute('aria-expanded'), 'false', '重画后仍保持收起');
  assert.equal(r.bodies[0].style.display, 'none');
  assert.equal(r.counts[0].textContent, '2 条', '重画后成员数不变');
});

test('老接口没有 threads / thread 字段：退化成平铺，不抛错', async () => {
  const env = mkEnv({ payload: { ok: true, value: [
    { id: 't1', parent: 'p1', title: '旧工单', status: 'running', worker_session: 'c1' },
  ] } });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.applyErr, null);
  assert.equal(r.groups.length, 0);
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
  assert.equal(r.groups.length, 1);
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
  assert.equal(inspect(env).groups.length, 1, '第一轮先正常分组');

  await env.poll();
  const r = inspect(env);
  assert.equal(r.groups.length, 1, '出错的一轮不得把已分好的组打回平铺');
  assert.equal(r.childRows.length, 3, '组内子行仍在');
  assert.equal(r.names[0].textContent, '打包清单');
});

test('轮询响应缺 threads 字段 → 保留上一次映射，不清空分组', async () => {
  const env = mkEnv({ payloads: [
    threadPayload(),
    { ok: true, value: [] }, // 老宿主 / 字段缺失：没有 threads
  ] });
  await env.settle();
  assert.equal(inspect(env).groups.length, 1);

  await env.poll();
  const r = inspect(env);
  assert.equal(r.groups.length, 1, '缺字段时保留上一次分组');
  assert.equal(r.childRows.length, 3);
});