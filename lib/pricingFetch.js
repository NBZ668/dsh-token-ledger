/**
 * 查模型价格：三级优先。
 *
 *  1. 先按 provider（API 来源）认厂商 —— 官方直连的用官方定价
 *  2. 认不出或查不到，再按模型名认厂商，仍走官方
 *  3. 都查不到，退到 LiteLLM 那个社区维护的价格库（带本地缓存，一天更新一次）
 *  4. 全都没有就明说查不到，让用户手填 —— 绝不编一个数出来
 *
 * 价格统一成「每百万 token」，币种跟着数据源走（官方 CN，LiteLLM 是 USD）。
 */

const fs = require('node:fs')
const path = require('node:path')

const balance = require('./balance.js')

const DEEPSEEK_PRICING_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'
const LITELLM_PRICING_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const LITELLM_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const ALIYUN_MODEL_PAGE = 'https://help.aliyun.com/zh/model-studio/'

async function getText(url, timeoutMs = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; dsh-token-ledger)' },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

/** 去标签取纯文本，顺带压掉多余空白 */
function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
}

/* ── 官方来源 ─────────────────────────────────────────── */

/**
 * DeepSeek：文档页的价格表，两列模型。
 * 表里顺序固定为「缓存命中 / 缓存未命中 / 输出」× 「空闲 / 高峰」。
 */
async function fetchDeepSeekPricing() {
  try {
    const html = await getText(DEEPSEEK_PRICING_URL)
    const text = htmlToText(html)

    const head = text.match(/模型\s+([a-z][a-z0-9.\-]+)\s*\(\d\)\s+([a-z][a-z0-9.\-]+)\s+BASE URL/)
    if (!head) return { ok: false, error: '定价页结构变了：找不到模型表头' }
    const names = [head[1], head[2]]

    const re =
      /缓存命中[\s\S]{0,20}?空闲时段\s*([\d.]+)\s*元\s*([\d.]+)\s*元\s*高峰时段\s*([\d.]+)\s*元\s*([\d.]+)\s*元[\s\S]{0,24}?缓存未命中[\s\S]{0,20}?空闲时段\s*([\d.]+)\s*元\s*([\d.]+)\s*元\s*高峰时段\s*([\d.]+)\s*元\s*([\d.]+)\s*元[\s\S]{0,20}?百万tokens输出[\s\S]{0,20}?空闲时段\s*([\d.]+)\s*元\s*([\d.]+)\s*元\s*高峰时段\s*([\d.]+)\s*元\s*([\d.]+)\s*元/
    const m = text.match(re)
    if (!m) return { ok: false, error: '定价页结构变了：找不到价格表' }

    const nums = m.slice(1, 13).map(Number)
    if (nums.some((n) => !Number.isFinite(n))) return { ok: false, error: '价格解析出了非数字' }

    const models = {}
    for (let i = 0; i < names.length; i++) {
      models[names[i]] = {
        idle: { cache: nums[i], input: nums[4 + i], output: nums[8 + i] },
        busy: { cache: nums[2 + i], input: nums[6 + i], output: nums[10 + i] },
      }
    }

    // 忙时：北京时间周一至周五 9:00-12:00、14:00-18:00
    const peakRule = {
      tzOffsetHours: 8,
      windows: [
        { days: [1, 2, 3, 4, 5], from: '09:00', to: '12:00' },
        { days: [1, 2, 3, 4, 5], from: '14:00', to: '18:00' },
      ],
    }

    return { ok: true, source: DEEPSEEK_PRICING_URL, fetchedAt: new Date().toISOString(), peakRule, models }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

/**
 * OpenRouter：官方 models 接口自带定价，单位是「美元 / token」，乘 1e6 换成每百万。
 * 模型 id 形如 `deepseek/deepseek-v4-flash`，这里保留全名。
 */
async function fetchOpenRouterPricing() {
  try {
    const raw = await getText(OPENROUTER_MODELS_URL)
    const body = JSON.parse(raw)
    const list = (body && body.data) || []
    const models = {}
    const perM = (v) => Math.round(Number(v) * 1e6 * 1e4) / 1e4
    for (const item of list) {
      const id = item && item.id
      const p = item && item.pricing
      if (!id || !p) continue
      const prompt = Number(p.prompt)
      const completion = Number(p.completion)
      if (!Number.isFinite(prompt) || !Number.isFinite(completion)) continue
      const cache = Number(p.input_cache_read)
      models[id] = {
        busy: { input: perM(prompt), output: perM(completion), cache: Number.isFinite(cache) ? perM(cache) : perM(prompt) },
        idle: { input: perM(prompt), output: perM(completion), cache: Number.isFinite(cache) ? perM(cache) : perM(prompt) },
      }
    }
    if (!Object.keys(models).length) return { ok: false, error: 'models 接口里没有可用的价格' }
    return {
      ok: true,
      source: OPENROUTER_MODELS_URL,
      fetchedAt: new Date().toISOString(),
      currency: 'USD',
      models,
    }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

/* ── 第三方兜底：LiteLLM 的价格库 ──────────────────────── */

function litellmCacheFile() {
  try {
    const snapshot = require('./snapshot.js')
    return path.join(snapshot.dataRoot(), 'litellm-prices.json')
  } catch {
    return null
  }
}

function readLitellmCache() {
  const file = litellmCacheFile()
  if (!file) return null
  try {
    const st = fs.statSync(file)
    const stale = Date.now() - st.mtimeMs > LITELLM_CACHE_TTL_MS
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { data, stale }
  } catch {
    return null
  }
}

function writeLitellmCache(payload) {
  const file = litellmCacheFile()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(payload), 'utf8')
  } catch {
    /* 写不进缓存不影响本次查询 */
  }
}

/**
 * LiteLLM 的 model_prices_and_context_window.json 有五兆多、七千多条，
 * 所以拉一次裁一遍存本地，一天内不再拉。
 */
async function fetchLitellmPricing({ force = false } = {}) {
  const cached = readLitellmCache()
  if (!force && cached && !cached.stale) return { ok: true, ...cached.data, cached: true }

  try {
    const raw = await getText(LITELLM_PRICING_URL, 40000)
    const body = JSON.parse(raw)
    const models = {}
    const perM = (v) => Math.round(Number(v) * 1e6 * 1e4) / 1e4
    for (const [id, v] of Object.entries(body)) {
      if (!v || typeof v !== 'object') continue
      const inCost = Number(v.input_cost_per_token)
      const outCost = Number(v.output_cost_per_token)
      if (!Number.isFinite(inCost) || !Number.isFinite(outCost)) continue
      const cacheCost = Number(v.cache_read_input_token_cost)
      models[id] = {
        input: perM(inCost),
        output: perM(outCost),
        cache: Number.isFinite(cacheCost) ? perM(cacheCost) : perM(inCost),
      }
    }
    if (!Object.keys(models).length) return { ok: false, error: 'LiteLLM 价格库解析出来是空的' }
    const payload = { source: LITELLM_PRICING_URL, currency: 'USD', fetchedAt: new Date().toISOString(), models }
    writeLitellmCache(payload)
    return { ok: true, ...payload }
  } catch (err) {
    // 拉不到但有旧缓存就先接着用，总比没有强
    if (cached && cached.data) return { ok: true, ...cached.data, stale: true }
    return { ok: false, error: String((err && err.message) || err) }
  }
}

/** 同一模型的多个报价只有完全一致时才敢用，否则一律判为「找不到」 */
function uniqueOrNull(list) {
  if (!list.length) return null
  const shapes = new Set()
  for (const p of list) {
    const key = p.busy
      ? [p.busy.input, p.busy.output, p.busy.cache, p.idle.input, p.idle.output, p.idle.cache].join('|')
      : [p.input, p.output, p.cache].join('|')
    shapes.add(key)
  }
  return shapes.size === 1 ? list[0] : null
}

/**
 * 在价格表里找模型：精确 → 不分大小写 → 带厂商前缀 → 只看末段。
 * 末段匹配最容易撞车（几十家都在卖同一个模型、价不一样），
 * 所以候选价只要不统一就返回 null —— 宁可让用户手填，也不给一个错价。
 */
function pickModel(models, modelName, vendor) {
  if (!models) return null
  const target = String(modelName || '').toLowerCase()
  if (!target) return null
  if (models[target]) return models[target]

  const exact = []
  for (const [id, price] of Object.entries(models)) {
    if (id.toLowerCase() === target) exact.push(price)
  }
  if (exact.length) return uniqueOrNull(exact)

  if (vendor) {
    const prefix = String(vendor).toLowerCase() + '/'
    const prefixed = []
    for (const [id, price] of Object.entries(models)) {
      const low = id.toLowerCase()
      if (low.startsWith(prefix) && low.split('/').pop() === target) prefixed.push(price)
    }
    if (prefixed.length) return uniqueOrNull(prefixed)
  }

  const tails = []
  for (const [id, price] of Object.entries(models)) {
    const tail = id.split('/').pop()
    if (tail && tail.toLowerCase() === target) tails.push(price)
  }
  return uniqueOrNull(tails)
}

/* ── 三级调度 ─────────────────────────────────────────── */

/**
 * 阿里云百炼：每个模型有独立定价页，地址按模型名拼（点换横杠）。
 * 取「华北2（北京）」那一档，单位是元 / 百万 token。
 */
async function fetchAliyunModelPricing(modelName) {
  const slug = String(modelName || '')
    .toLowerCase()
    .replace(/\./g, '-')
    .replace(/\//g, '-')
  if (!slug) return { ok: false, error: '模型名是空的' }
  const url = ALIYUN_MODEL_PAGE + slug + '.md'
  try {
    const raw = await getText(url)
    const text = htmlToText(raw)

    const re =
      /输入（闲时）[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,24}?输入（忙时）[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,24}?输出（闲时）[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,24}?输出（忙时）[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,30}?输入（缓存命中，闲时）[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,30}?输入（缓存命中，忙时）[\s\S]{0,24}?([\d.]+)/
    const m = text.match(re)

    // qwen 系没有忙闲之分，价格表就是「输入 / 输出 / 输入（缓存命中）」三行
    const flatRe =
      /计费项[\s\S]{0,80}?输入[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,24}?输出[\s\S]{0,24}?([\d.]+)[\s\S]{0,24}?每百万tokens[\s\S]{0,30}?输入（缓存命中）[\s\S]{0,24}?([\d.]+)/
    const flat = m ? null : text.match(flatRe)

    if (!m && !flat) return { ok: false, error: '模型页里没找到价格表（可能这个模型没有独立页）' }

    if (m) {
      const nums = m.slice(1, 7).map(Number)
      if (nums.some((n) => !Number.isFinite(n))) return { ok: false, error: '价格解析出了非数字' }
      return {
        ok: true,
        source: url,
        fetchedAt: new Date().toISOString(),
        currency: 'CNY',
        model: modelName,
        idle: { input: nums[0], output: nums[2], cache: nums[4] },
        busy: { input: nums[1], output: nums[3], cache: nums[5] },
        // 百炼：UTC+8 的 22:00 到次日 08:00 是闲时，其余是忙时
        peakRule: {
          tzOffsetHours: 8,
          windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '08:00', to: '22:00' }],
        },
      }
    }

    const flatNums = flat.slice(1, 4).map(Number)
    if (flatNums.some((n) => !Number.isFinite(n))) return { ok: false, error: '价格解析出了非数字' }
    const same = { input: flatNums[0], output: flatNums[1], cache: flatNums[2] }
    return {
      ok: true,
      source: url,
      fetchedAt: new Date().toISOString(),
      currency: 'CNY',
      model: modelName,
      idle: { ...same },
      busy: { ...same },
      // 这个模型不分区，所以没有忙闲规则
      peakRule: null,
    }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

function officialLoader(vendor) {
  if (vendor === 'deepseek') return fetchDeepSeekPricing
  if (vendor === 'openrouter') return fetchOpenRouterPricing
  return null
}

/**
 * 给「某个账本 provider 的某个模型」查价。
 * 返回 { ok:true, busy, idle, currency, source, fetchedAt, via } 或 { ok:false, error }
 */
async function priceFor(providerName, modelName) {
  const attempts = []
  const providers = balance.dshProviders()
  const own = providers[providerName] || {}

  // 一、按 API 来源认厂商
  const byProvider = balance.vendorByBase(String(own.baseURL || '')) || balance.vendorByName(providerName)
  if (byProvider) attempts.push({ vendor: byProvider, via: 'provider' })

  // 二、按模型名认厂商
  const byModel = balance.vendorByName(modelName)
  if (byModel && byModel !== byProvider) attempts.push({ vendor: byModel, via: 'model' })

  for (const attempt of attempts) {
    // 阿里云是按模型单独抓页面，跟别家「一张总表」不一样
    if (attempt.vendor === 'aliyun') {
      const aliyunPrice = await fetchAliyunModelPricing(modelName)
      if (!aliyunPrice.ok) continue
      return {
        ok: true,
        vendor: 'aliyun',
        via: attempt.via,
        model: modelName,
        busy: aliyunPrice.busy,
        idle: aliyunPrice.idle,
        currency: aliyunPrice.currency,
        peakRule: aliyunPrice.peakRule,
        source: aliyunPrice.source,
        fetchedAt: aliyunPrice.fetchedAt,
      }
    }

    const loader = officialLoader(attempt.vendor)
    if (!loader) continue
    const fetched = await loader()
    if (!fetched.ok) continue
    const price = pickModel(fetched.models, modelName, attempt.vendor)
    if (!price) continue
    return {
      ok: true,
      vendor: attempt.vendor,
      via: attempt.via,
      model: modelName,
      busy: price.busy,
      idle: price.idle,
      currency: fetched.currency || 'CNY',
      peakRule: fetched.peakRule || null,
      source: fetched.source,
      fetchedAt: fetched.fetchedAt,
    }
  }

  // 三、第三方兜底
  const third = await fetchLitellmPricing()
  if (third.ok) {
    const hit = pickModel(third.models, modelName, byModel || byProvider)
    if (hit) {
      const flat = { input: hit.input, output: hit.output, cache: hit.cache }
      return {
        ok: true,
        vendor: 'third-party',
        via: 'litellm',
        model: modelName,
        busy: flat,
        idle: flat,
        currency: third.currency || 'USD',
        peakRule: null,
        source: third.source,
        fetchedAt: third.fetchedAt,
        note: '价格来自 LiteLLM 社区库，不是官方页，可能有延迟',
      }
    }
  }

  return {
    ok: false,
    error: '官方和第三方都没查到「' + modelName + '」的价格，自己填吧',
    triedProviders: attempts.map((a) => a.vendor),
  }
}

module.exports = {
  fetchDeepSeekPricing,
  fetchOpenRouterPricing,
  fetchLitellmPricing,
  priceFor,
}