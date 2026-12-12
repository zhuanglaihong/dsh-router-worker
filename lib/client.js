/**
 * dsh-router-worker — 浏览器半（client bundle）。
 *
 * 一句话：把「子代理会话」画成主会话在左侧列表里的**缩进子树**，带连接线、状态
 * 文字、一键收起，并且**对任何 agent 模式生效**（标准 / Multitask / 自定义
 * preset 都一样），**不依赖任何主题插件**（claude style、默认皮肤、以后的新主题
 * 都不影响）。
 *
 * ── 为什么要用 DOM 注入，而不是注册插槽 ─────────────────────────────────────
 * 宿主的左侧会话列表把整个浏览区域声明成 single 独占插槽
 * （`sidebar.workspaces`，replaceRisk "shadows-shipped-ui"），插件的 slots 挂不
 * 进去；它底下只有 `sidebar.session.row.leading / trailing / hover` 这几个
 * **装饰已有行**的子槽，没有任何「在行下面再画一行」的座位。所以唯一不改宿主源码
 * 的办法，是像 dsh-superagent-local 那样，拿 `data-row-key` 这种**业务属性**当
 * 锚点（不是 class —— class 带构建哈希，换主题就变），自己把子行插进去。
 *
 * ── 为什么对主题免疫 ─────────────────────────────────────────────────────────
 * 1. 锚点只用 `[data-row-key^="session:"]`，这是宿主的数据属性，任何主题都保留；
 * 2. 颜色只用 `--dsw-alias-*` / `currentColor` 这类**语义变量**，不写死色值；
 * 3. 自己的样式全部挂在 `[data-dsh-router-worker]` 前缀下，作用域收敛，不污染
 *    宿主的其它 DOM。
 *
 * ── 为什么对所有模式生效 ─────────────────────────────────────────────────────
 * 父子关系不来自 Multitask，而来自宿主自己的会话摘要：`origin === 'subagent'`
 * + `parentId`。凡是子代理（不管是谁派的、什么模式派的）都带这两个字段，所以
 * 标准模式下的普通会话派出的子代理也会被收进树里。
 *
 * ⚠️ 本文件必须先于 package.json 的 `dsh.client` 声明存在：声明了 `dsh.client`
 * 而 `exports["./client"]` 指不到文件时，客户端模块系统会抛
 * MissingClientBundleError，整个 clientModules fiber FAILED，Web 插件名单全挂。
 */

window.__ModuleLoader__.load({
	id: "dsh-router-worker",
	factory: (require) => {
		// ⚠️ lazy-CJS 契约：factory 只拿到 require，`module` / `exports` 必须自己建，
		// 而且两个都要建 —— 只建 module 而在内部用 `exports.apply = ...` 会抛
		// `ReferenceError: exports is not defined`（我第一次就踩了这个坑）。
		const module = { exports: {} };
		const exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		/**
		 * React 只给设置页用；侧栏树是纯 DOM，不需要它。
		 * 包在 try/catch 里：万一某个宿主版本没把 react 放进种子表，
		 * 设置页不挂即可，绝不能让整个 client bundle 抛错（那会重现
		 * 0.1.0 的启动失败）。react 缺席时 mountSettings() 直接返回。
		 */
		let react = null;
		try { react = require("react"); } catch { react = null; }

		/** 本地化命名空间。用自有 NS，避免与官方 "subagent" 的 zh/en 冲突。 */
		const NS = "dsh-router-worker";

		/** 折叠状态在 localStorage 里的键。 */
		const STORAGE_KEY = "dsh-router-worker:collapsed";

		/**
		 * 按 thread 分组的展开状态（默认展开，只存被收起的组）。
		 * 键是 `父会话 id \u0000 thread` —— 不同父会话下的同名 thread 不能互相影响。
		 */
		const GROUP_KEY = "dsh-router-worker:group-collapsed";

		/**
		 * 「未分类（历史会话）」组的展开状态（**默认收起**，只存被展开的父会话）。
		 *
		 * 刻意单独一个存储键，而不是复用 GROUP_KEY：那个键的语义是「默认展开、只存
		 * 收起的」，与未分类组的默认态正好相反；混进同一个 map 要么把默认值写反，
		 * 要么得靠特殊前缀去猜语义。分开存，两种组的收起状态天然互不污染。
		 */
		const UNGROUPED_KEY = "dsh-router-worker:ungrouped-expanded";

		/**
		 * 侧栏容量上限是**两层**（用户拍板，替代早先的单层 `maxVisibleSessions`）：
		 *
		 *   1. 一条主会话最多摊 {@link DEFAULT_MAX_GROUPS} 个**分组**（thread 组 +
		 *      「未分类」组，各算 1 个）；第 9 个出现时按「最久未活动」把整个组折进
		 *      一行「更早的 N 个分组」。
		 *   2. 每个组最多画 {@link DEFAULT_MAX_PER_GROUP} 条**子会话**；第 9 条出现
		 *      时把组内最早的那条折进组内一行（组头改写成「共 N 条，显示最新 8 条」）。
		 *
		 * 用户反馈（m02555）：「如果每次都重新分配子智能体会不会越累积越多，浪费空间？」
		 * 会。派活就是新建会话，旧的永远保留（宿主 append-only，不覆盖），一个长会话
		 * 很容易攒到几十条。宿主只管**同时活着**的子代理
		 * （`subagent.maxActiveSubagents`），不管累计总数；空下来的子会话仍然持久留在
		 * 列表里，所以侧栏一屏放不下。两层上限都只影响**渲染**，一条数据都不删。
		 */
		const DEFAULT_MAX_GROUPS = 8;
		const DEFAULT_MAX_PER_GROUP = 8;

		/**
		 * 配置字段名（都在插件配置的 `sidebar` 段里）。
		 *
		 * 命名空间就是 `cordis.patch.yml` 里的 insert id（`router-worker`，与设置页
		 * 的 `OWN_MODELS_NS` 同一个），所以宿主把 `sidebar.maxGroups` 等字段加进
		 * config schema 之后，这里不改一行就能读到。读不到 / 读不懂时回落默认值，
		 * 绝不报错 —— 上限读失败不该让整棵侧栏树消失。
		 */
		const SIDEBAR_FIELD = "sidebar";
		const CONFIG_NS = "router-worker";

		/**
		 * 「更早的 N 个分组」的展开态，**只活在内存里**（本次页面生命周期）。
		 *
		 * 刻意不落 localStorage：它只是临时查看，用户重开页面更希望看到「默认收起」
		 * 的干净侧栏；而且这一行本来就是自动收敛的产物，不该跨会话保持。
		 */
		const overflowExpanded = new Set();

		/**
		 * 「组内更早的 N 条子会话」的展开态（键 = `parentId::组键`），同样只活内存。
		 * 组头收起 / 展开仍走原来的 GROUP_KEY / UNGROUPED_KEY，两者是不同层级的开关。
		 */
		const groupMoreExpanded = new Set();

		/** 自动归档：每批最多几条（一次收敛动作只做一批，避免一口气清空侧栏）。 */
		const ARCHIVE_BATCH = 5;

		/** 我们自己画的东西都带这个属性，便于整体清理与幂等重建。 */
		const ATTR = "data-dsh-router-worker";

		/** 子会话行的锚点标记：宿主行后面紧跟的那块子树。 */
		const TREE_ATTR = "data-dsh-router-worker-of";

		const zh = {
			"tree.children": "子对话",
			"tree.collapse": "收起子对话",
			"tree.expand": "展开子对话",
			"tree.more": "还有 {count} 条更早的子对话",
			"tree.less": "收起更早的 {count} 条",
			/* 顶层条目上限：侧栏一条主会话最多摊这么多组，更早的折成一行。
			   与上面的「更早的子对话」是两个层级，文案也刻意分开。 */
			"tree.overflowMore": "更早的 {count} 个分组",
			"tree.overflowLess": "收起更早的 {count} 个分组",
			/* 组内上限：一个组最多画 8 条，更早的折成组内一行，组头改成
			   「共 N 条，显示最新 M 条」。与上面「更早的分组」是两个层级。 */
			"tree.groupCountCapped": "共 {count} 条，显示最新 {shown} 条",
			"tree.groupMore": "该组还有 {count} 条更早的子会话",
			"tree.groupLess": "收起该组更早的 {count} 条",
			/* 自动收敛（归档）后给出可逆入口：点一下就把本批归档的会话恢复。 */
			"tree.restoreArchived": "恢复已归档的 {count} 条会话",
			"tree.restoreArchivedHint": "这些会话因侧栏容量上限被自动归档；点击可逆地恢复它们（调宿主 unarchiveSession）",
			"tree.running": "运行中",
			"tree.idle": "已结束",
			"tree.open": "打开这条子对话",
			"tree.hint": "子代理会话，点击查看它的过程记录",
			"tree.childrenCount": "{count} 条子对话",
			/* Phase 3：工单状态条。排队中的活还没有子会话（没派出去），
			   在侧栏树里本来是「看不见」的 —— 这行就是把它们补上。 */
			"tree.runningCount": "{count} 运行中",
			"tree.queuedCount": "{count} 排队",
			"tree.queueHint": "排队：",
			"tree.ticketHint": "工单来自 Router 项目经理模式；排队中的工单还没有对应的子对话",
			/* Phase 4：子代理「待用户确认」。审批 / 提问 / 计划评审都算 ——
			   数据来自宿主 uiSession.sessionStatus 的 pendingInteraction。 */
			"tree.waitingApproval": "待审批",
			"tree.waitingAnswer": "待回答",
			"tree.waitingPlanReview": "待评审",
			"tree.waiting": "待确认",
			"tree.waitingHint": "子代理正在等你确认（审批 / 提问 / 计划评审），点击打开处理",
			"tree.waitingBanner": "⚠ {count} 条子对话在等你确认 · 点击处理",
			"tree.waitingBannerHint": "有子代理停下来等你的审批或回答；不处理它会一直等。点击打开第一条。",
			"tree.waitingBannerMain": "⚠ 有子代理在等你确认 · 审批卡在本对话底部",
			"tree.waitingBannerMainHint": "子代理的审批已被转呈到本主对话：审批卡在对话输入区上方，直接在那里裁决；点击可打开那条子对话。",
			"tree.waitingHintRelay": "子代理的审批已转呈到主对话，审批卡在主对话底部；点击可打开这条子对话",
			/* thread 分组：同一主题（thread）下的子对话收进一组，组头显示主题名、
			   条数、最近一条摘要与聚合状态。没有 thread 的子会话照旧平铺。 */
			"tree.groupCount": "{count} 条",
			"tree.groupRunning": "运行中",
			"tree.groupHint": "同一主题的子对话 · 点击展开 / 收起",
			"tree.groupCollapse": "收起这一组",
			"tree.groupExpand": "展开这一组",
			/* 未分类组：没有 thread 的历史子会话（运行时还没装上那段时间直派出去的）。
			   默认收起，与 thread 组分开收纳，绝不混进某个主题组。 */
			"tree.ungrouped": "未分类（历史会话）",
		};

		const en = {
			"tree.children": "Sub-conversations",
			"tree.collapse": "Collapse sub-conversations",
			"tree.expand": "Expand sub-conversations",
			"tree.more": "{count} earlier sub-conversations",
			"tree.less": "Hide the {count} earlier",
			"tree.overflowMore": "{count} earlier groups",
			"tree.overflowLess": "Hide the {count} earlier groups",
			"tree.groupCountCapped": "{count} total — showing the newest {shown}",
			"tree.groupMore": "{count} earlier sub-conversations in this group",
			"tree.groupLess": "Hide the {count} earlier in this group",
			"tree.restoreArchived": "Restore the {count} archived sessions",
			"tree.restoreArchivedHint": "These sessions were auto-archived to stay within the sidebar cap. Click to restore them (host unarchiveSession).",
			"tree.running": "running",
			"tree.idle": "finished",
			"tree.open": "Open this sub-conversation",
			"tree.hint": "Sub-agent session — click to see its process record",
			"tree.childrenCount": "{count} sub-conversations",
			"tree.runningCount": "{count} running",
			"tree.queuedCount": "{count} queued",
			"tree.queueHint": "queued: ",
			"tree.ticketHint": "Tickets come from the Router preset; queued tickets have no sub-conversation yet",
			"tree.waitingApproval": "awaiting approval",
			"tree.waitingAnswer": "awaiting answer",
			"tree.waitingPlanReview": "awaiting review",
			"tree.waiting": "waiting for you",
			"tree.waitingHint": "This sub-agent is waiting for your approval / answer / plan review — click to handle it",
			"tree.waitingBanner": "⚠ {count} sub-conversations need your confirmation · click to handle",
			"tree.waitingBannerHint": "A sub-agent paused for your approval or answer; it waits until you respond. Click to open the first one.",
			"tree.waitingBannerMain": "⚠ A sub-agent needs your confirmation · approval card is in this chat",
			"tree.waitingBannerMainHint": "The sub-agent's approval was relayed into this main conversation: the card sits above the composer. Decide there, or click to open the sub-conversation.",
			"tree.waitingHintRelay": "This sub-agent's approval was relayed to the main conversation — the card is at the bottom of the main chat; click to open this sub-conversation",
			"tree.groupCount": "{count}",
			"tree.groupRunning": "running",
			"tree.groupHint": "Sub-conversations of one topic — click to expand / collapse",
			"tree.groupCollapse": "Collapse this group",
			"tree.groupExpand": "Expand this group",
			"tree.ungrouped": "Unclassified (older sessions)",
		};

		/** 一次注入的样式表（主题变量优先，缺了也还有退路）。 */
		const CSS = `
/* ── 结构无关的渲染约定（m06509）──────────────────────────────────────────────
   旧实现把子树用 display:contents 挂在宿主行的「内部兄弟」位置，还往宿主行里塞
   绝对定位箭头、改 padding、改标题 margin。原生 DSH 勉强能用，但 claude-style 这类
   皮肤会给每个会话行套一层 box、按日期把 box 搬来搬去、往行里插 date-chip、还会
   整块隐藏 box —— 所有基于「行长什么样」的假设全崩（截图：主行变空灰条、子行与
   引导线断成两截）。

   现在只认一条：**宿主行一个字节都不动**。只依赖它稳定的
   [data-row-key^="session:"] 标记，把整块子树作为该行最外层单行容器的兄弟插在后面；
   箭头、状态条、子行全部画在自己的块里。缩进用 em / 主题字号计算，不写死 48/64px。
   皮肤重排或隐藏 box 后，holdersAligned() 会发现错位并重新挂靠（见 install()）。 */
[${ATTR}-of] {
  display: contents;
  /* 用主题字号算出统一的缩进（calc 结果被继承，所有子行拿到同一个像素值） */
  /* 三档全部按当前主题字号算，任何皮肤/密度下比例一致：
     引导线落在主行标题起点附近（4em），子行文字再往右 2em，
     横枝宽度正好 = 两者之差，于是「线 → 文字」永远严丝合缝。 */
  --sat-line: calc(var(--dsw-font-size-sm, 12px) * 4);
  --sat-indent: calc(var(--dsw-font-size-sm, 12px) * 6);
  --sat-branch: calc(var(--sat-indent) - var(--sat-line));
}
[${ATTR}-ctrl] {
  display: flex; align-items: center; gap: 6px;
  padding: 1px 8px 1px var(--sat-line);
  font-size: var(--dsw-font-size-xs, 11px);
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  cursor: pointer; user-select: none; opacity: .85;
}
[${ATTR}-ctrl]:hover { opacity: 1; color: var(--dsw-alias-label-primary, inherit); }
[${ATTR}-ctrl-label] { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[${ATTR}-toggle] {
  display: inline-flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
  width: 16px; height: 16px;
  border: 0; padding: 0; margin: 0;
  background: transparent; color: inherit; cursor: pointer; opacity: .8;
  border-radius: 4px;
}
[${ATTR}-toggle]:hover { opacity: 1; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); }
[${ATTR}-toggle] > svg { transition: transform .12s ease; }
[${ATTR}-toggle][data-collapsed="true"] > svg { transform: rotate(-90deg); }
[${ATTR}-row] {
  position: relative;
  display: flex; align-items: center; gap: 6px;
  padding: 3px 8px 3px var(--sat-indent);
  min-height: 22px;
  font-size: var(--dsw-font-size-sm, 12px);
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, currentColor);
  border-radius: 6px;
  cursor: pointer; user-select: none; opacity: .92;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[${ATTR}-row]:hover {
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12));
  color: var(--dsw-alias-label-primary, inherit);
}
[${ATTR}-row][data-running="true"] { color: var(--dsw-alias-label-primary, inherit); }
/* 引导线：竖线在 --sat-line，横枝向右伸 --sat-branch，全部 currentColor 淡化跟主题走。 */
[${ATTR}-row]::before {
  content: ""; position: absolute;
  left: var(--sat-line); top: 0; bottom: 0;
  border-left: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
}
[${ATTR}-row]::after {
  content: ""; position: absolute;
  left: var(--sat-line); top: 50%; width: var(--sat-branch);
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
}
[${ATTR}-row][data-last="true"]::before { bottom: 50%; }
[${ATTR}-dot] {
  flex: 0 0 auto; width: 5px; height: 5px; border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary, rgba(127,127,127,.6));
}
[${ATTR}-row][data-running="true"] [${ATTR}-dot] { background: var(--dsw-alias-brand-primary, #4c8dff); }
/* Phase 4：待用户确认 —— 橙色警示点，优先级高于运行中（在等 = 没在跑）。 */
[${ATTR}-row][data-waiting] [${ATTR}-dot] {
  background: var(--dsw-alias-state-warn-primary, #d9a441);
  animation: dsw-wait-pulse 1.2s ease-in-out infinite;
}
@keyframes dsw-wait-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .45; transform: scale(1.35); }
}
[${ATTR}-row][data-waiting] [${ATTR}-status] {
  color: var(--dsw-alias-state-warn-primary, #d9a441);
  opacity: 1; font-weight: 600;
}
[${ATTR}-row][data-waiting] { color: var(--dsw-alias-label-primary, inherit); opacity: 1; }
/* 待确认横幅：收起子树时也画（收起 = 只看汇总），点一下直达等待中的子对话。 */
[${ATTR}-waiting] {
  display: flex; align-items: center; gap: 6px;
  margin: 2px 8px 2px var(--sat-indent);
  padding: 3px 8px;
  font-size: var(--dsw-font-size-xs, 11px);
  line-height: 1.5;
  color: var(--dsw-alias-state-warn-primary, #d9a441);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9a441) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9a441) 35%, transparent);
  border-radius: 6px;
  cursor: pointer; user-select: none;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[${ATTR}-waiting]:hover {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9a441) 20%, transparent);
}
[${ATTR}-label] { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[${ATTR}-status] {
  flex: 0 0 auto; font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  opacity: .8;
}
/* thread 分组：组头比普通子行略强（左侧竖线 + 主题名加粗），但保持透明背景，
   不做大色块；组内子行整体再缩进一档，视觉上从属于主题。 */
[${ATTR}-group] { margin: 1px 0; }
[${ATTR}-group-head] {
  position: relative;
  display: flex; align-items: center; gap: 6px;
  padding: 3px 8px 3px var(--sat-line);
  min-height: 22px;
  font-size: var(--dsw-font-size-sm, 12px);
  line-height: 1.5;
  color: var(--dsw-alias-label-primary, inherit);
  border-left: 2px solid var(--dsw-alias-border-l1, rgba(127,127,127,.45));
  border-radius: 0 6px 6px 0;
  cursor: pointer; user-select: none;
  overflow: hidden; white-space: nowrap;
}
[${ATTR}-group-head]:hover {
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.10));
}
[${ATTR}-group-arrow] {
  display: inline-flex; align-items: center; justify-content: center;
  flex: 0 0 auto; width: 16px; height: 16px;
  opacity: .8;
}
[${ATTR}-group-arrow] > svg { transition: transform .12s ease; }
[${ATTR}-group-head][aria-expanded="false"] [${ATTR}-group-arrow] > svg { transform: rotate(-90deg); }
[${ATTR}-group-head]:hover [${ATTR}-group-arrow] { opacity: 1; }
[${ATTR}-group-name] {
  flex: 0 1 auto; min-width: 0; font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[${ATTR}-group-count] {
  flex: 0 0 auto; font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  opacity: .8;
}
[${ATTR}-group-summary] {
  flex: 1 1 auto; min-width: 0;
  font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[${ATTR}-group-status] {
  flex: 0 0 auto; font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  opacity: .85;
}
[${ATTR}-group-dot] {
  flex: 0 0 auto; width: 5px; height: 5px; border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary, rgba(127,127,127,.6));
}
[${ATTR}-group][data-running="true"] [${ATTR}-group-dot] {
  background: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, #4c8dff));
}
[${ATTR}-group][data-waiting] [${ATTR}-group-dot] {
  background: var(--dsw-alias-state-warn-primary, #d9a441);
}
[${ATTR}-group][data-waiting] [${ATTR}-group-status] {
  color: var(--dsw-alias-state-warn-primary, #d9a441);
  opacity: 1; font-weight: 600;
}
/* 组内再缩进一档：只改本组内的变量，组外子行不受影响。 */
[${ATTR}-group-body] {
  --sat-line: calc(var(--dsw-font-size-sm, 12px) * 5);
  --sat-indent: calc(var(--dsw-font-size-sm, 12px) * 7);
}
[${ATTR}-overflow], [${ATTR}-groupmore], [${ATTR}-restore] {
  display: flex; align-items: center;
  padding: 2px 8px 2px var(--sat-indent);
  font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  cursor: pointer; user-select: none; opacity: .8;
}
/* 组内那一行比顶层再缩进一级：它属于某个组，视觉上要能看出层级。 */
[${ATTR}-groupmore] { padding-left: calc(var(--sat-indent) + var(--dsw-font-size-sm, 12px) * 1.5); }
[${ATTR}-overflow]:hover, [${ATTR}-groupmore]:hover, [${ATTR}-restore]:hover { opacity: 1; color: var(--dsw-alias-label-primary, inherit); }
[${ATTR}-overflow][data-expanded="1"], [${ATTR}-groupmore][data-expanded="1"] { opacity: .55; }
[${ATTR}-overflow][data-expanded="1"]:hover, [${ATTR}-groupmore][data-expanded="1"]:hover { opacity: 1; }
[${ATTR}-restore] { color: var(--dsw-alias-brand-primary, var(--dsw-alias-label-secondary, currentColor)); }
[${ATTR}-bar] {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
  padding: 2px 8px 2px var(--sat-indent);
  font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  opacity: .85;
}
[${ATTR}-bar-chip] { display: inline-flex; align-items: center; gap: 4px; }
[${ATTR}-bar-chip]::before {
  content: ""; width: 5px; height: 5px; border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary, rgba(127,127,127,.6));
}
[${ATTR}-bar-chip][data-kind="running"]::before { background: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, #4c8dff)); }
[${ATTR}-bar-chip][data-kind="queued"]::before { background: var(--dsw-alias-state-warn-primary, #d9a441); }
[${ATTR}-queue] {
  padding: 1px 8px 1px var(--sat-indent);
  font-size: var(--dsw-font-size-xs, 11px);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, currentColor));
  opacity: .7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
`;

		/** 读折叠状态（按父会话 id 记，Map<string, boolean>）。 */
		function readCollapsed() {
			try {
				const raw = localStorage.getItem(STORAGE_KEY);
				if (!raw) return new Map();
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object") return new Map();
				const map = new Map();
				for (const [k, v] of Object.entries(parsed)) if (v === true) map.set(k, true);
				return map;
			} catch {
				return new Map();
			}
		}

		/** 写折叠状态。只存「被收起的」，默认全展开，数据量小。 */
		function writeCollapsed(map) {
			try {
				const out = {};
				for (const [k, v] of map) if (v) out[k] = true;
				localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
			} catch {
				/* 隐私模式下 localStorage 可能抛错，静默降级为「本次会话内有效」 */
			}
		}

		/** 读一份「标记为 true 的键」集合（两个存储键共用同一套读写口径）。 */
		function readFlagMap(storageKey) {
			try {
				const raw = localStorage.getItem(storageKey);
				if (!raw) return new Map();
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object") return new Map();
				const map = new Map();
				for (const [k, v] of Object.entries(parsed)) if (v === true) map.set(k, true);
				return map;
			} catch {
				return new Map();
			}
		}

		/** 写一份「标记为 true 的键」集合。只存 true，其余键视为默认态。 */
		function writeFlagMap(storageKey, map) {
			try {
				const out = {};
				for (const [k, v] of map) if (v) out[k] = true;
				localStorage.setItem(storageKey, JSON.stringify(out));
			} catch {
				/* 隐私模式 / 存储已满：状态只在本次渲染内有效，不抛错 */
			}
		}

		/** 读按 thread 分组的收起状态（键见 `groupKeyOf`，默认展开）。 */
		function readGroupCollapsed() {
			return readFlagMap(GROUP_KEY);
		}

		/** 写按 thread 分组的收起状态。只存被收起的组，默认全展开。 */
		function writeGroupCollapsed(map) {
			writeFlagMap(GROUP_KEY, map);
		}

		/** 读「未分类组」的展开状态（默认收起，只存被展开的父会话）。 */
		function readUngroupedExpanded() {
			return readFlagMap(UNGROUPED_KEY);
		}

		/** 写「未分类组」的展开状态。 */
		function writeUngroupedExpanded(map) {
			writeFlagMap(UNGROUPED_KEY, map);
		}

		/**
		 * 分组状态的存储键：`父会话 id \u0000 #锚点`。
		 *
		 * 锚点是**该 thread 最早那条子会话的 id**，不是 thread 名 —— 用户/调度层把
		 * 主题改名时，组里还是同一批会话，收起态不该凭空丢掉。
		 * `#` 前缀把「会话 id」与 thread 名（0.2.7 及更早存的就是纯 thread 名）区分开；
		 * 老键读不到就退回默认展开，是一次性损失，不做迁移（迁移过来反而会让老键
		 * 与新键同时存在，谁也说不清哪个才算数）。
		 */
		function groupKeyOf(parentId, anchor) {
			return String(parentId) + "\u0000#" + String(anchor);
		}

		/** 主会话 id → 直接子会话列表（按创建时间排序，排除 Side: 旁支）。 */
		function childrenOf(byId, parentId) {
			const out = [];
			for (const summary of Object.values(byId ?? {})) {
				if (!summary || summary.origin !== "subagent") continue;
				if (summary.parentId !== parentId) continue;
				// 宿主把「侧边对话」也记成 subagent 子会话，标题以 "Side: " 开头；
				// 那不是 agent 派出去的活，留在树里只会误导。
				if (typeof summary.displayTitle === "string" && summary.displayTitle.startsWith("Side: ")) continue;
				out.push(summary);
			}
			out.sort((a, b) => {
				const ta = typeof a.createdAt === "number" ? a.createdAt : 0;
				const tb = typeof b.createdAt === "number" ? b.createdAt : 0;
				return ta - tb;
			});
			return out;
		}

		/** 摘要太长就截断，行里只放得下一行字。 */
		function clip(text, max) {
			const value = typeof text === "string" ? text.trim().replace(/\s+/g, " ") : "";
			if (!value) return "";
			return value.length > max ? value.slice(0, max - 1) + "…" : value;
		}

		/**
		 * 主会话视角的子代理清单：`subagentCatalog` 投影。
		 *
		 * 这是宿主官方给父会话看的「我派出去哪些子代理」目录，条目形如
		 * `{ id, createdAt, mode: "one-shot" | "continuable", label? }`。
		 * 关键是 `label`：这是**派单时起的短名**（例如「拆分价格计算器」），
		 * 比 `displayTitle` 干净得多 —— 后者在没有短名时会退化成任务书正文，
		 * 于是侧栏上出现「You are a worker executing…」这种看不懂的一长串。
		 */
		function catalogOf(snapshot, parentId) {
			try {
				const entries = snapshot?.projectionsBySession?.[parentId]?.values?.subagentCatalog;
				return Array.isArray(entries) ? entries : [];
			} catch {
				return [];
			}
		}

		/** 子会话 id → 短名（没有就用空串）。 */
		function labelIndex(catalog) {
			const map = new Map();
			for (const entry of catalog ?? []) {
				if (!entry || typeof entry.id !== "string") continue;
				const label = typeof entry.label === "string" ? entry.label.trim() : "";
				if (label) map.set(entry.id, label);
			}
			return map;
		}

		/** 三角形图标（折叠箭头），用 currentColor，所以跟主题走。 */
		function chevron() {
			const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
			svg.setAttribute("viewBox", "0 0 16 16");
			svg.setAttribute("width", "10");
			svg.setAttribute("height", "10");
			svg.setAttribute("aria-hidden", "true");
			const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
			path.setAttribute("d", "M4.5 6.5 L8 10 L11.5 6.5");
			path.setAttribute("fill", "none");
			path.setAttribute("stroke", "currentColor");
			path.setAttribute("stroke-width", "1.6");
			path.setAttribute("stroke-linecap", "round");
			path.setAttribute("stroke-linejoin", "round");
			svg.appendChild(path);
			return svg;
		}

		/**
		 * 打开一条子会话。
		 *
		 * 优先走宿主自己的「子对话」右侧标签页（`sidebarRight.openResource` +
		 * `dsh-resource://subagentchat/session/<child>?parent=<parent>&mode=<mode>`），
		 * 因为这是唯一能**在不离开当前主对话**的前提下看子代理过程的官方通道；
		 * 宿主没有这个标签页类型时，退回到普通会话跳转（会把主视图切走）。
		 */
		function openChild(ctx, parentId, child) {
			const mode = child.mode === "continuable" || child.mode === "one-shot" ? child.mode : "unknown";
			try {
				const right = ctx.get?.("sidebarRight");
				const tabs = ctx.get?.("sidebarRightTabs");
				if (right && typeof right.openResource === "function" && (!tabs || tabs.get?.("subagentchat") !== void 0)) {
					const query = new URLSearchParams({ parent: parentId, mode });
					const address = `dsh-resource://subagentchat/session/${encodeURIComponent(child.id)}?${query}`;
					right.openResource(address, { kind: "subagentchat", preferNewPane: true });
					return;
				}
			} catch {
				/* 落到下面的普通跳转 */
			}
			try {
				const workspace = ctx.uiWorkspace ?? ctx.get?.("uiWorkspace");
				if (workspace && typeof workspace.openSession === "function") {
					// 注意：openSession 收的是 SessionTarget（通常是会话 id 字符串），
					// 不是 {id} 对象 —— 传对象宿主会静默不跳。
					workspace.openSession(child.id);
					return;
				}
			} catch {
				/* 再退一级 */
			}
			try {
				sessionService(ctx)?.open?.(child.id);
			} catch {
				/* 实在打不开就静默，用户点第二次通常会成功（目录还没 ready） */
			}
		}

		/* ────────────────────────────────────────────────────────────────────────
		 * Phase 4：子代理「待用户确认」可见性
		 *
		 * 痛点（用户 m00020）：子代理发出审批 / ask_user_question / 计划评审请求时，
		 * 主页面完全看不出来 —— 除非手动点进那条子对话，否则它一直卡着等。
		 *
		 * 数据源用宿主官方聚合面 `uiSession.sessionStatus`：UiSession 服务把
		 * approval / user-questions / plan-review 三个域注册的 pendingInteraction
		 * 按优先级合成每会话一条 `{ running, pendingInteraction, completionUnread }`，
		 * **覆盖所有会话（含没打开过的子代理会话）** —— 审批与提问走的是全局
		 * remote.$on，注册时按 owner 反查 sessionId，不需要子对话在前台。
		 *
		 * pendingInteraction.kind ∈ "approval" | "question" | "plan-review"。
		 * uiSession 是宽松 get（可选增强，绝不进 inject：老宿主没有它时树照常画，
		 * 只是没有待确认态）。
		 * ──────────────────────────────────────────────────────────────────────── */
		function uiSessionService(ctx) {
			try {
				const viaGet = ctx.get?.("uiSession");
				if (viaGet) return viaGet;
			} catch { /* 宽松读取失败就退属性 */ }
			try {
				return ctx.uiSession ?? null;
			} catch {
				return null;
			}
		}

		function sessionStatusMap(ctx) {
			try {
				return uiSessionService(ctx)?.sessionStatus?.getSnapshot?.() ?? null;
			} catch {
				return null;
			}
		}

		/** 会话 id → 等待类型（approval / question / plan-review），没在等返回 null。 */
		function pendingKindOf(ctx, sessionId) {
			const map = sessionStatusMap(ctx);
			const pending = map?.get?.(sessionId)?.pendingInteraction;
			if (!pending) return null;
			const kind = pending.kind;
			return kind === "approval" || kind === "question" || kind === "plan-review" ? kind : null;
		}

		function waitingLabel(t, kind) {
			if (kind === "approval") return t("tree.waitingApproval");
			if (kind === "plan-review") return t("tree.waitingPlanReview");
			if (kind === "question") return t("tree.waitingAnswer");
			return t("tree.waiting");
		}

		/* ── Phase 4b：识别「转呈到父会话」的审批 ────────────────────────────────
		 * dsh-multitask 的 approval-gate 会把子代理的审批改写成一次**面向父会话**的
		 * 请求（agent: root），于是 pendingInteraction 落在父 id 上、审批卡画在主对话
		 * composer 里 —— 只读子会话 id 的 Phase 4 什么都看不到（实测截图 m00334）。
		 *
		 * 识别特征（与 approval-gate.mjs 的载荷逐字同源，宽松匹配防措辞漂移）：
		 *   · relay 路径 reason = `Multitask approval gate: a delegated Subagent
		 *     (<id前8位>) asked to run "<tool>"…`，displayReason 同步给中英文；
		 *   · 第一级分类路径只有 displayReason（zh「被委派的子代理要执行…」/
		 *     en "A delegated Subagent wants to run…"），reason 不带 id。
		 * 返回 { childIdPrefix }：能提到 8 位 id 就精确标记那条子行；提不到就只画
		 * 父树横幅（不猜是哪条 —— 猜错比不标更糟）。
		 */
		function relayedPending(ctx, sessionId) {
			const map = sessionStatusMap(ctx);
			const pending = map?.get?.(sessionId)?.pendingInteraction;
			if (!pending || pending.kind !== "approval") return null;
			const texts = [];
			if (typeof pending.reason === "string") texts.push(pending.reason);
			const display = pending.displayReason;
			if (typeof display === "string") texts.push(display);
			else if (display && typeof display === "object") {
				if (typeof display.zh === "string") texts.push(display.zh);
				if (typeof display.en === "string") texts.push(display.en);
			}
			const blob = texts.join("\n");
			if (!/Multitask approval gate|delegated Subagent|被委派的子代理/i.test(blob)) return null;
			const match = blob.match(/delegated Subagent \(([0-9a-f]{8})\)|被委派的子代理（([0-9a-f]{8})）/i);
			const childIdPrefix = (match?.[1] ?? match?.[2] ?? "").toLowerCase() || null;
			return { childIdPrefix };
		}

		/** 子会话的有效等待态：自己的 pending，或父会话上点名它的转呈审批。 */
		function childWaitingKind(ctx, parentId, childId) {
			const own = pendingKindOf(ctx, childId);
			if (own) return own;
			const relay = relayedPending(ctx, parentId);
			if (relay?.childIdPrefix && childId.toLowerCase().startsWith(relay.childIdPrefix)) return "approval";
			return null;
		}

		/**
		 * 待确认横幅：点一下打开**第一条**等待中的子对话。
		 * 收起子树、等待者被折进「更早」时它都在 —— 这是最后的可见性保底。
		 * relay=true（审批被转呈到父会话）时文案改为「卡在本对话底部」，
		 * 因为那时裁决点在主对话 composer，不在子对话里。
		 */
		function buildWaitingBanner(ctx, t, parentId, waiters, relay) {
			const line = document.createElement("div");
			line.setAttribute(ATTR + "-waiting", "1");
			line.setAttribute("role", "button");
			line.setAttribute("tabindex", "0");
			line.textContent = relay
				? t("tree.waitingBannerMain")
				: t("tree.waitingBanner", { count: waiters.length });
			line.title = relay ? t("tree.waitingBannerMainHint") : t("tree.waitingBannerHint");
			const open = (event) => {
				event.preventDefault();
				event.stopPropagation();
				if (relay && waiters.length === 0) {
					// 转呈但认不出是哪条子会话：把主对话切到前台，卡就在底部。
					try {
						const workspace = ctx.uiWorkspace ?? ctx.get?.("uiWorkspace");
						workspace?.openSession?.(parentId);
					} catch { /* 切不动就靠文案指路 */ }
					return;
				}
				openChild(ctx, parentId, waiters[0] ?? { id: parentId });
			};
			line.addEventListener("click", open);
			line.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") open(event);
			});
			return line;
		}

		/**
		 * 新等待出现时自动在**右侧标签页**打开那条子对话（不抢主视图），
		 * 让审批卡 / 提问卡直接出现在用户眼前。按 interaction.key 去重：
		 * 同一个请求只自动开一次，用户关掉后不再反复弹；同一请求换个会话
		 * 重新提出（key 不同）会再开。
		 *
		 * ⚠️ 只有走 sidebarRight.openResource 成功才算「不打扰主视图」；
		 * 退路 uiWorkspace.openSession 会把主视图切走 —— 自动打开时**不用退路**，
		 * 没有右侧标签页的宿主就只靠横幅 + 行状态提醒，绝不擅自切走用户正在看的页面。
		 */
		const autoOpened = new Set();
		function maybeAutoOpen(ctx, children, parentId) {
			const map = sessionStatusMap(ctx);
			if (!map) return;
			const right = (() => { try { return ctx.get?.("sidebarRight"); } catch { return null; } })();
			const tabs = (() => { try { return ctx.get?.("sidebarRightTabs"); } catch { return null; } })();
			if (!right || typeof right.openResource !== "function") return;
			if (tabs && tabs.get?.("subagentchat") === void 0) return;
			for (const child of children) {
				const pending = map.get?.(child.id)?.pendingInteraction;
				// Phase 4b：转呈审批的卡在主对话里，开子对话面板没用 —— 不自动开。
				if (!pending) continue;
				const key = child.id + "\u0000" + String(pending.key ?? pending.callId ?? "");
				if (autoOpened.has(key)) continue;
				autoOpened.add(key);
				try {
					const mode = child.mode === "continuable" || child.mode === "one-shot" ? child.mode : "unknown";
					const query = new URLSearchParams({ parent: parentId, mode });
					right.openResource(`dsh-resource://subagentchat/session/${encodeURIComponent(child.id)}?${query}`, {
						kind: "subagentchat",
						preferNewPane: true,
					});
				} catch { /* 打不开就靠横幅 */ }
			}
			// 防泄漏：清掉已经不在等待中的 key（请求被回答 / 撤销后）。
			if (autoOpened.size > 0) {
				const live = new Set();
				try {
					for (const [id, status] of map.entries?.() ?? []) {
						const p = status?.pendingInteraction;
						if (p) live.add(id + "\u0000" + String(p.key ?? p.callId ?? ""));
					}
				} catch { /* 快照不可迭代就算了 */ }
				for (const key of autoOpened) if (!live.has(key)) autoOpened.delete(key);
			}
		}

		/** 造一行子会话 DOM。 */
		function buildRow(ctx, t, parentId, child, index, isLast, collapsible, name) {
			const row = document.createElement("div");
			row.setAttribute(ATTR + "-row", "1");
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.dataset.running = child.running === true ? "true" : "false";
			row.dataset.last = isLast ? "true" : "false";
			// Phase 4：待确认态。老宿主没有 uiSession 时 map 为 null，一切照旧。
			// Phase 4b：也认父会话上点名本子的转呈审批（multitask relay）。
			const statusMap = sessionStatusMap(ctx);
			const ownKind = statusMap?.get?.(child.id)?.pendingInteraction?.kind ?? null;
			const waitingKind = ownKind === "approval" || ownKind === "question" || ownKind === "plan-review"
				? ownKind
				: childWaitingKind(ctx, parentId, child.id);
			const waiting = waitingKind != null;
			const relayed = waiting && ownKind == null;
			if (waiting) row.dataset.waiting = waitingKind;

			const dot = document.createElement("span");
			dot.setAttribute(ATTR + "-dot", "1");
			row.appendChild(dot);

			// 名字 = 编号 + 短名（用户选的 B 方案）。
			// 短名优先取宿主 `subagentCatalog` 里的 `label`（派单时起的名字），
			// 没有再退回 `displayTitle`，最后才退到 id 前 8 位。
			const label = document.createElement("span");
			label.setAttribute(ATTR + "-label", "1");
			const raw = typeof name === "string" ? name : child.displayTitle;
			const title = clip(raw, 40) || child.id.slice(0, 8);
			label.textContent = `#${index + 1} ${title}`;
			row.appendChild(label);

			// 悬停时给出完整信息：短名可能被截断，而且要让人能分清是哪一次派单。
			const full = typeof child.displayTitle === "string" ? clip(child.displayTitle, 200) : "";
			row.setAttribute(
				"title",
				full && full !== title ? `${title}\n${full}\n${t("tree.hint")}` : `${title}\n${t("tree.hint")}`,
			);

			const status = document.createElement("span");
			status.setAttribute(ATTR + "-status", "1");
			status.textContent = waiting
				? waitingLabel(t, waitingKind)
				: child.running === true ? t("tree.running") : t("tree.idle");
			row.appendChild(status);
			if (waiting) row.setAttribute("title", `${title}\n${relayed ? t("tree.waitingHintRelay") : t("tree.waitingHint")}`);

			row.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				openChild(ctx, parentId, child);
			});
			row.addEventListener("keydown", (event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				openChild(ctx, parentId, child);
			});

			if (collapsible) row.setAttribute("data-collapsible", "true");
			return row;
		}

		/**
		 * 一个分组：组头（主题名 + 条数 + 最近摘要 + 聚合状态）+ 组内子行。
		 *
		 * 组头整行可点，只做展开/收起，不打开任何子会话 —— 打开动作仍归组内子行。
		 * 收起状态存 localStorage，所以宿主用 MutationObserver 重画、或我们自己整块
		 * 重建之后，展开状态都能保持。
		 *
		 * 两种组共用一个渲染器，差别只有三处（都由 `opts` 决定）：
		 *   - **thread 组**（`opts.anchor`）：默认展开（否则用户会以为子会话被删了），
		 *     键按「父会话 + thread 最早成员 id」记，存在 GROUP_KEY；
		 *   - **未分类组**（`opts.ungrouped`，给没有 thread 的历史子会话）：默认**收起**
		 *     （历史会话不该默认铺在侧栏上），键按父会话记，存在 UNGROUPED_KEY。
		 */
		function buildThreadGroup(ctx, t, parentId, thread, items, names, total, opts) {
			const ungrouped = opts?.ungrouped === true;
			const title = ungrouped ? t("tree.ungrouped") : String(thread ?? "");
			const wrap = document.createElement("div");
			wrap.setAttribute(ATTR + "-group", "1");
			// 未分类组不写 data-thread：它不是某个主题，别让外部按 thread 认它。
			if (ungrouped) wrap.setAttribute(ATTR + "-ungrouped", "1");
			else wrap.setAttribute("data-thread", title);

			const key = ungrouped ? "" : groupKeyOf(parentId, opts?.anchor);
			// 两种组的默认态相反：thread 组默认展开（只记收起），未分类组默认收起
			// （只记展开），所以各自读各自的存储键，互不污染。
			const isCollapsed = ungrouped
				? readUngroupedExpanded().get(String(parentId)) !== true
				: readGroupCollapsed().get(key) === true;

			// 组内上限（第二层）：一个组最多画 maxPerGroup 条，更早的折进组内一行。
			// 运行中 / 等确认的那条**永远画出来**且不占名额（`groupSplit` 里已处理）。
			const split = opts?.split ?? groupSplit(ctx, parentId, items, sidebarCfgOf(ctx).maxPerGroup);
			const foldedCount = split.folded.length;
			const moreKey = groupMoreKey(parentId, key);
			const moreOpen = foldedCount > 0 && groupMoreExpanded.has(moreKey);
			if (foldedCount > 0) wrap.setAttribute("data-folded", String(foldedCount));

			const running = items.some((it) => it.child.running === true);
			const waiting = items.some((it) => childWaitingKind(ctx, parentId, it.child.id) != null);
			if (running) wrap.setAttribute("data-running", "true");
			if (waiting) wrap.setAttribute("data-waiting", "true");

			// 「最近一条摘要」：按成员顺序（创建时间正序）取最后一条非空标题。
			let summaryText = "";
			for (const it of items) {
				const candidate = summaryOf(it.child.id);
				if (candidate) summaryText = candidate;
			}

			const head = document.createElement("div");
			head.setAttribute(ATTR + "-group-head", "1");
			head.setAttribute("role", "button");
			head.setAttribute("tabindex", "0");
			head.setAttribute("aria-expanded", isCollapsed ? "false" : "true");

			const arrow = document.createElement("span");
			arrow.setAttribute(ATTR + "-group-arrow", "1");
			arrow.setAttribute("aria-hidden", "true");
			arrow.appendChild(chevron());
			head.appendChild(arrow);

			const dot = document.createElement("span");
			dot.setAttribute(ATTR + "-group-dot", "1");
			head.appendChild(dot);

			const name = document.createElement("span");
			name.setAttribute(ATTR + "-group-name", "1");
			name.textContent = clip(title, 40) || title;
			head.appendChild(name);

			const count = document.createElement("span");
			count.setAttribute(ATTR + "-group-count", "1");
			// 有折叠时组头直接交代「共 N 条，显示最新 M 条」，用户不用点开才知道少了几条。
			count.textContent = foldedCount > 0
				? t("tree.groupCountCapped", { count: items.length, shown: split.kept.length })
				: t("tree.groupCount", { count: items.length });
			head.appendChild(count);

			if (summaryText) {
				const summary = document.createElement("span");
				summary.setAttribute(ATTR + "-group-summary", "1");
				summary.textContent = clip(summaryText, 60);
				summary.title = summaryText;
				head.appendChild(summary);
			}

			if (waiting || running) {
				const status = document.createElement("span");
				status.setAttribute(ATTR + "-group-status", "1");
				status.textContent = waiting ? t("tree.waiting") : t("tree.groupRunning");
				head.appendChild(status);
			}

			const hint = isCollapsed ? t("tree.groupExpand") : t("tree.groupCollapse");
			head.title = summaryText ? `${title}\n${clip(summaryText, 200)}\n${hint}` : `${title}\n${hint}`;

			const toggle = (event) => {
				event.preventDefault();
				event.stopPropagation();
				if (ungrouped) {
					// 默认收起：map 里存的是「被展开过的父会话」。
					const map = readUngroupedExpanded();
					if (map.get(String(parentId)) === true) map.delete(String(parentId));
					else map.set(String(parentId), true);
					writeUngroupedExpanded(map);
				} else {
					const map = readGroupCollapsed();
					if (map.get(key) === true) map.delete(key);
					else map.set(key, true);
					writeGroupCollapsed(map);
				}
				render(ctx, t);
			};
			head.addEventListener("click", toggle);
			head.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") toggle(event);
			});
			wrap.appendChild(head);

			const body = document.createElement("div");
			body.setAttribute(ATTR + "-group-body", "1");
			// 默认展开；只有明确记过「收起」的组才隐藏。
			if (isCollapsed) body.style.display = "none";
			const row = (it) =>
				body.appendChild(
					buildRow(
						ctx,
						t,
						parentId,
						it.child,
						it.index,
						it.index === total - 1,
						true,
						names.get(it.child.id),
					),
				);
			// 组内折叠行永远在最前面（它折的是「更早」的那批），展开后才铺出被折的行。
			if (foldedCount > 0) {
				body.appendChild(buildGroupMore(ctx, t, parentId, key, foldedCount, moreOpen));
			}
			if (moreOpen) for (const it of split.folded) row(it);
			for (const it of split.kept) row(it);
			wrap.appendChild(body);
			return wrap;
		}

		/**
		 * 按 thread **全量**分组，而不是只合并相邻行。
		 *
		 * 子会话按创建时间排列，同一主题的几次派单常常被别的主题隔开（A、B、A）。
		 * 只合并相邻行会出现两个同名组头，用户得自己意识到「这两组是一件事」。
		 * 所以这里让同一 thread 的所有成员进同一个组（组内仍保持原来的时间顺序），
		 * 组与组之间按「该 thread 首次出现的位置」排序。
		 *
		 * **没有 thread 的子女**（运行时还没装上那段时间直派出去的老工单）不再逐条
		 * 平铺：它们会被平铺在最后一个 thread 组头正下方，配着引导线看起来就像那组的
		 * 成员（用户实测反馈），而且永远不会被收起。现在全部收进**一个**固定组，
		 * 固定排在最后，由渲染层默认收起。空的话这个 run 根本不会出现。
		 *
		 * @param children - 当前组里的全部子会话（组内上限在 buildThreadGroup 里切分）。
		 * @param offset - 下标偏移，保证行号仍是全量序号。
		 * @param anchors - thread 名 → 该 thread 最早子会话 id（见 `threadAnchors`）。
		 */
		function groupRuns(children, offset, anchors) {
			const runs = [];
			const byThread = new Map();
			const loose = [];
			children.forEach((child, i) => {
				const thread = threadOf(child.id);
				const item = { child, index: offset + i };
				if (!thread) {
					loose.push(item);
					return;
				}
				let run = byThread.get(thread);
				if (run === undefined) {
					run = { thread, anchor: anchors?.get(thread) ?? child.id, items: [] };
					byThread.set(thread, run);
					runs.push(run); // 组的位置 = 该 thread 首次出现的位置
				}
				run.items.push(item);
			});
			// 未分类组固定最后；没有成员就不产生 run（渲染层也就画不出空组头）。
			if (loose.length > 0) runs.push({ thread: null, anchor: null, items: loose });
			return runs;
		}

		/**
		 * 收起/展开箭头 —— **只画在我们自己的子树块里**，绝不塞进宿主行。
		 */
		function buildToggle(t, parentId, collapsed) {
			const button = document.createElement("button");
			button.type = "button";
			button.setAttribute(ATTR + "-toggle", "1");
			button.dataset.parent = parentId;
			button.dataset.collapsed = collapsed ? "true" : "false";
			button.title = collapsed ? t("tree.expand") : t("tree.collapse");
			button.setAttribute("aria-label", button.title);
			button.setAttribute("aria-expanded", collapsed ? "false" : "true");
			button.appendChild(chevron());
			return button;
		}

		/**
		 * 把子树挂到宿主行**后面**，但始终留在 `row.parentElement` 里面 —— 结构无关，
		 * 只认稳定的 [data-row-key^="session:"]，不认任何 class / data-part / 像素。
		 *
		 * 为什么不往上爬到「box 的兄弟」：claude-style 的 dateGroups 是拿
		 * `row.parentElement` 当 box，用 `appendChild(box)` 整体搬动、用
		 * `box.style.display="none"` 整体隐藏。holder 只有作为这个 box 的**子节点**
		 * 才会跟着一起搬、一起藏；放到 box 外面当兄弟，重排一次就被落在原地 →
		 * 父行与引导线断成两截（用户 m06509 的截图）。
		 *
		 * 原生 DSH：row.parentElement 就是列表容器，holder 作为行的 next sibling 正好
		 * 紧跟其后。两种结构下都是同一个动作：row.insertAdjacentElement("afterend")。
		 * 关键是**绝不改宿主行本身**（老实现往行里塞绝对定位箭头、改 padding、改标题
		 * margin，遇到会往行里插 date-chip 的皮肤就把标题推没了 → 空灰条）。
		 */
		function attachHolder(row, holder) {
			row.insertAdjacentElement("afterend", holder);
		}

		/**
		 * 子树块的第一行：箭头 + 「N 条子对话」。整行都属于我们，任何皮肤都改不到它；
		 * 点箭头或文字都能收起/展开。折叠态下这一行也是唯一的入口。
		 */
		function buildControlLine(ctx, t, parentId, collapsed, count) {
			const line = document.createElement("div");
			line.setAttribute(ATTR + "-ctrl", "1");
			line.setAttribute("role", "button");
			line.setAttribute("tabindex", "0");
			line.appendChild(buildToggle(t, parentId, collapsed));
			const label = document.createElement("span");
			label.setAttribute(ATTR + "-ctrl-label", "1");
			label.textContent = t("tree.childrenCount", { count });
			line.appendChild(label);
			const toggle = (event) => {
				event.preventDefault();
				event.stopPropagation();
				const map = readCollapsed();
				if (map.get(parentId) === true) map.delete(parentId);
				else map.set(parentId, true);
				writeCollapsed(map);
				render(ctx, t);
			};
			line.addEventListener("click", toggle);
			line.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") toggle(event);
			});
			return line;
		}

		/**
		 * 皮肤重排之后，每块子树是否还和自己的父行待在同一个容器里？
		 *
		 * signatureOf() 只看会话数据；React 把会话行整体换成新 DOM（切工作区、皮肤
		 * 接管列表、日期分组重挂载）时指纹可能完全不变 → draw() 会跳过重画，子树就
		 * 留在被摘掉的旧容器里。这里补一刀结构检查：holder 必须仍连着文档、且与父行
		 * 同一个 parentElement。用「同容器」而不是「必须是 nextElementSibling」，是为了
		 * 不跟会往 box 里插 title/header 的皮肤互相触发重画（避免 ping-pong）。
		 */
		function holdersAligned() {
			const rows = document.querySelectorAll('[data-row-key^="session:"]');
			const byKey = new Map();
			for (const row of rows) byKey.set(row.getAttribute("data-row-key"), row);
			const holders = document.querySelectorAll(`[${TREE_ATTR}]`);
			for (const holder of holders) {
				const parentId = holder.getAttribute(TREE_ATTR);
				const row = parentId ? byKey.get("session:" + parentId) : null;
				if (!row) return false;                       // 父行不在可见列表里了
				if (!holder.isConnected) return false;        // 容器被皮肤整体换掉
				if (holder.parentElement !== row.parentElement) return false; // 与父行分家
			}
			return true;
		}

		/**
		 * 「该组还有 N 条更早的子会话」/「收起该组更早的 N 条」。
		 *
		 * 用户反馈（m02555）：「如果每次都重新分配子智能体会不会越累积越多，浪费空间？」
		 * 会话本身是 append-only 的（每派一次活就是一条新会话，旧的不会被覆盖），
		 * 所以列表会一直变长。两层上限里这一行管**组内**那一层：一个组最多画
		 * `sidebar.maxPerGroup`（默认 8）条，更早的折进这一行，点开才铺全。
		 *
		 * 用户反馈（m04474）：「点开展开之后似乎又没有折叠的按钮」—— 展开是个一直
		 * 生效的开关，所以同一行兼任两个方向：折叠时是「还有 N 条」，展开后变成
		 * 「收起该组更早的 N 条」，点回去就把开关关掉。
		 *
		 * 状态只活在内存（`groupMoreExpanded`，键 = `parentId::组键`）：组头收起 /
		 * 展开仍走 GROUP_KEY / UNGROUPED_KEY，两者是不同层级的开关，不共用一个键。
		 */
		function buildGroupMore(ctx, t, parentId, groupKey, hidden, expanded) {
			const row = document.createElement("div");
			row.setAttribute(ATTR + "-groupmore", "1");
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("aria-expanded", expanded ? "true" : "false");
			row.setAttribute("data-expanded", expanded ? "1" : "0");
			row.textContent = expanded
				? t("tree.groupLess", { count: hidden })
				: t("tree.groupMore", { count: hidden });
			const toggle = (event) => {
				event.preventDefault();
				event.stopPropagation();
				const key = groupMoreKey(parentId, groupKey);
				if (groupMoreExpanded.has(key)) groupMoreExpanded.delete(key);
				else groupMoreExpanded.add(key);
				render(ctx, t);
			};
			row.addEventListener("click", toggle);
			row.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") toggle(event);
			});
			return row;
		}

		/**
		 * 自动收敛（归档）之后给一条**可逆**入口。
		 *
		 * 归档本身是不可见的（会话从列表里消失），不给出路等于让用户以为数据丢了。
		 * 这一行只在「本次页面生命周期里确实归档过」时出现，点一下把本批归档的
		 * 会话逐个 `unarchiveSession` 回来；失败只 warn，不抛。
		 */
		function buildRestore(ctx, t, ids) {
			const row = document.createElement("div");
			row.setAttribute(ATTR + "-restore", "1");
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.textContent = t("tree.restoreArchived", { count: ids.length });
			row.title = t("tree.restoreArchivedHint");
			const restore = (event) => {
				event.preventDefault();
				event.stopPropagation();
				runUnarchive(ctx, t, [...ids]);
			};
			row.addEventListener("click", restore);
			row.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") restore(event);
			});
			return row;
		}

		/**
		 * 侧栏的容量配置（两层上限 + 是否自动收敛）。
		 *
		 * 读取顺序只有一条：插件配置（`configForms` 里 `router-worker` 命名空间的
		 * `sidebar` 段）→ 默认值。取不到 / 不是正整数 / 宿主还没把 configForms 装好，
		 * 全部**静默回落**：上限只是显示策略，读失败绝不能把侧栏弄空，也不该把异常
		 * 抛回 cordis。
		 *
		 * `autoArchive` 只认布尔与 `"false"/"0"/"no"/"off"`（大小写不敏感）：宿主
		 * 的 schema 没声明这个字段时拿到的是 `undefined`，按默认 **true** 处理。
		 */
		function sidebarCfgOf(ctx) {
			let raw;
			try {
				// 宽松 get：configForms 不进本插件的 inject 名单（进了会让整棵侧栏树
				// 等它就绪），所以拿不到是常态，不是错误。
				const form = ctx?.get?.("configForms")?.get?.(CONFIG_NS);
				raw = form?.getSnapshot?.()?.value?.[SIDEBAR_FIELD];
			} catch { raw = undefined; }
			const positive = (value, fallback) => {
				const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
				return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
			};
			let autoArchive = true;
			const flag = raw?.autoArchive;
			if (typeof flag === "boolean") autoArchive = flag;
			else if (typeof flag === "string") autoArchive = !/^(false|0|no|off)$/i.test(flag.trim());
			return {
				maxGroups: positive(raw?.maxGroups, DEFAULT_MAX_GROUPS),
				maxPerGroup: positive(raw?.maxPerGroup, DEFAULT_MAX_PER_GROUP),
				autoArchive,
			};
		}

		/** 「组内更早的 N 条」的展开态键：父会话 + 组的稳定键（thread 锚点 / 未分类 = ""）。 */
		function groupMoreKey(parentId, groupKey) {
			return String(parentId) + "::" + String(groupKey ?? "");
		}

		/**
		 * 组内上限的切分（第二层）：一个组最多画 `cap` 条子会话。
		 *
		 * 豁免**优先于上限**：运行中 / 等确认的那条永远画出来，也不占名额 —— 否则
		 * 一条正在跑的会话会被折进「更早」，用户以为它没了。其余按创建时间正序，
		 * 保留**最新** `cap` 条，更早的进 `folded`。纯切分，不删数据。
		 *
		 * @returns {{ kept: Array, folded: Array }} 各自保持原有顺序
		 */
		function groupSplit(ctx, parentId, items, cap) {
			const exempt = items.map((it) =>
				it.child.running === true || childWaitingKind(ctx, parentId, it.child.id) != null);
			const candidates = items.map((_, i) => i).filter((i) => !exempt[i]);
			const cut = Math.max(0, candidates.length - Math.max(0, cap));
			const foldSet = new Set(candidates.slice(0, cut));
			const kept = [];
			const folded = [];
			items.forEach((it, i) => (foldSet.has(i) ? folded : kept).push(it));
			return { kept, folded };
		}

		/** 组是不是「现在就有事」—— 运行中或等用户确认。这种组永远不被上限藏掉。 */
		function runActive(ctx, parentId, run) {
			return run.items.some((it) =>
				it.child.running === true || childWaitingKind(ctx, parentId, it.child.id) != null);
		}

		/**
		 * 第一层上限：顶层**分组**的切分（默认最多 8 个组）。
		 *
		 * 第 9 个组出现时按「**最久未活动**」折 —— 一个组的「活动时间」取它**最后
		 * 一个成员**在子会话序列里的位置（同一 thread 的派单可能被别的主题隔开，
		 * 所以不能只看首次出现位置）。折的是整个组，折进一行「更早的 N 个分组」。
		 *
		 * 豁免项**永远可见**，而且不占名额（否则「现在有事」的组一多，正常组会被
		 * 白白多折几个）：
		 *   - 未分类组（`run.thread === null`）：用户找历史会话的唯一入口，它内部
		 *     还有自己的收起态；
		 *   - 运行中 / 等待确认的组：折掉它等于把「正在干活」藏起来。
		 *
		 * 纯切分，不删任何数据：`runs` 里每一项都还在，只是分到两个桶里。
		 *
		 * @returns {{ shown: Array, folded: Array }} 各自保持原有顺序
		 */
		function foldGroups(ctx, parentId, runs, cap) {
			const exempt = runs.map((run) => run.thread === null || runActive(ctx, parentId, run));
			const lastIndex = (run) => {
				const last = run.items[run.items.length - 1];
				return typeof last?.index === "number" ? last.index : 0;
			};
			const candidates = runs.map((_, i) => i).filter((i) => !exempt[i]);
			// 最久未活动 = 最后一条成员最靠前；同位置按原顺序（sort 稳定）。
			candidates.sort((a, b) => lastIndex(runs[a]) - lastIndex(runs[b]));
			const cut = Math.max(0, candidates.length - Math.max(0, cap));
			const foldSet = new Set(candidates.slice(0, cut));
			const shown = [];
			const folded = [];
			runs.forEach((run, i) => (foldSet.has(i) ? folded : shown).push(run));
			return { shown, folded };
		}

		/**
		 * 一条主会话的渲染计划（两层上限一起算）。
		 *
		 * 单独抽出来是为了让 `render` 与 `signatureOf` 用**同一套口径** —— 两边
		 * 各算一遍就会出现「数据没变但指纹变了」的抖动，或者反过来「折法变了却
		 * 不重画」。每个 run 上挂 `split`（组内切分结果），`buildThreadGroup` 直接
		 * 用它，不再各算一遍。
		 *
		 * @returns {{ cfg: object, runs: Array, shown: Array, foldedRuns: Array, open: boolean }}
		 */
		function overflowPlan(ctx, parentId, children, anchors) {
			const cfg = sidebarCfgOf(ctx);
			const runs = groupRuns(children, 0, anchors);
			const split = foldGroups(ctx, parentId, runs, cfg.maxGroups);
			for (const run of runs) {
				run.split = groupSplit(ctx, parentId, run.items, cfg.maxPerGroup);
			}
			return {
				cfg,
				runs,
				shown: split.shown,
				foldedRuns: split.folded,
				open: overflowExpanded.has(parentId),
			};
		}

		/**
		 * 「更早的 N 个分组」/「收起更早的 N 个分组」。
		 *
		 * 与 `buildGroupMore` 的区别：那一行折的是**组内的子会话行**，这一行折的是
		 * **整个组**（thread 组 / 未分类组以外的组）。N 是被折掉的组数，与
		 * `sidebar.maxGroups` 的口径一致。状态只活在内存里。
		 */
		function buildOverflow(ctx, t, parentId, count, expanded) {
			const row = document.createElement("div");
			row.setAttribute(ATTR + "-overflow", "1");
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("aria-expanded", expanded ? "true" : "false");
			row.setAttribute("data-expanded", expanded ? "1" : "0");
			row.textContent = expanded
				? t("tree.overflowLess", { count })
				: t("tree.overflowMore", { count });
			const toggle = (event) => {
				event.preventDefault();
				event.stopPropagation();
				if (overflowExpanded.has(parentId)) overflowExpanded.delete(parentId);
				else overflowExpanded.add(parentId);
				render(ctx, t);
			};
			row.addEventListener("click", toggle);
			row.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") toggle(event);
			});
			return row;
		}

		/* ── 第二层：自动收敛（归档） ────────────────────────────────────────────
		 *
		 * 视觉折叠只解决「一屏放不下」；一条长会话能攒到几十条子会话，折叠行本身
		 * 也会变长。所以超过硬阈值时对**可安全归档**的条目调宿主
		 * `workspaces.archiveSession(id, { stopActivity: true })`：归档是注册表级的
		 * 隐藏集合（`dsh-workspace/src/index.ts:355-362`），不碰 workspace 记账，
		 * `unarchiveSession` 可逆。
		 *
		 * ⚠️ 代价：归档会话**自身与后代都跑不了 step**（`dsh-subagent/src/
		 * archive-admission.ts:50-55`、`archived-session-gate.ts:46-59`），所以只挑
		 * 「已经结束、不会再被复用」的会话 —— 见下方 safeToArchive 的四条边界。
		 *
		 * 安全阀：
		 *   - 每批最多 {@link ARCHIVE_BATCH} 条，一次收敛动作只做一批；
		 *   - 同一个会话 id 只尝试一次（`archiveAttempted`），失败不重试、不抛；
		 *   - 归档前写 info 日志（含 id 与原因），失败只 warn；
		 *   - 成功的 id 记进 `archivedSessions`，渲染一行「恢复已归档的 N 条会话」，
		 *     点一下 `unarchiveSession` 逐个恢复 —— 归档必须可逆。
		 */
		const archiveAttempted = new Set();
		/** 已经做过一批收敛的父会话：一次收敛只做一批，画多少次都只做那一批。 */
		const archiveBatched = new Set();
		const archivedSessions = [];
		let archiveInFlight = false;

		/** 取宿主的 workspaces 服务（宽松 get，取不到返回 null —— 老宿主没有就算了）。 */
		function workspaceServiceOf(ctx) {
			try {
				return ctx?.get?.("workspaces") ?? null;
			} catch { return null; }
		}

		/**
		 * 这条子会话能不能被安全归档。四条边界缺一不可：
		 *   1. 已结束：不是运行中，也没有在等用户确认；
		 *   2. 无运行中后代：它的子会话里没有一条在跑（归档会连后代一起冻住）；
		 *   3. 不属于当前活跃 thread：同一个 thread 里只要还有人跑 / 等，整组不动 ——
		 *      复用同一 thread 的下一次派单需要这些先例还在；
		 *   4. 不是「未分类」组成员：那批是安装 runtime 之前直派出去的历史会话，
		 *      用户唯一的入口就是这里，只折叠、绝不归档。
		 */
		function safeToArchive(ctx, parentId, child, byId, activeThreads) {
			if (child.running === true) return false;
			if (childWaitingKind(ctx, parentId, child.id) != null) return false;
			const thread = threadOf(child.id);
			if (!thread) return false;
			if (activeThreads.has(thread)) return false;
			for (const other of Object.values(byId)) {
				if (other?.parentId === child.id && other?.running === true) return false;
			}
			return true;
		}

		/**
		 * 本次渲染里可归档的候选（最多 {@link ARCHIVE_BATCH} 条）。
		 *
		 * 只在硬阈值触发时返回非空：组数超过 `maxGroups`，或某个组超过 `maxPerGroup`。
		 * 已经尝试过的 id 直接排除，保证一次收敛只做一批、失败不循环重试。
		 */
		function archiveCandidatesOf(ctx, parentId, plan, byId) {
			if (!plan.cfg.autoArchive || archiveInFlight) return [];
			const overGroups = plan.runs.length > plan.cfg.maxGroups;
			const overMembers = plan.runs.some((run) => run.items.length > plan.cfg.maxPerGroup);
			if (!overGroups && !overMembers) {
				// 回落到上限以内 → 忘掉「已做过一批」，下次再涨起来可以再来一批。
				archiveBatched.delete(parentId);
				return [];
			}
			// 一次收敛只做一批：多了就成了「静默删历史」，用户很难察觉。
			if (archiveBatched.has(parentId)) return [];
			const activeThreads = new Set();
			for (const run of plan.runs) {
				if (run.thread && runActive(ctx, parentId, run)) activeThreads.add(run.thread);
			}
			const out = [];
			for (const run of plan.runs) {
				for (const it of run.items) {
					if (out.length >= ARCHIVE_BATCH) return out;
					if (archiveAttempted.has(it.child.id)) continue;
					if (!safeToArchive(ctx, parentId, it.child, byId, activeThreads)) continue;
					const reason = run.thread
						? `thread「${run.thread}」超过侧栏容量上限`
						: "顶层分组超过侧栏容量上限";
					out.push({ id: it.child.id, parentId, reason });
				}
			}
			return out;
		}

		/** 只写一条日志、不 await：归档是后台副作用，绝不能拖慢 / 阻断渲染。 */
		function flushArchive(ctx, candidates, refresh) {
			if (!candidates || candidates.length === 0) return;
			const workspaces = workspaceServiceOf(ctx);
			if (typeof workspaces?.archiveSession !== "function") return;
			if (archiveInFlight) return;
			const batch = candidates.slice(0, ARCHIVE_BATCH);
			archiveInFlight = true;
			for (const item of batch) {
				archiveAttempted.add(item.id);
				if (item.parentId != null) archiveBatched.add(item.parentId);
			}
			const run = async () => {
				for (const item of batch) {
					try {
						console.info(`[dsh-router-worker] archive ${item.id}: ${item.reason}`);
						await workspaces.archiveSession(item.id, { stopActivity: true });
						archivedSessions.push({ id: item.id, parentId: item.parentId });
					} catch (error) {
						// 失败只 warn 一次并跳过：归档是尽力而为，渲染照常。
						console.warn(`[dsh-router-worker] archive failed for ${item.id}:`, error);
					}
				}
				// 归档成功后会话列表会变化（宿主推新快照）→ 重画；这里不主动 render。
				// 但「恢复」入口得靠重画才出现，所以给调用方一个刷新回调（合并到 rAF）。
				try { refresh?.(); } catch { /* 刷新失败不影响已归档的结果 */ }
			};
			run().finally(() => { archiveInFlight = false; });
		}

		/** 「恢复已归档的 N 条会话」：逐个 unarchive，成功的从记账里摘掉。 */
		function runUnarchive(ctx, t, ids) {
			const workspaces = workspaceServiceOf(ctx);
			if (typeof workspaces?.unarchiveSession !== "function") return;
			const run = async () => {
				for (const id of ids) {
					try {
						await workspaces.unarchiveSession(id);
						const at = archivedSessions.findIndex((e) => e.id === id);
						if (at >= 0) archivedSessions.splice(at, 1);
						// 恢复过的 id 允许以后再被自动收敛一次（用户主动放回来了）。
						archiveAttempted.delete(id);
						console.info(`[dsh-router-worker] unarchive ${id}`);
					} catch (error) {
						console.warn(`[dsh-router-worker] unarchive failed for ${id}:`, error);
					}
				}
				render(ctx, t);
			};
			run().catch(() => { /* run 内部已逐条 try */ });
		}

		/**
		 * 把整棵树重画一遍（幂等）。
		 *
		 * 每次会话列表变化、DOM 变化都调它：先清掉上一轮我们插进去的节点，再按当前
		 * 快照重建。这样不会出现「宿主重渲染了行、我们的节点变成孤儿」的问题。
		 */
		/** 取客户端会话服务：优先走 cordis 的 `get`，退回直接属性（两种宿主版本都见过）。 */
		function sessionService(ctx) {
			try {
				const viaGet = ctx.get?.("sessions");
				if (viaGet) return viaGet;
			} catch {
				/* ctx.get 在部分宿主版本里会抛「没有 inject」，退回属性访问 */
			}
			try {
				return ctx.sessions ?? null;
			} catch {
				return null;
			}
		}

		/* ────────────────────────────────────────────────────────────────────────
		 * Phase 3：工单状态条（轻量版）
		 *
		 * 侧栏树本来只画「已经存在的子会话」。但 Router 模式里排队中的工单还没派
		 * 出去 —— 没有子会话，于是在树里完全看不见。用户 m06084 选了「轻量版」：
		 * 不另开面板，就在主会话行下面补一条汇总（N 运行中 / M 排队）+ 排队项标题。
		 *
		 * 数据在宿主进程的 sqlite 里，renderer 进程读不到，所以宿主开了个只读 GET
		 * 路由（见 lib/index.js 的 `ticket status route`），这里定时拉。
		 *
		 * ⚠️ URL 必须相对 `document.baseURI` 解析：Electron 页面是 `dsh-app://app/`，
		 * shell 把非静态路径转发到 Host 同源；用注入的 `streamBaseUrl`（Host 真实
		 * origin）会变成跨源请求，而插件路由没有 CORS 头 → "Failed to fetch"。
		 * 这是 dsh-better-sidebar 的 `hostRouteUrl()` 踩过的坑，照它的写法来。
		 * ──────────────────────────────────────────────────────────────────────── */
		const TICKETS_PATH = "plugins/dsh-router-worker/tickets";
		const TICKET_POLL_MS = 2_500;
		/**
		 * 退避后的轮询间隔（4 倍）：没有 running 工单、或页面不可见时用。
		 *
		 * 侧栏是一直挂着的 —— 固定 2.5s 空转一整天就是三万多次请求，全是白跑。
		 * 有活时仍按原间隔拉（状态条要跟得上），闲下来才退避。
		 */
		const TICKET_POLL_IDLE_MS = TICKET_POLL_MS * 4;

		/** 页面是否被隐藏（后台标签页 / 最小化窗口）。取不到 document 时按「可见」处理。 */
		function pageHidden() {
			try {
				return document.visibilityState === "hidden" || document.hidden === true;
			} catch {
				return false;
			}
		}

		/**
		 * 下一轮轮询该等多久：有 running / queued 工单就保持原间隔，全闲下来或页面
		 * 不可见就退避。退避只影响「多晚看到变化」，不影响正确性 —— 最多晚一个
		 * 退避周期，代价远小于空转。
		 */
		function ticketPollDelay(snapshot) {
			if (pageHidden()) return TICKET_POLL_IDLE_MS;
			const busy = Object.values(snapshot ?? {}).some((slot) => slot && (slot.running > 0 || slot.queued > 0));
			return busy ? TICKET_POLL_MS : TICKET_POLL_IDLE_MS;
		}

		/** parentId -> { running, queued, queuedTitles }。轮询成功才整体替换。 */
		let ticketSnapshot = Object.create(null);
		/**
		 * 子会话 id -> { thread, summary }。只收「有 thread 且有 worker_session」
		 * 的工单；取不到就整个为空，渲染侧据此一律退化成平铺（老工单 / 老接口）。
		 */
		let threadSnapshot = Object.create(null);
		/** 上一次的紧凑指纹：变了才触发重画，也进 signatureOf() 防止被提前 return。 */
		let ticketSig = "";
		/** thread 映射自己的指纹（与状态条分开，避免互相覆盖判断）。 */
		let threadSig = "";
		/**
		 * 第一次成功轮询之前为 false：渲染层据此走「先平铺」的首帧路径，
		 * 避免先画一个未分类折叠组再拆成主题组的那一闪。一旦成功拿到响应就
		 * 永久置 true（失败 / 出错信封不算就绪，继续平铺等待）。
		 */
		let threadReady = false;

		/** 子会话的 thread 短名；没有则 null（调用方据此走「未分类」分支）。 */
		function threadOf(childId) {
			const entry = threadSnapshot[String(childId ?? "")];
			const thread = typeof entry?.thread === "string" ? entry.thread.trim() : "";
			return thread || null;
		}

		/**
		 * thread 名 → 该 thread **最早一条**子会话的 id（分组收起状态的稳定锚点）。
		 *
		 * 一定要用**全量** children 算，而不是当前可见切片：被「还有 N 条更早的子对话」
		 * 折掉的成员在展开后会回到列表，若锚点取自可见切片，同一个组会在两个键之间
		 * 来回跳，收起态看起来像随机丢失。
		 */
		function threadAnchors(children) {
			const anchors = new Map();
			for (const child of children) {
				const thread = threadOf(child.id);
				if (!thread || anchors.has(thread)) continue;
				anchors.set(thread, child.id);
			}
			return anchors;
		}

		/** 子会话对应的最近一条摘要（工单标题），没有就空串。 */
		function summaryOf(childId) {
			const entry = threadSnapshot[String(childId ?? "")];
			return typeof entry?.summary === "string" ? entry.summary.trim() : "";
		}

		function ticketStateOf(parentId) {
			const v = ticketSnapshot[parentId];
			return v && (v.running > 0 || v.queued > 0) ? v : null;
		}

		function ticketRouteUrl() {
			let base = "";
			try { base = document.baseURI || ""; } catch { base = ""; }
			const url = new URL(base || "http://dsh.internal/", "http://dsh.internal/");
			url.search = "";   // launch token 不能带进路由
			url.hash = "";
			if (!url.pathname.endsWith("/")) url.pathname += "/";
			return new URL(TICKETS_PATH, url.href).href;
		}

		/**
		 * 定时拉工单。返回注销器。
		 * 失败时**保留旧快照**：路由还没注册、应用正在退出、网络抖一下都不该让
		 * 状态条闪成空白。只有拿到 `{ok:true,value:[...]}` 才更新。
		 */
		function startTicketPolling(onChange) {
			let stopped = false;
			let timer = null;
			let controller = null;
			const tick = async () => {
				if (stopped) return;
				try {
					controller = new AbortController();
					const res = await fetch(ticketRouteUrl(), {
						signal: controller.signal,
						headers: { accept: "application/json" },
					});
					const body = await res.json();
					// 出错信封（路由 catch 分支带 `note`）或格式不对：**整份保留上一次
					// 快照**。否则空的 value 会把已分好的 thread 组打回平铺、状态条闪一下。
					if (!body || body.ok !== true || typeof body.note === "string") return;
					const rows = Array.isArray(body.value) ? body.value : [];
					const next = Object.create(null);
					for (const r of rows) {
						if (!r || typeof r !== "object") continue;
						const parent = String(r.parent ?? "");
						if (!parent) continue;
						const slot = next[parent] || (next[parent] = { running: 0, queued: 0, queuedTitles: [] });
						if (r.status === "running") slot.running += 1;
						else if (r.status === "queued") {
							slot.queued += 1;
							slot.queuedTitles.push(String(r.title ?? ""));
						}
					}
					// 子会话 -> thread：优先用宿主新给的 `threads` 全量映射（含已完成工单，
					// 分组不会因为一张票跑完就散），老宿主没有就退回逐行 `thread` 字段。
					const nextThreads = Object.create(null);
					const addThread = (session, thread, summary) => {
						const sid = String(session ?? "");
						const name = typeof thread === "string" ? thread.trim() : "";
						if (!sid || !name || nextThreads[sid]) return;
						nextThreads[sid] = { thread: name, summary: String(summary ?? "") };
					};
					if (Array.isArray(body?.threads)) {
						for (const r of body.threads) addThread(r?.session, r?.thread, r?.summary);
					} else {
						// 老宿主没有全量映射：沿用上一次的映射，避免「缺字段」把已分好的
						// 组清空（逐行 `thread` 字段仍会在下面补齐 / 覆盖）。
						for (const sid of Object.keys(threadSnapshot)) nextThreads[sid] = threadSnapshot[sid];
					}
					for (const r of rows) addThread(r?.worker_session, r?.thread, r?.title);
					const sig = JSON.stringify(next);
					const tsig = JSON.stringify(nextThreads);
					const wasReady = threadReady;
					threadReady = true;
					if (sig !== ticketSig || tsig !== threadSig || !wasReady) {
						ticketSig = sig;
						threadSig = tsig;
						ticketSnapshot = next;
						threadSnapshot = nextThreads;
						onChange();
					}
				} catch {
					/* 静默重试：不把旧快照清掉，也不把异常抛回宿主 */
				} finally {
					controller = null;
					// 退避判定用的是**这一轮拿到的快照**（拿不到就沿用旧的）。
					if (!stopped) timer = setTimeout(tick, ticketPollDelay(ticketSnapshot));
				}
			};
			tick();
			return () => {
				stopped = true;
				if (timer) clearTimeout(timer);
				try { controller?.abort(); } catch { /* 已结束 */ }
			};
		}

		/** 造一条「N 运行中 / M 排队」汇总。 */
		function buildTicketBar(t, state) {
			const bar = document.createElement("div");
			bar.setAttribute(ATTR + "-bar", "1");
			bar.title = t("tree.ticketHint");
			const chip = (kind, text) => {
				const span = document.createElement("span");
				span.setAttribute(ATTR + "-bar-chip", "1");
				span.dataset.kind = kind;
				span.textContent = text;
				bar.appendChild(span);
			};
			if (state.running > 0) chip("running", t("tree.runningCount", { count: state.running }));
			if (state.queued > 0) chip("queued", t("tree.queuedCount", { count: state.queued }));
			return bar;
		}

		/** 造一行排队工单标题（这类工单还没有子会话，树里本来完全看不见）。 */
		function buildQueueRow(t, title) {
			const line = document.createElement("div");
			line.setAttribute(ATTR + "-queue", "1");
			const text = String(title || "");
			line.textContent = t("tree.queueHint") + clip(text, 40);
			line.title = text;
			return line;
		}

		function render(ctx, t) {
			const doc = document;
			const list = sessionService(ctx)?.list;
			const snapshot = list?.getSnapshot?.();
			const byId = snapshot?.byId ?? {};

			// 1) 清掉上一轮产物（子树容器 + 主行里的箭头 + 「更早的子对话」提示）
			for (const node of doc.querySelectorAll(`[${TREE_ATTR}]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-toggle]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-ctrl]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-overflow]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-groupmore]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-restore]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-bar]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-queue]`)) node.remove();
			for (const node of doc.querySelectorAll(`[${ATTR}-waiting]`)) node.remove();
			// 宿主行一个字节都不动（m06509）：没有内联 padding / margin 需要还原。

			const collapsed = readCollapsed();

			// 2) 找到左侧列表里所有可见的主会话行
			const rows = doc.querySelectorAll('[data-row-key^="session:"]');
			let touched = 0;
			const treeNodes = [];
			// 自动收敛候选：渲染时顺便收集（只读快照，不发请求），画完再由 draw() 落批。
			const archiveAll = [];

			for (const row of rows) {
				const key = row.getAttribute("data-row-key") ?? "";
				const parentId = key.slice("session:".length);
				if (!parentId) continue;
				const children = childrenOf(byId, parentId);
				// Phase 4：哪些子会话正在等用户确认（含被折叠 / 被藏进「更早」的）。
				// Phase 4b：转呈审批算在子头上 —— 点名匹配（id 前 8 位）；认不出
				// 具体哪条时也画横幅（relayedOnly），指路「卡在本对话底部」。
				const relay = relayedPending(ctx, parentId);
				const waiters = children.filter((child) => childWaitingKind(ctx, parentId, child.id) != null);
				if (waiters.length > 0) maybeAutoOpen(ctx, waiters, parentId);
				const relayedOnly = relay != null && waiters.length === 0;
				// Phase 3：排队中的工单**还没有子会话**，但这条主会话行现在也值得画
				// 一条状态条 —— 这正是「轻量版看板」要补的缺口。
				const ticketState = ticketStateOf(parentId);
				const hasChildren = children.length > 0;
				const hasTickets = ticketState != null;
				if (!hasChildren && !hasTickets && !relayedOnly) continue;

				const names = labelIndex(catalogOf(snapshot, parentId));
				const isCollapsed = collapsed.get(parentId) === true;

				// 3a) 只有真的有子对话时才画收起/展开箭头（排队工单没有可折叠的行）
				// 3d) 子树挂在宿主行后面、且留在 row.parentElement 里（见 attachHolder）。
				//     皮肤搬动/隐藏那个容器时，子树跟着一起动，不会断线。
				const holder = doc.createElement("div");
				holder.setAttribute(TREE_ATTR, parentId);
				// 注：TREE_ATTR 与 ATTR + "-of" 是同一个字符串，只写一次，值就是 parentId。
				// 第一行永远是我们自己的收起/展开控件（只画在有子对话时）。
				if (hasChildren) {
					holder.appendChild(buildControlLine(ctx, t, parentId, isCollapsed, children.length));
				}

				// 3b') 状态条是父会话的汇总，收起时也保留 —— 收起 = 只看汇总，不看明细。
				if (hasTickets) holder.appendChild(buildTicketBar(t, ticketState));

				// Phase 4：待确认横幅 —— 收起时也画，永远不被折叠藏掉。
				if (waiters.length > 0 || relayedOnly) {
					holder.appendChild(buildWaitingBanner(ctx, t, parentId, waiters, relay != null));
				}

				if (isCollapsed) {
					attachHolder(row, holder);
					treeNodes.push(holder);
					touched += 1;
					continue;
				}

				// 3b'') 排队工单逐条列出：它们没有子会话，树里本来完全看不见。
				if (hasTickets) {
					for (const title of ticketState.queuedTitles) {
						holder.appendChild(buildQueueRow(t, title));
					}
				}

				// 3b''') 首帧：thread 映射还在路上（第一次轮询回来之前）。这时**先平铺**，
				// 不套分组 —— 否则会先画一个「未分类（历史会话）」折叠组，等映射到了
				// 再拆成主题组，看起来像闪了一下、还容易被误读成「分错组」。
				// 平铺是代价最小的过渡：不新增占位 UI / 文案 / 布局，且它本来就是
				// 拿不到映射时（老宿主）的最终形态，视觉上只需从平铺长成组。
				if (!threadReady) {
					children.forEach((child, i) => {
						holder.appendChild(
							buildRow(
								ctx,
								t,
								parentId,
								child,
								i,
								i === children.length - 1,
								true,
								names.get(child.id),
							),
						);
					});
					attachHolder(row, holder);
					treeNodes.push(holder);
					touched += 1;
					continue;
				}

				// 3c) 两层容量上限（用户拍板）：最多 8 个分组、每组最多 8 条子会话。
				//     thread 分组：同一 thread 的子行全量收进一组（非相邻也合并），
				//     组按首次出现位置排序；**没有 thread 的历史子会话统一收进最后那个
				//     「未分类」组**（默认收起），绝不再平铺在某个 thread 组头下面冒充它
				//     的成员。拿不到 thread 映射时 runs 里只有一个未分类组，整段自然
				//     退化成「历史会话一组」，同样不产生空组。
				const anchors = threadAnchors(children);
				const plan = overflowPlan(ctx, parentId, children, anchors);
				archiveAll.push(...archiveCandidatesOf(ctx, parentId, plan, byId));

				// 第一层：更早的几个组折成一行（默认收起、内存态）。这一行只折
				// **渲染**，数据一条不删 —— 点开后所有条目照原顺序回来。
				if (plan.foldedRuns.length > 0) {
					holder.appendChild(buildOverflow(ctx, t, parentId, plan.foldedRuns.length, plan.open));
				}
				// 自动收敛后给一条可逆入口：只挂**真的归档过**的那个父会话下面，避免每条
				// 主会话下都冒出一行一模一样的「恢复」。
				const archivedHere = archivedSessions
					.filter((entry) => entry.parentId === parentId)
					.map((entry) => entry.id);
				if (archivedHere.length > 0) {
					holder.appendChild(buildRestore(ctx, t, archivedHere));
				}
				for (const run of plan.open ? plan.runs : plan.shown) {
					if (run.thread) {
						holder.appendChild(
							buildThreadGroup(ctx, t, parentId, run.thread, run.items, names, children.length, {
								anchor: run.anchor,
								split: run.split,
							}),
						);
						continue;
					}
					holder.appendChild(
						buildThreadGroup(ctx, t, parentId, null, run.items, names, children.length, {
							ungrouped: true,
							split: run.split,
						}),
					);
				}
				attachHolder(row, holder);
				treeNodes.push(holder);
				touched += 1;
			}

			return { touched, nodes: treeNodes, archive: archiveAll };
		}

		/** 装上 MutationObserver：宿主每次重画列表，我们就在下一帧跟进。 */
		function install(ctx, t) {
			const doc = document;

			// 样式表只插一次
			const STYLE_ID = "dsh-router-worker-style";
			if (!doc.getElementById(STYLE_ID)) {
				const style = doc.createElement("style");
				style.id = STYLE_ID;
				style.textContent = CSS;
				(doc.head ?? doc.documentElement).appendChild(style);
			}

			let scheduled = false;
			const observer = new MutationObserver(() => schedule());
			const target = doc.body ?? doc.documentElement;

			/**
			 * ⚠️ 关键：我们自己也在改 DOM，如果观察器一直连着，每画一次就会触发自己
			 * 一次，形成 60fps 的重画死循环。所以**先断开、再画、再连上** —— 断开期
			 * 间的变更记录会被丢弃，天然不会被自己唤醒。
			 */
			/**
			 * 当前「应该画成什么样」的指纹。
			 *
			 * 宿主每吐一个字都会改 DOM，观察器就会调我们一次；如果每次都真的删了
			 * 重画，整棵树在回答流式输出期间会 60fps 抖动。所以先比指纹：只有
			 * 行集合、运行状态、折叠状态或行数任一变化时才重画。
			 */
			const signatureOf = () => {
				const snapshot = sessionService(ctx)?.list?.getSnapshot?.();
				const byId = snapshot?.byId ?? {};
				const collapsed = readCollapsed();
				const groupCollapsed = readGroupCollapsed();
				const ungroupedExpanded = readUngroupedExpanded();
				const rows = document.querySelectorAll('[data-row-key^="session:"]');
				const parts = [];
				for (const row of rows) {
					const key = row.getAttribute("data-row-key") ?? "";
					const parentId = key.slice("session:".length);
					if (!parentId) continue;
					const kids = childrenOf(byId, parentId);
					// Phase 3：工单状态条也是这一行要画的内容。排队工单**没有**子会话，
					// 所以这里不能再用 kids.length === 0 就把整行跳过。
					const ts = ticketStateOf(parentId);
					if (kids.length === 0 && ts == null) continue;
					// 短名也要进指纹：主智能体后补/改了 label 时行文字要跟着变。
					const names = labelIndex(catalogOf(snapshot, parentId));
					// 分组锚点同样按全量 kids 算（与 render 里同一口径），否则 thread 改名 /
					// 组内折叠时指纹会误判成「分组状态变了」而反复重画。
					const anchors = threadAnchors(kids);
					// 两层上限的折法都进指纹：展开/收起「更早的 N 个分组」或组内
					// 「更早的 N 条」、上限值变化，都必须让「指纹没变」的早退失效。
					const plan = overflowPlan(ctx, parentId, kids, anchors);
					const ticketPart = ts
						? ":t" + ts.running + "/" + ts.queued + "/" + ts.queuedTitles.map((x) => x.slice(0, 16)).join(",")
						: ":t-";
					// Phase 4b：父会话自身的 pending（转呈审批）也进指纹 ——
					// 认不出是哪条子会话时靠它触发横幅重画。转呈身份（点名 id）
					// 也要进：从「转呈」变「普通父审批」时 kind 同为 approval，
					// 只比 kind 会漏掉横幅该消失的那次重画。
					const parentRelay = relayedPending(ctx, parentId);
					const relayPart = ":p" + (pendingKindOf(ctx, parentId) ?? "-") +
						(parentRelay ? ":R" + (parentRelay.childIdPrefix ?? "-") : "");
					parts.push(
						parentId +
							"|" +
							(collapsed.get(parentId) === true ? "c" : "e") +
							"|" +
							kids.length +
							"|" +
							kids
								.map(
									(kid) =>
										kid.id +
										":" +
										(kid.running === true ? "r" : "d") +
										":" +
										// Phase 4：等待态进指纹，否则审批到来时不会重画。
										// Phase 4b：转呈审批也要进 —— 父上的 pending 变化
										// 同样得让子行重画。
										(childWaitingKind(ctx, parentId, kid.id) ?? "-") +
										":" +
										(names.get(kid.id) ?? "").slice(0, 24) +
										// thread 与分组展开态也进指纹：主题来了 / 组被收起
										// 都要让「指纹没变」的早退失效。
										":" +
										(threadOf(kid.id) ?? "-") +
										":" +
										// thread 组看自己的（默认展开）键，未分类组看自己的（默认收起）键。
										(threadOf(kid.id)
											? (groupCollapsed.get(groupKeyOf(parentId, anchors.get(threadOf(kid.id)))) === true ? "gc" : "ge")
											: (ungroupedExpanded.get(String(parentId)) === true ? "ux" : "uc")),
								)
								.join(",") +
							ticketPart +
							relayPart +
							// 两层上限：顶层折叠行的展开态 + 被折掉的组数；每个组的
							// 组内折叠条数 + 组内折叠行展开态（上限值变化也会改这些数）。
							":v" + (plan.open ? "x" : "-") + plan.foldedRuns.length +
							":f" + plan.runs.map((run) => run.split.folded.length).join("-") +
							":m" +
							plan.runs
								.map((run) => {
									const gk = run.thread ? groupKeyOf(parentId, run.anchor) : "";
									return run.split.folded.length > 0 && groupMoreExpanded.has(groupMoreKey(parentId, gk)) ? "1" : "0";
								})
								.join("") +
							// 自动收敛的记账也进指纹：出现「恢复」行 / 恢复后消失都要重画。
							":A" + archivedSessions.length,
					);
				}
				// 全局工单指纹也进来：某个父行当前不在可见列表里时，工单数量变化同样
				// 不该被「指纹没变」吞掉（等它滚回可见区域能立刻画对）。
				// 就绪位也进指纹：从「先平铺」切到分组必须重画，哪怕映射本身是空的。
				return parts.join(";") + "||" + ticketSig + "||g||" + threadSig + "||tr||" + (threadReady ? "1" : "0");
			};

			let drawnSignature = null;

			const draw = () => {
				let signature = "";
				try {
					signature = signatureOf();
				} catch {
					signature = "";
				}
				// 指纹没变、而且上一轮的节点都还活着、且仍与父行同容器 → 什么都不做
			if (signature === drawnSignature) {
				const alive =
					target.querySelectorAll(`[${TREE_ATTR}]`).length > 0 ||
					signature === "";
				// 指纹只看数据；皮肤把会话行整体换成新 DOM 时指纹不变，
				// 靠 holdersAligned() 发现「子树与父行分家」并强制重画（m06509）。
				if (alive && holdersAligned()) return;
			}
				observer.disconnect();
				try {
					const painted = render(ctx, t);
					drawnSignature = signature;
					// 自动收敛：只在超硬阈值时才有候选；每批 ≤5 条，后台跑、不 await。
					flushArchive(ctx, painted?.archive, schedule);
				} catch (error) {
					console.error("[dsh-router-worker] render failed:", error);
				} finally {
					observer.observe(target, { childList: true, subtree: true });
				}
			};

			const schedule = () => {
				if (scheduled) return;
				scheduled = true;
				// 用 requestAnimationFrame 合并同一轮的多次变更，避免抖动
				const raf =
					typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
				raf(() => {
					scheduled = false;
					draw();
				});
			};

			// 1) 会话数据变化 → 重画
			const unwatch = sessionService(ctx)?.list?.subscribe?.(schedule);
			// 1b) Phase 4：待用户确认状态变化 → 重画（审批 / 提问 / 计划评审到来或解除）。
			//     uiSession 可能晚于本插件就绪，subscribe 拿不到时靠 2) 的 DOM 观察兜底。
			let unwatchStatus = null;
			try {
				unwatchStatus = uiSessionService(ctx)?.sessionStatus?.subscribe?.(schedule) ?? null;
			} catch { /* 老宿主没有 uiSession：树照常，只是没有待确认态 */ }
			// 2) DOM 变化（宿主重渲染 / 切换工作区 / 展开工作区）→ 重画
			observer.observe(target, { childList: true, subtree: true });
			// 3) Phase 3：工单快照变化 → 重画（轮询在独立闭包里，不占任何 ctx 服务）
			let stopPolling = () => {};
			try {
				stopPolling = startTicketPolling(() => schedule());
			} catch {
				/* 浏览器环境没有 fetch 时静默：侧栏树照常，只是不显示状态条 */
			}

			// 首次同步画一遍：不能只靠 schedule()，因为在后台标签页或首帧里
			// requestAnimationFrame 可能被浏览器节流，用户会以为插件没生效。
			draw();

			return () => {
				try {
					unwatch?.();
				} catch {
					/* 已经卸载 */
				}
				try { unwatchStatus?.(); } catch { /* 已经卸载 */ }
				try { stopPolling(); } catch { /* 已经停止 */ }
				observer.disconnect();
				for (const node of doc.querySelectorAll(`[${TREE_ATTR}]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-toggle]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-ctrl]`)) node.remove();
					for (const node of doc.querySelectorAll(`[${ATTR}-overflow]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-groupmore]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-restore]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-bar]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-queue]`)) node.remove();
				for (const node of doc.querySelectorAll(`[${ATTR}-waiting]`)) node.remove();
				doc.getElementById(STYLE_ID)?.remove();
			};
		}

		/**
		 * 插件入口。
		 *
		 * ⚠️ `sessions` 必须写进 inject：cordis 会校验 `ctx.get('sessions')` 与
		 * `ctx.sessions`，不在 inject 名单里就抛
		 * `cannot get property "sessions" without inject` —— 而那个异常发生在渲染
		 * 路径上，会被本文件的 try/catch 吞成「树一直是空的」，非常难查。
		 *
		 * `uiWorkspace` 写进 inject：宿主提供的官方「打开某个会话」入口，点击子行时
		 * 优先用它（`openSession(sessionId)`）。`sidebarRight` 故意**不**写进 inject ——
		 * 它在不同宿主版本里可能不存在，属于可选的「右侧标签页」增强，取不到时自动
		 * 降级到普通跳转。
		 */
		/* ────────────────────────────────────────────────────────────────────────
		 * 设置页：「Router 项目经理」
		 *
		 * ⚠️ 为什么是「延迟挂载的独立 fiber」而不是把新服务塞进本 fiber 的 inject：
		 *   侧栏树（本 fiber）只用 sessions / locale / slots / uiWorkspace。设置页
		 *   还需要 configForms（与可选的 remote/remote.session）。若把这些塞进本
		 *   fiber 的 inject，任一服务没就绪，cordis 就会让**整个** client fiber 停在
		 *   PENDING（"waiting for service: X"），连侧栏树一起不加载 —— 用户 m04784
		 *   明确要求「保留子智能体显示的插件」。ctx.inject(deps, cb) 另开一个子 fiber
		 *   单独等它的依赖：设置页等不到就只是设置页不出，侧栏树照常。
		 *
		 * ctx.get(name) 是「不带 inject 要求」的宽松读取（reflect.ts 原文：
		 * "Read a service from the store without the inject requirement"），所以模型
		 * 目录这类**可选**增强用它取，取不到就降级，绝不进 inject 名单。
		 * ──────────────────────────────────────────────────────────────────────── */
		const SETTINGS_NS = "settings.router-worker";
		/** = cordis.patch.yml 里的 insert id，也是 configForms 的命名空间。 */
		const OWN_MODELS_NS = "router-worker";
		/** 宿主 dsh-subagent 那一行的命名空间（并发 / 深度上限住在这里）。 */
		const HOST_LIMITS_NS = "subagent";
		const SETTINGS_SECTION_ID = "router-worker";
		const SAT_WORKER_TYPES = ["subagent", "subagent_fork", "subagent_ptc", "subagent_minimal"];
		const SAT_CSS_TAG = "dsh-router-worker/settings.css";

		const settingsZh = {
			nav: "Router 项目经理",
			title: "Router 项目经理",
			intro: "子对话树、工单式派活与卡死收尾的配置。并发上限编辑的是宿主 subagent 那一个值，对所有模式生效。",
			limitsTitle: "运行限制",
			limitsNote: "改完即写，不需要保存。测试时若把它调成过 2，用完记得调回 8。",
			maxActive: "子代理并行数量上限",
			maxActiveHint: "同时最多几个子代理在跑（宿主 subagent.maxActiveSubagents）。Router 撞到上限会把新工单排队，不会判死。",
			maxDepth: "子代理嵌套深度上限",
			maxDepthHint: "子代理还能不能再派子代理（宿主 subagent.maxDepth）。Router 模式固定只派一层，通常保持 1。",
			modelsTitle: "子代理使用的模型",
			modelsNote: "四类 worker 可各自指定路线；留空＝继承协调者。改动后点保存。目录读不到时仍可清空已存的选择。",
			wt_subagent: "完整 worker（subagent）",
			wt_subagent_fork: "续作 worker（subagent_fork）",
			wt_subagent_ptc: "程序化 worker（subagent_ptc）",
			wt_subagent_minimal: "只读 worker（subagent_minimal）",
			inherit: "继承协调者",
			stale: "（目录里已不存在）",
			clearAll: "全部清空",
			discard: "放弃改动",
			save: "保存",
			saving: "保存中…",
			saveFailed: "保存失败：设置已在别处更新，请放弃改动后重试。",
			catalogFailed: "模型目录暂时读不到；已保存的选择仍显示在下拉里，可照常清空。",
			runtimeTitle: "运行时与验证",
			runtimeNote: "以下为只读信息。runtime: false 可整块关掉工单运行时，ticket_create 会自动退回直接派单。",
			runtimeDb: "工单表（sqlite，重启后恢复 running / queued 工单）",
			runtimeWatchdog: "Watchdog：running 静默 15 分钟判卡死并中断；queued 超 30 分钟只告警一次。",
			loading: "正在读取设置…",
			readOnly: "当前配置只读，无法修改。",
			unavailable: "设置表单不可用（configForms 未就绪）。",
		};
		const settingsEn = {
			nav: "Router PM",
			title: "Router PM",
			intro: "Settings for the sub-conversation tree, ticket-based delegation and the watchdog. The concurrency limit edits the host subagent value and applies to every mode.",
			limitsTitle: "Run limits",
			limitsNote: "Written immediately, no save button. If you lowered it to 2 for testing, set it back to 8 afterwards.",
			maxActive: "Max active subagents",
			maxActiveHint: "How many subagents may run at once (host subagent.maxActiveSubagents). Router queues new tickets at the cap instead of failing them.",
			maxDepth: "Max delegation depth",
			maxDepthHint: "Whether a subagent may spawn its own (host subagent.maxDepth). Router always delegates exactly one level, so 1 is typical.",
			modelsTitle: "Subagent models",
			modelsNote: "Each worker type can pick its own route; blank = inherit the coordinator. Press Save to commit. Clearing stored values works even if the catalog is unavailable.",
			wt_subagent: "Full worker (subagent)",
			wt_subagent_fork: "Continuation worker (subagent_fork)",
			wt_subagent_ptc: "Programmatic worker (subagent_ptc)",
			wt_subagent_minimal: "Read-only worker (subagent_minimal)",
			inherit: "Inherit coordinator",
			stale: " (no longer in catalog)",
			clearAll: "Clear all",
			discard: "Discard",
			save: "Save",
			saving: "Saving…",
			saveFailed: "Save failed: settings changed elsewhere. Discard and retry.",
			catalogFailed: "Model catalog is temporarily unavailable; stored choices still show and can be cleared.",
			runtimeTitle: "Runtime & verification",
			runtimeNote: "Read-only. runtime: false disables the whole ticket runtime; ticket_create falls back to direct dispatch.",
			runtimeDb: "Ticket DB (sqlite; running / queued tickets recover after restart)",
			runtimeWatchdog: "Watchdog: a running ticket silent for 15 min is interrupted and failed; a queued ticket over 30 min warns once.",
			loading: "Loading settings…",
			readOnly: "This configuration is read-only.",
			unavailable: "Settings form unavailable (configForms not ready).",
		};

		/** 唯一前缀 sat-，避免与同时装着的 dsh-multitask 的 mt-* 撞样式。 */
		const SAT_CSS = [
			"/* dsh-router-worker settings page */",
			".sat-root{display:flex;flex-direction:column;gap:24px;max-width:720px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif);font-size:14px;line-height:22px}",
			".sat-head{display:flex;flex-direction:column;gap:6px}",
			".sat-title{margin:0;font-size:20px;font-weight:600;line-height:28px}",
			".sat-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}",
			".sat-card{background:var(--dsw-alias-bg-layer-1,#f6f7f9);border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,16px)}",
			".sat-cardHead{padding:14px 16px 0}",
			".sat-cardTitle{font-size:14px;font-weight:600;line-height:22px}",
			".sat-cardNote{margin:0;padding:6px 16px 12px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".sat-rows{display:flex;flex-direction:column;border-top:.5px solid var(--dsw-alias-border-l2)}",
			".sat-row{display:flex;align-items:center;gap:16px;padding:14px 16px;border-bottom:.5px solid var(--dsw-alias-border-l2)}",
			".sat-row:last-child{border-bottom:none}",
			".sat-rowText{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}",
			".sat-rowLabel{font-size:14px;line-height:22px}",
			".sat-rowDesc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".sat-rowControl{flex:none;display:flex;align-items:center;gap:8px}",
			".sat-num{font:inherit;font-size:13px;height:34px;width:84px;padding:0 10px;text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base,#fff);border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,12px)}",
			".sat-num[data-bad=true]{border-color:var(--dsw-alias-state-error-primary,#cf222e)}",
			".sat-num:disabled{opacity:.5}",
			".sat-select{appearance:none;font:inherit;font-size:13px;height:34px;min-width:232px;max-width:300px;padding:0 12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base,#fff);border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,12px);cursor:pointer;text-overflow:ellipsis}",
			".sat-select:disabled{opacity:.5;cursor:default}",
			".sat-select option{background-color:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary)}",
			".sat-actions{display:flex;align-items:center;gap:8px;padding:12px 16px;border-top:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}",
			".sat-btn{appearance:none;font:inherit;font-size:13px;line-height:20px;padding:6px 14px;border-radius:var(--dsw-radius-md,12px);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary);cursor:pointer}",
			".sat-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".sat-btn:disabled{opacity:.45;cursor:default}",
			".sat-btn[data-primary=true]{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground,#fff)}",
			".sat-err{font-size:12px;color:var(--dsw-alias-state-error-primary,#cf222e)}",
			".sat-banner{margin:0;padding:10px 16px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover);border-top:.5px solid var(--dsw-alias-border-l2)}",
			".sat-kv{display:flex;align-items:center;gap:12px;padding:10px 16px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:12px;color:var(--dsw-alias-label-secondary)}",
			".sat-kv:last-child{border-bottom:none}",
			".sat-kv code{font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11.5px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover);border-radius:6px;padding:1px 6px;white-space:nowrap}",
			".sat-note{margin:0;padding:10px 16px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warning-primary,#9a6700);border-top:.5px solid var(--dsw-alias-border-l2)}",
			"@media (max-width:560px){.sat-row{flex-wrap:wrap;gap:10px}.sat-select{min-width:0;width:100%}}",
		].join("");

		function injectSatCss() {
			try {
				if (typeof document === "undefined") return;
				if (document.querySelector("style[data-plugin-css=" + JSON.stringify(SAT_CSS_TAG) + "]")) return;
				const tag = document.createElement("style");
				tag.dataset.plugin = "dsh-router-worker";
				tag.dataset.pluginCss = SAT_CSS_TAG;
				tag.textContent = SAT_CSS;
				document.head.appendChild(tag);
			} catch { /* 样式注入失败不影响功能 */ }
		}

		function satCreateStore(initial) {
			let value = initial;
			const listeners = new Set();
			return {
				getSnapshot: () => value,
				subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
				set: (next) => { value = next; for (const fn of Array.from(listeners)) fn(); },
			};
		}
		function satUseStore(store) {
			return react.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
		}

		function satSameMap(a, b) {
			if (a.size !== b.size) return false;
			for (const [k, v] of a) {
				const w = b.get(k);
				if (!w || w.provider !== v.provider || w.model !== v.model) return false;
			}
			return true;
		}

		/** 宿主 subagent 命名空间：maxDepth / maxActiveSubagents，改完即写。 */
		class SatLimits {
			constructor(form) {
				this.form = form;
				this.store = satCreateStore(this.projection());
				this.unsubscribe = typeof form?.subscribe === "function"
					? form.subscribe(() => this.store.set(this.projection())) : () => {};
			}
			snap() {
				const s = this.form?.getSnapshot?.() ?? {};
				const v = s.value ?? {};
				const num = (x, d) => (typeof x === "number" && Number.isFinite(x)) ? x : (Number.parseInt(x, 10) || d);
				return {
					status: s.status ?? "unavailable",
					writable: s.writable === true,
					revision: s.revision,
					maxDepth: num(v.maxDepth, 1),
					maxActive: num(v.maxActiveSubagents, 8),
				};
			}
			projection() { return this.snap(); }
			async commit(field, value) {
				const s = this.snap();
				if (s.status !== "ready" || !s.writable) return false;
				const path = field === "maxDepth" ? ["maxDepth"] : ["maxActiveSubagents"];
				try { return (await this.form.mutate([{ op: "set", path, value }], s.revision)) === true; }
				catch { return false; }
			}
			dispose() { try { this.unsubscribe(); } catch { /* noop */ } }
		}

		/** 本包命名空间：volatile 字段 subagentModels（四类 worker 的模型路线）。 */
		class SatModels {
			constructor(form, c, t) {
				this.form = form;
				this.ctx = c;
				this.t = t;
				this.catalog = [];
				this.catalogStatus = "idle";
				this.draft = undefined;
				this.draftRevision = undefined;
				this.saving = false;
				this.failed = false;
				this.disposed = false;
				this.store = satCreateStore(this.projection());
				this.unsubscribe = typeof form?.subscribe === "function"
					? form.subscribe(() => { if (!this.disposed) this.publish(); }) : () => {};
			}
			snap() {
				const s = this.form?.getSnapshot?.() ?? {};
				const list = Array.isArray(s.value?.subagentModels) ? s.value.subagentModels : [];
				return { status: s.status ?? "unavailable", writable: s.writable === true, revision: s.revision, list };
			}
			storedMap() {
				const m = new Map();
				for (const e of this.snap().list) {
					if (!e || typeof e !== "object" || !SAT_WORKER_TYPES.includes(e.subagentType)) continue;
					if (typeof e.provider !== "string" || typeof e.model !== "string" || !e.provider || !e.model) continue;
					m.set(e.subagentType, { provider: e.provider, model: e.model });
				}
				return m;
			}
			desired() { return this.draft === undefined ? this.storedMap() : this.draft; }
			beginDraft() {
				if (this.draft === undefined) { this.draft = this.storedMap(); this.draftRevision = this.snap().revision; }
				return this.draft;
			}
			setType(type, value) {
				const s = this.snap();
				if (this.disposed || s.status !== "ready" || !s.writable || this.saving) return;
				const m = this.beginDraft();
				if (!value) m.delete(type);
				else { const o = this.catalog.find((x) => x.key === value); if (o) m.set(type, { provider: o.provider, model: o.model }); }
				this.failed = false;
				this.publish();
			}
			clearAll() {
				const s = this.snap();
				if (this.disposed || s.status !== "ready" || !s.writable || this.saving) return;
				this.beginDraft().clear();
				this.failed = false;
				this.publish();
			}
			discard() { if (this.saving) return; this.draft = undefined; this.draftRevision = undefined; this.failed = false; this.publish(); }
			async loadCatalog() {
				if (this.disposed || this.catalogStatus === "loading") return;
				this.catalogStatus = "loading"; this.publish();
				try {
					// 目录是可选增强：宽松 get，不进 inject 名单。
					const remote = this.ctx.get?.("remote");
					const session = remote?.session ?? this.ctx.get?.("remote.session");
					const fn = session?.modelCatalog ?? remote?.modelCatalog;
					const response = typeof fn === "function" ? await fn.call(session ?? remote) : undefined;
					if (this.disposed) return;
					const groups = response?.ok ? (response.value?.groups ?? []) : [];
					this.catalog = [];
					for (const g of groups) for (const m of (g.models || [])) {
						this.catalog.push({ key: String(g.id) + "\u0000" + String(m.id), provider: g.id, model: m.id,
							label: (g.name || g.id) + " / " + (m.name || m.id) });
					}
					this.catalogStatus = response && response.ok ? "ready" : "error";
				} catch { if (!this.disposed) this.catalogStatus = "error"; }
				this.publish();
			}
			async save() {
				const s = this.snap();
				if (this.disposed || s.status !== "ready" || !s.writable || this.saving || this.draft === undefined) return;
				if (s.revision !== this.draftRevision) { this.failed = true; this.publish(); return; }
				const value = SAT_WORKER_TYPES.filter((t) => this.draft.has(t))
					.map((t) => ({ subagentType: t, ...this.draft.get(t) }));
				this.saving = true; this.failed = false; this.publish();
				let ok = false;
				try { ok = (await this.form.mutate([{ op: "set", path: ["subagentModels"], value }], this.draftRevision)) === true; }
				catch { ok = false; }
				if (this.disposed) return;
				this.saving = false; this.failed = !ok;
				if (ok) { this.draft = undefined; this.draftRevision = undefined; }
				this.publish();
			}
			optionsFor(type) {
				const cur = this.desired().get(type);
				const entries = [];
				const curKey = cur ? cur.provider + "\u0000" + cur.model : "";
				if (cur && !this.catalog.some((o) => o.key === curKey)) {
					entries.push({ key: curKey, value: curKey, label: cur.provider + " / " + cur.model, stale: true });
				}
				for (const o of this.catalog) entries.push({ key: o.key, value: o.key, label: o.label, stale: false });
				return { value: cur ? curKey : "", entries };
			}
			projection() {
				const s = this.snap();
				const dirty = this.draft !== undefined && !satSameMap(this.storedMap(), this.draft);
				return {
					status: s.status, writable: s.writable,
					catalogStatus: this.catalogStatus,
					rows: SAT_WORKER_TYPES.map((type) => ({ type, label: this.t("wt_" + type), ...this.optionsFor(type) })),
					dirty, saving: this.saving, failed: this.failed,
				};
			}
			publish() { if (!this.disposed) this.store.set(this.projection()); }
			dispose() { this.disposed = true; try { this.unsubscribe(); } catch { /* noop */ } }
		}

		function SatNumberRow(props) {
			const [draft, setDraft] = react.useState(String(props.value));
			const [bad, setBad] = react.useState(false);
			react.useEffect(() => { setDraft(String(props.value)); setBad(false); }, [props.value]);
			const commit = async () => {
				const n = Number.parseInt(draft, 10);
				if (!Number.isFinite(n) || n < props.min) { setBad(true); return; }
				setBad(false);
				const ok = await props.commit(n);
				if (!ok) setBad(true);
			};
			const el = react.createElement;
			return el("div", { className: "sat-row" },
				el("div", { className: "sat-rowText" },
					el("span", { className: "sat-rowLabel" }, props.label),
					el("span", { className: "sat-rowDesc" }, props.desc)),
				el("div", { className: "sat-rowControl" },
					el("input", { className: "sat-num", type: "number", value: draft, min: props.min,
						"data-bad": bad ? "true" : "false",
						disabled: props.status !== "ready" || !props.writable,
						onChange: (e) => setDraft(e.target.value),
						onBlur: commit,
						onKeyDown: (e) => { if (e.key === "Enter") e.currentTarget.blur(); } })));
		}

		function SatSelectRow(props) {
			const el = react.createElement;
			const opts = [el("option", { value: "", key: "__inherit__" }, props.inherit)];
			for (const e of props.entries) {
				opts.push(el("option", { value: e.value, key: e.key }, e.label + (e.stale ? props.stale : "")));
			}
			return el("div", { className: "sat-row" },
				el("div", { className: "sat-rowText" }, el("span", { className: "sat-rowLabel" }, props.label)),
				el("div", { className: "sat-rowControl" },
					el("select", { className: "sat-select", value: props.value, disabled: props.disabled,
						onChange: (ev) => props.onChange(ev.target.value) }, opts)));
		}

		function satCard(el, title, note, rows, extra) {
			return el("div", { className: "sat-card" },
				el("div", { className: "sat-cardHead" }, el("span", { className: "sat-cardTitle" }, title)),
				note ? el("p", { className: "sat-cardNote" }, note) : null,
				el("div", { className: "sat-rows" }, rows),
				extra || null);
		}

		function SatSettingsPage(props) {
			const t = props.t;
			const limits = satUseStore(props.limits.store);
			const models = satUseStore(props.models.store);
			const el = react.createElement;
			const children = [];

			children.push(el("div", { className: "sat-head", key: "head" },
				el("h2", { className: "sat-title", key: "t" }, t("title")),
				el("p", { className: "sat-intro", key: "i" }, t("intro"))));

			if (limits.status !== "ready") {
				children.push(el("p", { className: "sat-banner", key: "lim-banner" },
					limits.status === "loading" ? t("loading") : t("unavailable")));
			} else if (!limits.writable) {
				children.push(el("p", { className: "sat-banner", key: "lim-ro" }, t("readOnly")));
			}

			const limitRows = [
				{ key: "maxActive", label: t("maxActive"), desc: t("maxActiveHint"), field: "maxActive", value: limits.maxActive, min: 1 },
				{ key: "maxDepth", label: t("maxDepth"), desc: t("maxDepthHint"), field: "maxDepth", value: limits.maxDepth, min: 0 },
			];
			children.push(satCard(el, t("limitsTitle"), t("limitsNote"), limitRows.map((r) =>
				el(SatNumberRow, { key: r.key, label: r.label, desc: r.desc, field: r.field, value: r.value,
					min: r.min, status: limits.status, writable: limits.writable,
					commit: (v) => props.limits.commit(r.field, v) }))));

			const modelRows = models.rows.map((r) =>
				el(SatSelectRow, { key: r.type, label: r.label, value: r.value, entries: r.entries,
					inherit: t("inherit"), stale: t("stale"),
					disabled: models.status !== "ready" || !models.writable || models.saving,
					onChange: (v) => props.models.setType(r.type, v) }));
			const actions = el("div", { className: "sat-actions", key: "actions" },
				el("button", { className: "sat-btn", type: "button", disabled: models.status !== "ready" || !models.writable || models.saving,
					onClick: () => props.models.clearAll() }, t("clearAll")),
				el("button", { className: "sat-btn", type: "button", disabled: !models.dirty || models.saving,
					onClick: () => props.models.discard() }, t("discard")),
				el("button", { className: "sat-btn", type: "button", "data-primary": "true",
					disabled: !models.dirty || models.saving || !models.writable,
					onClick: () => props.models.save() }, models.saving ? t("saving") : t("save")),
				models.failed ? el("span", { className: "sat-err", key: "err" }, t("saveFailed")) : null);
			const modelExtra = models.catalogStatus === "error"
				? el("p", { className: "sat-note", key: "cat" }, t("catalogFailed")) : null;
			children.push(satCard(el, t("modelsTitle"), t("modelsNote"), [...modelRows, actions], modelExtra));

			children.push(satCard(el, t("runtimeTitle"), t("runtimeNote"), [
				el("div", { className: "sat-kv", key: "db" },
					el("code", { key: "k" }, "~/.dsh/state/router-worker/tickets.db"),
					el("span", { key: "v" }, t("runtimeDb"))),
				el("div", { className: "sat-kv", key: "wd" },
					el("code", { key: "k" }, "15 / 30 min"),
					el("span", { key: "v" }, t("runtimeWatchdog"))),
			]));

			return el("div", { className: "sat-root" }, children);
		}

		function satForm(c, ns) {
			try { return c.configForms.get(ns); } catch { return undefined; }
		}

		function registerSatPage(c) {
			let bind = null;
			try { bind = c.locale.bind(SETTINGS_NS); } catch { bind = null; }
			const t = (key, params) => {
				let v;
				try { v = bind?.(key, params); } catch { v = undefined; }
				if (typeof v !== "string" || !v || v === key) v = settingsZh[key] ?? key;
				if (params && typeof v === "string") {
					v = v.replace(/\{(\w+)\}/g, (m, n) => params[n] === undefined ? m : String(params[n]));
				}
				return v;
			};
			c.effect(() => c.locale.register(SETTINGS_NS, { zh: settingsZh, en: settingsEn }),
				"dsh-router-worker: settings dictionaries");
			injectSatCss();
			const limits = new SatLimits(satForm(c, HOST_LIMITS_NS));
			const models = new SatModels(satForm(c, OWN_MODELS_NS), c, t);
			c.effect(() => () => { limits.dispose(); models.dispose(); },
				"dsh-router-worker: settings subscriptions");
			models.loadCatalog();
			const face = () => ({ t, limits, models });
			c.slots.inject("settings.section", () => c.slots.register({
				name: "settings.section",
				id: SETTINGS_SECTION_ID,
				order: 20,
				label: () => t("nav"),
				locale: SETTINGS_NS,
				inject: face,
			}, SatSettingsPage));
		}

		function mountSettings(ctx) {
			if (!react) return; // react 取不到就整页不挂，绝不影响侧栏树
			try {
				ctx.inject(["slots", "locale", "configForms"], (childCtx) => {
					try { registerSatPage(childCtx); }
					catch (error) { console.warn("dsh-router-worker: settings page failed", error); }
				});
			} catch (error) {
				console.warn("dsh-router-worker: settings fiber could not be registered", error);
			}
		}

		const inject = ["sessions", "locale", "slots", "uiWorkspace"];

		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-router-worker: dictionaries");
			ctx.effect(() => {
				let translate = null;
				try {
					translate = ctx.locale.bind(NS);
				} catch {
					translate = null;
				}
				const t = (key, params) => {
					let value;
					try {
						value = translate?.(key, params);
					} catch {
						value = undefined;
					}
					// 宿主 locale 找不到 key 时可能把 key 原样返回 —— 那也算没翻译，
					// 要退回自带字典，否则界面上会出现 "tree.less" 这种原文。
					if (typeof value !== "string" || !value || value === key) value = zh[key] ?? key;
					if (params && typeof value === "string") {
						value = value.replace(/\{(\w+)\}/g, (match, name) =>
							params[name] === undefined ? match : String(params[name]),
						);
					}
					return value;
				};
				try {
					return install(ctx, t);
				} catch (error) {
					// 侧栏树挂不上就当没装，绝不把异常抛回 cordis：抛出去会让整个
					// client entry 停在 loading/failed，宿主启动直接失败。
					console.error("dsh-router-worker: install failed", error);
					return;
				}
			}, "dsh-router-worker: sidebar tree");
			// 设置页走一个独立的延迟 fiber：它等的服务缺席时只影响设置页，
			// 不会把上面这棵侧栏树一起拖到 PENDING。
			try { mountSettings(ctx); } catch (error) {
				console.warn("dsh-router-worker: settings mount skipped", error);
			}
		}

		exports.NS = NS;
		exports.STORAGE_KEY = STORAGE_KEY;
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
