/**
 * 实时记账自测：模拟 `session/event`，验证落账本与去重。
 * 落盘已改成 setImmediate 批量，所以每次 emit 后等一个 tick 再断言。
 * 跑法：node test/live-record.test.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const DATA = path.join(HERE, 'tmp-data')
const PRICING = path.join(HERE, 'tmp-pricing.json')

fs.rmSync(DATA, { recursive: true, force: true })
fs.mkdirSync(DATA, { recursive: true })
fs.copyFileSync(path.join(ROOT, 'pricing.json'), PRICING)

process.env.TOKEN_LEDGER_DATA = DATA
process.env.TOKEN_LEDGER_PRICING = PRICING

const { apply } = await import(pathToFileURL(path.join(ROOT, 'plugin', 'index.js')).href)

const handlers = new Map()
const ctx = {
  on: (name, fn) => {
    if (!handlers.has(name)) handlers.set(name, [])
    handlers.get(name).push(fn)
  },
  effect: (fn) => { fn() },
  connection: { fetch: { register: () => async () => {} } },
}

apply(ctx)

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name)
  else { failed += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

const FEED = handlers.get('session/event') || []
check('订阅了 session/event', FEED.length > 0, 'got ' + FEED.length)

async function emit(event, sessionId = 'sess-a') {
  for (const fn of FEED) fn({ id: sessionId }, event)
  await tick()
}

function assistantEvent(usage, overrides = {}) {
  return {
    type: 'assistant/message',
    time: overrides.time ?? 1765300000000,
    data: {
      message: { source: { provider: 'deepseek-account', model: 'deepseek-v4.1-flash' } },
      usage,
    },
  }
}

function readLedger(provider) {
  const dir = path.join(DATA, provider)
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('ledger-'))) {
    out.push(...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).records)
  }
  return out
}

console.log('记账:')
await emit(assistantEvent({ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000 }))
let records = readLedger('deepseek-account')
check('一条 assistant/message 落账', records.length === 1, 'got ' + records.length)
check('字段齐全', records[0].provider === 'deepseek-account'
  && records[0].model === 'deepseek-v4.1-flash'
  && records[0].in === 1000 && records[0].out === 500 && records[0].cache === 2000)
check('算出了成本', Number.isInteger(records[0].costNano) && records[0].costNano > 0, String(records[0].costNano))
check('记了会话 id', records[0].session === 'sess-a')

console.log('批量:')
await emit(assistantEvent({ inputTokens: 10, outputTokens: 10, cacheReadTokens: 0 }, { time: 1765300001000 }))
await emit(assistantEvent({ inputTokens: 20, outputTokens: 20, cacheReadTokens: 0 }, { time: 1765300002000 }))
records = readLedger('deepseek-account')
check('同一 tick 的多条一起落盘', records.length === 3, 'got ' + records.length)

console.log('去重:')
await emit(assistantEvent({ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000 }), 'sess-b')
await emit(assistantEvent({ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000 }), 'sess-c')
records = readLedger('deepseek-account')
check('同一批 usage 只记一次（fork 不重复）', records.length === 3, 'got ' + records.length)

console.log('过滤:')
await emit({ type: 'assistant/message', time: 1765300003000, data: { message: { source: { provider: 'deepseek-account', model: 'x' } } } })
check('没有 usage 不记', readLedger('deepseek-account').length === 3)

await emit({ type: 'user/message', time: 1765300004000, data: {} })
check('非 assistant/message 不记', readLedger('deepseek-account').length === 3)

await emit({ type: 'assistant/message', time: 1765300005000, data: { usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1 } } })
check('没有模型名不记', readLedger('deepseek-account').length === 3)

console.log('按 provider 分本:')
await emit({
  type: 'assistant/message',
  time: 1765300006000,
  data: {
    message: { source: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash' } },
    usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0 },
  },
})
check('千问那本也记上了', readLedger('qwen-token-plan-cn').length === 1)
check('没串到官方那本', readLedger('deepseek-account').length === 3)

fs.rmSync(DATA, { recursive: true, force: true })
fs.rmSync(PRICING, { force: true })
console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1