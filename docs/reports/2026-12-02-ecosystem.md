# DSH 插件生态调研报告：多智能体 / 子代理编排

> **日期**：2026-12-02
>
> **调研对象**：DSH 插件生态中与「多智能体 / 子代理编排 / superagent / 侧栏可视化」相关的插件。
>
> **调研方式**：本轮由 3 个子代理完成——1 个查 `dsh-multitask` 的四类 worker，1 个查 `dsh-imperial-court` 的三省六部，1 个做生态穷举。
>
> **用途**：为 `dsh-router-worker` 的后续功能方向提供事实依据。读者是后来的 agent 与维护者，本文是「下次讨论功能方向时的事实底座」，不是营销材料。
>
> **置信度标注**：每条结论标 `已确证`（读到源码 / 原文 / 实测）、`推断`（由多个已确证事实推出，未直接验证）、`未能确证`（抓取失败或来源互斥）。第十节如实记录覆盖度不足。

本文只陈述事实与对比，不做「本插件更好」之类的主观判断。位置引用与外部坐标一律写成纯文本，不加超链接。

---

## 一、为什么要重新调研（方法论教训）

第一轮调研只用了两个来源：**本机已安装的 12 个包** + **3 个插件市场索引**。这个组合漏掉了用户点名的 `shilaoban666/dsh-imperial-court`——一个在同类里实现度相当高的项目。补做之后才确认，漏项不是偶然，是方法本身的系统性缺陷。

**根因（四条）**：

1. **各市场索引互不覆盖，数量互相矛盾**：`awesome-dsh-plugin-pro` 官方口径 14,221 条 / npm `dsh-plugin-catalog` 14,283 条 / dshmarket 11,137 条 / dsh.so 32,347 条 / dshhub 42,606 条。没有任何一个市场是全量，且同一插件在不同市场的条目数差到 3 倍以上。
   （置信度：已确证，五个来源的页面数字均当场读到。）
2. **仓库名 ≠ npm 包名**：`shilaoban666/dsh-imperial-court` 的 npm 包实际叫 `dsh-sansheng-liubu`。按仓库名去 npm 系市场搜，必然搜不到；反过来按包名去 GitHub 找仓库，也找不到。
   （置信度：已确证，npm registry 与 GitHub 仓库页双向核对。）
3. **大量插件只有 GitHub、没有发布 npm**，而多数市场索引只收 npm 包，这部分在「逛市场」的视野里完全不可见。
   （置信度：推断，依据是多个插件在市场里无条目但 GitHub 仓库存在且 README 声称可用。）
4. **「多智能体」在市场里被拆进三个类**：Agent 协作 / 工作流 / UI。而真正做编排的插件往往同时在三个类里各挂一半，单类翻到底也会漏。
   （置信度：已确证，逐类翻页比对后确认同一插件散落在不同分类。）

**结论**：任何「市场全貌」式的断言，都必须先说明样本来源与抓取口径。本文第二节给出的 82 个是「有名有姓、逐条核实过」的头部样本，不是全量。

---

## 二、生态规模

- **逐条核实、有名有姓的同类：82 个**——编排 40 个 / preset 14 个 / 可视化 16 个 / 相邻 12 个。（置信度：已确证，每条都有仓库或 npm 页可查。）
- 其中**本机已装仅 4 个**：`dsh-superagent`、`dsh-multitask`、`dsh-better-sidebar`、`dsh-flowglass`。（置信度：已确证，比对本机安装清单。）
- **全量口径**：`awesome-dsh-plugin-pro` 的「多 Agent 编排与协作」**单册就有 1,018 条**；dshhub 的「Agent 协作」类 **13,734 条**（含大量官方子包）。
  （置信度：已确证前者条目数；后者数字来自分类页计数，类别口径未逐条核对，偏大。）
- 所以真实同类量级是**数百到一千+**；82 条覆盖的是「有 star / 有 npm 下载 / 有独立机制」的头部，长尾基本没进样本。

由此得出的直接推论：**「本插件在某维度是唯一一个」这类断言，只能限定在「已核实的 82 个」范围里说**，不能推广到全生态。（置信度：推断。）

---

## 三、五个流派

生态里的多智能体插件基本落在五个流派里。分流的依据不是「技术栈」，而是**角色怎么切**与**强制力落在哪**——后者决定了这套编排是真的机制，还是只是提示词约定。

| 流派 | 代表 | 角色怎么分 | 强制力在哪 |
| --- | --- | --- | --- |
| 三省六部 / 朝堂 | `dsh-imperial-court`、`dsh-court`、`dsh-edict`，**至少 4 个独立实现** | 中书拟旨 → 门下封驳 → 六部并行 → 御史巡查 → 批红合并；另有「丞相府」做 Router | 代码级：隔离 git worktree / 分支、封驳状态机、批红前不落盘 |
| captain + members | `dsh-agent-teams`（⭐3157）、`Fei-Craft/DS-Bot`（⭐9494）、`moa-plus` | 1 个 captain 拆活 + N 个成员（各自 prompt / model / tools） | 任务依赖 DAG + 成员邮箱，部分靠提示词 |
| 四类 worker（工具面收窄） | `dsh-multitask`、`dsh-root-planner-preset` | 按工具面切分，**不按角色** | 工具面硬切分 |
| 专家名册 | `expert-mode`（1+17）、`dsh-sdlc`（26 岗）、`dsh-agency-agents`（321） | 按领域 / 岗位建子代理 | 阶段闸门 + 验收 |
| Router–Worker（官方 super-agent 血统） | `aowind/dsh-super-agent`、`@twinsearth/dsh-master`、`LittleChenLiya/dsh-superagent`、imperial-court 的丞相府 | 常驻 Router 接活 / 分拣 / 派发，每件事一个隔离 Worker | Trigger → Eval → Ticket → Worker → Channel + Policy |

（置信度：代表名单与前两列的强制力已确证，逐个读过 README 或源码；「至少 4 个独立实现」为逐仓核对后的计数。）

两条补充事实：

- `@twinsearth/dsh-master` 的 npm 描述直接写着「托管 SuperAgent Router/Worker」，是**全生态里字面最接近**本插件定位的一个。（置信度：已确证，npm 包描述原文。）
- `shilaoban666/dsh-imperial-court` 自称是「`deepseek-ai/dsh-superagent-prototype` 设计在本机上的最佳实现」。（置信度：已确证，其 README 原文；但这是作者自评，非第三方评价。）

---

## 四、dsh-multitask 的四类 worker（本插件的直接上游）

**血缘**：本插件从 `dsh-multitask` **1.3.3** 分叉，provider 名只改了前缀（`multitask_ptc` → `router_worker_ptc`、`multitask_minimal` → `router_worker_minimal`）。（置信度：已确证，diff 过两边的 provider 注册表。）

四类 worker 的 provider 常量来自其 `composition.mjs` 的 `WORKER_PROVIDERS`：

| 类型键 | provider | 角色 | 工具面 | 何时选 |
| --- | --- | --- | --- | --- |
| `subagent` | `spawn`（宿主内置） | 全功能执行者 | 完整面，仅摘掉 5 个委派工具 | 写代码、跑命令、调试 |
| `subagent_fork` | `fork`（宿主内置） | 继承上下文续作 / 复审 | 完整面 + 本对话「已完成」回合（**看不到进行中那轮**） | 「继续刚才的事」「审阅之前的成果」 |
| `subagent_ptc` | `multitask_ptc`（自建） | 程序化批量处理 | **只能直呼 `run_code`**，其余从程序内部经 SDK 调 | 大批数据过滤 / 聚合 / 去重 |
| `subagent_minimal` | `multitask_minimal`（自建） | 只读调研员 | 只读白名单：`read` / `grep` / `glob` / `read_image` / `file_info` + `web_search` / `web_fetch` + `skill` / `todo_write` / `present` | 调研、查证、核对 |

（置信度：已确证，逐个读 `presets/` 下的注册代码。）

### 4.1 三个关键设计点

**1. PTC 的塌缩是「呈现层」不是砍能力。**
`run_code` 模式下模型看不到那几十个工具，但 README 明确写着程序内 SDK 仍可全量调用（含写文件、跑命令）。目的不是限制能力，而是逼模型**写程序代替几十次单步调用**，让中间值留在运行时里，不进上下文。（置信度：已确证，README 与 SDK 注入代码。）

**2. minimal 曾经漏成筛子。**
`minimal-guard.mjs` 的注释记录了一次早期实测：minimal 竟同时持有 6 个 `ssh_*` 工具和 8 个 `task_board_*` 工具——人格设定说「不能改远端」，机制却让它能。修法是改成 **`deny = 可见集 − 允许集`** 的自适应收窄：不再枚举黑名单，而是拿宿主当前可见集减白名单，宿主未来新增的工具自动落到 deny 侧。（置信度：已确证，注释原文与实现。）

**3. 协调者没有 `web_search`，但 minimal 有。**
反直觉但有意为之：协调者不该读世界，只该派活。协调者白名单五类——只读检查、委派、子代理控制、结果回收、交互自省。**不在白名单的工具默认全部摘除**（含宿主未来新增的工具）。（置信度：已确证，协调者 preset 的 `tools.restrict()` 参数。）

### 4.2 两级审批闸门

- **Level 1**：确定性规则表。危险命令停下问，安全命令静默放行。
- **Level 2**：转呈父会话。危险命令在主对话弹审批卡；父会话回合关着时，先发消息唤醒再重试（最多 20 次 / 10 分钟）。

（置信度：已确证，`approval-gate.mjs`。）

### 4.3 multitask **没有**的东西

工单制、队列、outbox、watchdog、侧栏子树——一个都没有。超过 `maxActiveSubagents` 直接报错；结果回流尽力而为；无持久化。（置信度：已确证，通读其 `lib/` 后确认无对应模块。这一条也是本插件后续差异化的起点。）

---

## 五、dsh-imperial-court（三省六部）——最该了解的外部实现

这是本次补做调研最主要的目标，也是同类里「机制做得最深」的一个。它的价值不在于功能多少，而在于**它把「流程约定」真的落成了代码**，同时又在几个关键处留了缺口——那些缺口恰好是最有参考意义的部分。

### 5.1 基本信息

- **GitHub**：`shilaoban666/dsh-imperial-court`，2026-10-28 建仓，2 star，7 个 open issue **全是作者自己的 roadmap**。
- **npm 包名**：`dsh-sansheng-liubu`（与仓库名不同，见第一节根因 2），版本 **1.2.1**。
- **许可 / 依赖**：MIT；**零运行时依赖**；`engines.node >= 20`；自制 **89 项测试**。

（置信度：全部已确证，仓库页与 npm registry 双向核对。）

### 5.2 三省映射（`role-preset.json` 原文）

```json
"zhongshu": { "title": "中书省", "duty": "起草方案（拟旨）", "agentId": "cc" },
"menxia":   { "title": "门下省", "duty": "审议封驳",         "agentId": "codex" },
"shangshu": { "title": "尚书省", "duty": "派单与汇总",       "agentId": "dsh" }
```

**六部**：吏部（人事配置，Claude）、户部（数据报表，WorkBuddy）、礼部（文书 PPT，千问）、兵部（写代码部署，Claude）、刑部（测试审查，Codex）、工部（界面设计，COSER）。另有**锦衣卫**（卡死即拿下、超支即停朝）与**监察御史**（巡查产出，不实即弹劾）。

**关键设计支点**：门下省默认绑 Codex，中书省绑 Claude。README 原文理由是「**异构模型互审，同源互审等于没审**」——这条把「模型选择」从配置项提升成了流程结构的一部分。（置信度：已确证，`role-preset.json` 与 README 原文。）

### 5.3 三个关键架构事实

**1. worker 是外部 CLI 子进程，不是 DSH 原生子代理。**
每个差事都是 `claude -p` / `codex exec` / `dsh headless` 的冷启动，强依赖各家 CLI 的登录态与付费订阅。好处是能真用上别家模型；代价是启动开销、订阅成本，以及「子代理」在宿主侧的可见性为零。（置信度：已确证，源码里的 spawn 调用。）

**2. 它不窄化协调者工具面。**
没有 `presets/` 目录、没有 `tools.restrict()`、`cordis.patch.yml` 只有一个 `insert`。主会话保留全部原生工具，插件只额外加 8 个 `sansheng_*` 工具。所以「皇帝只下旨不动手」**纯属流程约定**，机制上皇帝随时可以自己动手。（置信度：已确证，通读插件入口与 patch 文件。）

**3. 它有 git worktree 隔离。**
`git worktree add -b court/<编号>`，批红才 `--no-ff` 合回，冲突就拒绝合并。这是全生态里少数把「隔离」做成真代码的地方——但只隔离到批次级，批次内并行仍共用 worktree（见 5.6）。（置信度：已确证，源码与 README。）

### 5.4 运行机制要点

- **尚书省是纯代码、零 token 的派单器**，不是模型。（置信度：已确证。）
- **状态机**：`drafting` → `reviewing`（最多 3 轮封驳）→ `dispatching` → `executing`（按依赖并行）→ `inspecting` → `rechecking` → `memorial` → 等批红。
- **队列落盘** `queue.json`：最多 50 道，重启恢复，急件优先。
- **并发**：`parallel` / `maxConcurrent` 默认 2，且会被「朝局」覆盖——只用一家工具时 `concurrent=1`、`reject=false`，连驳回权都被机制禁用。
- **上下文传递四路并存**：文件产物 / 前序差事摘要注入 / 移文 handoff JSON（限 3 次）/ `--resume` 增量续接。

（置信度：以上均出自 README 与源码，已确证。）

### 5.5 UI

重前端：`client.js` **544 KB 零构建 IIFE**。侧栏点「三」进入，页签含朝堂（三栏）、朝会（泳道图）、值房、百官、账目（token / 缓存 / 金额 / 预算）、殿宇（6 套主题、中英双语）。另有 `preview.html` 在线 demo。（置信度：已确证，产物文件与文档。）

### 5.6 已知短板（README / GUIDE 自认的优先项）

- 真机验证到「急递」为止，**多 CLI 常朝没在真机跑完过**（89 项测试是「真 git + 假 CLI」）。
- **并行无文件锁**：并行差事共用同一个 worktree，「靠不同步骤写不同文件避免冲突」，改到同一文件可能互相覆盖（open issue #3）。
- 回填等待只在内存，重启即中断。
- 史馆召回是**字词重叠**，不是语义检索。
- 合并只做 `--no-ff`，冲突不自动解决；**不是 git 仓库时直接改原目录**，隔离失效。
- **拿不到宿主侧栏**（GUIDE 限制 6 原文：DSH 侧栏的会话列表插件进不去）。
- 强依赖外部 CLI 付费订阅；每个 worker 都是冷启动子进程。
- 生态极新极薄：2 star、0 fork、单人维护。

（置信度：前六条已确证（README / GUIDE / issue 原文）；最后两条为观察性事实。）

---

## 六、功能分布：生态围着七个真问题转

把 82 个样本按「它到底在解决什么」重排，会收敛到七个问题。每个问题都能看出「多数人的做法」与「少数派的机制化做法」的分界——真正的差异几乎全在后者。

| 真问题 | 常见做法 | 少数派做法 |
| --- | --- | --- |
| 协调者管不住自己的手 | 提示词劝「别自己写代码」 | 机制性摘工具（`dsh-no-tools-preset` 零工具、`Funny1Potato/dsh-outsourcing-expert` 非管理类工具硬拒、`dsh-multitask`、本插件） |
| 派出去的活看不见 | 无 UI | 侧栏树 / 面板 / 泳道图（`dsh-better-sidebar`、`dsh-session-tree`、`@yuna78/dsh-agent-tree`、`dsh-flowglass`、`dsh-imperial-court`） |
| 子代理卡死没人管 | 无 | imperial-court 锦衣卫（`stallSeconds` 5 分钟）、multitask 静默阈值、本插件 watchdog（15 分钟，纯机械判据） |
| 超名额硬报错 | 硬拒绝让用户重试（宿主默认、multitask） | FIFO 排队（**`@caesarloo/dsh-subagent-queue`**、本插件） |
| 多 agent 改同一文件互相覆盖 | 提示词写一句注意 | imperial-court 用 worktree 隔离批次（但批次内并行仍会撞）——**全生态都没真正解决** |
| 不知道哪个 worker 该用什么模型 | 不区分 | `@lucagiftzek/dsh-subagent-tiering` 按父路由降档、本插件 `subagentModels` |
| 重启后派的活全丢 | 认了 | 本插件（`tickets.db` + outbox + 重启恢复） |

（置信度：表内每个插件名与其做法已确证；「全生态都没真正解决」限定在 82 个样本内，第九节有展开。）

---

## 七、市场最关心什么（从 star / 下载量倒推）

**1. 可视化是最大入口。**
`dsh-better-sidebar` 是生态底座（28+ 插件依赖它），因为它解决「我派的活在哪」。`Fei-Craft/DS-Bot` ⭐9494、`dsh-agent-teams` ⭐3157 的**第一卖点都是「能看见 agent 在干什么」**，不是调度算法。（置信度：已确证 star 数与 README 首屏主张；star 为快照，见第十节。）

**2. 角色化分工是共识，但没有统一标准。**
三省六部 / captain + members / 26 岗 SDLC / 17 位专家 / 四类 worker，各搞一套。原因是每个人开发的内容不同，需要的角色自然不同——**这不是「还没统一」，而是这类需求本质不可统一**。（置信度：推断，依据是五个流派的角色表互不重合且都自称可用。）

**3. 持久化与可靠性是蓝海（来自「缺」而不是「有」）。**
调研的 82 个插件里，**有持久化工单 + 重启恢复 + 超时收尾的只有本插件一家**。多数方案对「失败了怎么办」的回答是「让用户自己重试」。（置信度：已确证到这 82 个的范围内；不代表长尾里没有。）

---

## 八、对 dsh-router-worker 的定位启示

以下三句为原始表述，照写：

- **做什么**：一个基于 DSH 原生子代理的开发协调器。主对话不写代码不跑命令，只拆任务派工单；四类 worker 按工具面分工，各自可用不同模型。
- **差异化**：① 协调者工具面是**机制性收窄**的，不是提示词劝的；② 工单落 sqlite、重启不丢、卡死自动收尾——全生态少见；③ 左栏就是控制台，不需要额外面板。
- **不做什么**：不做角色预设（用户自己的事）、不做外部 CLI（imperial-court 的路线）、不做团队共享任务板（agent-teams 的路线）。

> 说明：上述「全生态少见 / 全生态」均指第二节的 82 个已核实样本，不是市场全量。

### 8.1 能力重叠警告（不粉饰）

本插件的**单点能力各有对手**：

- 侧栏树 —— `dsh-better-sidebar` / `dsh-session-tree` / `dsh-agent-tree`；
- FIFO 排队 —— `@caesarloo/dsh-subagent-queue`；
- 工具面收窄 —— `dsh-no-tools-preset` / `dsh-outsourcing-expert` / `dsh-root-planner-preset`；
- 按类型降档模型 —— `dsh-subagent-tiering`。

**护城河不是任何单点，是「收窄协调者 + 持久工单 + 队列 + watchdog + 左栏树」这一整套的耦合。** 这句话的实际含义是：任何单点被抄走都不影响定位，但如果只做其中两三项，产品就不成立。（置信度：推断。）

---

## 九、已知全生态未解决问题

**并行写入冲突。**

- 本插件：靠任务书声明写入范围（**提示词约定，无代码强制**）。
- imperial-court：靠 git worktree 隔离批次（**批次内并行仍会撞**，见其 open issue #3）。
- 其他家：多数连隔离都没有。

**这是全生态共同的空白**，也是目前唯一一个「没有任何一家给出完整答案」的问题。（置信度：已确证，逐个核对过代表实现；「全生态」限定在 82 个样本内。）

**可行的机制化方向（本插件若要做）**：`ticket_create` 增加可选 `writes: [路径]`，dispatcher 派发前检查与在跑工单的路径相交，冲突则留 `queued` 等前一张完成。落地需要处理五件事：

1. 路径归一（相对 / 绝对、大小写、软链）；
2. 目录前缀关系（`src/` 与 `src/a.js` 算相交）；
3. 五条终态释放（succeeded / failed / cancelled / timeout / orphaned 都要释放租约）；
4. 重启重建租约（从 `tickets.db` 恢复在跑工单的占位）；
5. 无 `writes` 时行为完全不变（向后兼容）。

（置信度：推断，方案未实现、未验证。）

---

## 十、覆盖度自评

**这一节必须读，它决定了本文其余部分的适用边界。**

**已确信覆盖**：star ≥ 8 的头部、npm 六个关键词的前 25–250 条、三省六部全部 4 个实现、superagent 家族 22 个包、可视化赛道 16 个。

**没有找全，且不可能靠「逛市场」找全。** 最可能还漏的三类：

1. **star 0–2 的长尾**。`awesome-dsh-plugin-pro` 单册 1,018 条，本次只读了约 120 行。长尾里可能藏着机制更激进的小项目。
2. **只有 GitHub、没发 npm 的仓库**。市场索引收不到这些，只能靠 GitHub 搜索；而 **GitHub 搜索页在本会话是 JS 壳，未能真正跑成一次 GitHub 代码 / 仓库搜索**——这是本次最大的方法缺口，建议用带 token 的 GitHub API 补齐。
3. **`dsh-plugins.tech` 的「多智能体编排与委派 = 59 个」分类页**，3 次抓取失败，只拿到 4 个名字。

另有一条数据质量提醒：star / npm 下载都是**快照非实时**，跨来源不一致也常见——`dsh-agent-teams` 的 star 在不同来源差 4 倍（746 vs 3157）。**热度只能当量级参考，不能当排序依据。**

---

## 十一、后续检索建议（给后来的 agent）

- **用带 token 的 GitHub API 做仓库搜索与代码搜索**（`/search/repositories`、`/search/code`），不要依赖 GitHub 网页（JS 壳，抓不到结果）。这是补第 2 类漏项的唯一可靠途径。
- **npm 用 registry 搜索接口**：`https://registry.npmjs.org/-/v1/search?text=<关键词>&size=250`，至少覆盖 `dsh-plugin`、`deepseek-harness`、`dsh-agent-preset`、`dsh+subagent`、`dsh+superagent`、`dsh+orchestrator`、`dsh+agent-team`、`dsh+multi-agent` 八个关键词。
- **市场优先读 `awesome-dsh-plugin-pro` 的 `catalog/multi-agents.md`**（本册 1,018 条），而不是各市场首页——首页只展示精选，单册才是目录。
- **记得「仓库名 ≠ npm 包名」**，两套名字都要搜；反过来，按包名反查仓库时用 npm 页的 `repository` 字段。
- 抓到候选后**先判断「强制力在哪」**：README 里写「必须 / 禁止」但没有 `tools.restrict()`、没有状态机、没有隔离的，大概率只是提示词约定，不值得按「机制」引用。

---