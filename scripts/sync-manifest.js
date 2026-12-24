#!/usr/bin/env node
/* 用真实产物重写 dist/remote-manifest.json 与 dist/public/remote-manifest.json。
 *
 * 为什么要有这个脚本：1.7.201~1.7.204 都是直接跑 build-client-exe.js 出包、没走 pack
 * 流水线生成清单，结果两份 remote-manifest.json 一直停在 1.7.200 —— 客户端检查更新
 * 读到 1.7.200 的版本号，判定「已是最新」，新包永远推不下去；下载页的 sha256 与体积
 * 也跟实际包对不上。之前是临时 node 脚本手改的，这次落成正式脚本，出包后一条命令收口。
 *
 * 用法：node scripts/sync-manifest.js [--check]
 *   --check  只比对不写盘，不一致就以 exit 1 退出（可挂门禁）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const CHECK_ONLY = process.argv.includes('--check');

function sha256(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function die(msg) {
  console.error('[FAIL] ' + msg);
  process.exit(1);
}

const releasePath = path.join(DIST, 'release.json');
if (!fs.existsSync(releasePath)) die('dist/release.json 不存在，先出包');
const rel = JSON.parse(fs.readFileSync(releasePath, 'utf8'));
const ver = rel.versionName;
const code = rel.versionCode;
if (!ver || !code) die('release.json 缺 versionName/versionCode');

/* ---- 1) 定位真实产物 ---- */
const setupPath = path.join(DIST, 'desktop-setup.exe');
const hapPath = path.join(DIST, 'honghub-harmony.hap');
if (!fs.existsSync(setupPath)) die('dist/desktop-setup.exe 不存在');
if (!fs.existsSync(hapPath)) die('dist/honghub-harmony.hap 不存在');

/* 1.7.205 修复：候选里必须排除「（开发端）」包。
   pack-dev-zip.js 出的开发端 zip 名字同样以「鸿汇影免安装 」开头、mtime 还更新，
   按 mtime 取最新就会把开发端包当成客户免安装包：portableSha256/Size 指向开发端包
   （客户下载到开发端包 = 内容泄露），且清单与真实客户包不一致，门禁 STALE。 */
const zipCandidates = fs.readdirSync(DIST)
  .filter(function (f) { return /^鸿汇影免安装 .*\.zip$/.test(f) && f.indexOf('（开发端）') < 0; })
  .map(function (f) { return { name: f, p: path.join(DIST, f), m: fs.statSync(path.join(DIST, f)).mtimeMs }; })
  .sort(function (a, b) { return b.m - a.m; });
if (!zipCandidates.length) die('dist 里没有客户版「鸿汇影免安装 *.zip」');
const zip = zipCandidates[0];
if (zip.name.indexOf(ver) < 0) die('免安装包版本与 release.json 不一致：' + zip.name + ' vs v' + ver);

/* ---- 2) 真实哈希，并与 release.json 交叉校验 ---- */
const setupSize = fs.statSync(setupPath).size;
const setupSha = sha256(setupPath);
const hapSize = fs.statSync(hapPath).size;
const hapSha = sha256(hapPath);

if (rel.artifacts && rel.artifacts.desktop) {
  if (rel.artifacts.desktop.size !== setupSize) die('Setup 体积与 release.json 不符：' + setupSize + ' vs ' + rel.artifacts.desktop.size);
  if (rel.artifacts.desktop.sha256 !== setupSha) die('Setup 哈希与 release.json 不符');
}
if (rel.artifacts && rel.artifacts.hap) {
  if (rel.artifacts.hap.size !== hapSize) die('HAP 体积与 release.json 不符：' + hapSize + ' vs ' + rel.artifacts.hap.size);
  if (rel.artifacts.hap.sha256 !== hapSha) die('HAP 哈希与 release.json 不符');
}

const zipSize = fs.statSync(zip.p).size;
if (zipSize < 1024 * 1024) die('免安装包体积异常（可能是打包中断留下的空壳）：' + zipSize + ' B');
const zipSha = sha256(zip.p);

/* ---- 3) 改写两份清单（保留 channel/distribution/baseUrl 等既有字段） ---- */
const targets = [
  path.join(DIST, 'remote-manifest.json'),
  path.join(DIST, 'public', 'remote-manifest.json')
];

function buildManifest(old) {
  const m = old ? Object.assign({}, old) : {};
  m.schema = m.schema || 1;
  m.channel = m.channel || 'stable';
  m.versionName = ver;
  m.versionCode = code;
  m.publishedAt = rel.publishedAt || m.publishedAt;
  m.distribution = m.distribution || 'direct-funnel';
  m.offline = false;
  m.desktopSha256 = setupSha;
  m.desktopSize = setupSize;
  m.portableSha256 = zipSha;
  m.portableSize = zipSize;
  m.hapSha256 = hapSha;
  m.hapSize = hapSize;
  /* 1.7.205 修复：以前只继承 old 的 portableUrl，从 1.7.201 起它就死在
     「…/download/鸿汇影免安装 1.7.204.zip」——包早就换名了，客户点免安装下载必 404。
     URL 必须跟真实 zip 文件名一起原子更新。 */
  if (m.baseUrl) m.portableUrl = m.baseUrl + '/download/' + encodeURIComponent(zip.name);
  m.features = rel.features || m.features;
  m.generatedAt = new Date().toISOString();
  return m;
}

// 比对时剔除 generatedAt：它每次生成都会变，否则 --check 永远判自己不一致
function comparable(text) {
  try {
    const o = JSON.parse(text);
    delete o.generatedAt;
    return JSON.stringify(o);
  } catch (e) { return text; }
}

let changed = 0;
targets.forEach(function (t) {
  let old = null;
  if (fs.existsSync(t)) {
    try { old = JSON.parse(fs.readFileSync(t, 'utf8')); } catch (e) { old = null; }
  }
  const next = buildManifest(old);
  const text = JSON.stringify(next, null, 2) + '\n';
  const prevText = fs.existsSync(t) ? fs.readFileSync(t, 'utf8') : '';
  if (comparable(prevText) === comparable(text)) return;
  changed++;
  if (CHECK_ONLY) {
    console.error('[STALE] ' + path.relative(ROOT, t) + ' 与产物不一致（应为 v' + ver + ' / #' + code + '）');
    return;
  }
  fs.mkdirSync(path.dirname(t), { recursive: true });
  fs.writeFileSync(t, text, 'utf8');
  console.log('[写入] ' + path.relative(ROOT, t) + ' → v' + ver + ' / #' + code);
});

if (CHECK_ONLY) {
  if (changed) process.exit(1);
  console.log('[PASS] 更新清单与产物一致：v' + ver + ' / #' + code);
} else {
  console.log('  exe ' + setupSize + ' B · ' + setupSha.slice(0, 12));
  console.log('  zip ' + zipSize + ' B · ' + zipSha.slice(0, 12));
  console.log('  hap ' + hapSize + ' B · ' + hapSha.slice(0, 12));
  console.log(changed ? '[完成] 两份清单已对齐' : '[完成] 两份清单本来就是最新的');
}
