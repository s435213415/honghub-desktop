#!/usr/bin/env node
'use strict';
/* 鸿汇影 · 全自动出包后同步（一条命令干完，不需要手点）
   1) 读 dist 最新产物与版本（真相源 dist/remote-manifest.json）
   2) 补齐 dist/public 发布目录（exe / 免安装 bin / hap / app-page / manifest / latest.yml）
   3) 同步本机常驻镜像站（默认 ~/HongHubServer/site，可用 KH_MIRROR_DIR 覆盖）
   4) 更新桌面「客户成品」「开发端」两个文件夹，旧版本自动进历史归档
   5) 重新生成客户下载说明（含真实哈希），生成开发端版本说明模板
   用法：node scripts/auto-release.js [--no-desktop] [--no-mirror]
*/
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const env = require('./lib/env');
const { fixDownloadCards } = require('./lib/fix-download-cards');
const { normalizeDownloadPage } = require('./lib/normalize-download-page');
const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PUB = path.join(DIST, 'public');
/* 镜像/桌面目录统一收敛到 env.mirrorDir()/env.desktopDir()：
   KH_MIRROR_DIR/KH_DESKTOP_DIR → 缺省 homedir → POSIX ~/Desktop 不存在时回落 out/delivery。
   --no-mirror/--no-desktop 的 SKIP 语义不变（见 216 行镜像存在性检查）。 */
const MIRROR = env.mirrorDir();
const DESKTOP = env.desktopDir();
const DRY = process.argv.includes('--dry');
const NO_DESKTOP = process.argv.includes('--no-desktop');
const NO_MIRROR = process.argv.includes('--no-mirror');
const log = (...a) => console.log(...a);

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function size(p) { return fs.statSync(p).size; }
function nf(n) { return n.toLocaleString('en-US'); }
/* 小文件按内容哈希判断是否相同：清单/latest.yml/页面体积一样但内容不同时，
   只比体积会把新清单当成"已是最新"跳过，镜像站就永远停在旧版本。 */
const SMALL = 16 * 1024 * 1024;
function sameFile(src, dst) {
  if (!fs.existsSync(dst)) return false;
  if (size(src) !== size(dst)) return false;
  if (size(src) > SMALL) return true;
  return sha256(src) === sha256(dst);
}
function copyKeep(src, dst, skipSameSize) {
  if (!fs.existsSync(src)) throw new Error('缺少文件：' + src);
  if (sameFile(src, dst)) { log('  已是最新：' + path.basename(dst)); return dst; }
  if (DRY) { log('  [预演] 复制 ' + path.basename(src) + ' → ' + dst); return dst; }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  log('  复制 ' + path.basename(src) + ' → ' + dst);
  return dst;
}
function rmDuplicates(dir) { return dir; }

/* 客户应用页 app-page.html 是外链版：它 <script src> 这 6 个 js，
   必须与页面一起下发，否则线上客户页是「只有骨架、功能全废」的空壳（曾实际发生）。 */
const PAGE_JS = ['kh-config.js', 'kh-core.js', 'kh-src.js', 'kh-admin.js', 'kh-player.js', 'kh-app.js'];
/* 把 app/ 下的外链 js 拷到目标目录（发布目录 / 镜像站），与 app-page.html 同层。 */
function copyPageJs(dstDir) {
  for (const js of PAGE_JS) copyKeep(path.join(ROOT, 'app', js), path.join(dstDir, js));
}

const manifestPath = path.join(DIST, 'remote-manifest.json');
if (!fs.existsSync(manifestPath)) throw new Error('缺少 dist/remote-manifest.json，请先 npm run pack');
const M = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const VER = String(M.versionName);
const rel = JSON.parse(fs.readFileSync(path.join(DIST, 'release.json'), 'utf8')).release || {};
/* dist 根同时躺着 x64 与 arm64 两个同名 zip，readdir 顺序不保证：
   以前这里会随机取到 -arm64.zip 当 x64 免安装包，导致文档、公网 bin 的尺寸/哈希全是 arm64 的值。
   这里明确排除 arm64，并优先「鸿汇影免安装 VER.zip」。 */
/* 1.7.131：免安装包选源优先认「客户版」目录里的正式命名
   dist/client/鸿汇影免安装 <ver>.zip；dist 根只放开发端免安装包（名字带「开发端」），
   绝不能拿来当客户包发布。 */
const clientZipName = '鸿汇影免安装 ' + VER + '.zip';
const clientZipPath = path.join(DIST, 'client', clientZipName);
const zipName = fs.existsSync(clientZipPath)
  ? path.join('client', clientZipName)
  : (fs.readdirSync(DIST).find((f) =>
      f.endsWith('.zip') && f.includes(VER) && !/arm64|开发端/i.test(f)) ||
    fs.readdirSync(DIST).find((f) => f.endsWith('.zip') && f.includes(VER)));
if (!zipName) throw new Error('找不到 v' + VER + ' 的免安装 zip');

const SRC = {
  exe: path.join(PUB, 'honghub', 'v' + VER, 'desktop-setup.exe'),
  hap: path.join(PUB, 'honghub', 'v' + VER, 'HongHubMovie.hap'),
  bin: path.join(PUB, 'honghub', 'v' + VER, 'honghub-desktop-' + VER + '-win.bin')
};
const DIST_EXE = path.join(DIST, 'desktop-setup.exe');
const DIST_HAP = path.join(DIST, 'honghub-harmony.hap');
const DIST_ZIP = path.join(DIST, zipName);

log('=== 全自动同步 v' + VER + ' / #' + M.versionCode + ' ===');

/* 1) 补齐发布目录 */
log('[1/4] 发布目录 dist/public');
/* 1.0 只保留当前版本：把 dist/public/honghub/ 下的历史版本目录归档，
   否则站点发布目录会越堆越大（曾堆到 1.4G / 9 个版本导致上传超时）。
   归档到 dist/_archive_public_versions/（同盘 rename 瞬时、可回滚），不影响线上。 */
const PUB_HUB = path.join(PUB, 'honghub');
const ARCHIVE = path.join(DIST, '_archive_public_versions');
if (fs.existsSync(PUB_HUB)) {
  try { fs.mkdirSync(ARCHIVE, { recursive: true }); } catch (e) { }
  for (const name of fs.readdirSync(PUB_HUB)) {
    if (name === 'v' + VER) continue; // 当前版本保留
    if (!/^v\d/.test(name)) continue; // 非版本目录（如 private 私发通道）不是历史版本，不归档
    const src = path.join(PUB_HUB, name);
    try {
      if (!fs.statSync(src).isDirectory()) continue;
      const dst = path.join(ARCHIVE, name);
      if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
      fs.renameSync(src, dst);
      log('  [归档] 历史版本 ' + name + ' → dist/_archive_public_versions/');
    } catch (e) { log('  [警告] 归档 ' + name + ' 失败：' + e.message); }
  }
}
copyKeep(DIST_EXE, SRC.exe);
copyKeep(DIST_HAP, SRC.hap);
copyKeep(DIST_ZIP, SRC.bin);
const bytes = {
  exe: size(SRC.exe), hap: size(SRC.hap), bin: size(SRC.bin),
  exeSha: sha256(SRC.exe), hapSha: sha256(SRC.hap), binSha: sha256(SRC.bin)
};
/* 1.7.120：下载页有 5 张卡，ARM64 两项也必须取真值，否则那两张卡只能留上一版数字。 */
const ARM_EXE = path.join(DIST, '鸿汇影桌面版 Setup ' + VER + '-arm64.exe');
const ARM_ZIP = path.join(DIST, '鸿汇影桌面版 Setup ' + VER + '-arm64.zip');
if (fs.existsSync(ARM_EXE)) { bytes.armExe = size(ARM_EXE); bytes.armExeSha = sha256(ARM_EXE); }
if (fs.existsSync(ARM_ZIP)) { bytes.armBin = size(ARM_ZIP); bytes.armBinSha = sha256(ARM_ZIP); }
/* 1.1 下发地址以随包正式端点 public-endpoint.json 为准（默认公网正式站点）。
   仅当显式设置 KH_BASE_URL=127.0.0.1:8099 时才切本机镜像做联调。
   历史坑：过去这里默认写死 127.0.0.1:8099，跑一次 pack 就把公网清单覆盖成本机地址，
   客户下载链接全失效——正式发布绝不能默认用回环地址。 */
const ENDPOINT = path.join(ROOT, 'server', 'public-endpoint.json');
let ep = {};
try { ep = JSON.parse(fs.readFileSync(ENDPOINT, 'utf8')); } catch (e) {}
const FORMAL_BASE = String(ep.baseUrl || '').replace(/\/+$/, '');
const FORMAL_SHARE = String(ep.shareQuery || '');
const LOCAL_MIRROR = process.env.KH_BASE_URL;   // 显式设置才启用本机镜像
const LOCAL_MODE = !!LOCAL_MIRROR;
const BASE = (LOCAL_MIRROR || FORMAL_BASE).replace(/\/+$/, '');
const Q = LOCAL_MODE ? '' : FORMAL_SHARE;       // 本机镜像不需要 sharecode
if (!BASE) { log('  [中止] 无可用下发地址：public-endpoint.json 缺 baseUrl，且未设 KH_BASE_URL'); process.exit(1); }
M.baseUrl = BASE;
M.shareQuery = LOCAL_MODE ? null : (FORMAL_SHARE || null);
/* 自有隧道直连（distribution: direct-*）：成品由本机中枢直接从 dist 对外，路径是 /download/，
   不再走第三方站点的 /honghub/v<版本>/ 目录结构。 */
const DIRECT = /^direct/.test(String(ep.distribution || ''));
const DLB = BASE + '/download/';
M.desktopUrl = DIRECT ? DLB + 'desktop-setup.exe' : BASE + '/honghub/v' + VER + '/desktop-setup.exe' + Q;
M.hapUrl = DIRECT ? DLB + 'HongHubMovie.hap' : BASE + '/honghub/v' + VER + '/HongHubMovie.hap' + Q;
M.desktopSha256 = bytes.exeSha;
M.hapSha256 = bytes.hapSha;
M.desktopSize = bytes.exe;
M.hapSize = bytes.hap;
/* 1.7.147：免安装包单独一路下发字段。没有代码签名证书，Setup.exe 会被 SmartScreen 拦，
   免安装 zip 由程序自己下载解压（不带 MOTW、不触发拦截），是客户版自动更新的主通道。 */
M.portableUrl = DIRECT ? DLB + encodeURIComponent('鸿汇影免安装 ' + VER + '.zip') : BASE + '/honghub/v' + VER + '/honghub-desktop-' + VER + '-win.bin' + Q;
M.portableSha256 = bytes.binSha;
M.portableSize = bytes.bin;
M.mirrorUrl = BASE;
/* 1.7.171：客户端「下载」落点 = 免登录客户下载页 /get（旧值是需微信登录的 WorkBuddy 空间文档页） */
M.downloadPage = BASE + '/get';
if (!DRY) {
  fs.writeFileSync(manifestPath, JSON.stringify(M, null, 2) + '\n', 'utf8');
  log('  清单下发地址：' + BASE + (LOCAL_MODE ? '（本机镜像，仅联调）' : '（正式站点）') + ' · v' + VER);
}
/* 1.2.5) 自动更新清单必须先按 archs.json 重写。
   1.7.149 事故：electron-builder 最后跑一次，把原生格式写进 dist/latest.yml，
   url = honghub-desktop-setup-1.7.149.exe —— 发布目录里根本没有这个文件，
   真实文件是 honghub/v1.7.149/desktop-setup.exe。客户端自动更新会 404 静默失败。
   这里在复制到发布目录之前强制重写，写完再由下面的循环拷进 public。 */
try {
  require('child_process').execFileSync(
    process.execPath,
    [path.join(__dirname, 'rewrite-latest-yml.js')],
    { stdio: 'inherit', cwd: ROOT }
  );
} catch (e) {
  console.error('[auto-release] latest.yml 重写失败，中止发布：' + e.message);
  process.exit(1);
}
for (const n of ['remote-manifest.json', 'latest.yml', 'latest-arm64.yml']) {
  copyKeep(path.join(DIST, n), path.join(PUB, n));
}
copyKeep(path.join(ROOT, 'app', 'index.html'), path.join(PUB, 'app-page.html'));
/* 关键：app-page.html 外链 6 个 js，必须同目录一起下发，否则线上是空壳页面。 */
copyPageJs(PUB);

/* 1.3) 页面热更新端点：客户端只认 remote-manifest.json 里的 pageUrl/pageHash/pageSize，
   以前这三项没人写，页面热更新等于永远不触发（公网换了页面客户端也收不到）。
   pageUrl 用相对路径，带分发 shareQuery 时客户端会自动补上。 */
if (!DRY) {
  try {
    const pagePath = path.join(PUB, 'app-page.html');
    const pageHash = sha256(pagePath);
    const pageSize = size(pagePath);
    const pubMan = path.join(PUB, 'remote-manifest.json');
    const pm = JSON.parse(fs.readFileSync(pubMan, 'utf8'));
    pm.pageUrl = '/app-page.html';
    pm.pageHash = pageHash;
    pm.pageSize = pageSize;
    fs.writeFileSync(pubMan, JSON.stringify(pm, null, 2) + '\n', 'utf8');
    log('  页面热更新端点已写入：app-page.html · ' + nf(pageSize) + ' B · ' + pageHash.slice(0, 12) + '…');
  } catch (e) { log('  页面热更新端点写入失败：' + e.message); }
}

/* 1.7.117 P1-04：私发独立更新通道 honghub/private/。
   私发包（KH_EDITION=B/C）只认这个目录的清单，与公共通道物理隔离：
   公共回滚 / 换通道不牵连私发客户，B/C 水印包也不会被公共 A 包静默覆盖。

   1.7.147 修正：原来这里无脑把公共清单复制过去，而公共清单的 desktopUrl /
   portableUrl 指向 /honghub/v<ver>/ 下的 A 档包。私发客户端 channel=private 时
   只读这份清单，一更新就顺着地址把自己的 B/C 水印包换成公共 A 包，客户代号全丢。
   改为按「本版到底有没有私发包」分支：
     · 有 -B/-C 产物 → 摘到 honghub/private/v<ver>/，清单 URL 指向该目录；
     · 没有（本版只出 A 档）→ 写暂缓清单（versionName 0.0.0），并清掉 latest*.yml，
       私发端保持 uptodate，绝不会被引去下公共包。 */
if (!DRY) {
  try {
    const PRIV = path.join(PUB, 'honghub', 'private');
    fs.mkdirSync(PRIV, { recursive: true });
    const pubM = JSON.parse(fs.readFileSync(path.join(PUB, 'remote-manifest.json'), 'utf8'));
    const BASE0 = String(pubM.baseUrl || '').replace(/\/+$/, '');
    const Q = String(pubM.shareQuery || '');
    const sha = (fp) => crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
    const pkgDir = path.join(DIST, 'client');
    const cands = fs.existsSync(pkgDir)
      ? fs.readdirSync(pkgDir).filter((n) => /-(B|C)\.(exe|zip)$/i.test(n) && n.indexOf(VER) >= 0)
      : [];
    const pick = (ext) => cands.find((n) => new RegExp('-B\\.' + ext + '$', 'i').test(n))
      || cands.find((n) => new RegExp('-C\\.' + ext + '$', 'i').test(n)) || '';
    const setupB = pick('exe');
    const zipB = pick('zip');
    const dropLatest = () => {
      for (const n of ['latest.yml', 'latest-arm64.yml']) {
        try { fs.unlinkSync(path.join(PRIV, n)); } catch (e) { }
      }
    };
    if (setupB || zipB) {
      const VD = path.join(PRIV, 'v' + VER);
      fs.mkdirSync(VD, { recursive: true });
      const over = {};
      if (setupB) {
        const d = path.join(VD, 'desktop-setup.exe');
        fs.copyFileSync(path.join(pkgDir, setupB), d);
        over.desktopUrl = BASE0 + '/honghub/private/v' + VER + '/desktop-setup.exe' + Q;
        over.desktopSha256 = sha(d);
        over.desktopSize = fs.statSync(d).size;
      }
      if (zipB) {
        const bn = 'honghub-desktop-' + VER + '-win.bin';
        const d = path.join(VD, bn);
        fs.copyFileSync(path.join(pkgDir, zipB), d);
        over.portableUrl = BASE0 + '/honghub/private/v' + VER + '/' + bn + Q;
        over.portableSha256 = sha(d);
        over.portableSize = fs.statSync(d).size;
      }
      fs.writeFileSync(path.join(PRIV, 'remote-manifest.json'),
        JSON.stringify(Object.assign({}, pubM, over, { hold: false }), null, 2) + '\n', 'utf8');
      dropLatest();
      log('  私发更新通道：已出私发包 → honghub/private/v' + VER + '/（' + [setupB, zipB].filter(Boolean).join(' + ') + '）');
    } else {
      const hold = Object.assign({}, pubM, {
        versionName: '0.0.0', versionCode: 0, hold: true,
        holdReason: '本版只出公共 A 档，无私发包，私发通道暂缓下发',
        desktopUrl: '', desktopSha256: '', desktopSize: 0,
        portableUrl: '', portableSha256: '', portableSize: 0,
        hapUrl: '', hapSha256: '', hapSize: 0
      });
      fs.writeFileSync(path.join(PRIV, 'remote-manifest.json'),
        JSON.stringify(hold, null, 2) + '\n', 'utf8');
      dropLatest();
      log('  私发更新通道：本版无私发包 → 写暂缓清单（versionName 0.0.0），不指向公共包');
    }
  } catch (e) { log('  [警告] 私发更新通道写入失败：' + e.message); }
}

/* 1.2 随包的下发端点（server/public-endpoint.json，会被打进 exe）只更新版本与校验值，
   绝不改写 baseUrl / shareQuery / distribution / mirrors——那是正式分发配置，由人工维护。 */
if (fs.existsSync(ENDPOINT)) {
  try {
    ep.versionName = VER;
    ep.versionCode = M.versionCode;
    /* 1.7.200：下载地址口径必须跟 distribution 走，不能无条件写 /honghub/v<版本>/。
       direct-funnel（本机中枢直出）只有 /download/<文件名> 这条路；
       /honghub/v<版本>/ 是第三方镜像站的目录口径，写进 direct-funnel 的端点等于给客户一个 404。
       （1.7.194~1.7.199 一直这么写，客户按它拼链接必 404；更新走的是动态 remote-manifest 才没炸。） */
    const _base = String(ep.baseUrl || BASE).replace(/\/+$/, '');
    const _direct = String(ep.distribution || '') === 'direct-funnel';
    const _dir = _direct ? '/download/' : ('/honghub/v' + VER + '/');
    ep.desktopUrl = _base + _dir + 'desktop-setup.exe' + Q;
    ep.hapUrl = _base + _dir + 'HongHubMovie.hap' + Q;
    if (!DRY) fs.writeFileSync(ENDPOINT, JSON.stringify(ep, null, 2) + '\n', 'utf8');
    log('  随包端点版本已对齐：' + ep.baseUrl + (Q || '') + ' · v' + VER + (LOCAL_MODE ? '（本机镜像）' : ''));
  } catch (e) { log('  随包端点更新失败：' + e.message); }
}

/* 下载页每类卡片对应的真实产物（文件、体积、哈希、按钮文案）。 */
function downloadCardData() {
  return {
    setupX64: { file: 'desktop-setup.exe', size: bytes.exe, sha: bytes.exeSha, label: '下载 Setup ' + VER + '.exe' },
    setupArm: { file: 'desktop-setup-arm64.exe', size: bytes.armExe, sha: bytes.armExeSha, label: '下载 Setup ' + VER + '-arm64.exe' },
    binX64: { file: 'honghub-desktop-' + VER + '-win.bin', size: bytes.bin, sha: bytes.binSha },
    binArm: { file: 'honghub-desktop-' + VER + '-win-arm64.bin', size: bytes.armBin, sha: bytes.armBinSha },
    hap: { file: 'HongHubMovie.hap', size: bytes.hap, sha: bytes.hapSha }
  };
}

/* 下载中心首页对齐：版本 / 链接 / 体积 / 哈希 / 文件名全部按当次真实产物改写。
   历史坑：早期这里写成「原地换原地」的无操作替换，页面一直挂着旧版数字。 */
function syncDownloadPage(idx, tag) {
  if (!fs.existsSync(idx) || DRY) return false;
  let h = fs.readFileSync(idx, 'utf8');
  const before = h;
  h = h.replace(/<span class="badge">v[\d.]+<\/span>/, '<span class="badge">v' + VER + '</span>');
  h = h.replace(/版本号 [\d.]+ \/ #\d+/, '版本号 ' + VER + ' / #' + M.versionCode);
  const pubDate = String(M.publishedAt || '').slice(0, 10);
  if (pubDate) h = h.replace(/\d{4}-\d{2}-\d{2} 发布/, pubDate + ' 发布');
  h = h.replace(/\/honghub\/v[\d.]+\//g, '/honghub/v' + VER + '/');
  /* 1.7.120 修：旧写法把 [exe, bin, hap] 三个值按出现顺序依次填进所有「体积 / sha256」，
     页面实有 5 张下载卡，第 2 张起整体串位（ARM64 卡挂 x64 免安装的数字、HAP 卡写 0 B），
     且 ARM64 免安装的链接文件名停在上一版，线上 404。改为按卡片标题认卡回填。 */
  h = fixDownloadCards(h, downloadCardData()).html;
  /* 1.7.138 补：按钮文案与卡片集合其实是历史页面文本，只改 URL/体积/哈希会留下
     「下载 Setup 1.7.121-arm64.exe」这种版本与文件都不对的按钮；本版没打的 ARM64 包还是死链。
     这里按当次真实产物收口：有产物就重写文案，没有就换说明卡。 */
  try {
    const armExists = fs.existsSync(path.join(PUB, 'honghub', 'v' + VER, 'desktop-setup-arm64.exe'));
    h = normalizeDownloadPage(h, { ver: VER, hasArm: armExists }).html;
  } catch (e) { log('  下载页文案收口失败（不阻断发版）：' + e.message); }
  if (h !== before) { fs.writeFileSync(idx, h, 'utf8'); log('  ' + tag + ' 版本/体积/哈希已更新'); return true; }
  log('  ' + tag + ' 已是当前版本');
  return false;
}

/* 2) 镜像站 */
if (!NO_MIRROR) {
  log('[2/4] 本机镜像站 ' + MIRROR);
  if (!fs.existsSync(MIRROR)) {
    log('  跳过：镜像站目录不存在（' + MIRROR + '）');
  } else {
    const md = path.join(MIRROR, 'honghub', 'v' + VER);
    copyKeep(SRC.exe, path.join(md, 'desktop-setup.exe'));
    copyKeep(SRC.bin, path.join(md, 'honghub-desktop-' + VER + '-win.bin'));
    copyKeep(SRC.hap, path.join(md, 'HongHubMovie.hap'));
    copyKeep(path.join(PUB, 'remote-manifest.json'), path.join(MIRROR, 'remote-manifest.json'));
    copyKeep(path.join(PUB, 'app-page.html'), path.join(MIRROR, 'app-page.html'));
    copyPageJs(MIRROR); // 客户页外链 js 同步到镜像，避免镜像站同样是空壳
    /* 1.7.117 P1-04：私发更新通道同步进镜像站（本机中枢是私发客户的兜底更新源）
       1.7.147：私发若有独立版本目录（出过 B/C 包）一并带上；无私发包时 public 侧
       的 latest*.yml 已被清掉，镜像站也照着删，避免残留旧版本号把人引去下公共包。 */
    if (fs.existsSync(path.join(PUB, 'honghub', 'private', 'remote-manifest.json'))) {
      const mpriv = path.join(MIRROR, 'honghub', 'private');
      copyKeep(path.join(PUB, 'honghub', 'private', 'remote-manifest.json'), path.join(mpriv, 'remote-manifest.json'));
      const pv = path.join(PUB, 'honghub', 'private', 'v' + VER);
      if (fs.existsSync(pv)) {
        for (const n of fs.readdirSync(pv)) copyKeep(path.join(pv, n), path.join(mpriv, 'v' + VER, n));
      }
      for (const n of ['latest.yml', 'latest-arm64.yml']) {
        const s = path.join(PUB, 'honghub', 'private', n);
        if (fs.existsSync(s)) copyKeep(s, path.join(mpriv, n));
        else { try { fs.unlinkSync(path.join(mpriv, n)); } catch (e) { } }
      }
    }
    // 下载中心首页版本/链接/体积/哈希
    syncDownloadPage(path.join(MIRROR, 'index.html'), '镜像站首页');
  }
}
/* 2.1) 待发布目录的首页同样对齐，避免发布出去还是旧数字 */
syncDownloadPage(path.join(PUB, 'index.html'), 'dist/public 首页');

/* 3) 桌面文件夹 */
if (!NO_DESKTOP) {
  log('[3/4] 桌面文件夹 ' + DESKTOP);
  const clientDir = path.join(DESKTOP, '鸿汇影·客户成品_v' + VER);
  const devDir = path.join(DESKTOP, '鸿汇影·开发端_v' + VER);
  const archDir = path.join(DESKTOP, '鸿汇影·历史归档');
  if (!DRY) {
    fs.mkdirSync(clientDir, { recursive: true });
    fs.mkdirSync(devDir, { recursive: true });
    fs.mkdirSync(archDir, { recursive: true });
  }
  copyKeep(SRC.exe, path.join(clientDir, '鸿汇影桌面版 Setup ' + VER + '.exe'));
  copyKeep(SRC.bin, path.join(clientDir, '鸿汇影免安装 ' + VER + '.zip'));
  copyKeep(SRC.hap, path.join(clientDir, 'HongHubMovie.hap'));
  /* 开发端夹必须放「开发端安装版」（CLIENT_ONLY=false），不能放客户硬锁版：
     硬锁版会忽略 dev-mode.flag，装了也进不去运维面板。 */
  const devExe = path.join(DIST, '鸿汇影桌面版 开发端 ' + VER + '.exe');
  /* 1.7.149：开发端夹不再放安装版 exe。这个文件名在 dist 里长期被「上一轮客户 Setup 的
     备份还原」占位 —— 名字对、字节是硬锁版，装上去忽略 dev-mode.flag，运维面板进不去。
     exe 里也没有可直读的版本标记（业务代码在 resources/app、不在壳里），无法验真。
     开发机真正走的是解压目录热同步（sync-dev-hotdir）+ 开发端免安装 zip + dev HAP，
     所以这里只把残留挪走，不给"看起来能装"的假入口。 */
  if (fs.existsSync(devExe)) {
    const q = path.join(DIST, '_archive-dev-exe');
    if (!DRY) {
      fs.mkdirSync(q, { recursive: true });
      try { fs.renameSync(devExe, path.join(q, path.basename(devExe))); } catch (e) { /* 占用则下次 */ }
    }
    log('  ⚠ 开发端安装版不入交付夹（无法验真，可能为客户硬锁版残留）→ dist\\_archive-dev-exe');
  }
  // 开发端夹里若残留客户硬锁同名包，自动挪进历史归档，避免误装
  const staleClient = path.join(devDir, '鸿汇影桌面版 Setup ' + VER + '.exe');
  if (!DRY && fs.existsSync(staleClient) && sha256(staleClient) === sha256(SRC.exe)) {
    const staleTo = path.join(archDir, '开发端夹_客户硬锁_' + sha256(staleClient).slice(0, 8));
    fs.mkdirSync(staleTo, { recursive: true });
    fs.renameSync(staleClient, path.join(staleTo, path.basename(staleClient)));
    log('  移出开发端夹的客户硬锁包 → ' + path.basename(staleTo));
  }
  /* 1.7.149：开发端夹放开发端 HAP（bundle com.honghub.devtools），不再放客户 HAP。
     客户 HAP 的 bundle 是 com.honghub.harmony，装到开发机上会顶掉开发端包，
     运维面板入口跟着消失 —— 和上面「开发端夹不放客户硬锁版」同一个道理。 */
  /* 开发端免安装 zip：开发机热同步/覆盖升级用的就是这张（pack-dev-zip.js 产出） */
  const devZip = path.join(DIST, '鸿汇影免安装 ' + VER + '（开发端）.zip');
  if (fs.existsSync(devZip)) {
    copyKeep(devZip, path.join(devDir, '鸿汇影免安装 ' + VER + '（开发端）.zip'));
  } else {
    log('  ⚠ 开发端免安包装缺失：' + path.basename(devZip) + '（先跑 pack-dev-zip.js）');
  }
  const devHap = path.join(DIST, 'HongHubMovie-dev.hap');
  if (fs.existsSync(devHap)) {
    copyKeep(devHap, path.join(devDir, 'HongHubMovie-dev.hap'));
  } else {
    log('  ⚠ 开发端 HAP 缺失：' + path.basename(devHap) + '（先跑 build-dev-hap.js 再出包）');
  }
  if (!DRY) {
    const staleHap = path.join(devDir, 'HongHubMovie.hap');
    if (fs.existsSync(staleHap) && sha256(staleHap) === sha256(SRC.hap)) {
      const staleTo = path.join(archDir, '开发端夹_客户HAP_' + sha256(staleHap).slice(0, 8));
      fs.mkdirSync(staleTo, { recursive: true });
      fs.renameSync(staleHap, path.join(staleTo, 'HongHubMovie.hap'));
      log('  移出开发端夹的客户 HAP → ' + path.basename(staleTo));
    }
  }
  // 旧版本的客户成品 / 开发端夹自动归档
  if (!DRY) {
    for (const d of fs.readdirSync(DESKTOP)) {
      if (!/^鸿汇影·(客户成品|开发端)_v[\d.]+$/.test(d)) continue;
      if (d === path.basename(clientDir) || d === path.basename(devDir)) continue;
      const from = path.join(DESKTOP, d);
      const to = path.join(archDir, d);
      if (fs.existsSync(to)) continue;
      fs.renameSync(from, to);
      log('  归档旧夹 ' + d);
    }
  }
  // 客户下载说明（每次按真实哈希重写）
  /* arm64 两个包以前没写进说明，ARM 笔记本用户只能猜哪个能装；这里按实际文件补齐。 */
  const arm64SetupC = path.join(DIST, 'client', '鸿汇影桌面版 Setup ' + VER + '-arm64.exe');
  const arm64Setup = fs.existsSync(arm64SetupC) ? arm64SetupC : null;
  const arm64ZipC = path.join(DIST, 'client', '鸿汇影免安装 ' + VER + '-arm64.zip');
  const arm64Zip = fs.existsSync(arm64ZipC) ? arm64ZipC : null;
  const readme = [
    '鸿汇影 · 客户下载说明（v' + VER + ' / #' + M.versionCode + '）',
    '生成时间：' + new Date().toISOString().slice(0, 10),
    '本文件夹只放客户直接能用的成品，不含开发端 / 运维界面。',
    '',
    '一、装哪一个',
    '  Windows x64（绝大多数电脑）：「鸿汇影桌面版 Setup ' + VER + '.exe」双击安装，',
    '    或解压「鸿汇影免安装 ' + VER + '.zip」直接用免安装版。',
    ...(arm64Setup ? ['  Windows ARM64（骁龙本 / Windows on ARM）：装「鸿汇影桌面版 Setup ' + VER + '-arm64.exe」；',
      '    免安装用「鸿汇影免安装 ' + VER + '-arm64.zip」。'] : []),
    '  深开鸿 / OpenHarmony：装「HongHubMovie.hap」（应用市场直装，或 hdc install）。',
    '  「鸿汇影免安装 ' + VER + '.zip」就是免安装包本体，解压即用、无需安装，',
    '  与 Setup 是两种交付形态，功能相同，二选一即可。',
    '',
    '二、文件与校验值（SHA-256）',
    '  鸿汇影桌面版 Setup ' + VER + '.exe',
    '    ' + nf(bytes.exe) + ' 字节',
    '    ' + bytes.exeSha,
    ...(arm64Setup ? ['  鸿汇影桌面版 Setup ' + VER + '-arm64.exe',
      '    ' + nf(fs.statSync(arm64Setup).size) + ' 字节',
      '    ' + sha256(arm64Setup)] : []),
    '  鸿汇影免安装 ' + VER + '.zip',
    '    ' + nf(bytes.bin) + ' 字节',
    '    ' + bytes.binSha,
    ...(arm64Zip ? ['  鸿汇影免安装 ' + VER + '-arm64.zip',
      '    ' + nf(fs.statSync(arm64Zip).size) + ' 字节',
      '    ' + sha256(arm64Zip)] : []),
    '  HongHubMovie.hap',
    '    ' + nf(bytes.hap) + ' 字节',
    '    ' + bytes.hapSha,
    '',
    '校验方法（Windows）：certutil -hashfile "文件名" SHA256，或右键 → 属性 → 详细信息。',
    '',
    '三、系统适配',
    arm64Setup
      ? '  Windows：x64 与 arm64 两个安装包，Win10 1809 起可用；未签名安装包可能被 SmartScreen'
      : '  Windows：x64 安装包（ARM 设备由系统转译，功能一致），Win10 1809 起可用；未签名安装包可能被 SmartScreen',
    '  提示，点「更多信息 → 仍要运行」即可。',
    '  HAP 最低 API 11（KaihongOS / OpenHarmony 4.0 起可装），目标 API 26；',
    '  前端读系统版本自动切换安全区、手势返回与全屏策略，新老系统同一套包；',
    '  自 v1.7.46 起改用 OpenHarmony 官方证书链（与开鸿设备端同一套）；',
    '  装过 v1.7.45 及更早自签版本的设备需先卸载旧版再装本版，之后覆盖安装不需卸载。',
    '',
    '四、出问题怎么反馈（重要）',
    '  桌面版：打开「设置」→ 往下找到「版本与服务状态」→ 点「📦 导出诊断包」，',
    '    等 1–2 秒，桌面上会出现「鸿汇影诊断_日期_时间.zip」，把这个 zip 发回来就行。',
    '    zip 里是版本与系统信息、运行日志、问题记录，用户名和路径已自动打码，可以放心发。',
    '  设备端（HAP）：同一个入口（设置 → 版本与服务状态 → 导出诊断包），',
    '    会弹保存框，选「下载」保存，得到「鸿汇影诊断_日期_时间.txt」，拷出来发回。',
    '  另附一句现象更好：哪个频道 / 大概几点 / 报错原文。',
    '  文件名里带的时间就是抓取时刻，方便对上现场。'
  ].join('\r\n');
  if (!DRY) fs.writeFileSync(path.join(clientDir, '客户下载说明.txt'), readme, 'utf8');
  log('  已生成客户下载说明');
  /* 说明也放一份到镜像站根目录，访问镜像站的人直接能读，不用翻桌面 */
  if (!DRY) {
    try {
      const mirrorNote = path.join(MIRROR, '客户下载说明.txt');
      if (fs.existsSync(MIRROR)) fs.writeFileSync(mirrorNote, readme, 'utf8');
    } catch (e) { log('  镜像站说明同步失败：' + e.message); }
  }
}

/* 3.1) 桌面资料文档自动刷新：三份说明里的版本块随本版重写，人工段落不动 */
if (!NO_DESKTOP) {
  try {
    require(path.join(__dirname, 'desktop-docs.js')).refresh({ desktop: DESKTOP, dist: DIST, version: VER, versionCode: M.versionCode, dry: DRY });
  } catch (e) { log('  ⚠ 桌面资料刷新失败：' + e.message); }
}

/* 3.2) 免安装 zip 别名对齐：6/8 取消 make-portable-zip 后，dist 根不再产出
   「鸿汇影桌面版 Setup <ver>.zip」，但产物一致性总检要求它与 client 免安装 zip
   字节一致。以 client 原件（build-client-exe 净化后直接打包的那份）为准复制别名，
   避免别名指向开发端包。 */
if (!DRY) {
  try {
    const zSrc = path.join(DIST, 'client', '鸿汇影免安装 ' + VER + '.zip');
    const zAlias = path.join(DIST, '鸿汇影桌面版 Setup ' + VER + '.zip');
    if (fs.existsSync(zSrc)) {
      const same = fs.existsSync(zAlias) && fs.statSync(zAlias).size === fs.statSync(zSrc).size && sha256(zAlias) === sha256(zSrc);
      if (!same) {
        fs.copyFileSync(zSrc, zAlias);
        log('  免安装别名已对齐：' + path.basename(zAlias) + ' ← ' + path.basename(zSrc));
      } else {
        log('  免安装别名已是最新：' + path.basename(zAlias));
      }
    } else {
      log('  ⚠ 缺少 client 免安装 zip，别名无法对齐：' + path.basename(zSrc));
    }
  } catch (e) { log('  ⚠ 免安装别名同步失败：' + (e && e.message || e)); }
}

/* 4.1) 终版归档刷新：流水线后段（签名/重出包/交付）可能改写 exe 字节，
   交付前把回滚归档与索引对准最终成品，避免回滚装到中间产物。
   1.7.87 起改为硬门禁：归档失败或产物一致性总检失败，整条发版链中止——
   宁可这版不出包，也不让客户拿回滚装到开发端包。 */
let fatal = null;
try {
  const ar = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'archive-release.js')], { cwd: ROOT, encoding: 'utf8' });
  if (ar.status !== 0) fatal = '终版归档刷新失败（exit=' + ar.status + '）：' + String(ar.stderr || ar.stdout || '').trim().slice(0, 200);
} catch (e) { fatal = '终版归档刷新异常：' + e.message; }

if (!fatal) {
  try {
    const r = require(path.join(__dirname, 'check-artifacts.js')).run({ quiet: true });
    if (r.code) fatal = '产物一致性总检未通过（' + r.fails.length + ' 项失败）：' + r.fails.slice(0, 3).join('；');
  } catch (e) { fatal = '产物一致性总检无法执行：' + e.message; }
}

if (fatal) {
  log('  ✗ ' + fatal);
  log('  ✗ 出包链已中止：不确定的包不外发，不写回滚索引。');
  if (!DRY) process.exit(1);
} else {
  log('  归档索引已对准终版成品，产物一致性总检通过');
}

log('[4/4] 完成');
log('  版本 v' + VER + ' · exe ' + nf(bytes.exe) + ' B · hap ' + nf(bytes.hap) + ' B · bin ' + nf(bytes.bin) + ' B');
log('  exe sha256 ' + bytes.exeSha);
log('  hap sha256 ' + bytes.hapSha);
