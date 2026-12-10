'use strict';

const fs = require('fs');
const path = require('path');
const { tokensToNano } = require('./money');

/* ── 内置兜底价目 ──────────────────────────────────────────
 * v2：按 provider 分本，每个 provider 有自己的忙闲规则和价目。
 *  - 千问中转（qwen-token-plan-cn）：北京时间 08:00–21:59 忙时
 *  - DeepSeek 官方（deepseek-account）：UTC 周一至周五 09–12、14–18 忙时，
 *    其余全闲。跟千问那条不是一个钟，别混用。
 * 单价单位：元 / 百万 token。
 */
const BUILTIN_PRICING = {
  version: 2,
  updated: '2026-12-10',
  providers: {
    'qwen-token-plan-cn': {
      peakRule: {
        tzOffsetHours: 8,
        windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '08:00', to: '22:00' }],
      },
      models: {
        'deepseek-v4.1-flash': {
          busy: { input: 2, output: 8, cache: 0.04 },
          idle: { input: 1, output: 4, cache: 0.02 },
        },
      },
    },
    'deepseek-account': {
      peakRule: {
        tzOffsetHours: 0,
        // 官方文档：周一至周五 UTC 01:00–04:00、06:00–10:00（北京 09–12、14–18）
        windows: [
          { days: [1, 2, 3, 4, 5], from: '01:00', to: '04:00' },
          { days: [1, 2, 3, 4, 5], from: '06:00', to: '10:00' },
        ],
      },
      models: {
        'deepseek-v4.1-flash': {
          busy: { input: 2, output: 8, cache: 0.04 },
          idle: { input: 1, output: 4, cache: 0.02 },
        },
      },
    },
  },
};

const MODEL_ALIASES = {
  'deepseek-v4.1-flash': ['deepseek-v4.1-flash', 'v4.1-flash', 'deepseek-flash'],
};

function normalizeModelName(name) {
  const s = String(name || '').toLowerCase().trim();
  for (const [canonical, aliases] of Object.entries(MODEL_ALIASES)) {
    if (aliases.some((a) => s === a || s.endsWith('/' + a))) return canonical;
  }
  return s;
}

/* ── 校验 ───────────────────────────────────────────────── */

function validateWindow(w, where) {
  if (!w || typeof w !== 'object') throw new Error(`${where} is not an object`);
  const days = Array.isArray(w.days) ? w.days : [];
  if (!days.length) throw new Error(`${where}.days missing`);
  for (const d of days) {
    if (!Number.isInteger(d) || d < 1 || d > 7) throw new Error(`${where}.days has invalid day: ${d}`);
  }
  const re = /^([01]\d|2[0-3]):([0-5]\d)$/;
  if (!re.test(String(w.from)) || !re.test(String(w.to))) {
    throw new Error(`${where} has invalid time window: ${w.from}-${w.to}`);
  }
}

function validateProvider(p, rawName) {
  if (!p || typeof p !== 'object') throw new Error(`provider ${rawName} is not an object`);
  const rule = p.peakRule;
  if (!rule || typeof rule !== 'object') throw new Error(`provider ${rawName} missing peakRule`);
  const tz = Number(rule.tzOffsetHours);
  if (!Number.isFinite(tz) || Math.abs(tz) > 14) {
    throw new Error(`provider ${rawName}.peakRule.tzOffsetHours invalid: ${rule.tzOffsetHours}`);
  }
  if (!Array.isArray(rule.windows) || !rule.windows.length) {
    throw new Error(`provider ${rawName}.peakRule.windows missing`);
  }
  rule.windows.forEach((w, i) => validateWindow(w, `provider ${rawName}.peakRule.windows[${i}]`));

  const models = {};
  for (const [rawModel, spec] of Object.entries(p.models || {})) {
    if (!spec || typeof spec !== 'object') throw new Error(`model ${rawModel} is not an object`);
    const entry = {};
    for (const peak of ['busy', 'idle']) {
      const pr = spec[peak];
      if (!pr) throw new Error(`model ${rawModel} missing "${peak}"`);
      for (const field of ['input', 'output', 'cache']) {
        const n = Number(pr[field]);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error(`model ${rawModel}.${peak}.${field} is not a valid price`);
        }
        // 合理性护栏：单百万 token 超过 1 万元，多半是手滑多按了几个零
        if (n > 10000) throw new Error(`model ${rawModel}.${peak}.${field} looks insane: ${n}`);
      }
      entry[peak] = { input: Number(pr.input), output: Number(pr.output), cache: Number(pr.cache) };
    }
    models[normalizeModelName(rawModel)] = entry;
  }
  return {
    peakRule: {
      tzOffsetHours: tz,
      windows: rule.windows.map((w) => ({
        days: w.days.slice(),
        from: String(w.from),
        to: String(w.to),
      })),
    },
    models,
  };
}

function validatePricing(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('pricing is not an object');

  // 兼容 v1（只有 models、没有 providers）：视作千问一套规则
  if (!obj.providers) {
    if (!obj.models || typeof obj.models !== 'object') throw new Error('pricing.models missing');
    const legacy = validateProvider(
      { peakRule: BUILTIN_PRICING.providers['qwen-token-plan-cn'].peakRule, models: obj.models },
      'qwen-token-plan-cn',
    );
    return { 'qwen-token-plan-cn': legacy };
  }

  if (typeof obj.providers !== 'object') throw new Error('pricing.providers is not an object');
  const out = {};
  for (const [name, p] of Object.entries(obj.providers)) {
    out[name] = validateProvider(p, name);
  }
  return out;
}

/* ── 读取 ───────────────────────────────────────────────── */

function loadPricing(filePath) {
  if (!filePath) {
    return { source: 'builtin', providers: BUILTIN_PRICING.providers, error: 'no pricing path' };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const providers = validatePricing(parsed);
    return { source: 'file', providers };
  } catch (err) {
    return {
      source: 'builtin',
      providers: BUILTIN_PRICING.providers,
      error: err.message,
    };
  }
}

/* ── 忙闲判定 ───────────────────────────────────────────── */

function minutesOf(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

/** ISO 星期：1=周一 … 7=周日 */
function isoWeekday(utcDay) {
  return utcDay === 0 ? 7 : utcDay;
}

/**
 * 判断某个时刻在某个 provider 的规则下是忙时还是闲时。
 * @param {number} timestamp
 * @param {{tzOffsetHours:number, windows:Array}} rule
 */
function peakOf(timestamp, rule) {
  const shifted = new Date(Number(timestamp) + rule.tzOffsetHours * 3600 * 1000);
  const day = isoWeekday(shifted.getUTCDay());
  const minute = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  for (const w of rule.windows) {
    if (!w.days.includes(day)) continue;
    if (minute >= minutesOf(w.from) && minute < minutesOf(w.to)) return 'busy';
  }
  return 'idle';
}

/** 找某个 provider 下某个模型的价；provider 没配就跨 provider 找。 */
function findSpec(pricing, provider, model) {
  const key = normalizeModelName(model);
  const p = pricing.providers[provider];
  if (p && p.models[key]) return { provider, spec: p.models[key], rule: p.peakRule };
  for (const [name, pp] of Object.entries(pricing.providers || {})) {
    if (pp.models[key]) return { provider: name, spec: pp.models[key], rule: pp.peakRule };
  }
  return null;
}

/**
 * 算一笔调用的费用。
 * @returns {{ peak:string, price:object, costNano:number, provider:string }}
 */
function costOf({ model, input, output, cache, time, provider }, pricing) {
  const found = findSpec(pricing, provider, model);
  if (!found) throw new Error(`no price for model: ${model}`);
  const peak = peakOf(time, found.rule);
  const price = found.spec[peak];
  const costNano =
    tokensToNano(input, price.input) +
    tokensToNano(output, price.output) +
    tokensToNano(cache, price.cache);
  return { peak, price, costNano, provider: found.provider };
}

module.exports = {
  BUILTIN_PRICING,
  loadPricing,
  validatePricing,
  normalizeModelName,
  peakOf,
  costOf,
  minutesOf,
};