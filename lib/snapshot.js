'use strict';

/**
 * snapshot.js —— 面板数据快照。
 *
 * 给 DSH 面板和 CLI 共用：读账本 → 算估计余额 / 今日花费 / 命中率 / 当前时段与单价。
 *
 * 读文件的性能约定：账本、state 都按 mtime + size 缓存。
 * 轮询间隔 5 秒，文件没变就不重新解析——一天几百条记录，全量解析没必要。
 */

const fs = require('fs');
const path = require('path');
const { loadState, compute, sumCostInRange, iso } = require('./calibrate');
const { loadPricing, peakOf } = require('./pricing');
const { nanoToYuan } = require('./money');
const { monthKey } = require('./ledger');

/**
 * 数据根必须跟着「DSH 数据目录」走，而不是插件安装路径：
 * 插件可能被软链、被复制进 node_modules，跟着 __dirname 走会出现
 * `plugin/data/` 和仓库根 `data/` 两份分叉的账本。
 *
 * 解析顺序：
 *  1. TOKEN_LEDGER_DATA / LEDGER_DATA —— 显式覆盖（测试、多环境）
 *  2. $DSH_HOME/token-ledger/data —— 正式位置
 *  3. <仓库>/data —— 没有 DSH_HOME 时（纯命令行、离线工具）退回
 */
function dataRoot() {
  if (process.env.TOKEN_LEDGER_DATA) return process.env.TOKEN_LEDGER_DATA;
  if (process.env.LEDGER_DATA) return process.env.LEDGER_DATA;
  if (process.env.DSH_HOME) return path.join(process.env.DSH_HOME, 'token-ledger', 'data');
  return path.join(__dirname, '..', 'data');
}

const PRICING_FILE = process.env.TOKEN_LEDGER_PRICING || path.join(__dirname, '..', 'pricing.json');

/** mtime + size 缓存：{ mtimeMs, size, data } */
const fileCache = new Map();

function readJsonCached(file) {
  try {
    const st = fs.statSync(file);
    const hit = fileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data });
    return data;
  } catch (e) {
    return null;
  }
}

function monthRecords(providerDir, month) {
  const file = path.join(providerDir, `ledger-${month}.json`);
  const j = readJsonCached(file);
  return j && Array.isArray(j.records) ? j.records : [];
}

/** 读 [from, to) 的记录；按 mtime 缓存月文件。 */
function recordsInRange(providerDir, from, to) {
  const out = [];
  const start = monthKey(from);
  const end = monthKey(Math.min(to, 8640000000000000 - 1));
  const [sy, sm] = start.split('-').map(Number);
  const [ey, em] = end.split('-').map(Number);
  let y = sy, m = sm;
  while (y < ey || (y === ey && m <= em)) {
    for (const r of monthRecords(providerDir, `${y}-${String(m).padStart(2, '0')}`)) {
      const t = Number(r.t);
      if (t >= from && t < to) out.push(r);
    }
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

function listProviderDirs(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch (e) {
    return [];
  }
}

/** 某个 provider 的目录。 */
function providerDir(provider) {
  return path.join(dataRoot(), provider);
}

/** 北京时间当天 0 点的毫秒时间戳。 */
function todayStart(now) {
  const sh = new Date(now + 8 * 3600e3);
  return Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate()) - 8 * 3600e3;
}

const DAY_MS = 86400000;

/** 把「本地日 + HH:MM」换算成毫秒时间戳。 */
function boundaryTime(now, tzOffsetHours, dayOffset, hhmm) {
  const local = new Date(now + tzOffsetHours * 3600e3);
  const y = local.getUTCFullYear();
  const mo = local.getUTCMonth();
  const d = local.getUTCDate() + dayOffset;
  const [hh, mm] = String(hhmm).split(':').map(Number);
  return Date.UTC(y, mo, d, hh, mm) - tzOffsetHours * 3600e3;
}

/**
 * 下一段价格切换：未来 8 天内最近的时段边界，以及边界之后的状态。
 * 官方规则有多个窗口，周末全闲，这里一律按 schedule 实际状态判断。
 */
function nextPeakChange(now, rule) {
  let best = null;
  for (let d = 0; d <= 8; d++) {
    for (const w of rule.windows) {
      for (const edge of [w.from, w.to]) {
        const at = boundaryTime(now, rule.tzOffsetHours, d, edge);
        if (at <= now) continue;
        if (!best || at < best.at) best = { at };
      }
    }
  }
  if (!best) return null;
  return { at: best.at, peak: peakOf(best.at + 1000, rule) };
}

/** 当前所在时段的边界（用于「忙时 · 8-22」这种标签）。 */
function currentWindow(now, rule) {
  const shifted = new Date(now + rule.tzOffsetHours * 3600e3);
  const day = shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay();
  const minute = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  for (const w of rule.windows) {
    if (!w.days.includes(day)) continue;
    const [fh, fm] = w.from.split(':').map(Number);
    const [th, tm] = w.to.split(':').map(Number);
    if (minute >= fh * 60 + fm && minute < th * 60 + tm) {
      return { from: w.from, to: w.to };
    }
  }
  return null;
}

function buildProviderView(provider, providerDir, pricing, now) {
  const state = loadState(providerDir);
  const recs = recordsInRange(providerDir, 0, now + 1); // 全量（缓存后开销很小）
  const todayRecs = recordsInRange(providerDir, todayStart(now), todayStart(now) + DAY_MS);

  const sumCost = (a, b) => {
    let total = 0;
    for (const r of recordsInRange(providerDir, a, b)) total += Number(r.costNano) || 0;
    return total;
  };
  const cal = compute(state, sumCost, now);

  const todayNominal = todayRecs.reduce((s, r) => s + (Number(r.costNano) || 0), 0);
  const todayCorrected = Math.round((todayNominal * cal.ratioBp) / 10000);

  let inTok = 0, outTok = 0, cacheTok = 0;
  const models = new Map();
  for (const r of todayRecs) {
    inTok += Number(r.in) || 0;
    outTok += Number(r.out) || 0;
    cacheTok += Number(r.cache) || 0;
    if (r.model) models.set(r.model, (models.get(r.model) || 0) + 1);
  }
  const todayTokens = inTok + outTok + cacheTok;
  const hitRate = inTok + cacheTok > 0 ? cacheTok / (inTok + cacheTok) : null;

  const spec = pricing.providers[provider];
  let model = null;
  if (models.size) model = [...models].sort((a, b) => b[1] - a[1])[0][0];
  else if (spec) model = Object.keys(spec.models)[0] || null;

  let peak = null, price = null, win = null, nextPeak = null;
  if (spec && model && spec.models[model]) {
    peak = peakOf(now, spec.peakRule);
    price = spec.models[model][peak];
    win = currentWindow(now, spec.peakRule);
    const next = nextPeakChange(now, spec.peakRule);
    nextPeak = next ? { at: iso(next.at), peak: next.peak } : null;
  }

  const balanceYuan = cal.estimatedBalanceNano == null
    ? null
    : Number(nanoToYuan(cal.estimatedBalanceNano).toFixed(4));
  const todayYuan = Number(nanoToYuan(todayCorrected).toFixed(4));

  return {
    provider,
    balanceYuan,
    ratioBp: cal.ratioBp,
    calibrated: cal.calibrated,
    converged: cal.converged,
    anchors: cal.anchors,
    todayYuan,
    todayNominalYuan: Number(nanoToYuan(todayNominal).toFixed(4)),
    todayCalls: todayRecs.length,
    todayTokens,
    daysLeft: balanceYuan != null && todayYuan > 0 ? Number((balanceYuan / todayYuan).toFixed(1)) : null,
    hitRate: hitRate == null ? null : Number(hitRate.toFixed(4)),
    peak,
    price: price ? { input: price.input, output: price.output, cache: price.cache } : null,
    window: win,
    nextPeak,
    latest: recs.length ? iso(recs[recs.length - 1].t) : null,
  };
}

/**
 * 生成面板快照。
 * @param {{root?:string, now?:number, pricingFile?:string}} opts
 */
function buildSnapshot(opts = {}) {
  const root = opts.root || dataRoot();
  const now = opts.now || Date.now();
  const pricing = loadPricing(opts.pricingFile || PRICING_FILE);
  const providers = listProviderDirs(root);
  return {
    generatedAt: iso(now),
    pricingSource: pricing.source,
    providers: providers.map((p) => buildProviderView(p, path.join(root, p), pricing, now)),
  };
}

module.exports = {
  buildSnapshot,
  buildProviderView,
  readJsonCached,
  dataRoot,
  providerDir,
};