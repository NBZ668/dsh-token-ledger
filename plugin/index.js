/**
 * Host half: ledger data routes on the shared `/api` channel.
 *
 * Every route registers the FULL path below the channel — `/api/token-ledger/...` —
 * because `assertFetchRoute` measures `route.path` against the `/api` prefix and the
 * dispatch table is keyed by the request's whole pathname. A shorter path registers
 * nothing and every request falls through to the 404.
 *
 *  - GET  /api/token-ledger/snapshot  ledger snapshot for the panel
 *  - POST /api/token-ledger/balance   record a balance anchor
 *  - POST /api/token-ledger/price     add one model price to pricing.json
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

export const inject = ['connection']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

/**
 * lib 的位置随安装布局变化：
 *  - 开发时仓库根有 lib/，插件在 plugin/ 子目录 → ../lib
 *  - 发布后 lib 打进包根 → ./lib
 * 静态 import 只能写死一个，所以运行时按存在性挑。
 */
function loadLib(name) {
  for (const candidate of [path.join(HERE, 'lib', name), path.join(HERE, '..', 'lib', name)]) {
    if (fs.existsSync(candidate)) return require(candidate)
  }
  throw new Error('token-ledger: cannot find lib/' + name)
}

const { buildSnapshot, providerDir } = loadLib('snapshot.js')
const { loadState, saveState, addAnchor } = loadLib('calibrate.js')
const { validatePricing, BUILTIN_PRICING } = loadLib('pricing.js')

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
    return { doc: structuredClone(BUILTIN_PRICING), fromFile: false }
  } catch (err) {
    return { doc: structuredClone(BUILTIN_PRICING), fromFile: false }
  }
}

function writePricingDocument(doc) {
  const tmp = `${PRICING_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, PRICING_FILE)
}

export function apply(ctx) {
  // 桌面版页面没有 HTTP origin，/api 的 cookie 认证也不一定带得上。
  // 兜底：页面生成时把快照注成 global 初值，面板打开就有数，不等网络。
  ctx.on('webserver/index-inject', (table) => {
    try {
      table.push({ kind: 'global', name: '__TOKEN_LEDGER_BOOT__', value: buildSnapshot({ pricingFile: PRICING_FILE }) })
    } catch (e) {
      // 账本尚未建好也不该挡住首页
    }
  })

  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: '/api/token-ledger/snapshot',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = JSON.stringify(buildSnapshot({ pricingFile: PRICING_FILE }))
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
        const { body, error } = await readJson(request)
        if (error) return json(400, { error })

        const provider = String(body.provider || '').trim()
        const yuan = Number(body.yuan)
        if (!provider) return json(400, { error: 'provider 不能为空' })
        if (!Number.isFinite(yuan) || yuan < 0) return json(400, { error: '余额必须是非负数' })
        if (yuan > 1e7) return json(400, { error: '余额超过一千万，多半写错了' })

        const dir = providerDir(provider)
        if (!fs.existsSync(dir)) return json(404, { error: '没有这本账：' + provider })

        try {
          const state = loadState(dir)
          state.provider = provider
          const item = addAnchor(state, Date.now(), Math.round(yuan * 1e9), '面板设置')
          saveState(dir, state)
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
          validatePricing(next)
        } catch (err) {
          return json(400, { error: '价目校验失败：' + String((err && err.message) || err) })
        }

        try {
          writePricingDocument(next)
        } catch (err) {
          return json(500, { error: '写 pricing.json 失败：' + String((err && err.message) || err) })
        }

        return json(200, { ok: true, provider, model, price })
      },
    })
    return () => { void dispose() }
  }, 'token-ledger: price route')
}