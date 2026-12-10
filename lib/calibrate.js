'use strict';

/**
 * calibrate.js —— 校准：把「按价目表算出来的钱」往「后台真实扣费」上贴。
 *
 * 思路：
 *   用户每隔一阵报一次真实余额（锚点）。两个锚点之间：
 *     真实消费 = 期初余额 + 期间充值 - 期末余额
 *   账本按价目表算出的消费记为 C。二者一比就得到这区间的修正系数：
 *     ratio = 真实消费 / C
 *   多个区间合并成全局系数时用「合并比率」（Σ真实 / Σ记账），
 *   比逐区间平均更稳——花钱多的区间自然权重高。
 *
 * 原始记录永不改写：账本里的 costNano 是名义价，修正只作用在汇总视图上。
 * 这样系数怎么变，历史账都还是那份历史账。
 */

const fs = require('fs');
const path = require('path');
const { monthKey } = require('./ledger');

const STATE_FILE = 'state.json';
const MAX_T = 8640000000000000; // JS Date 上限，当「无穷远」用

/* ── 文件读写 ─────────────────────────────────────────────
 * state.json 存「不随月份切片」的那一半：余额、配置、锚点、充值。
 * 金额一律纳元整数；系数存万分比整数。
 */

function emptyState() {
  return {
    version: 1,
    mode: 'money',            // money | token
    provider: null,
    currency: 'CNY',
    tokenQuota: null,
    warnLineNano: null,
    calibrationBp: null,      // 最近一次算出的修正系数（万分比）
    anchors: [],
    topups: [],
    updated: null,
  };
}

function loadState(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
    if (!j || typeof j !== 'object') return emptyState();
    const base = emptyState();
    return {
      ...base,
      ...j,
      anchors: Array.isArray(j.anchors) ? j.anchors : [],
      topups: Array.isArray(j.topups) ? j.topups : [],
    };
  } catch (e) {
    return emptyState();
  }
}

function saveState(dir, st) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${STATE_FILE}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ ...st, version: 1, updated: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, path.join(dir, STATE_FILE));
}

/* ── 写入锚点 / 充值（同一时刻覆盖，保持按时间有序） ──────── */

/**
 * 写一个余额锚点。
 * @param {object} cal
 * @param {number} t
 * @param {number} balanceNano
 * @param {string} [note]
 * @param {{trusted?:boolean}} [opts] trusted:false 表示这段余额不可信（混了别的消耗等），不参与系数
 */
function addAnchor(cal, t, balanceNano, note, opts) {
  const item = { t: Number(t), balanceNano: Math.round(Number(balanceNano)), note: note || '' };
  if (opts && opts.trusted === false) item.trusted = false;
  if (!Number.isFinite(item.t) || !Number.isFinite(item.balanceNano) || item.balanceNano < 0) {
    throw new Error('invalid anchor');
  }
  cal.anchors = cal.anchors.filter((a) => a.t !== item.t).concat(item).sort((a, b) => a.t - b.t);
  return item;
}

function addTopup(cal, t, amountNano, note) {
  const item = { t: Number(t), amountNano: Math.round(Number(amountNano)), note: note || '' };
  if (!Number.isFinite(item.t) || !Number.isFinite(item.amountNano) || item.amountNano <= 0) {
    throw new Error('invalid topup');
  }
  cal.topups = cal.topups.concat(item).sort((a, b) => a.t - b.t);
  return item;
}

/* ── 账本区间求和 ───────────────────────────────────────── */

/** 从某月到某月的 key 序列（含两端）。 */
function monthsBetween(fromT, toT) {
  const a = monthKey(fromT);
  const b = monthKey(Math.min(toT, MAX_T - 1));
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  const out = [];
  let y = ay, m = am;
  while (y < by || (y === by && m <= bm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

/** 账本在 [from, to) 内的名义消费合计（纳元）。 */
function sumCostInRange(led, from, to) {
  let total = 0;
  for (const month of monthsBetween(from, to)) {
    for (const r of led.readMonth(month)) {
      const t = Number(r.t);
      if (t >= from && t < to) total += Number(r.costNano) || 0;
    }
  }
  return total;
}

/* ── 核心计算 ───────────────────────────────────────────── */

/**
 * @param {object} cal   锚点 + 充值
 * @param {(from:number,to:number)=>number} sumCost  区间名义消费
 * @param {number} now   当前时刻（算「锚点之后」的估计余额）
 * @returns 校准结果对象
 */
function compute(cal, sumCost, now = Date.now()) {
  const anchors = [...(cal.anchors || [])].sort((a, b) => a.t - b.t);
  const topups = [...(cal.topups || [])].sort((a, b) => a.t - b.t);
  const warnings = [];

  // 显式标了 trusted:false 的锚点作废：它和它之前的不参与区间计算，
  // 但它之后的锚点仍然可以当干净区间的起点。
  let dirtyIndex = -1;
  anchors.forEach((a, i) => { if (a.trusted === false) dirtyIndex = i; });
  const usable = dirtyIndex >= 0 ? anchors.slice(dirtyIndex + 1) : anchors;

  const sumTopupIn = (from, to) =>
    topups.filter((x) => x.t >= from && x.t < to).reduce((s, x) => s + x.amountNano, 0);

  const intervals = [];
  for (let i = 0; i + 1 < usable.length; i++) {
    const a = usable[i];
    const b = usable[i + 1];
    const topupNano = sumTopupIn(a.t, b.t);
    const nominalNano = sumCost(a.t, b.t);
    // 期初 + 充值 - 期末 = 这段时间真实花掉的钱
    const realNano = a.balanceNano + topupNano - b.balanceNano;

    let ratio = null;
    if (nominalNano > 0) {
      ratio = realNano / nominalNano;
      if (realNano < 0) {
        warnings.push(`区间 ${iso(a.t)}→${iso(b.t)} 真实消费为负，可能漏记了充值`);
      } else if (ratio < 0.5 || ratio > 1.5) {
        warnings.push(`区间 ${iso(a.t)}→${iso(b.t)} 系数异常 ${ratio.toFixed(4)}，检查余额或充值`);
      }
    } else if (realNano !== 0) {
      warnings.push(`区间 ${iso(a.t)}→${iso(b.t)} 账本无消费但余额有变化`);
    }

    intervals.push({
      from: a.t,
      to: b.t,
      topupNano,
      nominalNano,
      realNano,
      ratio,
    });
  }

  // 合并比率：只用「账本有消费」的区间
  const valid = intervals.filter((it) => it.ratio != null && it.nominalNano > 0);
  let sumReal = 0;
  let sumNominal = 0;
  for (const it of valid) {
    sumReal += it.realNano;
    sumNominal += it.nominalNano;
  }
  const enough = valid.length > 0;
  const ratio = enough && sumNominal > 0 ? sumReal / sumNominal : 1;
  const ratioBp = Math.round(ratio * 10000);

  // 收敛：相邻区间系数都向全局比率靠拢（偏差 ≤ 2% 算收敛）
  let converged = false;
  if (valid.length >= 2) {
    const last = valid[valid.length - 1].ratio;
    converged = Math.abs(last / ratio - 1) <= 0.02;
  }

  // 最近一个区间的系数，作为「现在正生效的系数」
  const recentRatio = valid.length ? valid[valid.length - 1].ratio : null;

  // 估计余额 = 最近锚点 + 锚点之后的充值 - 锚点之后的消费 × 当前系数
  let estimatedBalanceNano = null;
  if (anchors.length) {
    const latest = anchors[anchors.length - 1];
    const topupAfter = topups.filter((x) => x.t >= latest.t).reduce((s, x) => s + x.amountNano, 0);
    const costAfter = sumCost(latest.t, now);
    estimatedBalanceNano = latest.balanceNano + topupAfter - Math.round(costAfter * ratio);
  }

  return {
    anchors: anchors.length,
    intervals,
    ratio,
    ratioBp,
    recentRatio,
    converged,
    estimatedBalanceNano,
    warnings,
    calibrated: enough,
  };
}

/**
 * 把一条名义金额按系数换算成修正后金额（整数纳元）。
 * 系数用「万分比」整数传入，避免把浮点系数落盘。
 */
function applyRatio(costNano, ratioBp) {
  return Math.round((Number(costNano) * Number(ratioBp)) / 10000);
}

function iso(t) {
  const d = new Date(Number(t) + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

module.exports = {
  STATE_FILE,
  emptyState,
  loadState,
  saveState,
  addAnchor,
  addTopup,
  sumCostInRange,
  monthsBetween,
  compute,
  applyRatio,
  iso,
};