'use strict';

/**
 * money.js —— 金额一律用「纳元」整数表示（1 元 = 1e9 纳元）。
 *
 * 为什么不用浮点：0.1 + 0.2 !== 0.3。账本一天累加几百笔，
 * 浮点误差会滚成实打实的几分钱，对账时说不清。
 *
 * 单位换算：单价按「元 / 百万 token」给。
 *   每 token 的纳元数 = 单价 × 1e9 ÷ 1e6 = 单价 × 1000
 *   所以 ¥2/M → 2000 纳元/token，¥0.04/M → 40 纳元/token，全是整数。
 */

const NANO_PER_YUAN = 1e9;
const NANO_PER_TOKEN_FACTOR = 1000;

function priceToNanoPerToken(yuanPerMillion) {
  const n = Number(yuanPerMillion);
  if (!Number.isFinite(n) || n < 0) {
    throw new TypeError(`invalid price: ${yuanPerMillion}`);
  }
  return Math.round(n * NANO_PER_TOKEN_FACTOR);
}

function tokensToNano(tokens, yuanPerMillion) {
  const t = Number(tokens);
  if (!Number.isFinite(t) || t < 0) {
    throw new TypeError(`invalid tokens: ${tokens}`);
  }
  return Math.round(t) * priceToNanoPerToken(yuanPerMillion);
}

function nanoToYuan(nano) {
  return nano / NANO_PER_YUAN;
}

function formatYuan(nano, digits = 4) {
  return (nano / NANO_PER_YUAN).toFixed(digits);
}

function yuanToNano(yuan) {
  return Math.round(Number(yuan) * NANO_PER_YUAN);
}

module.exports = {
  NANO_PER_YUAN,
  priceToNanoPerToken,
  tokensToNano,
  nanoToYuan,
  formatYuan,
  yuanToNano,
};