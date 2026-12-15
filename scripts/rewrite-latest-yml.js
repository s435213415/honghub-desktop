#!/usr/bin/env node
/* 重写自动更新清单 latest.yml / latest-arm64.yml
 *
 * 为什么需要这个脚本（1.7.149 事故）：
 *   出包顺序里 electron-builder 最后跑一次，会把它自己产出的原生格式 latest.yml
 *   覆盖到 dist 根：url 写成 `honghub-desktop-setup-1.7.149.exe`。
 *   但发布目录里真实文件名是 `honghub/v1.7.149/desktop-setup.exe`，
 *   于是线上更新清单指向一个 404 的地址 —— 客户端自动更新静默失败，没有任何报错。
 *   build-archs.js 本来会按 archs.json 重写成正确格式，但它一跑就重编安装包（几分钟），
 *   为了改两个 yml 不值得。本脚本只读 archs.json + 已产出的安装包，原地重写清单。
 *
 * 口径与 build-archs.js 的 writeLatestYml 保持一致：
 *   - 哈希按 dist 根的最新产物算（public 里的副本可能是上一轮旧的）
 *   - url 写发布目录里的真实相对路径 `honghub/v<版本>/desktop-setup.exe`
 *   - arm64 无原生包，回退 x64 通用包（Windows ARM64 经系统模拟运行）
 *
 * 用法：node scripts/rewrite-latest-yml.js [--check]
 *   --check  只校验不写盘；清单与真实产物不一致时退出码 3
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PUB = path.join(DIST, 'public');
const CHECK_ONLY = process.argv.includes('--check');

function log(m) { console.log('[latest.yml] ' + m); }

function sha512b64(p) {
  const h = crypto.createHash('sha512');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('base64');
}

function build(ver, url, file) {
  const sha = sha512b64(file);
  const size = fs.statSync(file).size;
  return [
    'version: ' + ver,
    'files:',
    '  - url: ' + url,
    '    sha512: ' + sha,
    '    size: ' + size,
    'path: ' + url,
    'sha512: ' + sha,
    "releaseDate: '" + new Date().toISOString() + "'",
    ''
  ].join('\n');
}

/* 校验清单内部自洽：url 指向的文件必须在发布目录里真实存在 */
function verify(body, pubRoot) {
  const m = body.match(/^path: (.+)$/m);
  if (!m) return '清单缺 path 行';
  const target = path.join(pubRoot, m[1]);
  if (!fs.existsSync(target)) return 'path 指向的文件不存在：' + m[1];
  const want = body.match(/^sha512: (.+)$/m)[1];
  const got = sha512b64(target);
  if (want !== got) return 'sha512 与实际文件不符：' + m[1];
  const sizeLine = body.match(/    size: (\d+)/);
  if (sizeLine && Number(sizeLine[1]) !== fs.statSync(target).size) return 'size 与实际文件不符：' + m[1];
  return '';
}

(function main() {
  const snapPath = path.join(DIST, 'archs.json');
  if (!fs.existsSync(snapPath)) { log('缺 dist/archs.json，先跑 build-archs.js'); process.exit(1); }
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  const ver = String(snap.versionName || '');
  if (!ver) { log('archs.json 无 versionName'); process.exit(1); }
  const x64 = snap.archs && snap.archs.x64;
  if (!x64 || x64.status !== 'ready') { log('archs.json 里 x64 不是 ready，拒绝改写'); process.exit(1); }

  const exe = path.join(DIST, 'desktop-setup.exe');
  if (!fs.existsSync(exe)) { log('缺 dist/desktop-setup.exe'); process.exit(1); }
  const realSize = fs.statSync(exe).size;
  const realSha = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
  if (x64.size && realSize !== x64.size) { log('体积与 archs.json 不符：实际 ' + realSize + ' / 快照 ' + x64.size); process.exit(1); }
  if (x64.sha256 && realSha !== x64.sha256) { log('sha256 与 archs.json 不符：实际 ' + realSha.slice(0, 16) + ' / 快照 ' + x64.sha256.slice(0, 16)); process.exit(1); }

  const url = 'honghub/v' + ver + '/desktop-setup.exe';
  const pubVerDir = path.join(PUB, 'honghub', 'v' + ver, 'desktop-setup.exe');
  if (!fs.existsSync(pubVerDir)) log('注意：发布目录里还没有 ' + path.join('honghub', 'v' + ver, 'desktop-setup.exe') + '，发布时由 auto-release 回灌');

  const body = build(ver, url, exe);

  /* 落盘前先用发布目录自检：版本目录里应已有同名文件且哈希一致，否则发布后仍是 404 */
  const pubRoot = fs.existsSync(pubVerDir) ? PUB : null;
  const problems = [];
  if (pubRoot) {
    const err = verify(body, PUB);
    if (err) problems.push(err);
  }

  if (CHECK_ONLY) {
    for (const yml of ['latest.yml', 'latest-arm64.yml']) {
      const p = path.join(PUB, yml);
      if (!fs.existsSync(p)) { log('缺 ' + yml); process.exitCode = 3; continue; }
      const txt = fs.readFileSync(p, 'utf8');
      const err = verify(txt, PUB);
      if (err) { log(yml + ' 不合规：' + err); process.exitCode = 3; }
      else log(yml + ' 合规（' + txt.match(/version: (.+)/)[1] + '）');
    }
    return;
  }

  if (problems.length) { log('拒绝写盘：' + problems.join('；')); process.exit(1); }

  /* x64 */
  fs.writeFileSync(path.join(DIST, 'latest.yml'), body);
  if (fs.existsSync(PUB)) fs.writeFileSync(path.join(PUB, 'latest.yml'), body);
  log('latest.yml → ' + url + ' · ' + realSize + ' B');

  /* arm64：无原生包，清单指向同一份 x64 通用包（与 archs.json 的 fallbackTo 一致） */
  const bodyArm = build(ver, url, exe);
  fs.writeFileSync(path.join(DIST, 'latest-arm64.yml'), bodyArm);
  if (fs.existsSync(PUB)) fs.writeFileSync(path.join(PUB, 'latest-arm64.yml'), bodyArm);
  log('latest-arm64.yml → 回退 x64 通用包 · ' + ver);

  log('完成');
})();