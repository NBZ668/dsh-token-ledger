/**
 * Host half: live ledger recording + three `/api` routes.
 *
 * Every route registers the FULL path below the channel — `/api/token-ledger/...` —
 * because `assertFetchRoute` measures `route.path` against the `/api` prefix and the
 * dispatch table is keyed by the request's whole pathname. A shorter path registers
 * nothing and every request falls through to the 404.
 *
 * Nothing in this module may throw at load time: a plugin whose module evaluation
 * throws is silently unmounted, taking the sidebar icon with it. Library loading
 * therefore happens lazily inside `apply`, and every subscription is guarded.
 *
 *  - GET  /api/token-ledger/snapshot  ledger snapshot for the panel
 *  - POST /api/token-ledger/balance   record a balance anchor
 *  - POST /api/token-ledger/price     add one model price to pricing.json
 *  - session/event                    live recording from assistant messages
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

export const inject = ['connection']

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 不叫 require：某些加载环境会在包裹作用域里注入同名变量，重复声明会让模块直接解析失败
const nodeRequire = createRequire(import.meta.url)

/**
 * lib 的位置随安装布局变化：
 *  - 开发时仓库根有 lib/，插件在 plugin/ 子目录 → ../lib
 *  - 发布后 lib 打进包根 → ./lib
 * 延迟到 apply 里加载，加载失败也不影响模块本身。
 */
let cachedLibs
function libs() {
  if (cachedLibs) return cachedLibs
  const load = (name) => {
    for (const candidate of [path.join(HERE, 'lib', name), path.join(HERE, '..', 'lib', name)]) {
      if (fs.existsSync(candidate)) return nodeRequire(candidate)
    }
    throw new Error('token-ledger: cannot find lib/' + name)
  }
  cachedLibs = {
    snapshot: load('snapshot.js'),
    calibrate: load('calibrate.js'),
    pricing: load('pricing.js'),
    ledger: load('ledger.js'),
    calc: load('calc.js'),
    aliyun: load('aliyun.js'),
    balance: load('balance.js'),
    pricingFetch: load('pricingFetch.js'),
  }
  return cachedLibs
}

/** 加载探针：插件挂没挂上，看这个文件最快 */
function note(message) {
  try {
    let dir
    try {
      dir = libs().snapshot.dataRoot()
    } catch (err) {
      dir = path.join(HERE, '..', 'data')
    }
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'plugin-load.log'), `[${new Date().toISOString()}] ${message}\n`)
  } catch (err) {
    /* 探针不能反过来拖垮插件 */
  }
}

// 价目文件：装好后包里有 pricing.json（prepack 从仓库根复制），开发时在上一级
function resolvePricingFile() {
  if (process.env.TOKEN_LEDGER_PRICING) return process.env.TOKEN_LEDGER_PRICING
  const packed = path.join(HERE, 'pricing.json')
  if (fs.existsSync(packed)) return packed
  return path.join(HERE, '..', 'pricing.json')
}

const PRICING_FILE = resolvePricingFile()

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const MAX_BODY = 16 * 1024
const MAX_PRICE = 10000
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/

function json(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS })
}

async function readJson(request) {
  const raw = await request.text()
  if (raw.length > MAX_BODY) return { error: '请求体太大' }
  try {
    const parsed = JSON.parse(raw || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: '请求体必须是 JSON 对象' }
    return { body: parsed }
  } catch (err) {
    return { error: 'JSON 解析失败' }
  }
}

function priceOf(value, field) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return { error: `${field} 必须是正数` }
  if (n > MAX_PRICE) return { error: `${field} 超过 ${MAX_PRICE}，多半写错了` }
  return { value: n }
}

/** 读现有价目原文；文件缺失或损坏时退回内置价目，绝不覆盖坏文件 */
function readPricingDocument() {
  try {
    const raw = fs.readFileSync(PRICING_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && parsed.providers) return { doc: parsed, fromFile: true }
    return { doc: structuredClone(libs().pricing.BUILTIN_PRICING), fromFile: false }
  } catch (err) {
    return { doc: structuredClone(libs().pricing.BUILTIN_PRICING), fromFile: false }
  }
}

/** 哪个 provider 在价目里声明了 balanceSource —— 显式指定走哪家的余额接口 */
function balanceSourceOf(providerName) {
  const { doc } = readPricingDocument()
  const spec = doc && doc.providers && doc.providers[providerName]
  if (spec && typeof spec.balanceSource === 'string') return spec.balanceSource
  return null
}

/**
 * 给快照里的每个 provider 挂上 live 余额。
 * 认不出厂商的（中转站）就不挂 —— 面板上干脆不出现，比挂一行红字干净。
 */
/** apply 时记下的上下文，凭据服务要用 */
let pluginCtx = null

/** 取密钥：先问 DSH 的凭据服务（用户在设置页里配的），拿不到再退回环境变量 */
async function resolveKey(name) {
  try {
    const creds = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('credentials') : null
    if (creds && typeof creds.resolve === 'function') {
      const hit = await creds.resolve(name)
      if (hit && hit.value) return hit.value
    }
  } catch {
    /* 凭据服务不可用就走下面的兜底 */
  }
  return libs().balance.defaultResolveKey(name)
}

async function attachLiveBalances(snap, force = false) {
  const providers = (snap && snap.providers) || []

  // 顺带把每个 provider 可选的模型 id 带上，面板「添加模型」用它做下拉
  snap.modelCatalog = {}
  for (const p of providers) {
    try {
      snap.modelCatalog[p.provider] = libs().balance.modelsFor(p.provider)
    } catch {
      snap.modelCatalog[p.provider] = []
    }
  }

  await Promise.all(
    providers.map(async (p) => {
      try {
        const source = balanceSourceOf(p.provider) || p.provider
        const result = await libs().balance.balanceOf(source, { force, resolveKey })
        if (!result || result.unresolved) return
        result.provider = p.provider
        p.live = result
      } catch (err) {
        p.live = {
          ok: false,
          provider: p.provider,
          error: '查余额出错',
          hint: '详细报错见 detail',
          detail: String((err && err.message) || err),
        }
      }
    }),
  )
}

function writePricingDocument(doc) {
  const tmp = `${PRICING_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, PRICING_FILE)
}

/** 去重指纹：fork / 重放会带来同一批 usage，按内容而不是会话 id 判重 */
function fingerprintOf(record) {
  return [record.provider, record.t, record.model, record.in, record.out, record.cache].join('|')
}

/**
 * 价目缓存：记账回调里每笔都读一次文件是浪费。
 * 60 秒 TTL —— 手改 pricing.json 后最多一分钟生效；加模型成功会立刻清掉。
 */
let pricingCache = null
let pricingCachedAt = 0
const PRICING_TTL_MS = 60_000

function pricingNow() {
  const now = Date.now()
  if (pricingCache !== null && now - pricingCachedAt < PRICING_TTL_MS) return pricingCache
  pricingCache = libs().pricing.loadPricing(PRICING_FILE)
  pricingCachedAt = now
  return pricingCache
}

function registerLiveRecording(ctx) {
  const { calc, ledger, snapshot } = libs()

  // 回调只做纯计算 + 入队；落盘统一挪到 setImmediate 里批量做
  const queue = []
  const seen = new Set()
  let scheduled = false
  let firstHit = false

  const flush = () => {
    scheduled = false
    const batch = queue.splice(0, queue.length)
    if (batch.length === 0) return

    // 按 provider + 月份分组，一次写入一个文件
    const groups = new Map()
    for (const record of batch) {
      const key = record.provider + '|' + ledger.monthKey(record.t)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(record)
    }

    for (const records of groups.values()) {
      try {
        const book = new ledger.Ledger(snapshot.providerDir(records[0].provider))
        const existing = book.readMonth(ledger.monthKey(records[0].t))
        const fingerprints = new Set(existing.map(fingerprintOf))
        const fresh = []
        for (const record of records) {
          const fingerprint = fingerprintOf(record)
          if (fingerprints.has(fingerprint)) continue
          fingerprints.add(fingerprint)
          fresh.push(record)
        }
        if (fresh.length > 0) book.appendMany(fresh)
      } catch (err) {
        note('flush failed: ' + String((err && err.stack) || err))
      }
    }
  }

  const handler = (session, event) => {
    try {
      if (!firstHit) {
        firstHit = true
        note(`first session/event hit type=${event && event.type}`)
      }
      if (!event || event.type !== 'assistant/message') return

      const record = calc.recordFromEvent(event, session && session.id, pricingNow())
      if (!record || !record.provider) return

      const fingerprint = fingerprintOf(record)
      if (seen.has(fingerprint)) return
      seen.add(fingerprint)
      if (seen.size > 5000) seen.clear()

      queue.push(record)
      if (!scheduled) {
        scheduled = true
        setImmediate(flush)
      }
    } catch (err) {
      note('record failed: ' + String((err && err.stack) || err))
    }
  }

  // session/event 是 DSH 的会话事件 feed，官方多个包都用这个写法订阅
  ctx.effect(() => {
    try {
      return ctx.on('session/event', handler)
    } catch (err) {
      note('subscribe failed: ' + String((err && err.message) || err))
      return undefined
    }
  }, 'token-ledger: live recording')
}

function registerRoutes(ctx) {
  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: '/api/token-ledger/snapshot',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const snap = libs().snapshot.buildSnapshot({ pricingFile: PRICING_FILE })
          // 顺手补一次阿里云真实余额（券 + 现金）。查不到只标红，不挡快照
          if (request.method !== 'HEAD') {
            // ?force=1 绕过余额缓存，用于面板上那个手动刷新的圈圈
            let force = false
            try {
              force = new URL(request.url).searchParams.get('force') === '1'
            } catch {
              /* url 解析不了就当不强制 */
            }
            await attachLiveBalances(snap, force)
          }
          const body = JSON.stringify(snap)
          return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: JSON_HEADERS })
        } catch (err) {
          return json(500, { error: String((err && err.message) || err) })
        }
      },
    })
    return () => { void dispose() }
  }, 'token-ledger: snapshot route')

  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: '/api/token-ledger/balance',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const { snapshot, calibrate } = libs()
        const { body, error } = await readJson(request)
        if (error) return json(400, { error })

        const provider = String(body.provider || '').trim()
        const yuan = Number(body.yuan)
        if (!provider) return json(400, { error: 'provider 不能为空' })
        if (!Number.isFinite(yuan) || yuan < 0) return json(400, { error: '余额必须是非负数' })
        if (yuan > 1e7) return json(400, { error: '余额超过一千万，多半写错了' })

        const dir = snapshot.providerDir(provider)
        if (!fs.existsSync(dir)) return json(404, { error: '没有这本账：' + provider })

        try {
          const state = calibrate.loadState(dir)
          state.provider = provider
          const item = calibrate.addAnchor(state, Date.now(), Math.round(yuan * 1e9), '面板设置')
          calibrate.saveState(dir, state)
          return json(200, { ok: true, provider, balanceYuan: item.balanceNano / 1e9 })
        } catch (err) {
          return json(500, { error: String((err && err.message) || err) })
        }
      },
    })
    return () => { void dispose() }
  }, 'token-ledger: balance route')

  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: '/api/token-ledger/price',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const { body, error } = await readJson(request)
        if (error) return json(400, { error })

        const provider = String(body.provider || '').trim()
        const model = String(body.model || '').trim()
        if (!provider) return json(400, { error: 'provider 不能为空' })
        if (!model) return json(400, { error: '模型名不能为空' })
        if (!MODEL_PATTERN.test(model)) {
          return json(400, { error: '模型名只能用字母、数字、点、下划线、冒号、斜杠和连字符，且不超过 80 个字符' })
        }

        const input = priceOf(body.input, '输入价')
        if (input.error) return json(400, { error: input.error })
        const output = priceOf(body.output, '输出价')
        if (output.error) return json(400, { error: output.error })
        const cache = priceOf(body.cache, '缓存价')
        if (cache.error) return json(400, { error: cache.error })

        const { doc } = readPricingDocument()
        if (!doc.providers || typeof doc.providers !== 'object' || !doc.providers[provider]) {
          return json(400, { error: '没有这个 provider：' + provider })
        }

        // 先造新文档并在内存里整体校验，任何一条不合法都原样返回，不落盘
        const next = structuredClone(doc)
        const price = { input: input.value, output: output.value, cache: cache.value }
        next.providers[provider].models = next.providers[provider].models || {}
        if (next.providers[provider].models[model]) {
          return json(409, { error: '这个模型已经有价钱了：' + model })
        }
        next.providers[provider].models[model] = { busy: { ...price }, idle: { ...price } }
        next.updated = new Date().toISOString().slice(0, 10)

        try {
          libs().pricing.validatePricing(next)
        } catch (err) {
          return json(400, { error: '价目校验失败：' + String((err && err.message) || err) })
        }

        try {
          writePricingDocument(next)
        } catch (err) {
          return json(500, { error: '写 pricing.json 失败：' + String((err && err.message) || err) })
        }

        // 价目变了，让记账立即用上新价
        pricingCache = null
        pricingCachedAt = 0

        return json(200, { ok: true, provider, model, price })
      },
    })
    return () => { void dispose() }
  }, 'token-ledger: price route')

  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: '/api/token-ledger/fetch-price',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const { body, error } = await readJson(request)
        if (error) return json(400, { error })
        const provider = String(body.provider || '').trim()
        const model = String(body.model || '').trim()
        if (!provider) return json(400, { error: 'provider 不能为空' })
        if (!model) return json(400, { error: '模型名不能为空' })
        try {
          const result = await libs().pricingFetch.priceFor(provider, model)
          return json(200, result)
        } catch (err) {
          return json(500, { error: String((err && err.message) || err) })
        }
      },
    })
    return () => { void dispose() }
  }, 'token-ledger: fetch-price route')
}

export function apply(ctx) {
  pluginCtx = ctx
  // apply 抛错会让整个插件被静默卸载（侧边栏图标一起消失），所以每一段各自兜底
  try {
    note('apply start data=' + libs().snapshot.dataRoot())
  } catch (err) {
    note('apply start (dataRoot unavailable: ' + String((err && err.message) || err) + ')')
  }

  try {
    registerLiveRecording(ctx)
  } catch (err) {
    note('live recording failed: ' + String((err && err.stack) || err))
  }

  try {
    registerRoutes(ctx)
  } catch (err) {
    note('routes failed: ' + String((err && err.stack) || err))
  }

  // 桌面版页面没有 HTTP origin，/api 的 cookie 认证也不一定带得上。
  // 兜底：页面生成时把快照注成 global 初值，面板打开就有数，不等网络。
  try {
    ctx.on('webserver/index-inject', (table) => {
      try {
        table.push({
          kind: 'global',
          name: '__TOKEN_LEDGER_BOOT__',
          value: libs().snapshot.buildSnapshot({ pricingFile: PRICING_FILE }),
        })
      } catch (err) {
        // 账本尚未建好也不该挡住首页
      }
    })
  } catch (err) {
    note('index-inject failed: ' + String((err && err.message) || err))
  }

  note('apply done')
}