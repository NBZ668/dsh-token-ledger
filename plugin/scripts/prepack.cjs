// 打包前：把仓库根的 lib/ 和 pricing.json 复制进插件目录，
// 并给 lib 加一个 package.json 声明 CommonJS（插件包本身是 type: module，
// 不加这一句，lib 里的 require 会被当成 ESM 报 ReferenceError）。
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const pluginDir = path.join(__dirname, '..')
const rootDir = path.join(pluginDir, '..')

fs.copyFileSync(path.join(rootDir, 'pricing.json'), path.join(pluginDir, 'pricing.json'))

const libTarget = path.join(pluginDir, 'lib')
fs.rmSync(libTarget, { recursive: true, force: true })
fs.cpSync(path.join(rootDir, 'lib'), libTarget, { recursive: true })
fs.writeFileSync(path.join(libTarget, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n')

console.log('prepack: lib/ + pricing.json staged into plugin/')