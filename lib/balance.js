/**
 * 按 provider 查余额：只支持「官方直连」的大厂，中转站一律不认。
 *
 * 凭证来源优先级：
 *  1. pricing.json 里该 provider 的 balanceSource（显式指定）
 *  2. DSH profile 的 cordis.patch.yml 里对应 provider 的 apiKeyEnv → 读那个环境变量
 *  3. 本模块约定的固定环境变量（DEEPSEEK_API_KEY 之类）
 *
 * 认厂商靠 baseURL 匹配：只有域名对得上官方地址才认，中转站（如 maas.qianwenaiapi.com）
 * 直接不认，避免拿别人的中转 key 去调官方接口。
 *
 * 阿里云那条不一样：它不用 API Key，用 RAM AccessKey 查 BSS，走 aliyun.js。
 */

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const aliyun = require('./aliyun.js')

/* ── 读 DSH 的 provider 配置 ───────────────────────────── */

function profileDirs() {
  const dirs = []
  if (process.env.DSH_PROFILE_DIR) dirs.push(process.env.DSH_PROFILE_DIR)
  if (process.env.DSH_HOME) dirs.push(path.join(process.env.DSH_HOME, 'profiles', 'desktop'))
  dirs.push(path.join(os.homedir(), '.dsh', 'profiles', 'desktop'))
  return dirs
}

/** 极简 YAML 行解析：只捞 providers 段里的「名字 / apiKeyEnv / baseURL」 */
function parseProviders(text) {
  const out = {}
  let inProviders = false
  let baseIndent = -1
  let current = null
  let nameIndent = -1

  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()

    if (!inProviders) {
      if (line === 'providers:') {
        inProviders = true
        baseIndent = indent
      }
      continue
    }
    if (indent <= baseIndent) {
      inProviders = false
      current = null
      continue
    }

    const kv = line.match(/^(apiKeyEnv|baseURL):\s*(.+?)\s*$/)
    if (kv && current && indent > nameIndent) {
      out[current][kv[1]] = kv[2].replace(/^["']|["']$/g, '')
      continue
    }

    // models 下面那一串 `- id: xxx`
    const modelId = line.match(/^-\s*id:\s*(.+?)\s*$/)
    if (modelId && current) {
      out[current].models = out[current].models || []
      out[current].models.push(modelId[1].replace(/^["']|["']$/g, ''))
      continue
    }

    const head = line.match(/^([A-Za-z0-9._-]+):\s*$/)
    if (head && head[1] !== 'models' && indent > baseIndent && (current === null || indent <= nameIndent)) {
      current = head[1]
      nameIndent = indent
      out[current] = out[current] || {}
    }
  }
  return out
}

let cachedProviders = null
function dshProviders() {
  if (cachedProviders) return cachedProviders
  for (const dir of profileDirs()) {
    const file = path.join(dir, 'cordis.patch.yml')
    try {
      if (!fs.existsSync(file)) continue
      const parsed = parseProviders(fs.readFileSync(file, 'utf8'))
      if (Object.keys(parsed).length) {
        cachedProviders = parsed
        return parsed
      }
    } catch {
      /* 换下一个候选目录 */
    }
  }
  cachedProviders = {}
  return cachedProviders
}

/* ── 环境变量读取（含注册表兜底） ─────────────────────── */

function envFromRegistry(name) {
  if (process.platform !== 'win32') return ''
  if (!/^[A-Za-z0-9_]+$/.test(name)) return ''
  try {
    const { execFileSync } = require('node:child_process')
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const match = String(out).match(new RegExp(name + '\\s+REG_SZ\\s+(.+)', 'i'))
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

function envValue(name) {
  if (!name) return ''
  const fromProcess = String(process.env[name] || '').trim()
  if (fromProcess) return fromProcess
  return envFromRegistry(name)
}

/** 默认取 key：进程环境 → 注册表。DSH 的凭据服务由 index.js 注入更好的实现 */
async function defaultResolveKey(name) {
  return envValue(name)
}

/* ── 四家官方直连的余额接口 ───────────────────────────── */

async function getJson(url, key, extraHeaders = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json', ...extraHeaders },
      signal: controller.signal,
    })
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new Error('返回的不是 JSON（HTTP ' + res.status + '）：' + text.slice(0, 120))
    }
    return { status: res.status, ok: res.ok, body }
  } finally {
    clearTimeout(timer)
  }
}

const VENDORS = {
  // 阿里云百炼（千问平台跟它是一家）。余额走 RAM AccessKey，不走 API Key。
  aliyun: {
    label: '阿里云百炼',
    envs: [],
    matches: (base) => /qianwen|aliyuncs|dashscope|bailian/i.test(base),
    async fetch() {
      throw new Error('阿里云的余额走 AccessKey，不走 API Key')
    },
  },

  deepseek: {
    label: 'DeepSeek',
    envs: ['DEEPSEEK_API_KEY'],
    matches: (base) => /(^|\/\/)api\.deepseek\.com(\/|$)/.test(base),
    async fetch(key) {
      const { ok, status, body } = await getJson('https://api.deepseek.com/user/balance', key)
      if (!ok) throw new Error('HTTP ' + status + '：' + String((body && body.error && body.error.message) || ''))
      const infos = (body && body.balance_infos) || []
      const cny = infos.find((i) => i.currency === 'CNY') || infos[0] || {}
      return {
        totalBalance: Number(cny.total_balance || 0),
        currency: cny.currency || 'CNY',
        extra: {
          available: !!body.is_available,
          granted: Number(cny.granted_balance || 0),
          toppedUp: Number(cny.topped_up_balance || 0),
        },
      }
    },
  },

  moonshot: {
    label: 'Kimi',
    envs: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    matches: (base) => /moonshot\.(cn|ai)/.test(base),
    async fetch(key) {
      const { ok, status, body } = await getJson('https://api.moonshot.cn/v1/users/me/balance', key)
      if (!ok) throw new Error('HTTP ' + status + '：' + String((body && (body.error && body.error.message || body.message)) || ''))
      const data = (body && body.data) || body || {}
      // 官方字段名未在文档里固定，这里按常见名字依次取，取不到就把原样交给 detail
      const avail = data.available_balance ?? data.availableBalance ?? data.balance
      if (avail == null) throw new Error('返回里没有可识别的余额字段：' + JSON.stringify(body).slice(0, 160))
      return {
        totalBalance: Number(avail),
        currency: 'CNY',
        extra: {
          voucher: Number(data.voucher_balance ?? data.voucherBalance ?? 0) || 0,
          cash: Number(data.cash_balance ?? data.cashBalance ?? 0) || 0,
        },
      }
    },
  },

  siliconflow: {
    label: '硅基流动',
    envs: ['SILICONFLOW_API_KEY'],
    matches: (base) => /siliconflow\.(cn|com)/.test(base),
    async fetch(key) {
      const { ok, status, body } = await getJson('https://api.siliconflow.cn/v1/user/info', key)
      if (!ok) throw new Error('HTTP ' + status + '：' + String((body && (body.message || body.code)) || ''))
      const data = (body && body.data) || {}
      const balance = data.balance ?? data.chargeBalance
      if (balance == null) throw new Error('返回里没有可识别的余额字段：' + JSON.stringify(body).slice(0, 160))
      return {
        totalBalance: Number(balance),
        currency: 'CNY',
        extra: {
          status: data.status ?? null,
          charge: Number(data.chargeBalance ?? 0) || 0,
          voucher: Number(data.voucher ?? data.balanceVoucher ?? 0) || 0,
        },
      }
    },
  },

  openrouter: {
    label: 'OpenRouter',
    envs: ['OPENROUTER_API_KEY'],
    matches: (base) => /openrouter\.ai/.test(base),
    async fetch(key) {
      const { ok, status, body } = await getJson('https://openrouter.ai/api/v1/credits', key)
      if (!ok) throw new Error('HTTP ' + status + '：' + String((body && body.error && body.error.message) || ''))
      const data = (body && body.data) || {}
      const credits = Number(data.total_credits || 0)
      const usage = Number(data.total_usage || 0)
      return {
        totalBalance: Math.round((credits - usage) * 1e6) / 1e6,
        currency: 'USD',
        extra: { credits, usage },
      }
    },
  },
}

/** baseURL 认不出来时按 provider 名字兜底，比如账本里的 deepseek-account */
const NAME_HINTS = [
  [/deepseek/i, 'deepseek'],
  [/moonshot|kimi/i, 'moonshot'],
  [/siliconflow/i, 'siliconflow'],
  [/openrouter/i, 'openrouter'],
]

/** 按 baseURL 认厂商 */
function vendorByBase(baseURL) {
  if (!baseURL) return null
  for (const [name, spec] of Object.entries(VENDORS)) {
    if (spec.matches(baseURL)) return name
  }
  return null
}

/** 按 provider 名字猜厂商 —— 账本里的名字可能和 DSH 配置里的对不上 */
function vendorByName(providerName) {
  for (const [pattern, name] of NAME_HINTS) {
    if (pattern.test(providerName)) return name
  }
  return null
}

/**
 * 认这个 provider 该查哪家。
 * 名字对不上 DSH 配置时（比如账本记的是 deepseek-account、配置里叫 deepseek-office1），
 * 会按厂商去找配置里同厂的另一个 provider，借它的 apiKeyEnv。
 * 返回 { vendor, key, keyEnv } 或 { error }
 */
async function resolveVendor(providerName, resolveKey = defaultResolveKey) {
  if (providerName === 'aliyun') return { vendor: 'aliyun' }

  const providers = dshProviders()
  const own = providers[providerName] || {}
  const ownBase = String(own.baseURL || '')

  const vendor = vendorByBase(ownBase) || vendorByName(providerName)
  if (!vendor) {
    return {
      error: ownBase
        ? '这个 provider 不是官方直连（' + ownBase + '），中转站不查余额'
        : '这个 provider 在 DSH 配置里没有 baseURL，名字也没认出来是哪家',
    }
  }

  const spec = VENDORS[vendor]

  // 候选变量名：自己的 apiKeyEnv → 配置里同厂商其他 provider 的 → 固定变量名
  const envNames = []
  if (own.apiKeyEnv) envNames.push(own.apiKeyEnv)
  for (const [name, conf] of Object.entries(providers)) {
    if (name === providerName) continue
    if (vendorByBase(String(conf.baseURL || '')) === vendor && conf.apiKeyEnv) {
      if (!envNames.includes(conf.apiKeyEnv)) envNames.push(conf.apiKeyEnv)
    }
  }
  for (const name of spec.envs) if (!envNames.includes(name)) envNames.push(name)

  for (const envName of envNames) {
    const key = await resolveKey(envName)
    if (key) return { vendor, key, keyEnv: envName }
  }
  return { vendor, error: spec.label + ' 的 API Key 没配（找这些环境变量：' + envNames.join(' / ') + '）' }
}

function fail(message, extra = {}) {
  return { ok: false, error: '查不到余额', hint: '看 detail', detail: String(message || ''), checkedAt: Date.now(), ...extra }
}

// 每个 provider 各自缓存 5 分钟
const cache = new Map()

/**
 * 给一个账本 provider 查当前余额。
 * 永远不抛：失败返回 { ok:false, error, hint, detail }。
 */
async function balanceOf(source, { force = false, resolveKey = defaultResolveKey } = {}) {
  if (!source) return fail('这个 provider 没声明 balanceSource，也没在 DSH 里配 baseURL', { unresolved: true })

  const hit = cache.get(source)
  if (!force && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.value

  const remember = (value) => {
    cache.set(source, { at: Date.now(), value })
    return value
  }

  if (source === 'aliyun') {
    const value = await aliyun.liveBalance({ force })
    if (value && value.ok && !value.vendorLabel) value.vendorLabel = '阿里云'
    return remember(value)
  }

  const resolved = await resolveVendor(source, resolveKey)
  if (resolved.error) return remember(fail(resolved.error, { source, unresolved: true }))

  try {
    const result = await VENDORS[resolved.vendor].fetch(resolved.key)
    const value = {
      ok: true,
      source: resolved.vendor,
      vendorLabel: VENDORS[resolved.vendor].label,
      keyEnv: resolved.keyEnv,
      totalBalance: result.totalBalance,
      currency: result.currency,
      extra: result.extra || {},
      checkedAt: Date.now(),
    }
    return remember(value)
  } catch (err) {
    return remember(fail(String((err && err.message) || err), { source: resolved.vendor }))
  }
}

/**
 * 某个账本 provider 可选的模型 id 列表（给「添加模型」下拉用）。
 * 名字对不上 DSH 配置时按厂商借 —— 和 resolveVendor 同一套规则。
 */
function modelsFor(providerName) {
  if (providerName === 'aliyun') return []
  const providers = dshProviders()
  const own = providers[providerName]
  if (own && Array.isArray(own.models) && own.models.length) return own.models.slice()

  const vendor = vendorByBase(String((own && own.baseURL) || '')) || vendorByName(providerName)
  if (!vendor) return []
  for (const [name, conf] of Object.entries(providers)) {
    if (name === providerName) continue
    if (vendorByBase(String(conf.baseURL || '')) === vendor && Array.isArray(conf.models) && conf.models.length) {
      return conf.models.slice()
    }
  }
  return []
}

module.exports = {
  balanceOf,
  resolveVendor,
  modelsFor,
  vendorByBase,
  vendorByName,
  dshProviders,
  parseProviders,
  defaultResolveKey,
  VENDORS,
}