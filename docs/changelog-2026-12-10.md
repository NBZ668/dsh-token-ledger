# 2026-12-10 变更记录

> 用途：上下文压缩后的交接单。按目录列出今天动过的每个文件、改了什么、为什么。
> 这一天的主线：账本从「能算」走到「能用」——补上实时记账、打通桌面版、统一数据落点、迁包名、退回校准系数。

## 一、仓库内改动（`E:\deepseek\token-ledger\`）

### 根目录

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `cli.js` | `DATA_ROOT` 不再用 `__dirname/data`，改成 `require('./lib/snapshot').dataRoot()`；`SESSION_ROOT` 改按 `$DSH_HOME/sessions` 拼 | 账本落点要和面板共用一套解析，否则 CLI 和面板读两份数据 |
| `PRICING_NOTES.md` | 把「用 0.8638 吸收偏差」改成复测结论：名义价准、旧系数是脏区间产物、现按名义报、锚点可标脏 | 原判断被 2026-12-10 复测推翻，留着会误导以后 |
| `pricing.json` | 内容未改（仍是 18:26 那版） | 今天只验证了它被 prepack 正确带进包 |

### lib/

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `lib/snapshot.js` | 新增 `dataRoot()`：按 `TOKEN_LEDGER_DATA` → `LEDGER_DATA` → `$DSH_HOME/token-ledger/data` → `<仓库>/data` 解析；`providerDir()` 走它；`buildSnapshot()` 支持 `pricingFile` 参数 | 数据根曾跟着插件安装路径走，导致 `plugin/data/` 和仓库根 `data/` 分成两份账本 |
| `lib/calibrate.js` | 锚点支持 `trusted: false`（及其之前不参与区间）；`addAnchor` 增加 opts 参数；合并比率只统计可信区间 | 系数被脏区间带歪过一次，要有办法把不可信锚点排除，而不是整体删掉 |

### plugin/

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `plugin/index.js` | 大改：三条 `/api` 路由（snapshot / balance / price）全走 `ctx.connection.fetch.register`；新增 `session/event` 实时记账（异步批量落盘、指纹去重、pricing 60 秒缓存）；lib 惰性加载 + `nodeRequire` 改名；加了加载探针 | ① 原来只有查询路由，账本从 18:30 起不再增长；② 顶层 `const require` 会让模块静默解析失败、整个插件不挂载；③ `path` 少写 `/api` 前缀导致全部 404 |
| `plugin/client.js` | 大改：浮层（240 宽、可拖、可收细带、位置记忆并 clamp）、多线路 tab、余额有值也可点改、加模型表单、相对路径取数、页脚刷新按钮；模块 id 改 `@nbzr66/dsh-token-ledger` | ① 面板原来挤在左边一块；② 客户端拼绝对地址在桌面跨源被 CORS 拦；③ 模块 id 与包名不一致导致前端整块不加载 |
| `plugin/cordis.patch.yml` | `name` 改 `@nbzr66/dsh-token-ledger` | 发布包里安装目录就是包名，写 `@local` 别人装完 Host 不加载 |
| `plugin/package.json` | `version` 0.2.0 → **0.2.1**；`files` 补 `lib`、`pricing.json`、`README.md`；加 `prepack` / `postpack` 脚本 | 发布包不能缺 lib 和价目；`type: module` 会让包内 CommonJS 的 lib 崩 |
| `plugin/scripts/prepack.cjs` | 新增：把仓库根 `lib/`、`pricing.json` 复制进插件目录，并给 `lib/` 写 `{"type":"commonjs"}` | 包内是 ESM，lib 是 CJS，不加声明会 `require is not defined` |
| `plugin/scripts/postpack.cjs` | 新增：打包后删掉上面两份临时副本 | 不删的话开发时会读到会漂移的副本，正是账本分叉的根源 |
| `plugin/README.md` | 重写：记账怎么工作、三条路由、pricing.json 手改格式、面板与加模型用法、打包步骤、桌面版说明 | 交接和发布都要靠它 |
| `plugin/locale/zh.json`、`plugin/locale/en.json` | 描述从「侧边栏面板」改成「浮层卡片」 | 和实际形态对齐 |

### test/

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `test/live-record.test.mjs` | 新增（13 项） | 验证 `session/event` 记账：落账、字段、成本、会话 id、同 tick 批量、fork 去重、各类过滤、按 provider 分本 |
| `test/price-route.test.mjs` | 新增（19 项） | 验证加模型的全部校验分支，以及「失败不落盘」 |
| `test/pkg-sim.test.mjs` | 新增（7 项） | 模拟 npm 安装布局，验证 import 不断、路由注册、快照可出、价格可写 |
| `test/name-consistency.test.mjs` | 新增（4 项） | 比对 `client.js` 的模块 id 与 `package.json` 的 name，防止再犯 |

### docs/

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `docs/changelog-2026-12-10.md` | 新增（本文件） | 压缩上下文后靠它接上 |

## 二、仓库外的改动（不进 git，但直接影响运行）

### `E:\dsh-home\profiles\desktop\`

| 对象 | 改了什么 | 为什么 |
|---|---|---|
| `package.json` | `dependencies` 和 `dsh.profile.bundles` 里 `@local/dsh-token-ledger` → `@nbzr66/dsh-token-ledger`（共 2 处） | 包名迁移 |
| `pnpm-lock.yaml` | 同一处引用换名 | 锁文件不能和 manifest 不一致 |
| `node_modules/@nbzr66/dsh-token-ledger` | 新建 junction → `E:\deepseek\token-ledger\plugin`；旧的 `@local` junction 已删 | 同上 |
| `*.bak` | `package.json.bak`、`cordis.patch.yml.bak`、`pnpm-lock.yaml.bak` | 回滚用；验证通过后可删 |

> 三份配置写回时都用了无 BOM UTF-8（之前踩过 BOM 导致 profile 解析失败）。

### `E:\dsh-home\token-ledger\data\`（账本新落点）

| 对象 | 改了什么 | 为什么 |
|---|---|---|
| 整个目录 | 从 `E:\deepseek\token-ledger\data` 复制过来 | 数据根统一到 DSH 数据目录 |
| `qwen-token-plan-cn/ledger-2026-12.json` | 合并 `plugin/data` 的误记记录（59 条 + 11 条，去重后 skipped 0）；再 `cli.js backfill` 补入 596 条 ¥16.80 | ① 分叉时期的记录并回主账本；② 实时记账挂载前的缺口要补 |
| `qwen-token-plan-cn/state.json` | 12-07 ¥300 锚点标 `trusted:false`；244.28 锚点时间从 12-10 18:30 改回 **12-09 21:30**；`calibrationBp` 置 10000 | ① 那段混了非 DSH 消耗；② 时间记错 21 小时导致估算余额虚高 |
| `plugin-load.log` | 探针日志（`apply start data=…` / `first session/event hit` / 各类失败） | 插件挂没挂上、记账卡在哪，看这个最快 |

### `E:\deepseek\Token账本_需求文档_v0.2.docx`

| 段落 | 改了什么 | 为什么 |
|---|---|---|
| 风险段 | 「桌面版拿不到数据，是平台限制」→ 真实排查记录（根因是 path 少 `/api` 前缀），另记两个打包坑 | 原结论是错的，留着会误导 |
| 千问计费段 | 0.8638 系数说明 → 复测结论（名义准、旧系数脏、现按名义报） | 同上 |

## 三、还没做的

### 1. `qwen3.8-max` 缺价（影响记账完整性）

- 5 条调用被跳过：输入 **453,305**、输出 **2,251**、缓存 **676,352** token
- 处理：面板「+ 添加模型」填 `qwen3.8-max`，或直接改 `pricing.json` 的 `qwen-token-plan-cn.models`
- 量级大约一到两元，不影响结论，但账本会有个洞

### 2. 脏锚点只标了、没删

- `qwen-token-plan-cn/state.json` 里 12-07 那个 ¥300 锚点现在是 `trusted: false`，**保留着没动**
- 设计如此：标脏即可排除，原始数据不删
- 等下次报余额，就会和 12-09 的 244.28 组成第一段干净区间，系数自动重新计算

### 3. 代码里没有 TODO / FIXME

全仓库搜过 `TODO|FIXME|HACK|XXX`，零命中。

### 4. npm 已发布（不欠了）

- 线上 `latest` = **0.2.2**；0.2.0 那版是坏的（`cordis.patch.yml` 写 `@local`，别人装完 Host 不加载），已被盖掉
- 发布走 `plugin/scripts/publish.cjs`

### 5. GitHub 已推送（不欠了）

- 仓库：<https://github.com/NBZ668/dsh-token-ledger>
- 最近提交：`b40643b`
- **不需要 git 命令**：`scripts/push-github.cjs` 走 GitHub Git Data API 一次性推（token 从 `.ghtoken` 或 `GH_TOKEN` 读）

### 6. M4 每日备份未做

- 现在账本只有原子写（临时文件 + rename）保证不写坏，但**没有历史备份**
- 原计划：每日一份快照，保留 N 天

### 7. 探针日志还开着

- `data/plugin-load.log` 会持续追加（首次 hit 只记一次，之后只在出错时写）
- 稳定跑几天后可以把 `note()` 的调用去掉，或者改成只在出错时写