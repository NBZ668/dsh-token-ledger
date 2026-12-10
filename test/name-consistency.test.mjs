/**
 * 包名一致性检查：client.js 的模块 id 必须等于 package.json 的 name。
 * 两处对不上时 DSH 前端会整块跳过客户端模块——Host 照常 apply，图标和面板全没，
 * 而且控制台不报错，非常难查。跑法：node test/name-consistency.test.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.join(HERE, '..', 'plugin')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name)
  else { failed += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }
}

const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'))
const client = fs.readFileSync(path.join(PLUGIN, 'client.js'), 'utf8')

const idMatch = client.match(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/)
check('client.js 声明了模块 id', idMatch !== null)
const clientId = idMatch ? idMatch[1] : null
console.log(`  package.name = ${pkg.name}`)
console.log(`  client.id    = ${clientId}`)
check('client.id 与 package.name 一致', clientId === pkg.name, `${clientId} !== ${pkg.name}`)

const patch = fs.readFileSync(path.join(PLUGIN, 'cordis.patch.yml'), 'utf8')
const nameMatch = patch.match(/name:\s*['"]?(@[^'"\s]+|[a-z0-9@/._-]+)['"]?/i)
const patchName = nameMatch ? nameMatch[1] : null
console.log(`  patch.name   = ${patchName}`)
// 发布包里安装目录就是包名；本地开发目录可能还是旧名，所以这里只提示不判失败
if (patchName !== pkg.name) {
  console.log(`  note: cordis.patch.yml 的 name (${patchName}) 与包名不同 — 发布前要改成 ${pkg.name}，`)
  console.log('        否则别人 npm 装上后 loader 找不到挂载项')
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1