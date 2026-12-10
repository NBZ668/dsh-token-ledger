'use strict';

const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { costOf } = require('./pricing');

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 解压 DSH 会话文件（zstd 分块拼接，按 magic 切）。 */
function decodeSession(file) {
  const buf = fs.readFileSync(file);
  const starts = [];
  let i = 0;
  while (true) {
    const p = buf.indexOf(ZSTD_MAGIC, i);
    if (p < 0) break;
    starts.push(p);
    i = p + 1;
  }
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    const e = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(s, e)));
    } catch (err) {
      /* 半截块跳过即可 */
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

function sessionIdOf(file) {
  const base = path.dirname(file);
  return path.basename(base).replace(/^session-/, '').slice(0, 8);
}

/**
 * 从一条会话事件里抽取记账所需字段。
 * 只认带 usage 的 assistant/message —— 这是唯一能拿到真实 token 数的地方。
 * 返回 null 表示这条不需要记。
 */
function recordFromEvent(evt, sessionId, pricing) {
  if (!evt || evt.type !== 'assistant/message') return null;
  const data = evt.data || {};
  const usage = data.usage;
  if (!usage) return null;

  const src = (data.message && data.message.source) || data.source || {};
  const model = src.model || null;
  if (!model) return null;
  const provider = src.provider || null;

  const input = Number(usage.inputTokens || 0);
  const output = Number(usage.outputTokens || 0);
  const cache = Number(usage.cacheReadTokens || 0);
  if (input + output + cache === 0) return null;

  const { peak, costNano } = costOf({ model, input, output, cache, time: evt.time, provider }, pricing);

  return {
    t: evt.time,
    session: sessionId,
    provider,
    model,
    in: input,
    out: output,
    cache,
    peak,
    costNano,
  };
}

/**
 * 扫描一批会话文件，产出记录列表。
 * @param {string[]} files
 * @param {object} pricing  loadPricing() 的返回值
 * @param {{from?:number,to?:number}} range  毫秒时间窗，闭开区间
 */
function scanSessions(files, pricing, range = {}) {
  const from = range.from == null ? 0 : range.from;
  const to = range.to == null ? Infinity : range.to;
  const records = [];
  const skipped = { noPrice: 0, noModel: 0 };

  for (const file of files) {
    let text;
    try {
      text = decodeSession(file);
    } catch (e) {
      continue;
    }
    const sid = sessionIdOf(file);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch (e) {
        continue;
      }
      const t = Number(evt.time || 0);
      if (t < from || t >= to) continue;
      try {
        const rec = recordFromEvent(evt, sid, pricing);
        if (rec) records.push(rec);
      } catch (err) {
        if (/no price/.test(err.message)) skipped.noPrice++;
        else skipped.noModel++;
      }
    }
  }
  records.sort((a, b) => a.t - b.t);
  return { records, skipped };
}

module.exports = { decodeSession, recordFromEvent, scanSessions, sessionIdOf };