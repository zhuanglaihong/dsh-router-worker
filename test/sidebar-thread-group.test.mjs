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
// host 半的配置 schema：侧栏上限能不能在真实宿主里读到，取决于这里声明的字段。
import { Config as HostConfig, SIDEBAR_DEFAULTS } from '../lib/index.js'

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

function mkEnv({ payload, payloads, byId = baseById(), config, waiting, workspaces, logger } = {}) {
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
    window, require: requireStub, document: documentStub, console: logger ?? console,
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
      : n === 'workspaces' ? workspaces
      : undefined,
    inject: () => ({}),
    sessions,
  };
  let applyErr = null;
  try { module.apply(ctx); } catch (e) { applyErr = e; }
  return {
    body, listRoot, rows, applyErr, store, snapshot, subs, timers, documentStub, workspaces,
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
    /** 子行的文字标签（El 替身的 textContent 不聚合子节点，只能取叶子 span）。 */
    rowLabels: all.filter(n => n.hasAttribute('data-dsh-router-worker-label')),
    /** 「更早的 N 个分组」这一行（第一层：整组折叠的入口）。 */
    overflow: all.filter(n => n.hasAttribute('data-dsh-router-worker-overflow')),
    /** 「该组还有 N 条更早的子会话」这一行（第二层：组内折叠的入口）。 */
    groupMore: all.filter(n => n.hasAttribute('data-dsh-router-worker-groupmore')),
    /** 「恢复已归档的 N 条会话」这一行（自动收敛的可逆入口）。 */
    restore: all.filter(n => n.hasAttribute('data-dsh-router-worker-restore')),
  };
}

/**
 * 造 count 条子会话，每条一个**独立 thread**（= 侧栏里 count 个顶层组），
 * 另外可选 `loose: n` 条不带 thread 的（进未分类组）。
 * @returns {{ byId: object, threads: object }}
 */
function manyChildren(count, { loose = 0, overrides = {}, sameThread = false } = {}) {
  const byId = {};
  const threads = [];
  const pad = (i) => 'w' + String(i).padStart(2, '0');
  for (let i = 1; i <= count; i += 1) {
    byId[pad(i)] = { id: pad(i), origin: 'subagent', parentId: 'p1',
      displayTitle: '工单' + i, running: false, createdAt: i, ...(overrides[pad(i)] || {}) };
    // sameThread=true：所有子会话同属一个 thread（= 侧栏里只有 1 个组，用来验组内上限）。
    threads.push({ id: 't' + pad(i), parent: 'p1', title: '摘要' + i, status: 'succeeded',
      session: pad(i), thread: sameThread ? '同一主题' : '工单' + i });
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

test('首帧：thread 映射未到先平铺，不画未分类折叠组；到位后整体重画成分组', async () => {
  const env = mkEnv({ payload: threadPayload() });
  // 同步检查首帧（第一次轮询的响应还没回来）。
  const first = inspect(env);
  assert.equal(first.applyErr, null);
  assert.equal(first.groups.length, 0, '映射未就绪时不能先画「未分类」折叠组');
  assert.equal(first.heads.length, 0);
  assert.equal(first.childRows.length, 3, '首帧三条子会话直接平铺');
  assert.equal(first.childRows.every(n => !inside(n, 'data-dsh-router-worker-group')), true);

  await env.settle();
  const after = inspect(env);
  assert.equal(after.groups.length, 2, '映射到位后：主题组 + 未分类组');
  assert.deepEqual(after.names.map(n => n.textContent), ['打包清单', '未分类（历史会话）']);
});

test('首次轮询失败：保持平铺（不闪未分类组），下一轮成功后再分组', async () => {
  const env = mkEnv({ payloads: [
    { ok: true, value: [], threads: [], note: 'database is locked' },
    threadPayload(),
  ] });
  await env.settle();
  const failed = inspect(env);
  assert.equal(failed.groups.length, 0, '出错信封不算就绪：不画组');
  assert.equal(failed.childRows.length, 3, '失败时仍平铺，不显示空组');

  await env.poll();
  const recovered = inspect(env);
  assert.equal(recovered.groups.length, 2, '下一轮成功后正常分组');
  assert.equal(recovered.childRows.filter(n => inside(n, 'data-dsh-router-worker-group')).length, 3);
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

// ── 两层容量上限（sidebar.maxGroups / sidebar.maxPerGroup）──────────────────
// 第一层：一条主会话最多摊 8 个**分组**，第 9 个组出现时按「最久未活动」把整组
//         折进一行「更早的 N 个分组」（默认收起、点开可还原）。
// 第二层：一个组最多画 8 条子会话，更早的折进组内一行，组头同时交代「共 N 条，
//         显示最新 M 条」。
// 两层都只折**渲染**，一条数据都不删；运行中 / 等确认的条目永远可见且不占名额。

/** 点一下某个可点节点（宿主的 El 替身把监听器按事件名收着）。 */
function click(node) {
  node._listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
}

const clickOverflow = (env) => click(inspect(env).overflow[0]);
const clickGroupMore = (env, i = 0) => click(inspect(env).groupMore[i]);

test('第一层：第 9 个分组出现 → 最久未活动的整组折成「更早的 N 个分组」', async () => {
  const { byId, threads } = manyChildren(10);
  const env = mkEnv({ byId, payload: threads });
  await env.settle();
  const r = inspect(env);

  assert.equal(r.overflow.length, 1, '10 个组超过默认上限 8 → 必须出现折叠行');
  assert.equal(r.overflow[0].textContent, '更早的 2 个分组', 'N = 10 - 8');
  assert.equal(r.overflow[0].getAttribute('aria-expanded'), 'false', '默认收起');
  assert.equal(r.groups.length, 8);
  assert.deepEqual(r.names.map(n => n.textContent),
    Array.from({ length: 8 }, (_, i) => '工单' + (i + 3)), '保留最新的 8 个组，越早越先进折叠');
  assert.equal(r.childRows.length, 8, '被折的组不画子行（数据一条没删）');
});

test('第一层：点开「更早的 N 个分组」全部回来，再点收起回到上限内', async () => {
  const { byId, threads } = manyChildren(10);
  const env = mkEnv({ byId, payload: threads });
  await env.settle();
  assert.equal(inspect(env).groups.length, 8, '收起态先确认基线');

  clickOverflow(env);
  const open = inspect(env);
  assert.equal(open.groups.length, 10, '展开后 10 个组一条不少');
  assert.equal(open.childRows.length, 10);
  assert.equal(open.overflow[0].textContent, '收起更早的 2 个分组');
  assert.equal(open.overflow[0].getAttribute('aria-expanded'), 'true');
  assert.deepEqual(open.names.map(n => n.textContent),
    Array.from({ length: 10 }, (_, i) => '工单' + (i + 1)), '展开后按原顺序铺全');

  clickOverflow(env);
  assert.equal(inspect(env).groups.length, 8, '再点一下收回上限内');
  assert.equal(inspect(env).overflow[0].getAttribute('aria-expanded'), 'false');
});

test('第一层豁免：运行中 / 等确认的组永远不被折，「未分类」组也不占名额', async () => {
  // w01 运行中、w02 在等审批 —— 都在「更早」的一端，都必须留下。
  const { byId, threads } = manyChildren(11, { loose: 2, overrides: { w01: { running: true } } });
  const env = mkEnv({ byId, payload: threads, waiting: { w02: 'approval' } });
  await env.settle();
  const r = inspect(env);
  const names = r.names.map(n => n.textContent);

  assert.equal(r.overflow[0].textContent, '更早的 1 个分组', '9 个非豁免组 - 8 上限 = 折 1');
  assert.ok(names.includes('工单1'), '运行中的组必须可见');
  assert.ok(names.includes('工单2'), '等确认的组必须可见');
  assert.ok(!names.includes('工单3'), '被折的是最久未活动的那个非豁免组');
  assert.ok(names.includes('未分类（历史会话）'), '未分类组永远可见');
  assert.equal(r.groups.length, 11, '10 个 thread 组（含 2 个豁免）+ 未分类组（不占名额）');
});

test('第二层：组内第 9 条 → 最早一条折进组内一行，组头交代「共 N 条，显示最新 M 条」', async () => {
  const { byId, threads } = manyChildren(10, { sameThread: true });
  const env = mkEnv({ byId, payload: threads });
  await env.settle();
  const r = inspect(env);

  assert.equal(r.groups.length, 1, '同一 thread → 只有 1 个组');
  assert.equal(r.groupMore.length, 1, '组内超上限 → 出现组内折叠行');
  assert.equal(r.groupMore[0].textContent, '该组还有 2 条更早的子会话', 'N = 10 - 8');
  assert.equal(r.groupMore[0].getAttribute('aria-expanded'), 'false', '默认收起');
  assert.equal(r.counts[0].textContent, '共 10 条，显示最新 8 条');
  assert.equal(r.childRows.length, 8);
  assert.ok(r.rowLabels[0].textContent.includes('工单3'), '折掉的是最早的工单1/工单2');

  clickGroupMore(env);
  const open = inspect(env);
  assert.equal(open.childRows.length, 10, '展开后一条不少（只影响渲染）');
  assert.equal(open.groupMore[0].textContent, '收起该组更早的 2 条');
  assert.equal(open.groupMore[0].getAttribute('aria-expanded'), 'true');

  clickGroupMore(env);
  assert.equal(inspect(env).childRows.length, 8, '再点一下收回 8 条');
});

test('第二层豁免：组内运行中 / 等确认的那条永远画出来，也不占名额', async () => {
  const { byId, threads } = manyChildren(12, { sameThread: true, overrides: { w01: { running: true } } });
  const env = mkEnv({ byId, payload: threads, waiting: { w02: 'approval' } });
  await env.settle();
  const r = inspect(env);
  const labels = r.rowLabels.map(n => n.textContent).join('\n');

  assert.equal(r.groupMore[0].textContent, '该组还有 2 条更早的子会话', '10 个非豁免 - 8 = 折 2');
  assert.equal(r.childRows.length, 10);
  assert.ok(labels.includes('工单1'), '运行中的那条必须可见');
  assert.ok(labels.includes('工单2'), '等确认的那条必须可见');
  assert.ok(!labels.includes('工单3') && !labels.includes('工单4'), '折的是它们之后的');
});

// ── 自动收敛（归档）────────────────────────────────────────────────────────
// 视觉折叠之外的第二层：超硬阈值时把「已结束、不会被复用」的会话真正归档，
// 让侧栏总量真的降下来。归档可逆（边上给「恢复」入口），失败只 warn。

function workspacesStub({ fail = [] } = {}) {
  const calls = { archive: [], unarchive: [] };
  return {
    calls,
    archiveSession: async (id, opts) => {
      calls.archive.push({ id, opts });
      if (fail.includes(id)) throw new Error('archive failed: ' + id);
    },
    unarchiveSession: async (id) => { calls.unarchive.push(id); },
  };
}

function loggerStub() {
  const lines = { info: [], warn: [] };
  return {
    lines,
    info: (m) => lines.info.push(String(m)),
    warn: (m) => lines.warn.push(String(m)),
    error: () => {},
    log: () => {},
  };
}

test('自动收敛：只挑可安全归档项、单次最多 5 条、失败不炸、可恢复', async () => {
  const { byId, threads } = manyChildren(12);
  const workspaces = workspacesStub({ fail: ['w01'] });
  const logger = loggerStub();
  const env = mkEnv({
    byId, payload: threads, workspaces, logger,
    config: { sidebar: { maxGroups: 4 } },
  });
  await env.settle();

  const calls = workspaces.calls.archive;
  assert.equal(calls.length, 5, '一次收敛只做一批，最多 5 条');
  assert.deepEqual(calls.map(c => c.id), ['w01', 'w02', 'w03', 'w04', 'w05'], '从最久未活动的一端挑');
  // 归档必须带 stopActivity：已完成项本就没活跃，但这能保证「恰好在这一刻
// 复活」的会话被宿主拦下（否则宿主会抛 workspace/session-active）。
  assert.equal(calls[0].opts.stopActivity, true);
  assert.equal(Object.keys(calls[0].opts).length, 1, '只传 stopActivity，不多传宿主不认识的字段');
  assert.equal(logger.lines.info.length, 5, '每条归档前都留一条日志');
  assert.ok(logger.lines.info[0].includes('w01'), '日志里带 sessionId');
  assert.equal(logger.lines.warn.length, 1, '失败只 warn 一次');
  assert.equal(env.applyErr, null, '归档失败绝不影响渲染');

  const r = inspect(env);
  assert.equal(r.groups.length, 4, '12 个组超上限 4 → 只画最新 4 个');
  assert.equal(r.restore.length, 1, '归档过就给一条可逆入口');
  assert.equal(r.restore[0].textContent, '恢复已归档的 4 条会话', '失败的 w01 没进记账');

  await env.settle();
  assert.equal(workspaces.calls.archive.length, 5, '同一批不会重复尝试（失败项也只试一次）');

  click(r.restore[0]);
  await env.settle();
  assert.deepEqual(workspaces.calls.unarchive, ['w02', 'w03', 'w04', 'w05'], '恢复本批归档成功的 4 条');
  assert.equal(inspect(env).restore.length, 0, '恢复后这一行消失');
});

test('自动收敛不碰「未分类」组：它只折叠、绝不归档', async () => {
  const { byId, threads } = manyChildren(0, { loose: 12 });
  const workspaces = workspacesStub();
  const env = mkEnv({ byId, payload: threads, workspaces, config: { sidebar: { maxPerGroup: 8 } } });
  await env.settle();

  assert.equal(workspaces.calls.archive.length, 0, '没有 thread 的历史会话不能归档');
  const r = inspect(env);
  assert.equal(r.groupMore[0].textContent, '该组还有 4 条更早的子会话');
  assert.equal(r.childRows.length, 8);
  assert.equal(r.names[0].textContent, '未分类（历史会话）');
});

test('配置：sidebar 段读不到 / 坏值一律回落 8 / 8，autoArchive 可关', async () => {
  const { byId, threads } = manyChildren(10);

  const missing = mkEnv({ byId, payload: threads, config: { subagentModels: [] } });
  await missing.settle();
  assert.equal(inspect(missing).overflow[0].textContent, '更早的 2 个分组', '没有 sidebar 段 → 默认 8');

  for (const bad of [0, -5, 'abc', null]) {
    const env = mkEnv({ byId, payload: threads, config: { sidebar: { maxGroups: bad, maxPerGroup: bad } } });
    await env.settle();
    assert.equal(env.applyErr, null);
    assert.equal(inspect(env).overflow[0].textContent, '更早的 2 个分组', '坏值 ' + String(bad) + ' → 回落 8');
  }

  const { byId: b2, threads: t2 } = manyChildren(12);
  const workspaces = workspacesStub();
  const off = mkEnv({
    byId: b2, payload: t2, workspaces,
    config: { sidebar: { maxGroups: 4, autoArchive: false } },
  });
  await off.settle();
  assert.equal(workspaces.calls.archive.length, 0, 'autoArchive=false → 只折叠、不归档');
  assert.equal(inspect(off).overflow.length, 1, '折叠照旧');
});

test('没超上限：两层折叠行都不出现（老行为不变）', async () => {
  const { byId, threads } = manyChildren(3, { sameThread: true });
  const env = mkEnv({ byId, payload: threads });
  await env.settle();
  const r = inspect(env);
  assert.equal(r.overflow.length, 0);
  assert.equal(r.groupMore.length, 0);
  assert.equal(r.childRows.length, 3);
});

// ── 配置 schema（host 侧声明）──────────────────────────────────────────────
// client.js 只按 `sidebar` 路径**读**；真宿主能不能读到，取决于 lib/index.js 的
// config schema 有没有声明这些字段。这组断言防的是「schema 与代码默认值漂移」：
// 面板写 8、实际生效 20 这种，比没配置更糟。

test('配置 schema：sidebar 三个字段都在 schema 里，默认值与 client.js 回落值一致', () => {
  const sidebar = HostConfig.dict.sidebar
  assert.ok(sidebar, 'schema 根必须有 sidebar 字段')
  assert.equal(sidebar.type, 'object')
  // 「每个声明字段都必须 volatile」是硬约束：普通字段一旦被保存，整份配置被判成
  // 非 volatile → 重启插件 → 模式从新会话列表消失。
  assert.equal(sidebar.meta.volatile, true, '必须 volatile，否则保存配置会重启插件');

  const fields = sidebar.dict
  assert.deepEqual(Object.keys(fields).sort(), ['autoArchive', 'maxGroups', 'maxPerGroup']);

  assert.equal(fields.maxGroups.type, 'number');
  assert.equal(fields.maxGroups.meta.default, 8);
  assert.equal(fields.maxGroups.meta.min, 1);
  assert.equal(fields.maxPerGroup.type, 'number');
  assert.equal(fields.maxPerGroup.meta.default, 8);
  assert.equal(fields.maxPerGroup.meta.min, 1);
  assert.equal(fields.autoArchive.type, 'boolean');
  assert.equal(fields.autoArchive.meta.default, true);

  // 同一份默认值的三个出口必须同值：schema、导出常量、client.js 的回落常量。
  assert.equal(fields.maxGroups.meta.default, SIDEBAR_DEFAULTS.maxGroups);
  assert.equal(fields.maxPerGroup.meta.default, SIDEBAR_DEFAULTS.maxPerGroup);
  assert.equal(fields.autoArchive.meta.default, SIDEBAR_DEFAULTS.autoArchive);
  assert.match(src, /const DEFAULT_MAX_GROUPS = 8;/);
  assert.match(src, /const DEFAULT_MAX_PER_GROUP = 8;/);
  assert.match(src, /let autoArchive = true;/);

  for (const key of ['maxGroups', 'maxPerGroup', 'autoArchive']) {
    assert.match(fields[key].meta.description, /[\u4e00-\u9fff]/, key + ' 必须带中文说明');
  }
});

test('配置 schema：validate 清洗坏值，回落默认且永不抛错', () => {
  const validate = HostConfig['~standard'].validate;
  assert.equal(HostConfig['~standard'].vendor, 'schemastery');

  const fresh = validate({}).value.sidebar.get();
  assert.equal(fresh.maxGroups, 8);
  assert.equal(fresh.maxPerGroup, 8);
  assert.equal(fresh.autoArchive, true);

  // 0 / 负数会让「最多显示 N 条」变成「一条都不显示」，必须回落。
  const cleaned = validate({ sidebar: { maxGroups: 0, maxPerGroup: -3, autoArchive: 'false' } }).value.sidebar.get();
  assert.equal(cleaned.maxGroups, 8);
  assert.equal(cleaned.maxPerGroup, 8);
  assert.equal(cleaned.autoArchive, false, '字符串 "false" 也要认');

  const custom = validate({ sidebar: { maxGroups: 12, maxPerGroup: 5, autoArchive: true } }).value.sidebar.get();
  assert.equal(custom.maxGroups, 12);
  assert.equal(custom.maxPerGroup, 5);
  assert.equal(custom.autoArchive, true);

  // 非对象输入不抛错（validate 跑在 fiber 配置解析里，抛错 = 插件起不来）。
  assert.equal(validate(null).value.sidebar.get().maxGroups, 8);
  assert.equal(validate('nope').value.sidebar.get().maxGroups, 8);
  assert.equal(validate({ sidebar: [] }).value.sidebar.get().maxGroups, 8);
});

