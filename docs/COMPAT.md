# 兼容性矩阵

本页记录 `dsh-router-worker` 0.2.6 与两个可选插件、以及 DSH 宿主的版本搭配。
「一条命令装齐全套」指的是：

```bash
dsh plugin add dsh-router-worker dsh-genui-a2ui dsh-better-sidebar
```

三个包彼此**没有依赖关系**，只是推荐一起装；任何一个都可以单独装、单独关、单独升级。

## 版本矩阵

| 组件 | 本版验证版本 | 版本约束 | 是否默认安装 | 未安装时的行为 |
| --- | --- | --- | --- | --- |
| `dsh-router-worker` | 0.2.6 | `engines.dsh`: `>=0.2.0-rc.1 <0.2.1-0 \|\| >=0.2.1-rc.1 <0.2.2-0 \|\| >=0.2.2-rc.1 <0.3.0-0`；`engines.node >= 24` | 是（核心） | — |
| `dsh-genui-a2ui` | 0.5.14 | `engines.dsh`: `>=0.2.0-0` | 否（推荐同装） | 主对话没有内联交互卡片，`a2ui_render` / `a2ui_ask` 等工具不可用；Router 模式的派单、工单、侧栏子树照常工作 |
| `dsh-better-sidebar` | 0.33.0 | `engines.dsh`: `>=0.2.2-rc.3 <0.3.0` | 否（推荐同装） | 侧栏没有它的树状子智能体工作流视图；本插件自带的子对话缩进树仍然可用 |
| DSH（宿主） | 0.2.2-rc.5 | 见各组件自己的 `engines.dsh` | 宿主本身 | — |

本插件的 `engines.dsh` 与 `peerDependencies['@deepseek-ai/dsh']` 当前是**同一段范围**，
两处一致。

## 验证方式

0.2.6 是在 **DSH 0.2.2-rc.5 + `dsh-genui-a2ui` 0.5.14 + `dsh-better-sidebar` 0.33.0**
的环境上实测通过的：三者同时安装后，A2UI 卡片在 Router 模式主对话中成功渲染并可交互
（点击 / 提交后结果回传协调者），侧栏子智能体树与 better-sidebar 的视图并存，互不干扰。
单元测试在同一份代码上跑 `node --test`，0 失败。

## 已知限制

- **DSH 不会因为依赖关系自动启用插件。** 宿主只认 profile 的**直接依赖**，并且要求该
  依赖自己声明 `dsh.bundle.patch`；插件包侧的 `dsh.profile.bundles` 字段没有任何代码读取
  （那是 profile 目录专用的）。`dsh.bundle.listedByDefault` 只影响 GUI 里是否默认列出，
  不影响启用。因此传递依赖只会被装进 `node_modules`，不会生效——想要三个都在，就得把
  三个都写进 `dsh plugin add`。
- **宿主只读顶层 `engines.dsh`**，缺失时才回退到 `peerDependencies`。本插件两处范围一致，
  但今后若只改其中一处就会失配（约束了 `peerDependencies` 却忘了 `engines.dsh`，或反之）。
- **同一个插件以两个不同的行 id 挂载会二次注册服务**，可能导致整树启动失败。
  `dsh-better-sidebar` 用 `disabled: !!js` 防重复挂载，属于正确做法。
- 本插件与这两个可选插件**均不在对方的 patch 里互相 insert**——各自只挂自己，避免重复挂载。

## 升级建议

- 三个包可以**独立升级**，不需要同步升；但升级前请对照上表的 `engines.dsh` 确认与当前
  DSH 版本相容（尤其 `dsh-better-sidebar` 的上界是 `<0.3.0`）。
- 升级后**重启 DSH**（⌘Q 再开）才会加载新 bundle。
- 仅开发场景：升级后建议跑一次 `node --test`，确认基线与文档一致。