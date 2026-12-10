/**
 * 价格路由自测：用临时 pricing.json，不碰真实账本。
 * 跑法：node test/price-route.test.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const TMP = path.join(HERE, 'tmp-pricing.json')

fs.copyFileSync(path.join(ROOT, 'pricing.json'), TMP)
process.env.TOKEN_LEDGER_PRICING = TMP

const { apply } = await import('../plugin/index.js')

const routes = []
const ctx = {
  on: () => {},
  effect: (fn) => { fn() },
  connection: {
    fetch: {
      register: (route) => {
        routes.push(route)
        return async () => {}
      },
    },
  },
}

apply(ctx)

const priceRoute = routes.find((r) => r.path === '/api/token-ledger/price')
const balanceRoute = routes.find((r) => r.path === '/api/token-ledger/balance')
const snapshotRoute = routes.find((r) => r.path === '/api/token-ledger/snapshot')

let failed = 0
function check(name, cond, detail) {
  if (cond) {
    console.log('  ok   ' + name)
  } else {
    failed += 1
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''))
  }
}

async function post(route, body) {
  const res = await route.fetch(new Request('http://127.0.0.1/api/token-ledger/price', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: res.status, data: await res.json().catch(() => ({})) }
}

console.log('routes:')
check('三个路由都注册了', routes.length === 3, 'got ' + routes.length)
check('price 路径带 /api', priceRoute && priceRoute.path === '/api/token-ledger/price')
check('balance 路径带 /api', balanceRoute && balanceRoute.path === '/api/token-ledger/balance')
check('snapshot 路径带 /api', snapshotRoute && snapshotRoute.path === '/api/token-ledger/snapshot')

console.log('校验:')
let r = await post(priceRoute, { provider: 'deepseek-account', model: '', input: 2, output: 8, cache: 0.04 })
check('空模型名拒绝', r.status === 400 && /模型名/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'x', input: 0, output: 8, cache: 0.04 })
check('输入价 0 拒绝', r.status === 400 && /输入价/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'x', input: 2, output: -1, cache: 0.04 })
check('输出价负数拒绝', r.status === 400 && /输出价/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'x', input: 2, output: 8, cache: 0 })
check('缓存价 0 拒绝', r.status === 400 && /缓存价/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'x', input: 2, output: 8, cache: 0.04 })
check('正常添加成功', r.status === 200 && r.data.ok === true, JSON.stringify(r))

const after = JSON.parse(fs.readFileSync(TMP, 'utf8'))
check('落到对应 provider 下', !!after.providers['deepseek-account'].models.x)
check('忙闲两档都写了', after.providers['deepseek-account'].models.x.busy.input === 2
  && after.providers['deepseek-account'].models.x.idle.cache === 0.04)

r = await post(priceRoute, { provider: 'deepseek-account', model: 'x', input: 2, output: 8, cache: 0.04 })
check('重复模型拒绝', r.status === 409, JSON.stringify(r))

r = await post(priceRoute, { provider: 'no-such-provider', model: 'y', input: 2, output: 8, cache: 0.04 })
check('不存在的 provider 拒绝', r.status === 400 && /provider/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'bad name!', input: 2, output: 8, cache: 0.04 })
check('非法字符拒绝', r.status === 400 && /模型名/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'y', input: 'abc', output: 8, cache: 0.04 })
check('非数字拒绝', r.status === 400 && /输入价/.test(r.data.error), JSON.stringify(r))

r = await post(priceRoute, { provider: 'deepseek-account', model: 'y', input: 999999, output: 8, cache: 0.04 })
check('离谱价格拒绝', r.status === 400 && /写错/.test(r.data.error), JSON.stringify(r))

const beforeCount = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'pricing.json'), 'utf8'))
  .providers['deepseek-account'].models).length
const nowCount = Object.keys(after.providers['deepseek-account'].models).length
check('只有成功那一次落盘', nowCount === beforeCount + 1, `${beforeCount} -> ${nowCount}`)

fs.rmSync(TMP, { force: true })
console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1