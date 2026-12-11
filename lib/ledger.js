'use strict';

const fs = require('fs');
const path = require('path');

/**
 * ledger.js —— 账本落盘。
 *
 * 三条硬约束：
 *  1. 原子写：先写 .tmp，再 rename 覆盖。断电只会丢掉这一次，不会写坏旧文件。
 *  2. 跨进程锁：用 O_EXCL 独占创建 .lock，抢不到就退让重试；进程死了会自动过期。
 *  3. 按月切片：记录写进 ledger-YYYY-MM.json，过月自动另起一份，单文件不会无限涨。
 */

const LOCK_STALE_MS = 30 * 1000;
const LOCK_RETRY_MS = 40;
const LOCK_TIMEOUT_MS = 5 * 1000;

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* 极短自旋，避免引入异步 */
  }
}

function acquireLock(dir, name) {
  const lockPath = path.join(dir, name + '.lock');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  fs.mkdirSync(dir, { recursive: true });

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try { fs.unlinkSync(lockPath); } catch (e) { /* 已删就算了 */ }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // 锁主进程已死或锁过期，直接清掉重抢
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (e) { /* 拿不到 stat 就当作别人的，继续等 */ }
      if (Date.now() > deadline) throw new Error(`lock timeout: ${lockPath}`);
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2));
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function monthKey(timestamp) {
  const d = new Date(Number(timestamp) + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

class Ledger {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  recordFile(month) {
    return path.join(this.dir, `ledger-${month}.json`);
  }

  stateFile() {
    return path.join(this.dir, 'state.json');
  }

  /** 读某个月的记录；文件不存在或损坏一律返回空数组，不让调用方崩。 */
  readMonth(month) {
    const f = this.recordFile(month);
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      return Array.isArray(j.records) ? j.records : [];
    } catch (e) {
      return [];
    }
  }

  /** 追加一条记录。返回落盘后的当月记录数与总额。 */
  append(record) {
    const month = monthKey(record.t);
    const release = acquireLock(this.dir, `ledger-${month}`);
    try {
      this.backupDaily(month);
      const records = this.readMonth(month);
      records.push(record);
      const totalNano = records.reduce((s, r) => s + (Number(r.costNano) || 0), 0);
      atomicWriteJson(this.recordFile(month), {
        version: 1,
        month,
        totalNano,
        records,
      });
      return { month, count: records.length, totalNano };
    } finally {
      release();
    }
  }

  /** 一次写入多条，只抢一次锁。 */
  appendMany(list) {
    if (!list.length) return [];
    const byMonth = new Map();
    for (const r of list) {
      const m = monthKey(r.t);
      if (!byMonth.has(m)) byMonth.set(m, []);
      byMonth.get(m).push(r);
    }
    const out = [];
    for (const [month, recs] of byMonth) {
      const release = acquireLock(this.dir, `ledger-${month}`);
      try {
        this.backupDaily(month);
        const records = this.readMonth(month);
        records.push(...recs);
        const totalNano = records.reduce((s, r) => s + (Number(r.costNano) || 0), 0);
        atomicWriteJson(this.recordFile(month), {
          version: 1,
          month,
          totalNano,
          records,
        });
        out.push({ month, count: records.length, totalNano });
      } finally {
        release();
      }
    }
    return out;
  }

  readState() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile(), 'utf8'));
    } catch (e) {
      return null;
    }
  }

  writeState(state) {
    const release = acquireLock(this.dir, 'state');
    try {
      atomicWriteJson(this.stateFile(), state);
    } finally {
      release();
    }
  }

  /**
   * 每天第一次写入之前，先把改动前那份复制到 backups/，只留最近 7 份。
   * 备份的是「改之前」的样子，所以必须抢到锁、在写入之前调用。
   */
  backupDaily(month) {
    try {
      const src = this.recordFile(month);
      if (!fs.existsSync(src)) return;
      const dir = path.join(this.dir, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      const dst = path.join(dir, `ledger-${key}.json`);
      if (fs.existsSync(dst)) return;
      fs.copyFileSync(src, dst);
      const keep = fs
        .readdirSync(dir)
        .filter((f) => /^ledger-\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort();
      while (keep.length > 7) fs.unlinkSync(path.join(dir, keep.shift()));
    } catch (e) {
      /* 备份失败不影响记账 */
    }
  }
}

module.exports = { Ledger, atomicWriteJson, acquireLock, monthKey };