'use strict';

/**
 * history.js —— 历史补算。
 *
 * 扫 DSH 会话文件 → 抽 usage → 按「模型 + provider」算钱 → 去重 → 按 provider 分组。
 * 去重靠「指纹」：时间 + 会话 + 模型 + 三类 token。
 * 同一份会话扫两遍不会重复记账，补算可以放心重跑。
 *
 * 为什么按 provider 分组：qwen-token-plan-cn、deepseek-account 是不同计费主体，
 * 各有一本账、各有一套忙闲规则。
 */

const fs = require('fs');
const path = require('path');
const { scanSessions } = require('./calc');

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

function fingerprint(r) {
  // 不把 session 放进指纹：fork / 复制出来的会话会共享同一批事件，
  // 时间、模型、三类 token 完全一致。provider 要放进指纹，两家账不能互消。
  return `${r.provider}|${r.t}|${r.model}|${r.in}|${r.out}|${r.cache}`;
}

/** 读某个 provider 目录下所有月文件的已有指纹。 */
function existingFingerprints(dir) {
  const set = new Set();
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return set; }
  for (const f of files) {
    if (!/^ledger-\d{4}-\d{2}\.json$/.test(f)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      for (const r of j.records || []) set.add(fingerprint(r));
    } catch (e) { /* 坏文件跳过，交给上层告警 */ }
  }
  return set;
}

/** 每天汇总：次数与金额，补算完给人看个进度。 */
function summarizeByDay(records, tzOffsetHours = 8) {
  const byDay = new Map();
  for (const r of records) {
    const d = new Date(Number(r.t) + tzOffsetHours * 3600 * 1000);
    const key = d.toISOString().slice(0, 10);
    const cur = byDay.get(key) || { n: 0, nano: 0 };
    cur.n++;
    cur.nano += r.costNano;
    byDay.set(key, cur);
  }
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([day, v]) => ({ day, n: v.n, nano: v.nano }));
}

/**
 * 补算。不落盘，返回按 provider 分好的待写记录；由调用方决定写不写。
 * @param {string[]} files
 * @param {object} pricing
 * @param {{from?:number,to?:number,rootDir?:string}} opts  rootDir 给了就按 provider 目录做去重
 */
function backfill(files, pricing, opts = {}) {
  const { records, skipped } = scanSessions(files, pricing, { from: opts.from, to: opts.to });
  const seenByProvider = new Map();
  const groups = new Map();
  let dup = 0;

  for (const r of records) {
    const provider = r.provider || 'unknown';
    if (!seenByProvider.has(provider)) {
      const seen = opts.rootDir
        ? existingFingerprints(path.join(opts.rootDir, provider))
        : new Set();
      seenByProvider.set(provider, seen);
    }
    const seen = seenByProvider.get(provider);
    const fp = fingerprint(r);
    if (seen.has(fp)) { dup++; continue; }
    seen.add(fp);

    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(r);
  }

  const fresh = [...groups.entries()].map(([provider, list]) => ({ provider, records: list }));
  return {
    fresh,
    dup,
    skipped,
    byDay: summarizeByDay(fresh.flatMap((g) => g.records)),
  };
}

module.exports = { collectSessionFiles, fingerprint, existingFingerprints, summarizeByDay, backfill };