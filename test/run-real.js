'use strict';

/**
 * 真账试跑：拿今天真实的会话数据走一遍完整链路
 *   扫会话 → 抽 usage → 算钱 → 落盘 → 回读校验
 *
 *   node test/run-real.js [YYYY-MM-DD]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadPricing } = require('../lib/pricing');
const { scanSessions } = require('../lib/calc');
const { formatYuan } = require('../lib/money');
const { Ledger } = require('../lib/ledger');

const SESSION_ROOT = 'E:/dsh-home/sessions';
const PRICING_FILE = path.join(__dirname, '..', 'pricing.json');

function collectSessionFiles(root) {
  const out = [];
  const walk = (dir) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.zstd')) out.push(p);
    }
  };
  walk(root);
  return out;
}

const day = process.argv[2] || new Date().toISOString().slice(0, 10);
const from = new Date(day + 'T00:00:00+08:00').getTime();
const to = from + 86400000;

const pricing = loadPricing(PRICING_FILE);
console.log(`\n价目来源：${pricing.source === 'file' ? 'pricing.json' : '内置兜底'}` +
  (pricing.error ? `（${pricing.error}）` : ''));

const files = collectSessionFiles(SESSION_ROOT);
console.log(`会话文件：${files.length} 个`);
console.log(`统计区间：${day} 00:00 – 24:00（北京时间）\n`);

const { records, skipped } = scanSessions(files, pricing, { from, to });

if (!records.length) {
  console.log('这段时间没有可记的调用。');
  process.exit(0);
}

const busy = records.filter((r) => r.peak === 'busy');
const idle = records.filter((r) => r.peak === 'idle');
const sum = (arr, k) => arr.reduce((s, r) => s + r[k], 0);
const totalNano = records.reduce((s, r) => s + r.costNano, 0);

const line = (label, arr) =>
  `${label}  ${String(arr.length).padStart(4)} 次  ` +
  `输入 ${sum(arr, 'in').toLocaleString().padStart(9)}  ` +
  `输出 ${sum(arr, 'out').toLocaleString().padStart(7)}  ` +
  `缓存 ${sum(arr, 'cache').toLocaleString().padStart(11)}  ` +
  `→ ¥${formatYuan(arr.reduce((s, r) => s + r.costNano, 0), 4)}`;

console.log(line('忙时', busy));
console.log(line('闲时', idle));
console.log('─'.repeat(88));
console.log(`合计  ${String(records.length).padStart(4)} 次  ` +
  `→ ¥${formatYuan(totalNano, 4)}`);

if (skipped.noPrice) console.log(`（有 ${skipped.noPrice} 次因为模型没配价被跳过）`);

// 按模型 / 按会话归因
const byModel = new Map();
const bySession = new Map();
for (const r of records) {
  const m = byModel.get(r.model) || { n: 0, nano: 0 };
  m.n++; m.nano += r.costNano; byModel.set(r.model, m);
  const s = bySession.get(r.session) || { n: 0, nano: 0 };
  s.n++; s.nano += r.costNano; bySession.set(r.session, s);
}
console.log('\n按模型：');
for (const [k, v] of [...byModel].sort((a, b) => b[1].nano - a[1].nano)) {
  console.log(`  ${k.padEnd(24)} ${String(v.n).padStart(4)} 次  ¥${formatYuan(v.nano, 4)}`);
}
console.log('按会话：');
for (const [k, v] of [...bySession].sort((a, b) => b[1].nano - a[1].nano)) {
  console.log(`  ${k.padEnd(24)} ${String(v.n).padStart(4)} 次  ¥${formatYuan(v.nano, 4)}`);
}

// 落盘 → 回读校验
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-real-'));
const led = new Ledger(tmpDir);
const res = led.appendMany(records);
const back = res.reduce((s, r) => s + led.readMonth(r.month).length, 0);

console.log('\n落盘校验：');
for (const r of res) {
  console.log(`  ${r.month}  ${r.count} 条  ¥${formatYuan(r.totalNano, 4)}`);
}
console.log(`  回读条数 ${back}  与统计 ${records.length} ${back === records.length ? '一致' : '不一致！'}`);

const picked = records[records.length - 1];
const month = path.basename(led.recordFile(new Date(picked.t + 8 * 3600e3).toISOString().slice(0, 7)));
console.log(`  最后一条已落到 ${month}`);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('');