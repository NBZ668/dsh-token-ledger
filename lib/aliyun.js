/**
 * 阿里云余额现查：查代金券余额 + 现金余额，供账本的「自动锚点」用。
 *
 * 凭证两条路，按优先级：
 *  1. 长期 RAM AccessKey —— 环境变量 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET。
 *     进程环境里没有就去读 HKCU\Environment（用户 setx 之后不用重启 DSH）。
 *     权限只需要 AliyunBSSReadOnlyAccess。这条不会过期，是主路。
 *  2. bailian CLI 的 OAuth 登录态里的 STS（~/.bailian/oauth/*.json 的 session.sts）。
 *     只活几十分钟，实测敲 bl 也不会续（它自己有别的活法，但不写回文件）。
 *     所以这条只当备胎：能查就查，查不到就让上层标红，绝不拖累账本主流程。
 *
 * 查询本身走 BSS OpenAPI（business.aliyuncs.com，RPC 风格 HMAC-SHA1）：
 *  - QueryCashCoupons  只累加 Status === "Available" 的 Balance
 *  - QueryAccountBalance  现金
 */

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')

const BSS_ENDPOINT = 'https://business.aliyuncs.com/'
const BSS_VERSION = '2017-12-14'
const CACHE_MS = 5 * 60 * 1000
const REFRESH_AHEAD_MS = 90 * 1000

let cached = null // { at, value }

function oauthDir() {
  if (process.env.BAILIAN_OAUTH_DIR) return process.env.BAILIAN_OAUTH_DIR
  return path.join(os.homedir(), '.bailian', 'oauth')
}

function percentEncode(str) {
  return encodeURIComponent(String(str))
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
}

/** 进程环境读不到时，直接问注册表：用户 setx 完不必重启 DSH */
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
  const fromProcess = String(process.env[name] || '').trim()
  if (fromProcess) return fromProcess
  return envFromRegistry(name)
}

/** 取目录里最新的那份 OAuth 凭据；多份时按修改时间挑最近一次登录的 */
function findOAuthFile() {
  const dir = oauthDir()
  let names
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    return { error: '读不到 ' + dir + '，也没配 AccessKey' }
  }
  if (!names.length) return { error: dir + ' 里没有凭据文件，也没配 AccessKey' }
  let best = null
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const st = fs.statSync(file)
      if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs }
    } catch {
      /* 单个文件读不了就跳过 */
    }
  }
  return best ? { file: best.file } : { error: '凭据文件都读不了' }
}

function readSts() {
  const found = findOAuthFile()
  if (found.error) return { error: found.error }
  let doc
  try {
    doc = JSON.parse(fs.readFileSync(found.file, 'utf8'))
  } catch (err) {
    return { error: '凭据解析失败：' + String((err && err.message) || err) }
  }
  const sts = doc && doc.session && doc.session.sts
  if (!sts || !sts.accessKeyId || !sts.accessKeySecret || !sts.securityToken) {
    return { error: '凭据里没有 STS 字段，可能要用 bl auth login --oauth 重新授权' }
  }
  const raw = Number(sts.expiresAt)
  const expiresAt = raw > 1e12 ? raw : raw * 1000
  return { sts, expiresAt, file: found.file }
}

/**
 * 解析出一次调用可用的凭证。AK 优先，OAuth 的 STS 兜底。
 * 返回 { kind:'ak'|'sts', accessKeyId, accessKeySecret, securityToken?, expiresAt? } 或 { error }
 */
function resolveCredentials() {
  const akId = envValue('ALIBABA_CLOUD_ACCESS_KEY_ID')
  const akSecret = envValue('ALIBABA_CLOUD_ACCESS_KEY_SECRET')
  if (akId && akSecret) {
    return { kind: 'ak', accessKeyId: akId, accessKeySecret: akSecret }
  }

  const read = readSts()
  if (read.error) {
    return {
      error:
        '没配阿里云 AccessKey，也没找到 OAuth 凭据。' +
        '要么设 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET，要么跑一次 bl auth login --oauth',
    }
  }
  return {
    kind: 'sts',
    accessKeyId: read.sts.accessKeyId,
    accessKeySecret: read.sts.accessKeySecret,
    securityToken: read.sts.securityToken,
    expiresAt: read.expiresAt,
  }
}

function blBinary() {
  if (process.env.BAILIAN_CLI) return process.env.BAILIAN_CLI
  const home = os.homedir()
  const candidates = [
    path.join(home, 'AppData', 'Local', 'bailian-cli', 'bin', 'bl.exe'),
    path.join(home, 'AppData', 'Local', 'bailian-cli', 'bin', 'bl'),
    path.join(home, '.local', 'bin', 'bl'),
  ]
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* 继续找下一个 */
    }
  }
  return null
}

/**
 * 敲一下 bl 让它有机会换票。实测：它不会提前续、也不会把新 STS 写回文件，
 * 所以这步只能算「死马当活马医」，别指望它 —— 真正的解法是长期 AccessKey。
 */
function nudgeRefresh() {
  const bin = blBinary()
  if (!bin) return { ok: false, error: '找不到 bl 可执行文件（可用 BAILIAN_CLI 指定）' }
  try {
    const { execFileSync } = require('node:child_process')
    execFileSync(bin, ['workspace', 'list', '--quiet'], {
      timeout: 20000,
      stdio: 'ignore',
      windowsHide: true,
    })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

async function callBss(cred, action, params = {}) {
  const publicParams = {
    AccessKeyId: cred.accessKeyId,
    Action: action,
    Format: 'JSON',
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: BSS_VERSION,
  }
  if (cred.securityToken) publicParams.SecurityToken = cred.securityToken

  const all = { ...publicParams, ...params }
  const canonical = Object.keys(all)
    .sort()
    .map((k) => percentEncode(k) + '=' + percentEncode(all[k]))
    .join('&')
  const stringToSign = 'GET&' + percentEncode('/') + '&' + percentEncode(canonical)
  const signature = crypto
    .createHmac('sha1', cred.accessKeySecret + '&')
    .update(stringToSign)
    .digest('base64')
  const url = BSS_ENDPOINT + '?Signature=' + percentEncode(signature) + '&' + canonical

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal })
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new Error('阿里云返回的不是 JSON（HTTP ' + res.status + '）：' + text.slice(0, 120))
    }
    if (!res.ok) {
      throw new Error('阿里云接口报错（HTTP ' + res.status + '）：' + String((body && (body.Message || body.Code)) || ''))
    }
    if (body && body.Success === false) {
      throw new Error('阿里云接口报错：' + String(body.Message || body.Code || 'unknown'))
    }
    return body
  } finally {
    clearTimeout(timer)
  }
}

/** 代金券：只算状态 Available 的，其余（已用完/已过期）忽略 */
async function queryCoupons(cred) {
  const body = await callBss(cred, 'QueryCashCoupons', { EffectiveOrNot: 'true' })
  const list = (body && body.Data && body.Data.CashCoupon) || []
  let total = 0
  let count = 0
  const coupons = []
  for (const item of list) {
    if (item.Status !== 'Available') continue
    const balance = Number(item.Balance)
    if (!Number.isFinite(balance)) continue
    total += balance
    count += 1
    coupons.push({
      no: item.CashCouponNo,
      description: item.Description || '',
      balance: Math.round(balance * 100) / 100,
      nominal: Number(item.NominalValue) || 0,
      expiry: item.ExpiryTime || '',
    })
  }
  return { couponTotal: Math.round(total * 100) / 100, couponCount: count, coupons }
}

async function queryCash(cred) {
  const body = await callBss(cred, 'QueryAccountBalance')
  const data = (body && body.Data) || {}
  return {
    cashBalance: Number(data.AvailableAmount || 0),
    currency: data.Currency || 'CNY',
  }
}

function expired(expiresAt) {
  return !Number.isFinite(expiresAt) || expiresAt - Date.now() < REFRESH_AHEAD_MS
}

/** 把底层报错翻成人话：面板直接显示 error，鼠标悬停看 detail */
function friendly(message) {
  const m = String(message || '')
  if (/没配阿里云 AccessKey/.test(m)) {
    return { code: 'no-credentials', error: '还没配阿里云 AccessKey', hint: '设两个环境变量：ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET' }
  }
  if (/读不到|里没有凭据文件/.test(m)) {
    return { code: 'no-login', error: '既没有 AccessKey，也没找到 OAuth 凭据', hint: '配 AccessKey，或者跑一次 bl auth login --oauth' }
  }
  if (/没有 STS 字段/.test(m)) {
    return { code: 'no-sts', error: '凭据里没有 STS', hint: '重新跑 bl auth login --oauth，或者配 AccessKey' }
  }
  if (/凭据解析失败/.test(m)) {
    return { code: 'bad-credentials', error: '凭据文件读坏了', hint: '重新跑 bl auth login --oauth' }
  }
  if (/找不到 bl/.test(m)) {
    return { code: 'no-cli', error: '没装 bailian CLI', hint: '跑 irm https://bailian.aliyun.com/cli/install.ps1 | iex，或者配 AccessKey' }
  }
  if (/expired/i.test(m)) {
    return { code: 'expired', error: '临时凭证过期了', hint: '配长期 AccessKey 才能一劳永逸；否则得重新 bl auth login --oauth' }
  }
  if (/Forbidden|NoPermission|not authorized|没有权限/i.test(m)) {
    return { code: 'no-permission', error: '这把 AccessKey 没有账单权限', hint: '去 RAM 给它加 AliyunBSSReadOnlyAccess' }
  }
  if (/InvalidAccessKeyId|SignatureDoesNotMatch/i.test(m)) {
    return { code: 'bad-key', error: 'AccessKey 不对', hint: '检查环境变量是不是抄错了，或者这把 Key 已被禁用' }
  }
  if (/HTTP 4\d\d|阿里云接口报错/.test(m)) {
    return { code: 'api-error', error: '阿里云拒绝了这次查询', hint: '看下面的 detail' }
  }
  return { code: 'unknown', error: '查余额失败', hint: '详细报错见下面的 detail' }
}

function fail(message, extra = {}) {
  const f = friendly(message)
  return {
    ok: false,
    code: f.code,
    error: f.error,
    hint: f.hint,
    detail: String(message || ''),
    checkedAt: Date.now(),
    ...extra,
  }
}

async function fetchOnce(cred) {
  const [cash, coupon] = await Promise.all([queryCash(cred), queryCoupons(cred)])
  return {
    ok: true,
    source: cred.kind,
    cashBalance: cash.cashBalance,
    couponTotal: coupon.couponTotal,
    couponCount: coupon.couponCount,
    coupons: coupon.coupons,
    totalBalance: Math.round((cash.cashBalance + coupon.couponTotal) * 100) / 100,
    currency: cash.currency,
    expiresAt: cred.expiresAt,
    checkedAt: Date.now(),
  }
}

/**
 * 现查一次余额。带 5 分钟缓存，避免面板每刷一下就打一次阿里云。
 * 永不太抛：失败统一返回 { ok:false, code, error, hint, detail }。
 */
async function liveBalance({ force = false } = {}) {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.value

  const remember = (value) => {
    cached = { at: Date.now(), value }
    return value
  }

  let cred = resolveCredentials()
  if (cred.error) return remember(fail(cred.error))

  // 只有 STS 这条才需要担心过期
  if (cred.kind === 'sts' && expired(cred.expiresAt)) {
    nudgeRefresh()
    const again = resolveCredentials()
    if (again.error) return remember(fail(again.error))
    cred = again
  }

  try {
    return remember(await fetchOnce(cred))
  } catch (err) {
    const message = String((err && err.message) || err)
    // STS 过期时换一次再试；AK 这条路没有这个动作
    if (cred.kind === 'sts') {
      nudgeRefresh()
      const again = resolveCredentials()
      if (!again.error && again.kind === 'sts' && !expired(again.expiresAt)) {
        try {
          return remember(await fetchOnce(again))
        } catch (err2) {
          return remember(fail(String((err2 && err2.message) || err2), { source: 'sts' }))
        }
      }
    }
    return remember(fail(message, { source: cred.kind }))
  }
}

module.exports = {
  liveBalance,
  resolveCredentials,
  readSts,
  blBinary,
  nudgeRefresh,
  queryCoupons,
  queryCash,
  oauthDir,
}