// 打包后清掉 prepack 塞进插件目录的临时副本，避免开发时读到一份会漂移的 lib。
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const pluginDir = path.join(__dirname, '..')

fs.rmSync(path.join(pluginDir, 'lib'), { recursive: true, force: true })
fs.rmSync(path.join(pluginDir, 'pricing.json'), { force: true })

console.log('postpack: staged copies removed')