#!/usr/bin/env node
'use strict';
/* 刷新「客户下载中心」首页 dist/public/index.html 的版本口径与下载直链，不动任何成品。

   为什么需要它：index.html 是硬编码页面（版本徽标、三张卡的直链/体积/sha256 都是静态文本），
   auto-release.js 里的 syncDownloadPage() 会刷新它，但那条链要跑完整发版（含 arm64 五件哈希基线）。
   只发 x64 的版本走 publish-flow 时会漏掉这一步，导致「清单已是新版、页面还是旧版、按钮指向空目录」。

   1.7.191 修正（两个线上事故的口子）：
   1) 直链域名：页面此前挂的 hosted 静态域名（wbapp-*.app.workbuddy.host）已整体 404，
      1.7.190/1.7.191 两版的下载按钮都是死链。改为按 remote-manifest.json 的 baseUrl 生成
      「自建 funnel + /download/」直链（distribution 以 direct 开头时），与中枢 /download/ 白名单一致。
   2) 免安装包文件名：/download/ 的公网白名单放行的是「鸿汇影免安装 X.Y.Z.zip」，
      不接受 honghub-desktop-X.Y.Z-win.bin（那条路径在 funnel 下永远 404）。页面改用中文 zip 名直链。

   用法：node scripts/refresh-download-page.js
   行为：任何一条规则没命中直接 exit(1)，绝不静默放过。 */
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

/* 1.7.207（A7）：direct-funnel 分发下，整合站首页 dist/public/index.html 会被 prune-site 清掉，
   客户真正打开的落地页是中枢渲染的 server/get.html —— 它按 dist 里的成品文件名和清单动态挑包，
   出包后自动就是新版本，没有"页面还是旧版"的问题。
   所以这里遇到「直连分发 + 没有 index.html」应当明确跳过并退出 0，
   而不是像以前那样 ENOENT 崩掉、让人以为发版失败。 */
if (!fs.existsSync(PAGE) && String(man.distribution || '').indexOf('direct') === 0) {
  console.log('  落地页：direct-funnel 分发，整站首页已按设计移除，本轮不需要刷新');
  console.log('  客户落地页由中枢 /get（server/get.html）动态渲染，版本随 dist 成品自动更新');
  process.exit(0);
}
if (!fs.existsSync(PAGE)) {
  console.error('  缺 dist/public/index.html，且分发方式不是 direct-*，无法刷新落地页');
  process.exit(1);
}
let html = fs.readFileSync(PAGE, 'utf8');
const before = html;

function n(x) { return String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
const attr = m => (m.match(/\sdata-page-node-id="[^"]*"/) || [''])[0];

const bin = path.join(PUB, 'honghub', 'v' + V, 'honghub-desktop-' + V + '-win.bin');
const binSize = fs.statSync(bin).size;
const binSha = sha(bin);
const zipName = '鸿汇影免安装 ' + V + '.zip';

const today = new Date();
const dateStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');

/* 直链前缀：direct 分发走自建 funnel 的 /download/；否则退回 /honghub/v<ver>/ 静态目录 */
const BASE = String(man.baseUrl || '').replace(/\/+$/, '');
const DIRECT = /^https?:\/\//.test(BASE) && String(man.distribution || '').indexOf('direct') === 0;
const PREFIX = DIRECT ? BASE + '/download/' : BASE + '/honghub/v' + V + '/';
const dl = name => PREFIX + encodeURIComponent(name);

const miss = [];
function rep(re, to, label) {
  if (!re.test(html)) { miss.push(label + ' :: ' + re.source); return; }
  html = html.replace(re, to);
}

/* 按卡片标题切片改写，避免「体积 / sha256」在不同卡之间串位（标题可能带「（x64）」后缀，用前缀命中） */
function patchCard(title, fn) {
  const i = html.indexOf('>' + title);
  if (i < 0) { miss.push('卡片标题缺失：' + title); return; }
  const end = '</div></div>';
  const j = html.indexOf(end, i);
  if (j < 0) { miss.push('卡片未闭合：' + title); return; }
  html = html.slice(0, i) + fn(html.slice(i, j + end.length)) + html.slice(j + end.length);
}

/* 1) 版本徽标与副标题 */
rep(/(<span class="badge"[^>]*>)v[\d.]+(<\/span>)/, '$1v' + V + '$2', '版本徽标');
rep(/(<div class="sub"[^>]*>)[\d-]+ 发布 · 版本号 [\d.]+ \/ #\d+/, '$1' + dateStr + ' 发布 · 版本号 ' + V + ' / #' + C, '副标题版本号');
/* 2) ARMA64 说明里的版本号 */
if (/[1-9]\.[\d.]+ 只发 x64 包/.test(html)) html = html.replace(/[1-9]\.[\d.]+ 只发 x64 包/, V + ' 只发 x64 包');
else miss.push('ARM64 说明文案');
/* 3) 所有静态版本目录引用统一（在直链重写之前做，避免残留旧版本目录） */
html = html.replace(/\/honghub\/v[\d.]+\//g, '/honghub/v' + V + '/');

/* 4) 安装版卡 */
patchCard('Windows 安装版', s => s
  .replace(/体积 [\d,]+ B/, '体积 ' + n(man.desktopSize) + ' B')
  .replace(/<a class="btn" href="[^"]*"[^>]*>下载 Setup [\d.]+\.exe<\/a>/, m =>
    '<a class="btn" href="' + dl('desktop-setup.exe') + '"' + attr(m) + '>下载 Setup ' + V + '.exe</a>')
  .replace(/(sha256 )[0-9a-f]{64}/, '$1' + man.desktopSha256));

/* 5) 免安装卡（文件名换成白名单放行的中文 zip） */
patchCard('Windows 免安装版', s => s
  .replace(/体积 [\d,]+ B( · [^<]*)?/, '体积 ' + n(binSize) + ' B · 下载得到 .zip，解压即用')
  .replace(/<a class="btn" href="[^"]*"[^>]*>下载免安装包[^<]*<\/a>/, m =>
    '<a class="btn" href="' + dl(zipName) + '"' + attr(m) + '>下载免安装包 ' + V + '（x64）</a>')
  .replace(/(sha256 )[0-9a-f]{64}/, '$1' + binSha));

/* 6) HAP 卡 */
patchCard('深开鸿 / 鸿蒙 HAP', s => s
  .replace(/体积 [\d,]+ B/, '体积 ' + n(man.hapSize) + ' B')
  .replace(/<a class="btn" href="[^"]*"[^>]*>下载 [^<]*\.hap<\/a>/, m =>
    '<a class="btn" href="' + dl('HongHubMovie.hap') + '"' + attr(m) + '>下载 HongHubMovie.hap</a>')
  .replace(/(sha256 )[0-9a-f]{64}/, '$1' + man.hapSha256));

/* 7) 客户页不该出现开发侧操作指引（幂等） */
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
console.log('✔ 下载页已刷新为 v' + V + ' / #' + C + (DIRECT ? '（直链走 ' + PREFIX + '）' : ''));
console.log('  exe  ' + n(man.desktopSize) + ' B · ' + man.desktopSha256.slice(0, 16) + '…');
console.log('  zip  ' + n(binSize) + ' B · ' + binSha.slice(0, 16) + '…');
console.log('  hap  ' + n(man.hapSize) + ' B · ' + man.hapSha256.slice(0, 16) + '…');
