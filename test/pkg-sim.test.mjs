/**
 * 模拟发布包布局：把 plugin + lib + pricing.json 拼成一个包根，
 * 验证 import 不断、路由注册、snapshot 能出（空数据也算通）。
 * 跑法：node test/pkg-sim.test.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const PKG = path.join(HERE, 'pkg-sim')

fs.rmSync(PKG, { recursive: true, force: true })
fs.mkdirSync(PKG, { recursive: true })

// 包根 = 插件文件 + lib/ + pricing.json（= npm 包里会有的东西）
for (const name of ['index.js', 'client.js', 'README.md', 'icon.svg', 'cordata.patch.yml', 'cordis.patch.yml', 'package.json']) {
  const from = path.join(ROOT, 'plugin', name)
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(PKG, name))
}
fs.cpSync(path.join(ROOT, 'plugin', 'locale'), path.join(PKG, 'locale'), { recursive: true })
fs.cpSync(path.join(ROOT, 'lib'), path.join(PKG, 'lib'), { recursive: true })
fs.writeFileSync(path.join(PKG, 'lib', 'package.json'), JSON.stringify({ type: 'commonjs' }) + '\n')
fs.copyFileSync(path.join(ROOT, 'pricing.json'), path.join(PKG, 'pricing.json'))

process.env.TOKEN_LEDGER_PRICING = path.join(PKG, 'pricing.json')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name)
  else { failed += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }
}

const { apply } = await import(pathToFileURL(path.join(PKG, 'index.js')).href)

const routes = []
const ctx = {
  on: () => {},
  effect: (fn) => { fn() },
  connection: { fetch: { register: (route) => { routes.push(route); return async () => {} } } },
}
apply(ctx)

check('包内 import 不断', typeof apply === 'function')
check('三条路由注册', routes.length === 3, 'got ' + routes.length)
check('路径都带 /api', routes.every((r) => r.path.startsWith('/api/token-ledger/')))

const snap = routes.find((r) => r.path === '/api/token-ledger/snapshot')
const res = await snap.fetch(new Request('http://127.0.0.1/api/token-ledger/snapshot'))
const data = await res.json()
check('snapshot 返回 200', res.status === 200, String(res.status))
check('快照结构正常', Array.isArray(data.providers) && typeof data.generatedAt === 'string')

const price = routes.find((r) => r.path === '/api/token-ledger/price')
const add = await price.fetch(new Request('http://127.0.0.1/api/token-ledger/price', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ provider: 'deepseek-account', model: 'sim-model', input: 1, output: 2, cache: 0.1 }),
}))
check('包内价格路由能写', add.status === 200, String(add.status))
const written = JSON.parse(fs.readFileSync(path.join(PKG, 'pricing.json'), 'utf8'))
check('写进包内 pricing.json', !!written.providers['deepseek-account'].models['sim-model'])

fs.rmSync(PKG, { recursive: true, force: true })
console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1