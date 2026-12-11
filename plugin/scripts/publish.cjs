'use strict';

/**
 * 不依赖 npm CLI 的发布脚本。
 *   用法：NPM_TOKEN=xxx node scripts/publish.cjs [--dry]
 *
 * 流程：造 tarball → 算 shasum/integrity → PUT 到 registry。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REGISTRY = 'https://registry.npmjs.org';
const PKG_DIR = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
const dry = process.argv.includes('--dry');
const token = process.env.NPM_TOKEN;

if (!token && !dry) {
  console.error('缺少 NPM_TOKEN 环境变量');
  process.exit(1);
}

const FILES = [
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'package.json',
  'pricing.json',
  'README.md',
  'lib',
  'locale',
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-pack-'));
const stage = path.join(tmp, 'package');
fs.mkdirSync(stage, { recursive: true });

// 先把仓库根的 lib/ 和 pricing.json 搬进插件目录再打包 ——
// 少了这一步，包里就没有 lib，装上直接跑不起来（0.3.1 就是这么发坏的）
try {
  execFileSync(process.execPath, [path.join(__dirname, 'prepack.cjs')], { stdio: 'inherit' });
} catch (err) {
  console.error('prepack 失败，打包中止：' + String((err && err.message) || err));
  process.exit(1);
}

let copied = 0;
const missing = [];
for (const name of FILES) {
  const src = path.join(PKG_DIR, name);
  if (!fs.existsSync(src)) {
    console.warn(`跳过（不存在）：${name}`);
    missing.push(name);
    continue;
  }
  fs.cpSync(src, path.join(stage, name), { recursive: true });
  copied++;
}
if (missing.length) {
  console.error('缺东西，打包中止：' + missing.join('、'));
  process.exit(1);
}
console.log(`暂存 ${copied} 项 → ${stage}`);

const tarball = path.join(tmp, `${pkg.name.replace(/^@[^/]+\//, '')}-${pkg.version}.tgz`);
execFileSync('tar', ['-czf', tarball, '-C', tmp, 'package'], { stdio: 'inherit' });

const buf = fs.readFileSync(tarball);
const shasum = crypto.createHash('sha1').update(buf).digest('hex');
const integrity = 'sha512-' + crypto.createHash('sha512').update(buf).digest('base64');
console.log(`tarball ${(buf.length / 1024).toFixed(1)} KB`);
console.log(`shasum    ${shasum}`);
console.log(`integrity ${integrity.slice(0, 32)}…`);

const filename = path.basename(tarball);
const cleanPkg = { ...pkg };
delete cleanPkg.scripts;

const manifest = {
  _id: pkg.name,
  name: pkg.name,
  description: pkg.description,
  access: (pkg.publishConfig && pkg.publishConfig.access) || 'public',
  'dist-tags': { latest: pkg.version },
  versions: {
    [pkg.version]: {
      ...cleanPkg,
      _id: `${pkg.name}@${pkg.version}`,
      dist: {
        integrity,
        shasum,
        tarball: `${REGISTRY}/${pkg.name}/-/${filename}`,
      },
    },
  },
  _attachments: {
    [filename]: {
      content_type: 'application/octet-stream',
      data: buf.toString('base64'),
      length: buf.length,
    },
  },
};

if (dry) {
  const out = path.join(PKG_DIR, 'publish-manifest.json');
  fs.writeFileSync(out, JSON.stringify(manifest, null, 2));
  console.log(`\n--dry 模式，清单写到 ${out}（${(JSON.stringify(manifest).length / 1024).toFixed(1)} KB）`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

const url = `${REGISTRY}/${pkg.name.replace('/', '%2F')}`;
console.log(`\nPUT ${url}`);

(async () => {
  let res, body;
  try {
    res = await fetch(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(manifest),
    });
    body = await res.text();
  } catch (err) {
    console.error('请求失败：', err.message);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  }

  console.log(`HTTP ${res.status}`);
  if (res.ok) {
    console.log(`\n发布成功：${pkg.name}@${pkg.version}`);
    console.log(`查看：https://www.npmjs.com/package/${pkg.name}`);
  } else {
    console.error(body.slice(0, 800));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(res.ok ? 0 : 1);
})();