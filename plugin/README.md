# Token 账本

DSH 的本地 token 账本：自动记账、余额扣减、按会话模型归因。纯本地，不联网。

Web GUI 和桌面版（Electron）都能用。

## 记账怎么工作

Host 订阅 DSH 的会话事件 feed：

```js
ctx.on('session/event', (session, event) => { ... })
```

- 只认 `event.type === 'assistant/message'` 且带 `event.data.usage` 的（`inputTokens` / `outputTokens` / `cacheReadTokens`）
- provider 和模型从 `event.data.message.source` 取
- 交给 `lib/calc.js` 的 `recordFromEvent(event, sessionId, pricing)` 按当时忙闲档算钱
- 写进 `$DSH_HOME/token-ledger/data/<provider>/ledger-YYYY-MM.json`
- 按 `provider|time|model|in|out|cache` 指纹去重——fork 或重放带来的同一批 usage 只记一次
- **回调只做纯计算**：算完进队列，落盘由 `setImmediate` 批量做（一个事件循环批次里同一 provider 的记录一次写完），不卡事件回调
- 价目缓存 60 秒，加模型成功时立刻失效
- 记账异常全部吞掉，绝不影响会话本身

`session/event` 只在 append 时触发，重启不会重放历史，所以不会重复计费。

## 面板怎么用

**侧边栏图标** → 完整账本页，顶部可以切换线路（有几本账就列几个），每本显示余额和今日花费。

**右上角浮层**（240 宽）
- 拖标题栏移动，位置按当前视口记住，换屏、缩窗都会被拉回可见范围
- 点「—」收成细带（只留「展开」），细带也能拖
- 内容：余额、今日花费（忙时/闲时徽标）、缓存命中率、当前单价和下次切换时段

**改余额**：点余额数字（空着显示「未设置」），输入金额回车。写的是余额锚点，面板立刻刷新。

**刷新**：5 秒一轮，页面隐藏时暂停；连续失败后退到 30 秒。

## 加模型

价格卡底部「+ 添加模型」：
1. 选线路（下拉，来自当前账本列表）
2. 填模型名，比如 `qwen3.8-max`
3. 填三档价：输入 / 输出 / 缓存，单位是**元 / 百万 token**
4. 保存

写进 `pricing.json` 里对应线路的 `models` 下。**忙闲同价**（`busy` 和 `idle` 写成一样的值）——要分时段差价，直接改 `pricing.json`。

校验全在 Host 侧，任何一条不过就拒绝、原话回给面板，`pricing.json` 一个字节不动：

| 检查 | 拒绝 |
|---|---|
| 模型名非空 | 空名字 |
| 允许字符 `A-Z a-z 0-9 . _ : / -`，≤ 80 字 | 空格、中文、标点 |
| 三档价都是 `> 0` 的有限数 | 0、负数、非数字 |
| 单档 ≤ 10000 元/百万 token | 多半手滑多打了零 |
| 线路必须已存在 | 不存在的 provider |
| 同线路下模型不能重名 | 409 |

落盘方式是先克隆整份文档、在内存里跑一遍 `validatePricing`，过了才「临时文件 + rename」原子写。

## 接口

三条都在共享 `/api` 通道上（`ctx.connection.fetch.register`）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET / HEAD | `/api/token-ledger/snapshot` | 账本快照（面板 5 秒拉一次） |
| POST | `/api/token-ledger/balance` | 写余额锚点 |
| POST | `/api/token-ledger/price` | 加一个模型价 |

**路径必须带 `/api` 前缀**，这是踩过的坑：`assertFetchRoute` 用 `/api` 前缀校验，dispatch 表按完整 pathname 查，写成 `/token-ledger/...` 注册不上、请求全落 404。

桌面版能通，是因为 `dsh-app://app/*` 除静态资源外都由主进程 `forwardWebRequest` 转发到 Host 并带上认证 cookie，相对路径 `/api/...` 正好走这条路。

## 阿里云余额现查

快照里多带一块 `live`，面板在余额数字下面显示「阿里云实查 ¥xxx」。它查的是阿里云账户的**代金券余额 + 现金余额**，不是按 token 估出来的那个数 —— 两个数并排看，就知道账本估得偏没偏。

### 凭证怎么来（按优先级）

**1. 长期 RAM AccessKey（推荐）**

```
ALIBABA_CLOUD_ACCESS_KEY_ID
ALIBABA_CLOUD_ACCESS_KEY_SECRET
```

进程环境里读不到时，插件会直接查 `HKCU\Environment` —— 所以 `setx` 之后不用重启 DSH 也能生效。

权限只要 `AliyunBSSReadOnlyAccess`（只读账单与卡券）。别给 `AdministratorAccess`，那等于把整个账号交出去。

**2. bailian CLI 的 OAuth 登录态（兜底）**

`%USERPROFILE%\.bailian\oauth\<uuid>.json` 里的 `session.sts`。这条只活几十分钟，实测敲 `bl` 也不会把新票写回文件（它有别的活法，但不落盘），所以只能当备胎。

### 查的是什么

BSS OpenAPI（`business.aliyuncs.com`，RPC 风格 HMAC-SHA1）：

- `QueryCashCoupons`（`EffectiveOrNot=true`，只累加 `Status === "Available"` 的 Balance）
- `QueryAccountBalance`（现金）

STS 那条会把 `SecurityToken` 当公共参数一起签；AccessKey 不带。

### 失败时

返回 `{ ok: false, code, error, hint, detail }`。`error` 和 `hint` 是给人看的中文，`detail` 是原始报错（鼠标悬停可见）。面板标红，账本退回手输锚点 —— 不会把估算弄断。

常见 code：`no-credentials`（没配）、`no-permission`（Key 没有账单权限）、`expired`（STS 过期）、`bad-key`（Key 抄错了）。

### 可调项

| 环境变量 | 作用 |
|---|---|
| `ALIBABA_CLOUD_ACCESS_KEY_ID` / `_SECRET` | 长期 AccessKey，优先使用 |
| `BAILIAN_CLI` | bl 可执行文件路径（默认找 `%LOCALAPPDATA%\bailian-cli\bin\bl.exe`） |
| `BAILIAN_OAUTH_DIR` | OAuth 凭据目录（默认 `~/.bailian/oauth`） |

结果缓存 5 分钟，面板每 5 秒拉快照也不会把阿里云接口打爆。余额右边有个 `↻`，点它带 `?force=1` 再拉一次，跳过这层缓存。

## 模型价格自动查

「添加模型」那个框里，模型名是从 DSH 的 `cordis.patch.yml` 读出来的下拉，不给手打；选完模型，价格会自己去官网抓。

**查价顺序 —— 能查到官方就绝不用第三方：**

1. **按 API 来源认厂商**：provider 的 `baseURL` 命中官方域名，就用那家的定价
2. **按模型名认厂商**：来源认不出来时，看模型名指向哪家
3. **第三方兜底**：LiteLLM 的社区价格库，带本地缓存（一天最多拉一次）
4. 都没有 → 明说查不到，价格留空让用户填

### 各家怎么抓

| 来源 | 方式 |
|---|---|
| DeepSeek | 官方定价文档页，认「缓存命中 / 缓存未命中 / 输出」×「空闲 / 高峰」六个数 |
| OpenRouter | `/api/v1/models` 接口，直接带价，USD |
| 阿里云百炼（含千问平台） | 每个模型一个定价页，地址按模型名拼（点换横杠），取华北2（北京）那一档 |
| 第三方 | LiteLLM 的 `model_prices_and_context_window.json`，裁剪后落盘缓存 |

「阿里云和千问是一家」这条写进了厂商识别规则里，所以 `maas.qianwenaiapi.com` 这种中转只要域名里带 `qianwen` 就按阿里官方价查；其余中转站一律不查。

### 两个坑

- 百炼的模型页有两种排版：deepseek 系分忙闲两档，qwen 系不分（只有一行价）。解析器两种都认，不分档的模型闲时忙时填同一个值。
- LiteLLM 里同一个模型有几十家报价、价差能到四十倍，所以**只有候选价完全一致时才敢用**，否则一律判为查不到 —— 宁可让用户手填，也不给一个错价。

## pricing.json 格式

放在插件目录（发布包里是包根）。改完不用重启，下次快照就生效。

```json
{
  "version": 2,
  "updated": "2026-12-10",
  "providers": {
    "deepseek-account": {
      "peakRule": {
        "tzOffsetHours": 0,
        "windows": [
          { "days": [1, 2, 3, 4, 5], "from": "01:00", "to": "04:00" },
          { "days": [1, 2, 3, 4, 5], "from": "06:00", "to": "10:00" }
        ]
      },
      "models": {
        "deepseek-v4.1-flash": {
          "busy": { "input": 2, "output": 8, "cache": 0.04 },
          "idle": { "input": 1, "output": 4, "cache": 0.02 }
        }
      }
    }
  }
}
```

- `tzOffsetHours`：判定忙闲用的时区偏移。千问是 `8`（北京时间），官方是 `0`（UTC）
- `windows`：忙时窗口，`days` 用 ISO 星期（1=周一 … 7=周日），`from`/`to` 是 24 小时制，左闭右开
- `models` 里每个模型两档价，单位元 / 百万 token
- 也可以设环境变量 `TOKEN_LEDGER_PRICING` 指向别的价目文件

## 打包

仓库根有 `lib/` 和 `pricing.json`，插件在 `plugin/` 子目录。发布前：

```bash
cd plugin
npm pack        # prepack 会把 ../lib 和 ../pricing.json 复制进来
```

`prepack` 做两件事：
1. 把 `lib/` 和 `pricing.json` 复制进插件目录
2. 给 `lib/` 写一个 `{"type":"commonjs"}` —— 插件包本身是 `"type": "module"`，不加这句 `lib` 里的 `require` 会被当成 ESM 报 `ReferenceError`

`postpack` 把这两样临时副本删掉，开发时仍然读仓库根那份，不会分叉。

`index.js` 加载 lib 时按存在性挑 `./lib` 或 `../lib`，所以开发布局和安装后的包布局都能跑。

## 目录

| 路径 | 作用 |
|---|---|
| `plugin/` | 插件本体（index.js 宿主侧、client.js 面板、locale、icon） |
| `lib/` | 计算库：money / pricing / ledger / calc / calibrate / history / snapshot |
| `pricing.json` | 价目表（运行时权威副本会打进包） |
| `data/<provider>/` | 账本数据，按 provider 分本；实际路径是 `$DSH_HOME/token-ledger/data/`（可用 `TOKEN_LEDGER_DATA` 覆盖） |
| `cli.js` | 命令行：check / backfill / balance / topup / calibrate / status |