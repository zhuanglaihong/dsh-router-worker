/**
 * Phase 4 回归：子代理「待用户确认」可见性。
 *
 * 痛点（用户 m00020）：子代理发审批 / 提问 / 计划评审时主页面看不出来，
 * 不点进子对话就一直卡住。实现依赖宿主 uiSession.sessionStatus 聚合面：
 *   - 子行加 data-waiting + 橙色文案（待审批 / 待回答 / 待评审）；
 *   - 父行下画「N 条子对话在等你确认」横幅，**收起子树时也在**；
 *   - 新等待出现时自动在右侧标签页打开该子对话（按 sessionId+key 去重，
 *     绝不走会把主视图切走的退路）；
 *   - 等待态进重画指纹 + 订阅 sessionStatus，状态解除后能重画回去。
 *
 * 与 sidebar-structure.test.mjs 同款零依赖 vm + DOM stub，跑真实 lib/client.js。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

class El {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {};
    this.style = {}; this.textContent = ''; this._listeners = {};
    this.parentNode = null; this.isConnected = true;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  hasAttribute(k) { return this.attrs[k] != null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) {
    if (c.parentNode) c.parentNode.children = c.parentNode.children.filter(x => x !== c);
    c.parentNode = this; this.children.push(c); return c;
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
  click() { for (const fn of this._listeners.click ?? []) fn({ preventDefault() {}, stopPropagation() {} }); }
  remove() {
    if (this.parentNode) {
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
    }
    this.parentNode = null; this.isConnected = false;
    for (const c of this.children) c.isConnected = false;
  }
  querySelectorAll(sel) { return qsa(sel, this).filter(n => n !== this); }
  get parentElement() { return this.parentNode; }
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

const baseById = {
  c1: { id: 'c1', origin: 'subagent', parentId: 'p1', displayTitle: 'worker one', running: true, createdAt: 1 },
  c2: { id: 'c2', origin: 'subagent', parentId: 'p1', displayTitle: 'worker two', running: true, createdAt: 2 },
};

function mkEnv({ withRight = true, collapsed = false, extra = {} } = {}) {
  const byId = { ...baseById, ...extra };
  const catalog = [
    { id: 'c1', label: '核对版本号' }, { id: 'c2', label: '统计行数' },
    ...Object.values(extra).map(c => ({ id: c.id, label: c.displayTitle })),
  ];
  const snapshot = { byId, projectionsBySession: { p1: { values: { subagentCatalog: catalog } } } };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} }, open: () => {} };
  const body = new El('body'), head = new El('head'), listRoot = new El('div');
  body.appendChild(listRoot);
  const row = new El('div'); row.setAttribute('data-row-key', 'session:p1');
  const title = new El('span'); title.textContent = '会话 p1'; row.appendChild(title);
  listRoot.appendChild(row);
  const documentStub = {
    baseURI: 'dsh-app://app/', head, body, documentElement: body,
    getElementById: (id) => walk(body).find(n => n.attrs.id === id) ?? walk(head).find(n => n.attrs.id === id) ?? null,
    createElement: (t) => new El(t),
    createElementNS: () => new El('svg'),
    querySelectorAll: (sel) => qsa(sel, body),
    querySelector: (sel) => qsa(sel, body)[0] ?? null,
  };
  let registration = null;
  const window = { __ModuleLoader__: { load: (r) => { registration = r; } } };
  const requireStub = () => { throw new Error('no react in this test'); };

  // uiSession stub：pending 可变 + 订阅可手动触发（模拟审批到来 / 解除）。
  const statusMap = new Map();
  const listeners = new Set();
  const uiSession = { sessionStatus: {
    getSnapshot: () => statusMap,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  } };
  const opened = [];
  const sidebarRight = { openResource: (addr, opts) => opened.push({ addr, opts }) };
  const store = { data: {}, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = v; } };
  if (collapsed) store.data['dsh-router-worker:collapsed'] = JSON.stringify({ p1: true });

  const sandbox = {
    window, require: requireStub, document: documentStub, console,
    localStorage: store,
    fetch: async () => ({ json: async () => ({ ok: true, value: [] }) }),
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    setTimeout: () => 0, clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    MutationObserver: class { observe() {} disconnect() {} },
    URL, URLSearchParams, Symbol, Object, Array, Map, Set, Number, String, JSON, Date, Math, parseInt, Boolean, RegExp, Error, TypeError,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const module = registration.factory(requireStub);
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: () => {}, bind: () => (k) => k },
    slots: { inject: () => () => {}, register: () => () => {} },
    get: (n) => n === 'sessions' ? sessions
      : n === 'uiSession' ? uiSession
      : n === 'sidebarRight' ? (withRight ? sidebarRight : undefined)
      : undefined,
    inject: () => ({}),
    sessions,
  };
  module.apply(ctx);
  return {
    body, row, opened, statusMap,
    notify: () => { for (const fn of listeners) fn(); },
    all: () => walk(body),
  };
}

const pending = (id, kind, key) => ({ running: true, pendingInteraction: { kind, key, sessionId: id }, completionUnread: false });
const idle = () => ({ running: false, pendingInteraction: undefined, completionUnread: false });

test('子代理等待审批：行有 data-waiting + 横幅出现 + 自动开右侧面板', () => {
  const env = mkEnv();
  env.statusMap.set('c1', pending('c1', 'approval', 'approval:1'));
  env.notify();
  const rows = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row'));
  const waitingRow = rows.find(n => n.dataset.waiting === 'approval');
  assert.ok(waitingRow, '等待审批的子行必须带 data-waiting=approval');
  const status = waitingRow.children.find(n => n.hasAttribute('data-dsh-router-worker-status'));
  assert.equal(status.textContent, '待审批');
  const banners = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting'));
  assert.equal(banners.length, 1, '父行下必须有且只有一条待确认横幅');
  assert.equal(env.opened.length, 1, '新等待要自动在右侧打开一次');
  assert.ok(env.opened[0].addr.startsWith('dsh-resource://subagentchat/session/c1?'));
  assert.equal(env.opened[0].opts.kind, 'subagentchat');
  // 宿主行仍然干净
  assert.equal(env.row.children.length, 1);
});

test('同一个等待只自动开一次；解除后横幅与行状态消失', () => {
  const env = mkEnv();
  env.statusMap.set('c1', pending('c1', 'question', 'question:s:c1'));
  env.notify();
  env.notify();
  assert.equal(env.opened.length, 1, '同一 key 不重复自动打开');
  env.statusMap.set('c1', idle());
  env.notify();
  assert.equal(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting')).length, 0, '解除后横幅消失');
  assert.ok(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row')).every(n => n.dataset.waiting == null));
  // 同一会话的新请求（新 key）会再自动开一次
  env.statusMap.set('c1', pending('c1', 'approval', 'approval:2'));
  env.notify();
  assert.equal(env.opened.length, 2, '新 key 是新请求，要再开');
});

test('收起子树时横幅仍在，点横幅打开等待中的子对话', () => {
  const env = mkEnv({ collapsed: true });
  env.statusMap.set('c2', pending('c2', 'plan-review', 'plan:s:c2'));
  env.notify();
  assert.equal(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row')).length, 0, '收起时不画子行');
  const banners = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting'));
  assert.equal(banners.length, 1, '收起时横幅是唯一的可见性保底');
  env.opened.length = 0;
  banners[0].click();
  assert.equal(env.opened.length, 1);
  assert.ok(env.opened[0].addr.startsWith('dsh-resource://subagentchat/session/c2?'));
});

test('没有右侧标签页的宿主：只提醒，绝不切走主视图', () => {
  const env = mkEnv({ withRight: false });
  env.statusMap.set('c1', pending('c1', 'approval', 'approval:9'));
  env.notify();
  assert.equal(env.opened.length, 0, '没有 sidebarRight 时不自动打开（退路会抢主视图）');
  assert.equal(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting')).length, 1, '横幅照常提醒');
});

test('没有 uiSession 的老宿主：树照常画，无等待逻辑也不报错', () => {
  const env = mkEnv();
  env.notify(); // statusMap 为空 → 全部 idle
  const rows = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row'));
  assert.equal(rows.length, 2);
  assert.ok(rows.every(n => n.dataset.waiting == null));
});

// ── Phase 4b：multitask 转呈审批（pending 落在父会话上）──────────────────────
// 载荷与 approval-gate.mjs buildRelayPayload 逐字同构：reason 带 id 前 8 位，
// displayReason 给 zh/en。子会话自身在 statusMap 里**没有** pending。
const relayPending = (childId8, tool = 'bash') => ({
  running: true,
  completionUnread: false,
  pendingInteraction: {
    kind: 'approval',
    key: 'approval:77',
    sessionId: 'p1',
    toolName: tool,
    reason: `Multitask approval gate: a delegated Subagent (${childId8}) asked to run "${tool}" — escalate sandbox`,
    displayReason: {
      en: `a delegated Subagent (${childId8}) asked to run "${tool}". Approve to let that single call proceed.`,
      zh: `被委派的子代理（${childId8}）请求执行「${tool}」。批准则仅放行这一次调用。`,
    },
  },
});

test('转呈审批：父上的 pending 点名子会话 → 该子行待审批 + 主对话横幅', () => {
  const env = mkEnv({ extra: {
    'ec5740a3-1111-2222-3333-444455556666': {
      id: 'ec5740a3-1111-2222-3333-444455556666', origin: 'subagent', parentId: 'p1',
      displayTitle: '桌面创建测试文件', running: true, createdAt: 3,
    },
  } });
  env.statusMap.set('p1', relayPending('ec5740a3'));
  env.notify();
  const rows = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row'));
  const waitingRows = rows.filter(n => n.dataset.waiting === 'approval');
  assert.equal(waitingRows.length, 1, '只有被点名的那条子行标待审批');
  assert.ok(waitingRows[0].getAttribute('title').includes('转呈'), '悬停提示要说明卡在主对话');
  const status = waitingRows[0].children.find(n => n.hasAttribute('data-dsh-router-worker-status'));
  assert.equal(status.textContent, '待审批');
  const banners = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting'));
  assert.equal(banners.length, 1);
  assert.ok(banners[0].textContent.includes('本对话底部'), '转呈时横幅要指路主对话 composer');
  assert.equal(env.opened.length, 0, '转呈审批不自动开子对话面板（卡不在那里）');
  // 解除后全部还原
  env.statusMap.set('p1', idle());
  env.notify();
  assert.equal(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting')).length, 0);
  assert.ok(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row')).every(n => n.dataset.waiting == null));
});

test('转呈审批认不出子 id（第一级分类文案）：只画横幅，不猜子行', () => {
  const env = mkEnv();
  env.statusMap.set('p1', {
    running: true,
    completionUnread: false,
    pendingInteraction: {
      kind: 'approval', key: 'approval:78', sessionId: 'p1', toolName: 'bash',
      reason: 'Multitask approval gate flagged a destructive shell command (rm -rf): rm -rf /x',
      displayReason: { zh: '被委派的子代理要执行 bash，Multitask 审批闸门判定它有破坏性（rm -rf）。' },
    },
  });
  env.notify();
  const banners = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting'));
  assert.equal(banners.length, 1, '认不出哪条子会话也要有横幅保底');
  assert.ok(banners[0].textContent.includes('本对话底部'));
  assert.ok(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-row')).every(n => n.dataset.waiting == null), '不猜是哪条子行');
});

test('收起子树时转呈横幅仍在；父会话自己的普通审批不画横幅', () => {
  const env = mkEnv({ collapsed: true });
  env.statusMap.set('p1', relayPending('deadbeef'));
  env.notify();
  const banners = env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting'));
  assert.equal(banners.length, 1, '收起时转呈横幅是可见性保底');
  // 换成父会话自己的普通审批（无转呈特征）→ 横幅消失，宿主主行橙点自己负责
  env.statusMap.set('p1', pending('p1', 'approval', 'approval:79'));
  env.notify();
  assert.equal(env.all().filter(n => n.hasAttribute('data-dsh-router-worker-waiting')).length, 0, '普通父审批不是子树的事');
});

test('源码检查：等待态进指纹 + 订阅 sessionStatus + 清理注销', () => {
  assert.ok(src.includes('childWaitingKind(ctx, parentId, kid.id)'), '等待态（含转呈）必须进 signatureOf，否则不重画');
  assert.ok(src.includes('pendingKindOf(ctx, parentId)'), '父会话自身 pending（转呈审批）也要进指纹');
  assert.ok(/sessionStatus\?\.subscribe\?\.\(schedule\)/.test(src), '必须订阅 sessionStatus');
  assert.ok(src.includes('unwatchStatus?.()'), '卸载时要注销订阅');
  assert.ok(src.includes('ATTR + "-waiting"'), '横幅节点要有自己的 ATTR 便于清理');
});