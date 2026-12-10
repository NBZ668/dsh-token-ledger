'use strict';

/**
 * token-ledger CLI
 *
 *   node cli.js check                      跑算法自检
 *   node cli.js backfill [from] [to]       扫会话历史补账（可重跑，自动去重）
 *   node cli.js balance <元> [--at 时间]   报一次真实余额（锚点）
 *   node cli.js topup <元> [--at 时间]     记一笔充值
 *   node cli.js calibrate [--pretty]       重算修正系数（单行 JSON）
 *   node cli.js status [--pretty]          当前估计余额与系数（单行 JSON）
 *
 * 账本数据目录默认 <项目>/data，可用环境变量 LEDGER_DATA 覆盖。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { tokensToNano, formatYuan, yuanToNano, nanoToYuan, NANO_PER_YUAN } = require('./lib/money');
const { loadPricing, validatePricing, peakOf, costOf, BUILTIN_PRICING } = require('./lib/pricing');
const { Ledger, monthKey } = require('./lib/ledger');
const { scanSessions } = require('./lib/calc');
const { collectSessionFiles, summarizeByDay, backfill } = require('./lib/history');
const cal = require('./lib/calibrate');

const PRICING_FILE = path.join(__dirname, 'pricing.json');
// 数据根与面板共用同一套解析：$DSH_HOME/token-ledger/data（见 lib/snapshot.js）
const DATA_ROOT = require('./lib/snapshot').dataRoot();
const SESSION_ROOT = process.env.DSH_SESSIONS
  || path.join(process.env.DSH_HOME || 'E:/dsh-home', 'sessions');
const DEFAULT_PROVIDER = process.env.LEDGER_PROVIDER || 'qwen-token-plan-cn';

const ok = (s) => console.log('  \x1b[32m✓\x1b[0m ' + s);
const bad = (s) => console.log('  \x1b[31m✗\x1b[0m ' + s);
const head = (s) => console.log('\n\x1b[1m' + s + '\x1b[0m');

/* ══════════════════════════════════════════════════════════
 * check —— 算法自检
 * ══════════════════════════════════════════════════════════ */

function runCheck() {
  let failed = 0;
  function assert(cond, label, detail = '') {
    if (cond) ok(label + (detail ? '  ' + detail : ''));
    else { bad(label + (detail ? '  ' + detail : '')); failed++; }
  }

  /* ── 1. 浮点精度 ─────────────────────────────────────── */
  head('1. 浮点精度：整数记账 vs 浮点记账');
  {
    // 场景：一天 3000 笔，每笔 0.0137 元
    const perCallFloat = 0.0137;
    const n = 3000;

    let floatSum = 0;
    for (let i = 0; i < n; i++) floatSum += perCallFloat;

    // 整数法：0.0137 元 = 13,700,000 纳元
    const perCallNano = 13700000;
    let nanoSum = 0;
    for (let i = 0; i < n; i++) nanoSum += perCallNano;

    const expect = n * 0.0137;
    const floatErr = Math.abs(floatSum - expect);
    const nanoErr = Math.abs(nanoSum / NANO_PER_YUAN - expect);

    console.log(`  浮点累加 ${n} 次 = ${floatSum.toFixed(10)}  误差 ${floatErr.toExponential(2)}`);
    console.log(`  整数累加 ${n} 次 = ${(nanoSum / NANO_PER_YUAN).toFixed(10)}  误差 ${nanoErr.toExponential(2)}`);
    assert(nanoErr === 0, '整数法零误差');
    assert(nanoSum === 3000 * 13700000, '纳元累加精确', `${nanoSum} 纳元`);
  }

  /* ── 2. 单价换算 ─────────────────────────────────────── */
  head('2. 单价换算：元/百万 token → 纳元/token');
  {
    const cases = [
      [2, 2000], [8, 8000], [0.04, 40], [0.02, 20], [1, 1000], [4, 4000],
    ];
    let allOk = true;
    for (const [yuan, expectNano] of cases) {
      const got = tokensToNano(1, yuan);
      if (got !== expectNano) { allOk = false; console.log(`    ¥${yuan}/M → ${got}，期望 ${expectNano}`); }
    }
    assert(allOk, '六档单价换算全对', '¥2/M→2000 · ¥0.04/M→40');

    const cost = tokensToNano(308864, 0.04) + tokensToNano(402, 2) + tokensToNano(504, 8);
    console.log(`  样例一轮（缓存 308,864 / 输入 402 / 输出 504）= ${formatYuan(cost)} 元`);
    assert(cost === 17190560, '样例金额精确到纳元', `${cost} 纳元`);
  }

  /* ── 3. 价目表容错 ───────────────────────────────────── */
  head('3. 容错：坏配置一律回退内置价');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'));
    const good = path.join(tmp, 'good.json');
    const broken = path.join(tmp, 'broken.json');
    const insane = path.join(tmp, 'insane.json');
    const missing = path.join(tmp, 'missing.json');

    fs.writeFileSync(good, JSON.stringify({ models: { 'deepseek-v4.1-flash': {
      busy: { input: 3, output: 9, cache: 0.05 },
      idle: { input: 1.5, output: 5, cache: 0.03 },
    } } }), 'utf8');
    fs.writeFileSync(broken, '{ this is not json', 'utf8');
    fs.writeFileSync(insane, JSON.stringify({ models: { 'deepseek-v4.1-flash': {
      busy: { input: 20000, output: 8, cache: 0.04 },
      idle: { input: 1, output: 4, cache: 0.02 },
    } } }), 'utf8');

    const r1 = loadPricing(good);
    assert(r1.source === 'file' &&
      r1.providers['qwen-token-plan-cn'].models['deepseek-v4.1-flash'].busy.input === 3,
      '正常配置能读进来');

    const r2 = loadPricing(broken);
    assert(r2.source === 'builtin' && !!r2.error, '坏 JSON 回退内置', r2.error.slice(0, 28) + '…');

    const r3 = loadPricing(insane);
    assert(r3.source === 'builtin' && /insane/.test(r3.error), '价格离谱会拒绝', r3.error.slice(0, 34) + '…');

    const r4 = loadPricing(missing);
    assert(r4.source === 'builtin', '文件不存在回退内置');

    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /* ── 4. 忙闲时段：两家两套钟 ─────────────────────────── */
  head('4. 忙闲时段：千问按北京时间，官方按 UTC');
  {
    const mk = (iso) => new Date(iso).getTime();
    const qwenRule = BUILTIN_PRICING.providers['qwen-token-plan-cn'].peakRule;
    const officialRule = BUILTIN_PRICING.providers['deepseek-account'].peakRule;

    // 千问：北京时间 08:00–21:59 忙时，天天如此
    const qwenCases = [
      ['2026-12-10T08:00:00+08:00', 'busy'],
      ['2026-12-10T13:30:00+08:00', 'busy'],
      ['2026-12-10T21:59:00+08:00', 'busy'],
      ['2026-12-10T22:00:00+08:00', 'idle'],
      ['2026-12-10T03:00:00+08:00', 'idle'],
      ['2026-12-12T10:00:00+08:00', 'busy'], // 周六也按同一钟
    ];
    let allOk = true;
    for (const [iso, want] of qwenCases) {
      const got = peakOf(mk(iso), qwenRule);
      if (got !== want) { allOk = false; console.log(`    千问 ${iso} → ${got}，期望 ${want}`); }
    }
    assert(allOk, '千问：北京时间一天两段边界全对', '08:00 起忙 · 22:00 起闲');

    // 官方：UTC 周一至周五 01–04、06–10 忙时，周末全闲
    // 2026-12-07 是周一，12-05 周六，12-06 周日
    const officialCases = [
      ['2026-12-07T01:00:00Z', 'busy'],
      ['2026-12-07T03:59:00Z', 'busy'],
      ['2026-12-07T04:00:00Z', 'idle'],
      ['2026-12-07T06:00:00Z', 'busy'],
      ['2026-12-07T09:59:00Z', 'busy'],
      ['2026-12-07T10:00:00Z', 'idle'],
      ['2026-12-07T00:59:00Z', 'idle'],
      ['2026-12-05T02:00:00Z', 'idle'], // 周六
      ['2026-12-06T07:00:00Z', 'idle'], // 周日
    ];
    let offOk = true;
    for (const [iso, want] of officialCases) {
      const got = peakOf(mk(iso), officialRule);
      if (got !== want) { offOk = false; console.log(`    官方 ${iso} → ${got}，期望 ${want}`); }
    }
    assert(offOk, '官方：UTC 01–04、06–10 + 周末全闲', '即北京 09–12、14–18');

    // 同一时刻两家可能一个忙一个闲：UTC 周一 10:00 = 北京 18:00
    const t = mk('2026-12-07T10:00:00Z');
    assert(peakOf(t, qwenRule) === 'busy' && peakOf(t, officialRule) === 'idle',
      '周一 UTC 10:00：千问忙、官方闲（北京 18:00）');
    const t2 = mk('2026-12-07T20:00:00Z'); // 北京周二 04:00
    assert(peakOf(t2, qwenRule) === 'idle' && peakOf(t2, officialRule) === 'idle',
      '周一 UTC 20:00 两家都闲');

    const day = costOf({ model: 'deepseek-v4.1-flash', provider: 'qwen-token-plan-cn',
      input: 1e6, output: 0, cache: 0, time: mk('2026-12-10T14:00:00+08:00') }, BUILTIN_PRICING);
    const night = costOf({ model: 'deepseek-v4.1-flash', provider: 'qwen-token-plan-cn',
      input: 1e6, output: 0, cache: 0, time: mk('2026-12-10T23:00:00+08:00') }, BUILTIN_PRICING);
    assert(formatYuan(day.costNano, 2) === '2.00', '千问忙时百万输入 = ¥2.00');
    assert(formatYuan(night.costNano, 2) === '1.00', '千问闲时百万输入 = ¥1.00');

    // 官方 deepseek-flash 走别名，套 v4.1-flash 的价
    const offDay = costOf({ model: 'deepseek-flash', provider: 'deepseek-account',
      input: 1e6, output: 0, cache: 0, time: mk('2026-12-07T02:00:00Z') }, BUILTIN_PRICING);
    assert(formatYuan(offDay.costNano, 2) === '2.00', 'deepseek-flash 别名映射到 v4.1-flash，官方忙时 ¥2.00');
  }

  /* ── 5. 账本：原子写 + 锁 + 切片 ─────────────────────── */
  head('5. 账本：原子写、跨进程锁、按月切片');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-store-'));
    const led = new Ledger(tmp);

    const dec = new Date('2026-12-10T12:00:00+08:00').getTime();
    const jan = new Date('2027-01-02T12:00:00+08:00').getTime();

    for (let i = 0; i < 50; i++) {
      led.append({ t: dec + i, session: 'test', model: 'deepseek-v4.1-flash',
        in: 1000, out: 100, cache: 5000, peak: 'busy', costNano: 1720000 });
    }
    led.append({ t: jan, session: 'test', model: 'deepseek-v4.1-flash',
      in: 1000, out: 100, cache: 5000, peak: 'busy', costNano: 1720000 });

    const decRecs = led.readMonth('2026-12');
    const janRecs = led.readMonth('2027-01');
    assert(decRecs.length === 50, '12 月收了 50 条');
    assert(janRecs.length === 1, '跨月自动切片到 2027-01');
    assert(decRecs.length * 1720000 === 50 * 1720000, '12 月总额精确');

    const files = fs.readdirSync(tmp).filter((f) => f.startsWith('ledger-'));
    assert(files.length === 2, '磁盘上正好两份月账本', files.join(' · '));
    assert(!fs.readdirSync(tmp).some((f) => f.endsWith('.tmp')), '没有残留临时文件');
    assert(!fs.readdirSync(tmp).some((f) => f.endsWith('.lock')), '锁已释放');

    // 锁互斥：手工占住锁，第二次写应当超时报错而不是覆盖
    const lockFile = path.join(tmp, 'ledger-2026-12.lock');
    fs.writeFileSync(lockFile, 'someone-else');
    let threw = false;
    try {
      const t0 = Date.now();
      led.append({ t: dec, session: 'test', model: 'deepseek-v4.1-flash',
        in: 1, out: 0, cache: 0, peak: 'busy', costNano: 2000 });
      threw = Date.now() - t0 > 3000;
    } catch (e) {
      threw = /lock timeout/.test(e.message);
    }
    fs.unlinkSync(lockFile);
    assert(threw, '别人占着锁时不会硬写');

    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /* ── 6. 校准：区间系数、充值剔除、收敛 ───────────────── */
  head('6. 校准：真实消费、充值剔除、系数收敛');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-cal-'));
    const led = new Ledger(tmp);
    const t0 = new Date('2026-12-01T12:00:00+08:00').getTime();
    const day = 86400000;

    // 造 31 天、每天 ¥2 的名义消费
    const recs = [];
    for (let i = 0; i < 31; i++) {
      recs.push({ t: t0 + i * day, session: 'cal', model: 'deepseek-v4.1-flash',
        in: 1000, out: 100, cache: 5000, peak: 'busy', costNano: 2000000000 });
    }
    led.appendMany(recs);

    // 账本名义消费：12-01 到 12-15 共 14 天 = ¥28
    const c1 = cal.sumCostInRange(led, t0, t0 + 14 * day);
    const sumCost = (a, b) => cal.sumCostInRange(led, a, b);
    assert(c1 === 28000000000, '区间名义消费 ¥28', cal.iso(t0) + ' 起 14 天');

    const state = cal.emptyState();
    cal.addAnchor(state, t0, yuanToNano(100), '期初');
    cal.addTopup(state, t0 + 3 * day, yuanToNano(50), '充值');
    // 真实消费 ¥30（含 7% 偏差），期末余额 = 100 + 50 - 30 = 120
    const r1 = cal.compute(state, sumCost, t0 + 14 * day);
    assert(r1.anchors === 1, '只有一个锚点时不算校准', '由单锚点给出估计');

    cal.addAnchor(state, t0 + 14 * day, yuanToNano(120), '期末');
    const r2 = cal.compute(state, sumCost, t0 + 14 * day);
    const iv = r2.intervals[0];
    assert(iv.topupNano === yuanToNano(50), '充值已从消费里剔除', '真实消费 = 期初 + 充值 - 期末');
    assert(iv.realNano === yuanToNano(30), '区间真实消费 ¥30');
    assert(Math.abs(r2.ratio - 30 / 28) < 1e-9, '合并系数 = 真实 / 名义', r2.ratio.toFixed(6));
    assert(r2.ratioBp === 10714, '系数落盘用万分比整数', `${r2.ratioBp} bp`);
    // 万分比量化允许 ≤0.001 元误差，对账足够
    assert(Math.abs(cal.applyRatio(28000000000, r2.ratioBp) - yuanToNano(30)) <= 1000000,
      '修正后金额贴回真实值', '误差 ' + (cal.applyRatio(28000000000, r2.ratioBp) - yuanToNano(30)) + ' 纳元');
    assert(r2.estimatedBalanceNano === yuanToNano(120), '估计余额 = 期末锚点', formatYuan(r2.estimatedBalanceNano, 4) + ' 元');
    assert(r2.calibrated && !r2.converged, '单区间不够判收敛');

    // 再加一个区间：名义 ¥28，真实 ¥30，系数一致 → 收敛
    const t1 = t0 + 28 * day;
    cal.addAnchor(state, t1, yuanToNano(90), '第二期末');
    const c2 = cal.sumCostInRange(led, t0 + 14 * day, t1);
    assert(c2 === 28000000000, '第二区间名义消费 ¥28');
    const r3 = cal.compute(state, sumCost, t1);
    assert(r3.intervals.length === 2, '两段区间都算出来了');
    assert(r3.ratioBp === 10714, '合并比率被两段一起加权', `${r3.ratioBp} bp`);
    assert(r3.converged === true, '两段系数一致 → 判收敛');
    assert(r3.estimatedBalanceNano === yuanToNano(90), '估计余额贴住最新锚点',
      formatYuan(r3.estimatedBalanceNano, 4) + ' 元');

    // 异常：期末余额突然多出 10 元（漏记充值）→ 要报警
    const state2 = cal.emptyState();
    cal.addAnchor(state2, t0, yuanToNano(100));
    cal.addAnchor(state2, t0 + 14 * day, yuanToNano(130));
    const r4 = cal.compute(state2, sumCost, t0 + 14 * day + 1);
    assert(r4.warnings.length > 0, '余额对不上时给出警告', r4.warnings[0].slice(0, 30) + '…');

    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /* ── 7. 补算去重：fork 出来的会话不重复记账 ───────────── */
  head('7. 补算去重：同一份对话 fork 两份只记一次');
  {
    const zlib = require('zlib');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-dup-'));
    const sessRoot = path.join(tmp, 'sessions', '--E-deepseek--');

    const mkEvent = (t, inTok, outTok, cacheTok) => JSON.stringify({
      type: 'assistant/message',
      time: t,
      data: {
        message: { source: { kind: 'model', provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash' } },
        usage: { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cacheTok },
      },
    });

    const t0 = new Date('2026-12-08T10:00:00+08:00').getTime();
    const common = [mkEvent(t0, 1000, 100, 5000), mkEvent(t0 + 1000, 1200, 120, 6000)];
    const onlyA = mkEvent(t0 + 2000, 1400, 140, 7000);
    const onlyB = mkEvent(t0 + 3000, 1600, 160, 8000);

    const writeSession = (sid, lines) => {
      const d = path.join(sessRoot, 'session-' + sid);
      fs.mkdirSync(d, { recursive: true });
      const f = path.join(d, 'session.v4.jsonl.zstd');
      fs.writeFileSync(f, zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')));
      return f;
    };

    // A 是原会话，B 是 fork：前两条事件一模一样，之后各自分叉
    const fa = writeSession('aaaaaaaa-1111', [...common, onlyA]);
    const fb = writeSession('bbbbbbbb-2222', [...common, onlyB]);

    const first = backfill([fa, fb], BUILTIN_PRICING, { rootDir: tmp });
    const total = first.fresh.reduce((s, g) => s + g.records.length, 0);
    assert(total === 4, '两份 fork 会话只入账 4 条（2 公共 + 2 分叉）', `实际 ${total} 条`);
    assert(first.dup === 2, '公共事件按指纹跳过 2 条', `重复 ${first.dup} 条`);

    // 落盘后再扫一遍：应当一条都不新增
    const dir = path.join(tmp, 'qwen-token-plan-cn');
    new Ledger(dir).appendMany(first.fresh.flatMap((g) => g.records));
    const second = backfill([fa, fb], BUILTIN_PRICING, { rootDir: tmp });
    assert(second.fresh.length === 0 && second.dup === 6, '重跑不再新增',
      `新增 ${second.fresh.length} 条，重复 ${second.dup} 条`);

    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /* ── 收尾 ─────────────────────────────────────────────── */
  head('结果');
  if (failed === 0) {
    console.log('  \x1b[32m全部通过\x1b[0m');
  } else {
    console.log(`  \x1b[31m${failed} 项失败\x1b[0m`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

/* ══════════════════════════════════════════════════════════
 * 参数与时间
 * ══════════════════════════════════════════════════════════ */

function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--note') opts.note = argv[++i];
    else if (a === '--at') opts.at = argv[++i];
    else if (a === '--data') opts.data = argv[++i];
    else if (a === '--provider') opts.provider = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--pretty') opts.pretty = true;
    else pos.push(a);
  }
  return { pos, opts };
}

function parseTime(s) {
  if (!s) return Date.now();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(s + 'T12:00:00+08:00').getTime();
  const t = new Date(s).getTime();
  if (!Number.isFinite(t)) throw new Error('bad time: ' + s);
  return t;
}

/**
 * 账本按服务商分本：data/<provider>/ledger-YYYY-MM.json
 * provider 是事件里带的那一串 id（qwen-token-plan-cn / deepseek-account），
 * 不是 URL——同一家中转挂的模型和官方直连是两本账。
 */
function dataRoot(opts) {
  return opts.data || DATA_ROOT;
}

function providerDir(opts, provider) {
  return path.join(dataRoot(opts), provider);
}

function providerOf(opts) {
  return opts.provider || DEFAULT_PROVIDER;
}

/** 列出 data/ 下已有的 provider 目录。 */
function listProviders(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch (e) {
    return [];
  }
}

/* ══════════════════════════════════════════════════════════
 * backfill —— 历史补算
 * ══════════════════════════════════════════════════════════ */

function runBackfill(argv) {
  const { pos, opts } = parseArgs(argv);
  const from = pos[0] ? new Date(pos[0] + 'T00:00:00+08:00').getTime() : 0;
  const to = pos[1] ? new Date(pos[1] + 'T00:00:00+08:00').getTime() + 86400000 : Date.now() + 60000;
  const root = dataRoot(opts);

  const pricing = loadPricing(PRICING_FILE);
  const files = collectSessionFiles(SESSION_ROOT);
  const { fresh, dup, skipped, byDay } = backfill(files, pricing, { from, to, rootDir: root });

  console.log(`价目来源：${pricing.source === 'file' ? 'pricing.json' : '内置兜底'}`);
  const scanned = fresh.reduce((s, g) => s + g.records.length, 0) + dup;
  console.log(`会话文件 ${files.length} 个，扫出可记调用 ${scanned} 条，重复跳过 ${dup} 条`);
  if (skipped.noPrice) console.log(`另有 ${skipped.noPrice} 条因模型没配价被跳过`);

  if (!fresh.length) {
    console.log('没有需要补的新账。');
    return;
  }

  for (const d of byDay) {
    console.log(`  ${d.day}  ${String(d.n).padStart(4)} 条  ¥${formatYuan(d.nano, 4)}`);
  }
  for (const g of fresh) {
    const sum = g.records.reduce((s, r) => s + r.costNano, 0);
    console.log(`  ${g.provider}：${g.records.length} 条  ¥${formatYuan(sum, 4)}`);
  }

  if (opts.dryRun) {
    console.log('（dry-run：没有写盘）');
    return;
  }
  for (const g of fresh) {
    const dir = providerDir(opts, g.provider);
    const led = new Ledger(dir);
    const res = led.appendMany(g.records);
    for (const r of res) {
      console.log(`已入账 ${g.provider}/${r.month}：${r.count} 条  ¥${formatYuan(r.totalNano, 4)}`);
    }
  }
}

/* ══════════════════════════════════════════════════════════
 * balance / topup —— 锚点与充值
 * ══════════════════════════════════════════════════════════ */

function runBalance(argv) {
  const { pos, opts } = parseArgs(argv);
  if (!pos[0]) { console.error('用法：node cli.js balance <元> [--provider 名称] [--at 时间] [--note 备注]'); process.exit(2); }
  const provider = providerOf(opts);
  const dir = providerDir(opts, provider);
  const t = parseTime(opts.at);
  const state = cal.loadState(dir);
  state.provider = provider;
  const item = cal.addAnchor(state, t, yuanToNano(Number(pos[0])), opts.note);

  // 顺手把系数缓存刷新进 state
  const led = new Ledger(dir);
  const r = cal.compute(state, (a, b) => cal.sumCostInRange(led, a, b), Date.now());
  state.calibrationBp = r.ratioBp;
  cal.saveState(dir, state);

  console.log(`锚点已记：${cal.iso(t)} 余额 ¥${formatYuan(item.balanceNano, 4)}` +
    (item.note ? `（${item.note}）` : ''));
  console.log(`现在共 ${state.anchors.length} 个锚点，系数 ${(r.ratioBp / 10000).toFixed(4)}` +
    (r.calibrated ? (r.converged ? '（已收敛）' : '（尚未收敛）') : '（样本不足）'));
}

function runTopup(argv) {
  const { pos, opts } = parseArgs(argv);
  if (!pos[0]) { console.error('用法：node cli.js topup <元> [--provider 名称] [--at 时间] [--note 备注]'); process.exit(2); }
  const provider = providerOf(opts);
  const dir = providerDir(opts, provider);
  const t = parseTime(opts.at);
  const state = cal.loadState(dir);
  state.provider = provider;
  const item = cal.addTopup(state, t, yuanToNano(Number(pos[0])), opts.note);
  cal.saveState(dir, state);
  console.log(`充值已记：${cal.iso(t)} ¥${formatYuan(item.amountNano, 4)}` + (item.note ? `（${item.note}）` : ''));
}

/* ══════════════════════════════════════════════════════════
 * calibrate / status
 * ══════════════════════════════════════════════════════════ */

function buildView(dir, now) {
  const state = cal.loadState(dir);
  const led = new Ledger(dir);
  const sumCost = (a, b) => cal.sumCostInRange(led, a, b);
  const r = cal.compute(state, sumCost, now);
  return { state, r, led };
}

function viewJson(v) {
  const { r, provider } = v;
  return {
    provider: provider || null,
    anchors: r.anchors,
    ratioBp: r.ratioBp,
    ratio: Number(r.ratio.toFixed(6)),
    calibrated: r.calibrated,
    converged: r.converged,
    estimatedYuan: r.estimatedBalanceNano == null ? null : Number(nanoToYuan(r.estimatedBalanceNano).toFixed(4)),
    intervals: r.intervals.map((it) => ({
      from: cal.iso(it.from),
      to: cal.iso(it.to),
      nominalYuan: Number(nanoToYuan(it.nominalNano).toFixed(4)),
      realYuan: Number(nanoToYuan(it.realNano).toFixed(4)),
      topupYuan: Number(nanoToYuan(it.topupNano).toFixed(4)),
      ratio: it.ratio == null ? null : Number(it.ratio.toFixed(4)),
    })),
    warnings: r.warnings,
  };
}

function printCalibrate(view, pretty) {
  const { r, provider } = view;
  if (!pretty) {
    console.log(JSON.stringify(viewJson(view)));
    return;
  }

  console.log(`\n${provider ? '[' + provider + '] ' : ''}锚点 ${r.anchors} 个，区间 ${r.intervals.length} 段`);
  console.log(`全局系数 ${(r.ratioBp / 10000).toFixed(4)}（真实 / 名义）` +
    (r.calibrated ? (r.converged ? '，已收敛' : '，尚未收敛') : '，样本不足'));
  for (const it of r.intervals) {
    console.log(`  ${cal.iso(it.from)} → ${cal.iso(it.to)}  ` +
      `名义 ¥${formatYuan(it.nominalNano, 4)}  真实 ¥${formatYuan(it.realNano, 4)}  ` +
      `充值 ¥${formatYuan(it.topupNano, 4)}  系数 ${it.ratio == null ? '—' : it.ratio.toFixed(4)}`);
  }
  if (r.estimatedBalanceNano != null) {
    console.log(`估计当前余额 ¥${formatYuan(r.estimatedBalanceNano, 4)}`);
  }
  for (const w of r.warnings) console.log(`⚠ ${w}`);
}

/** 今天（北京时间）的账本消费。 */
function todayNanoOf(led) {
  const nowT = Date.now();
  const sh = new Date(nowT + 8 * 3600e3);
  const day0 = Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate()) - 8 * 3600e3;
  return cal.sumCostInRange(led, day0, day0 + 86400000);
}

function runCalibrate(argv) {
  const { opts } = parseArgs(argv);
  const root = dataRoot(opts);

  if (opts.provider) {
    const dir = providerDir(opts, opts.provider);
    printCalibrate({ provider: opts.provider, ...buildView(dir, Date.now()) }, opts.pretty);
    return;
  }

  const views = listProviders(root)
    .map((p) => ({ provider: p, ...buildView(providerDir(opts, p), Date.now()) }));
  if (opts.pretty) {
    if (!views.length) { console.log('（data/ 下还没有账本，先跑 backfill）'); return; }
    for (const v of views) printCalibrate(v, true);
    return;
  }
  console.log(JSON.stringify({ providers: views.map(viewJson) }));
}

function runStatus(argv) {
  const { opts } = parseArgs(argv);
  const root = dataRoot(opts);

  if (opts.provider) {
    const view = { provider: opts.provider, ...buildView(providerDir(opts, opts.provider), Date.now()) };
    const todayNano = todayNanoOf(view.led);
    const correctedNano = cal.applyRatio(todayNano, view.r.ratioBp);
    if (opts.pretty) {
      printCalibrate(view, true);
      console.log(`今日消费 ¥${formatYuan(correctedNano, 4)}（名义 ¥${formatYuan(todayNano, 4)}，系数 ${(view.r.ratioBp / 10000).toFixed(4)}）`);
      return;
    }
    console.log(JSON.stringify({
      ...viewJson(view),
      todayYuan: Number(nanoToYuan(correctedNano).toFixed(4)),
      nominalTodayYuan: Number(nanoToYuan(todayNano).toFixed(4)),
    }));
    return;
  }

  const names = listProviders(root);
  const rows = names.map((p) => {
    const view = { provider: p, ...buildView(providerDir(opts, p), Date.now()) };
    const todayNano = todayNanoOf(view.led);
    const correctedNano = cal.applyRatio(todayNano, view.r.ratioBp);
    return { view, todayNano, correctedNano };
  });

  if (opts.pretty) {
    if (!rows.length) { console.log('（data/ 下还没有账本，先跑 backfill）'); return; }
    for (const { view, todayNano, correctedNano } of rows) {
      printCalibrate(view, true);
      console.log(`今日消费 ¥${formatYuan(correctedNano, 4)}（名义 ¥${formatYuan(todayNano, 4)}）`);
    }
    return;
  }
  console.log(JSON.stringify({
    providers: rows.map(({ view, todayNano, correctedNano }) => ({
      ...viewJson(view),
      todayYuan: Number(nanoToYuan(correctedNano).toFixed(4)),
      nominalTodayYuan: Number(nanoToYuan(todayNano).toFixed(4)),
    })),
    totalTodayYuan: Number(nanoToYuan(rows.reduce((s, x) => s + x.correctedNano, 0)).toFixed(4)),
  }));
}

/* ══════════════════════════════════════════════════════════
 * 入口
 * ══════════════════════════════════════════════════════════ */

function usage() {
  console.log(`用法：node cli.js <命令>

  check                     跑算法自检
  backfill [from] [to]      扫会话历史补账（YYYY-MM-DD，可重跑，自动去重）
  balance <元>              报真实余额（锚点），可选 --provider --at --note
  topup <元>                记充值，可选 --provider --at --note
  calibrate [--provider]    重算修正系数，默认汇总所有 provider，单行 JSON
  status [--provider]       估计余额 + 今日消费，默认汇总所有 provider，单行 JSON

provider 是事件里带的 id：qwen-token-plan-cn、deepseek-account
环境变量：LEDGER_DATA 账本根目录（默认 ./data），DSH_SESSIONS 会话根目录`);
}

const commands = {
  check: runCheck,
  backfill: runBackfill,
  balance: runBalance,
  topup: runTopup,
  calibrate: runCalibrate,
  status: runStatus,
};

const cmd = process.argv[2] || 'check';
if (commands[cmd]) commands[cmd](process.argv.slice(3));
else { usage(); process.exit(2); }