#!/usr/bin/env node
'use strict';
/* 只刷新「客户下载中心」首页 dist/public/index.html 的版本口径，不动任何成品。
   为什么需要它：index.html 是硬编码页面（版本徽标、三张卡的直链/体积/sha256 都是静态文本），
   auto-release.js 里的 syncDownloadPage() 会刷新它，但那条链要跑完整发版（含 arm64 五件哈希基线）。
   只发 x64 的版本走 publish-flow 时会漏掉这一步，导致「清单已是新版、页面还是旧版、按钮指向空目录」。
   用法：node scripts/refresh-download-page.js
   行为：任何一条替换没命中直接 exit(1)，绝不静默放过。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PUB = path.join(ROOT, 'dist/public');
const PAGE = path.join(PUB, 'index.html');
const MAN = path.join(PUB, 'remote-manifest.json');

const man = JSON.parse(fs.readFileSync(MAN, 'utf8'));
const V = man.versionName;
const C = man.versionCode;
let html = fs.readFileSync(PAGE, 'utf8');
const before = html;

function n(x) { return String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

const bin = path.join(PUB, 'honghub', 'v' + V, 'honghub-desktop-' + V + '-win.bin');
const binSize = fs.statSync(bin).size;
const binSha = sha(bin);
const today = new Date();
const dateStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');

const rules = [
  /* 版本徽标 */
  [/(<span class="badge"[^>]*>)v[\d.]+(<\/span>)/, '$1v' + V + '$2'],
  /* 副标题：日期 · 版本号 / 包号 */
  [/(<div class="sub"[^>]*>)[\d-]+ 发布 · 版本号 [\d.]+ \/ #\d+/, '$1' + dateStr + ' 发布 · 版本号 ' + V + ' / #' + C],
  /* 所有版本目录直链统一换版本 */
  [/\/honghub\/v[\d.]+\//g, '/honghub/v' + V + '/'],
  /* 安装版卡：体积 / 按钮文案 / sha256（按卡片锚点定位，不能只用通用 meta 正则，否则三张卡互相覆盖） */
  [/体积 [\d,]+ B(<\/p>\s*<a class="btn"[^>]*>[^<]*<\/a>)/, '体积 ' + n(man.desktopSize) + ' B$1'],
  [/下载 Setup [\d.]+\.exe/, '下载 Setup ' + V + '.exe'],
  [/(desktop-setup\.exe[^>]*>[^<]*<\/a>\s*<div class="meta"[^>]*>sha256 )[0-9a-f]{64}/, '$1' + man.desktopSha256],
  /* 免安装卡：体积 / 按钮文案 / 文件名 / sha256 */
  [/体积 [\d,]+ B · 后缀是 \.bin/, '体积 ' + n(binSize) + ' B · 后缀是 .bin'],
  [/下载免安装包 [\d.]+（x64）/, '下载免安装包 ' + V + '（x64）'],
  [/honghub-desktop-[\d.]+-win\.bin/g, 'honghub-desktop-' + V + '-win.bin'],
  [/(honghub-desktop-["\d.a-zA-Z-]*-win\.bin[^>]*>[^<]*<\/a>\s*<div class="meta"[^>]*>sha256 )[0-9a-f]{64}/, '$1' + binSha],
  /* HAP 卡：体积 / sha256（第二条 meta 已被上面替换掉，这里定向匹配 hap 链接后的 meta） */
  [/(HongHubMovie\.hap[^>]*>[^<]*<\/a>\s*<div class="meta"[^>]*>sha256 )[0-9a-f]{64}/, '$1' + man.hapSha256],
  [/体积 2,[\d,]+ B<\/p>\s*(<a class="btn"[^>]*>[^<]*HongHubMovie\.hap)/, '体积 ' + n(man.hapSize) + ' B</p>\n$1'],
  /* ARM64 说明里的版本号 */
  [/[1-9]\.[\d.]+ 只发 x64 包/, V + ' 只发 x64 包'],
];

let miss = [];
for (const [re, rep] of rules) {
  if (!re.test(html)) { miss.push(re.source); continue; }
  html = html.replace(re, rep);
}

/* 1.7.145：客户页不该出现开发侧操作指引。
   「📤 上传成品（开发端）」卡片里写着 npm start 与 127.0.0.1:8787/admin，
   是给开发者的说明，去掉；本机运维台入口不受影响。已去掉过就跳过（幂等）。 */
const devCard = /<div class="card"[^>]*><h2[^>]*>📤 上传成品（开发端）<\/h2>[\s\S]*?<\/div><\/div>\s*/;
if (devCard.test(html)) {
  html = html.replace(devCard, '');
  console.log('· 已移除客户页上的「上传成品（开发端）」卡片');
}
if (miss.length) {
  console.error('✘ 以下规则没有命中，页面结构可能已变，拒绝写入：');
  for (const m of miss) console.error('   ' + m);
  process.exit(1);
}

if (html === before) { console.log('页面已是 v' + V + ' 口径，无需改动'); process.exit(0); }
fs.writeFileSync(PAGE, html, 'utf8');
console.log('✔ 下载页已刷新为 v' + V + ' / #' + C);
console.log('  exe  ' + n(man.desktopSize) + ' B · ' + man.desktopSha256.slice(0, 16) + '…');
console.log('  bin  ' + n(binSize) + ' B · ' + binSha.slice(0, 16) + '…');
console.log('  hap  ' + n(man.hapSize) + ' B · ' + man.hapSha256.slice(0, 16) + '…');