#!/usr/bin/env node
'use strict';
require('./lib/platform').skipWindowsOnly('客户版 Windows 包构建 (build-client-exe)');
/* 客户版纯净包构建（两份 exe 分离）
   思路：开发端 win-unpacked 是主产物。客户版通过「临时净化 -> 打包 -> 恢复」生成，
   输出到 dist/client/ 独立目录，绝不覆盖开发端产物。

   净化内容：
     - electron-main.js: CLIENT_ONLY = false -> true（客户版物理不认 --dev / dev-mode.flag）
     - app/index.html: 清除 /admin 死链
   服务端 server.js 靠 electron 传入的 KH_CLIENT_ONLY=1 硬锁，无需改文件。

   产物：dist/client/鸿汇影桌面版 Setup <ver>.exe（安装版）
         dist/client/鸿汇影免安装 <ver>.zip（免安装版）
   用法：node scripts/build-client-exe.js
*/
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
/* 1.7.80：支持出 arm64 客户纯净包。
   KH_CLIENT_ARCH=arm64 时指向 electron-builder 的 win-arm64-unpacked，
   产物名带 -arm64 后缀，与 x64 主产物并存；其余净化 / 签名逻辑完全共用。 */
const ARCH = String(process.env.KH_CLIENT_ARCH || 'x64').toLowerCase();
const UNPACKED = process.env.KH_UNPACKED
  ? path.resolve(process.env.KH_UNPACKED)
  : (ARCH === 'arm64' ? path.join(DIST, 'arch-arm64', 'win-arm64-unpacked') : path.join(DIST, 'win-unpacked'));
const OUT = path.join(DIST, 'client');
/* 1.7.108 商店纯净变体：KH_STORE=1 出 -store 包（x64）。在客户净化基础上再清空
   预置源 / 影视仓 / 直播 / 采集，注入 window.KH_STORE=true，剔除 kh-src.js。私发版不受影响。 */
const STORE = process.env.KH_STORE === '1';
/* 1.7.117 P1：私发三档。KH_EDITION=A 亲友（默认，产物名与主链不变）/ B 客户 / C 演示。
   - B 档必须给 KH_EDITION_CUSTOMER=<客户代号>，写进包内 edition.json，可追溯；
   - C 档复用 store 净化（关聚合源，只留本地播放与投屏），但 edition.json 标 C，走独立交付；
   - B/C 产物带 -B/-C 后缀、只留 dist/client，不碰 dist 根别名与主版清单（与 store 同规矩）；
   - 与 KH_STORE 正交：KH_STORE=1 时强制 store 档，忽略 KH_EDITION。 */
const EDITION = STORE ? 'store' : String(process.env.KH_EDITION || 'A').toUpperCase();
if (!['A', 'B', 'C', 'store'].includes(EDITION)) throw new Error('KH_EDITION 只认 A / B / C，收到：' + EDITION);
const EDITION_CUSTOMER = String(process.env.KH_EDITION_CUSTOMER || '').trim();
if (EDITION === 'B' && !EDITION_CUSTOMER) throw new Error('B 档（客户版）必须提供 KH_EDITION_CUSTOMER=<客户代号>');
if (EDITION_CUSTOMER && !/^[\w\u4e00-\u9fa5-]{1,32}$/.test(EDITION_CUSTOMER)) throw new Error('客户代号只允许中英文/数字/-/_，≤32 字');
const SUFFIX = (STORE ? '-store' : (ARCH === 'arm64' ? '-arm64' : '')) + (EDITION === 'B' ? '-B' : EDITION === 'C' ? '-C' : '');
const CLI = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
/* electron-builder 26 不再依赖 7zip-bin，7za 改由它的缓存目录提供；兼容新旧两种路径。 */
function findSeven() {
  const old = path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
  if (fs.existsSync(old)) return old;
  const cache = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
  try {
    for (const d of fs.readdirSync(cache)) {
      if (!/^7zip/i.test(d)) continue;
      const sub = path.join(cache, d);
      for (const s of fs.readdirSync(sub)) {
        const p = path.join(sub, s, 'bin', '7za.exe');
        if (fs.existsSync(p)) return p;
      }
    }
  } catch (e) {}
  return old;
}
const SEVEN = findSeven();
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const log = (...a) => console.log(...a);

/* 1.7.158n 构建序号：一个 1.7.158 下曾藏了 a~j 十轮改动、包号永远是 #1000272，
   客户报障时根本没法判断他装的是哪一轮。这里每次打包递增 buildNo，并把
   git 提交号与「工作区是否脏」一起写进 build-info.json（随 dist 归档，不进 git）。 */
function writeBuildInfo() {
  const f = path.join(DIST, 'build-info.json');
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (e) { prev = {}; }
  let gitSha = '', dirty = false;
  try {
    gitSha = String(spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout || '').trim();
    dirty = String(spawnSync('git', ['status', '--porcelain'], { cwd: ROOT }).stdout || '').trim().length > 0;
  } catch (e) { /* 没有 git 也能打包，只是溯源信息缺失 */ }
  const info = {
    buildNo: (Number(prev.buildNo) || 0) + 1,
    version: VER,
    edition: EDITION,
    arch: ARCH,
    suffix: SUFFIX,
    gitSha: gitSha || 'unknown',
    dirty,
    at: new Date().toISOString()
  };
  try { fs.mkdirSync(DIST, { recursive: true }); fs.writeFileSync(f, JSON.stringify(info, null, 2) + '\n', 'utf8'); } catch (e) {}
  return info;
}
const BUILD_INFO = writeBuildInfo();
log('[构建] #' + BUILD_INFO.buildNo + ' · v' + VER + SUFFIX + ' · ' + BUILD_INFO.gitSha + (BUILD_INFO.dirty ? ' · 工作区有未提交改动' : ''));

function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

/* 1.7.158n 安装包完整性闸门：体积 + PE 头（MZ）。
   被打断的 electron-builder 会在 dist/ 留下同名小残包（实测 411,303 B），
   旧版只判「文件存在」就一路复制到 OUT 与 dist 别名，公网下载差点指向坏包。 */
const MIN_SETUP_BYTES = 60 * 1024 * 1024;
function assertSetupPayload(p) {
  const st = fs.statSync(p);
  if (st.size < MIN_SETUP_BYTES) {
    throw new Error('安装包体积异常（' + st.size + ' B < ' + MIN_SETUP_BYTES + ' B），疑似打包被中断：' + p);
  }
  const fd = fs.openSync(p, 'r');
  const head = Buffer.alloc(2);
  try { fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
  if (head[0] !== 0x4D || head[1] !== 0x5A) throw new Error('安装包不是有效 PE 文件（缺 MZ 头）：' + p);
}
/* 代码签名（1.7.80 接通）：交给 scripts/sign-windows.js 统一处理多目标。
   没有配置 WIN_CSC_FILE 时它写 skipped 并且 exit 0，绝不阻断出包；
   配了证书就必须在打 zip / 复制别名之前签完，因为签名会改字节。 */
function signFiles(targets, label) {
  const script = path.join(ROOT, 'scripts', 'sign-windows.js');
  if (!fs.existsSync(script)) { log('[签名] 缺少 scripts/sign-windows.js，跳过 ' + label); return; }
  const r = spawnSync(process.execPath, [script], {
    cwd: ROOT, stdio: 'inherit', timeout: 300000,
    env: Object.assign({}, process.env, { WIN_CSC_TARGETS: targets.join(';') })
  });
  if (r.status !== 0) log('[签名] ' + label + ' 签名脚本返回 ' + r.status + '（不阻断，报告见 dist/codesign.json）');
}
const { stripDevArtifacts } = require('./lib/client-strip');
const clientStamp = require('./lib/client-stamp');
/* 备份绝不能放在 win-unpacked 里：免安装 zip 是整目录打包，放同目录会把开发端页面一起塞进客户包
   （实测 1.7.36 客户 zip 里就漏过 index.html.dev-backup / electron-main.js.dev-backup）。 */
const BAK_ROOT = path.join(os.tmpdir(), 'kh-client-backup-' + process.pid);
function bakPath(p) { return path.join(BAK_ROOT, path.relative(UNPACKED, p)); }
function backup(p) {
  const b = bakPath(p);
  fs.mkdirSync(path.dirname(b), { recursive: true });
  fs.copyFileSync(p, b);
  return b;
}
function restore(p) {
  const b = bakPath(p);
  if (fs.existsSync(b)) { fs.copyFileSync(b, p); fs.unlinkSync(b); }
}
function assertBundledEndpoint(epPath) {
  let d;
  try {
    /* 1.7.83：某些编辑器/脚本会把 UTF-8 BOM 写进这份配置，JSON.parse 会直接报
       Unexpected token，进而让出包卡在最后一步。这里先剥 BOM，别让编码问题装成配置错误。 */
    d = JSON.parse(fs.readFileSync(epPath, 'utf8').replace(/^\uFEFF/, ''));
  }
  catch (e) { throw new Error('随包端点 JSON 解析失败'); }
  const base = String(d.baseUrl || '');
  if (!/^https:\/\//.test(base) || /127\.0\.0\.1|localhost|trycloudflare/i.test(base)) {
    throw new Error('随包端点仍是失效地址，拒绝打包: ' + base);
  }
  log('[校验] 随包端点 OK: ' + base + ' ' + (d.shareQuery || ''));
  /* 诊断回传地址：留空表示回客户机本机；一旦填了就必须是 https 正式域名。
     隧道地址（trycloudflare）重启即失效，回环地址客户机发出去等于发给自己，两种都会让远程排查静默失效。 */
  const dh = String(d.diagHub || '').trim();
  const dhOk = /^https:\/\//i.test(dh) || /^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(dh);
  if (dh && (!dhOk || /127\.0\.0\.1|localhost|trycloudflare/i.test(dh))) {
    throw new Error('diagHub 必须是 https 正式域名或 http 私有网段（192.168/10./172.16-31），拒绝打包: ' + dh);
  }
  if (dh) log('[校验] 诊断回传地址: ' + dh);
}

if (!fs.existsSync(UNPACKED)) { console.error('缺少 dist/win-unpacked'); process.exit(1); }
fs.mkdirSync(OUT, { recursive: true });

/* 跨进程 dist 出包锁：客户版打包会改写 win-unpacked 与 dist 别名，必须与自动发版
   及其他出包互斥。oneclick 调用时 owner 已继承 → 重入，不自锁。 */
let _lock = null;
try { _lock = require('./lib/dist-lock').acquire({ label: 'build-client' }); }
catch (e) { log('[dist-lock] 获取出包锁失败：' + (e && e.message || e)); process.exit(1); }
process.on('exit', function () { try { if (_lock) _lock.release(); } catch (e) {} });

// 0) win-unpacked 里的入口可能是旧版（昨晚打包的），先用当前源码同步，确保注入点存在
const srcEm = path.join(ROOT, 'electron-main.js');
const srcSv = path.join(ROOT, 'server', 'server.js');
const srcPage = path.join(ROOT, 'app', 'index.html');
const srcEp = path.join(ROOT, 'server', 'public-endpoint.json');
const srcPre = path.join(ROOT, 'preload.js');
const dstEm = path.join(UNPACKED, 'resources', 'app', 'electron-main.js');
const dstSv = path.join(UNPACKED, 'resources', 'app', 'server', 'server.js');
const dstPage = path.join(UNPACKED, 'resources', 'app', 'app', 'index.html');
const dstEp = path.join(UNPACKED, 'resources', 'app', 'server', 'public-endpoint.json');
const dstPre = path.join(UNPACKED, 'resources', 'app', 'preload.js');
fs.copyFileSync(srcEm, dstEm);
fs.copyFileSync(srcSv, dstSv);
/* 1.7.205 补：根 package.json 也必须同步进包。
   踩到的现场：升级到 1.7.205 后开发端弹「发现新版本 v1.7.205（当前 v1.7.205-desktop）」，
   点安装装完还弹 —— 因为 win-unpacked/resources/app/package.json 还是 1.7.204 的
   versionCode 1000320，而前端 khCurCode() 读的正是它（preload 经 kh:build-code 取出），
   1000321 > 1000320 永远成立，于是无限提示。客户装同版本的 Setup 一样中招。
   version.js --bump 只改项目根那份，dist 里的副本得靠这里带过去。 */
{
  const srcPkgPath = path.join(ROOT, 'package.json');
  const dstPkgPath = path.join(UNPACKED, 'resources', 'app', 'package.json');
  const srcPkg = JSON.parse(fs.readFileSync(srcPkgPath, 'utf8'));
  fs.mkdirSync(path.dirname(dstPkgPath), { recursive: true });
  fs.copyFileSync(srcPkgPath, dstPkgPath);
  const got = JSON.parse(fs.readFileSync(dstPkgPath, 'utf8'));
  if (String(got.version) !== String(srcPkg.version) || Number(got.versionCode) !== Number(srcPkg.versionCode)) {
    throw new Error('package.json 同步失败：包内 ' + got.version + '/' + got.versionCode +
      ' ≠ 项目根 ' + srcPkg.version + '/' + srcPkg.versionCode);
  }
  log('[0/4] 已同步 package.json：v' + got.version + ' / #' + got.versionCode);
}
/* 1.7.149：server 目录改为全量同步。以前只拷 server.js，新加的 server 模块（如
   domestic-feed.js）漏进包，运行时报 Cannot find module 后静默降级 —— 功能没了但
   没人看见。全量同步 + 逐条 require 自检，缺一个就中止出包。 */
{
  const srcSrvDir = path.join(ROOT, 'server');
  const dstSrvDir = path.join(UNPACKED, 'resources', 'app', 'server');
  let srvN = 0;
  for (const f of fs.readdirSync(srcSrvDir)) {
    if (!/\.js$/i.test(f)) continue;
    fs.copyFileSync(path.join(srcSrvDir, f), path.join(dstSrvDir, f));
    srvN++;
  }
  log('[0/4] 已全量同步 server 模块 ' + srvN + ' 个');
  /* require 自检：包内每个 server 模块 require('./x') 的目标必须存在，缺就中止 */
  const miss = [];
  for (const f of fs.readdirSync(dstSrvDir)) {
    if (!/\.js$/i.test(f)) continue;
    const t = fs.readFileSync(path.join(dstSrvDir, f), 'utf8');
    for (const m of t.matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
      const rel = m[1];
      const cand = [rel, rel + '.js', rel + '.json', path.join(rel, 'index.js')];
      if (!cand.some((c) => fs.existsSync(path.join(dstSrvDir, c)))) miss.push(f + ' → ./' + rel);
    }
  }
  if (miss.length) throw new Error('server 模块互相 require 缺文件，已中止出包：' + miss.join(' / '));
  log('[0/4] server 模块 require 自检通过');
}
if (fs.existsSync(srcPage)) fs.copyFileSync(srcPage, dstPage);
/* 前端已模块化（1.7.72）：壳页通过 <script src="kh-*.js"> 加载脚本，
   只拷 index.html 会让客户包白屏 —— 页面引用的外链脚本必须一起同步进包。 */
const srcAppDir = path.join(ROOT, 'app');
const dstAppDir = path.join(UNPACKED, 'resources', 'app', 'app');
const pageScripts = Array.from(fs.readFileSync(srcPage, 'utf8').matchAll(/<script[^>]*?src="([^"]+)"[^>]*?>\s*<\/script>/g)).map(m => m[1]);
for (const rel of pageScripts) {
  if (/^(http|\/\/)/i.test(rel)) continue;
  const f = path.join(srcAppDir, rel);
  if (!fs.existsSync(f)) throw new Error('页面引用的脚本缺失，无法出包：' + rel);
  fs.mkdirSync(path.dirname(path.join(dstAppDir, rel)), { recursive: true });
  fs.copyFileSync(f, path.join(dstAppDir, rel));
}
if (pageScripts.length) log('[0/4] 已同步页面外链脚本 ' + pageScripts.length + ' 个：' + pageScripts.join(', '));
/* 1.7.204：随包直播频道池。它不在 index.html 的 script 清单里，上面的外链脚本同步抓不到，
   必须单独带 —— 漏了不会白屏，但开鸿端和脱中枢的客户机直播页会退回硬编码 95 个频道，
   看不到卫视/地方台全量。 */
const liveSeedSrc = path.join(srcAppDir, 'kh-live-seed.json');
if (fs.existsSync(liveSeedSrc)) {
  const lj = JSON.parse(fs.readFileSync(liveSeedSrc, 'utf8').replace(/^\uFEFF/, ''));
  fs.copyFileSync(liveSeedSrc, path.join(dstAppDir, 'kh-live-seed.json'));
  log('[0/4] 已同步随包直播频道池 kh-live-seed.json · ' + lj.count + ' 个频道 · ' + fs.statSync(liveSeedSrc).size + ' B');
} else {
  throw new Error('随包直播频道池缺失，无法出包：app/kh-live-seed.json（先跑 node scripts/build-kh-live-seed.js）');
}
if (fs.existsSync(srcPre)) fs.copyFileSync(srcPre, dstPre);
/* 1.7.133：主进程新增的本地模块也要同步。diag-log 漏过一次 —— 包内 electron-main.js
   require('./diag-log') 找不到模块，主进程崩溃、整窗白屏（用户实测截图命中）。 */
const extraMainModules = ['diag-log.js'];
for (const name of extraMainModules) {
  const src = path.join(ROOT, name);
  const dst = path.join(UNPACKED, 'resources', 'app', name);
  if (!fs.existsSync(src)) throw new Error('主进程依赖模块缺失，无法出包：' + name);
  fs.copyFileSync(src, dst);
}
log('[0/4] 已同步主进程模块 ' + extraMainModules.join(', '));
/* 1.7.135：出厂种子库必须随包。客户机首次启动没有 data/vod.jsonl，server.js 会用
   server/seed/vod.jsonl 初始化本地片库；漏同步的后果就是「分类片单 共 0 部 / 暂无片源」
   （1.7.134 客户包实测就是这个空白页）。 */
const seedSrc = path.join(ROOT, 'server', 'seed', 'vod.jsonl');
const seedDstDir = path.join(UNPACKED, 'resources', 'app', 'server', 'seed');
if (!fs.existsSync(seedSrc)) throw new Error('出厂种子库缺失，无法出包：server/seed/vod.jsonl');
fs.mkdirSync(seedDstDir, { recursive: true });
fs.copyFileSync(seedSrc, path.join(seedDstDir, 'vod.jsonl'));
log('[0/4] 已同步出厂种子库 ' + fs.statSync(path.join(seedDstDir, 'vod.jsonl')).size + ' B');
/* 1.7.175：出厂告警配置也必须随包。客户机自带中枢，本机收到的错误由本地中枢直接推飞书群
   （Webhook 是出站请求，不需要我们有公网入口）。漏了这份种子，客户机的告警通道永远是关的。 */
const alertSeedSrc = path.join(ROOT, 'server', 'seed', 'alerts-config.default.json');
if (fs.existsSync(alertSeedSrc)) {
  fs.copyFileSync(alertSeedSrc, path.join(seedDstDir, 'alerts-config.default.json'));
  log('[0/4] 已同步出厂告警配置（客户机首次启动即接通飞书）');
} else {
  throw new Error('出厂告警配置缺失，无法出包：server/seed/alerts-config.default.json');
}
/* 1.7.176：回滚索引快照随客户包携带（仅 JSON 清单，不含 120MB 安装包原件）。
   客户机没有 releases/ 目录，没有这份快照时设置页「回滚版本」永远显示暂无可用版本；
   真正回滚时再按清单里的公网地址按需下载历史客户 Setup 并 SHA256 校验。 */
const relIndexSrc = path.join(ROOT, 'releases', 'index.json');
if (fs.existsSync(relIndexSrc)) {
  fs.copyFileSync(relIndexSrc, path.join(seedDstDir, 'release-index.json'));
  log('[0/4] 已同步回滚版本索引 server/seed/release-index.json');
} else {
  log('[0/4] 警告：releases/index.json 不存在，客户包将无法列出历史回滚版本');
}
/* 图标资源必须同步：托盘（Tray）与窗口都从包内 assets 读图标，
   不同步就会出现「exe 图标新、托盘还是旧图」的不一致。 */
const assetsSrc = path.join(ROOT, 'assets');
const assetsDst = path.join(UNPACKED, 'resources', 'app', 'assets');
for (const name of ['icon.ico', 'icon.png']) {
  const f = path.join(assetsSrc, name);
  if (!fs.existsSync(f)) throw new Error('图标资源缺失，无法出包：' + name);
  fs.mkdirSync(assetsDst, { recursive: true });
  fs.copyFileSync(f, path.join(assetsDst, name));
}
log('[0/4] 已同步包内图标资源（assets/icon.ico · icon.png）');
// 随包端点必须同步：客户机没有 .env，只能读这份配置；旧值 127.0.0.1:8099 会让更新检查失效。
if (fs.existsSync(srcEp)) fs.copyFileSync(srcEp, dstEp);

/* exe 图标固化：signAndEditExecutable=false 使 electron-builder 不写 exe 资源段，
   不补这一步 exe 会静默退回 Electron 默认图标。脚本幂等，重复执行无副作用。 */
const patch = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'patch-exe-icon.js'), '--exe', path.join(UNPACKED, '鸿汇影桌面版.exe')], { stdio: 'inherit' });
if (patch.status !== 0) throw new Error('exe 图标固化失败（scripts/patch-exe-icon.js）');
/* 包内 package.json 的 version 也是「客户看到的版本」：win-unpacked 是上一轮打的，
   不同步就会让包内声明落后（verify-release 会判「包内 package.json.version ≠ 发版」）。
   只改 version 字段，其他键（main / 依赖）保持打包时的原样。 */
try {
  const pjPath = path.join(UNPACKED, 'resources', 'app', 'package.json');
  const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
  if (pj.version !== VER) { pj.version = VER; fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2) + '\n'); log('[0/4+] 包内 package.json.version 已对齐 ' + VER); }
} catch (e) { throw new Error('包内 package.json 版本对齐失败：' + (e && e.message)); }
log('[0/4] 已用当前源码同步 win-unpacked 入口（electron-main / preload / server / app 页面 / 随包端点）');

const emPath = dstEm;
const pagePath = path.join(UNPACKED, 'resources', 'app', 'app', 'index.html');
const emBak = backup(emPath);
const pageBak = fs.existsSync(pagePath) ? backup(pagePath) : null;
let pageScriptBaks = []; // 外链脚本的净化前备份（finally 里逐份还原）
// 开发端自更新模块不进客户包：客户版既不该检查更新，也不该看到任何开发态文件
const updPath = path.join(UNPACKED, 'resources', 'app', 'dev-auto-update.js');
const updBak = fs.existsSync(updPath) ? backup(updPath) : null;
if (updBak) fs.unlinkSync(updPath);

/* 1.7.83：12 个 *-admin.html 现在是开发端安装包的正式内容（以前被 package.json 的
   「!server/*-admin.html」整条排除，开发端运维台 12 个入口点进去全是 404）。
   客户包仍必须剥离，所以先读进内存，stripDevArtifacts 删完、打包结束再写回。 */
const serverDirPacked = path.join(UNPACKED, 'resources', 'app', 'server');
const adminBaks = [];
try {
  for (const f of fs.readdirSync(serverDirPacked)) {
    if (/-admin\.html$/.test(f)) adminBaks.push({ name: f, buf: fs.readFileSync(path.join(serverDirPacked, f)) });
  }
} catch (e) { log('[警告] 运维页暂存失败：' + (e && e.message || e)); }
if (adminBaks.length) log('[0/5] 已暂存 ' + adminBaks.length + ' 个运维页（客户包剥离，结束后还原开发端）');

// 0.5) 剥离开发端静态面板与 data 历史痕迹（只作用于本次打包的 win-unpacked，仓库源码不动）
stripDevArtifacts(path.join(UNPACKED, 'resources', 'app', 'server'), log);

try {
  // 1) 净化入口
  let em = fs.readFileSync(emPath, 'utf8');
  const needle = 'const CLIENT_ONLY = false; // KH_BUILD_CLIENT_ONLY';
  if (!em.includes(needle)) throw new Error('electron-main.js 未找到注入点');
  fs.writeFileSync(emPath, em.replace(needle, 'const CLIENT_ONLY = true; // KH_BUILD_CLIENT_ONLY (CLIENT)'));
  log('[1/4] electron 入口已切客户版硬开关');

  /* 净化函数：客户版页面及其外链脚本都不能出现 /admin 运维入口。
     模块化后 UI 片段（含 KH_DEVUI 块与 mgr.onclick）在 kh-*.js 里，只净化壳页会漏进客户包。 */
  const purgeClientUi = (t) => t
    .replace(/\/\* KH_DEVUI_START \*\/[\s\S]*?\/\* KH_DEVUI_END \*\//g, '')
    .replace("else mgr.onclick = function () { window.open('/admin', '_blank'); };",
             "else mgr.onclick = function () { /* client: no admin */ };")
    .replace("try { window.open('/admin', '_blank'); } catch (e) {}", "/* client: no admin */")
    .replace("toast('运维项在「运维面板 /admin」里：审计 · 趋势 · 灰度 · 冒烟 · 告警');",
             "toast('该项仅在开发端可用')");

  const pageTargets = [];
  if (pageBak) pageTargets.push(pagePath);
  for (const rel of pageScripts) pageTargets.push(path.join(dstAppDir, rel));
  pageScriptBaks = pageTargets.map((p) => ({ path: p, bak: fs.existsSync(p) ? backup(p) : null }));
  let purged = 0, devuiBlocks = 0;
  for (const p of pageTargets) {
    let t = fs.readFileSync(p, 'utf8');
    const before = t;
    const hit = (before.match(/KH_DEVUI_START/g) || []).length;
    t = purgeClientUi(t);
    if (t.includes('/admin')) throw new Error(path.basename(p) + ' 仍残留 /admin 入口，已中止打包');
    if (t !== before) { fs.writeFileSync(p, t); purged++; devuiBlocks += hit; }
  }
  log('[2/4] 客户版 UI 净化完成：处理 ' + pageTargets.length + ' 个页面/脚本文件，改动 ' + purged +
    ' 个，剥离开发端 UI 段 ' + devuiBlocks + ' 处');

  /* 1.7.108 商店变体二次净化（在备份之后、打包之前；finally 会还原 win-unpacked 为开发端）：
     清空 kh-sources 预置 JSON、剔除 kh-src.js 解析器、注入 window.KH_STORE=true。
     运行时 kh-config/kh-core/kh-app 的 KH_STORE 闸再清硬编码预置与隐藏入口。 */
  if (STORE || EDITION === 'C') {
    let pg = fs.readFileSync(pagePath, 'utf8');
    pg = pg.replace(/(<script id="kh-sources" type="application\/json">)[\s\S]*?(<\/script>)/,
      '$1{"v":0,"updatedAt":"","count":0,"sites":[],"channels":[],"parses":[]}$2');
    pg = pg.replace(/<script[^>]*src="kh-src\.js"[^>]*>\s*<\/script>/, '');
    pg = pg.replace('<script src="kh-hap-bridge.js"></script>',
      '<script>window.KH_STORE=true;</script>\n<script src="kh-hap-bridge.js"></script>');
    if (!pg.includes('window.KH_STORE=true')) throw new Error('store 旗标注入失败');
    fs.writeFileSync(pagePath, pg);
    const srcJs = path.join(dstAppDir, 'kh-src.js');
    if (fs.existsSync(srcJs)) fs.writeFileSync(srcJs, '/* store: 影视仓解析器已剔除 */\n');
    /* 静态剔除硬编码预置数组（运行时虽会清空，但审核会 grep 包内文本，字面量必须物理移除） */
    const cfgPath = path.join(dstAppDir, 'kh-config.js');
    let cf = fs.readFileSync(cfgPath, 'utf8');
    for (const name of ['BUILTIN_SITES', 'SEED_SITES', 'SEED_WH_APIS', 'LIVE_CHANNELS']) {
      cf = cf.replace(new RegExp('var ' + name + ' = \\[[\\s\\S]*?\\];'), 'var ' + name + ' = [];');
    }
    /* 数组本体已清空，但上方"实测剔除"注释仍带采集站域名，审核 grep 会命中；商店包统一抹掉 */
    cf = cf.replace(/guangsuapi|huyaapi|taopianapi|hhzyapi|lzizy\d*|apibdzy|tyyszy|ffzy\.tv|jszyapi/g, '（已移除）');
    fs.writeFileSync(cfgPath, cf);
    /* 隐藏面板里的示例接口文案也物理抹掉（审核 grep 不放过任何 api.php 字样） */
    for (const p of pageTargets) {
      let t = fs.readFileSync(p, 'utf8');
      const b = t;
      t = t.replace(/api\.php\/provide\/vod/g, '（接口示例已移除）').replace(/api\?ac=videolist/g, '（接口示例已移除）');
      if (t !== b) fs.writeFileSync(p, t);
    }
    log('[store] 已清空预置源 JSON / 剔除 kh-src.js / 注入 window.KH_STORE=true / 静态移除预置数组' + (EDITION === 'C' ? '（C 演示档复用 store 净化）' : ''));
  }

  /* 1.7.117 P1-01/02：私发档位标识随包。
     edition.json 放 resources/app 根（主进程可读），页面注入 window.KH_EDITION*（关于页水印用）。
     打包结束 finally 里删除，绝不留在开发端 win-unpacked。 */
  const editionInfo = {
    schema: 1, edition: EDITION, customer: EDITION_CUSTOMER,
    version: VER, arch: ARCH, issuedAt: new Date().toISOString(),
    channel: EDITION === 'store' ? 'store' : 'private'
  };
  const editionPath = path.join(UNPACKED, 'resources', 'app', 'edition.json');
  fs.writeFileSync(editionPath, JSON.stringify(editionInfo, null, 2) + '\n', 'utf8');
  {
    let pg2 = fs.readFileSync(pagePath, 'utf8');
    /* KH_REPORT_HUB：仅自测/开发构建通过环境变量注入局域网收集中枢；对外包不设该变量，页面回落默认口径。 */
    const reportHub = (typeof process.env.KH_REPORT_HUB === 'string' && /^https?:\/\//i.test(process.env.KH_REPORT_HUB)) ? process.env.KH_REPORT_HUB : '';
    const flag = '<script>window.KH_EDITION=' + JSON.stringify(EDITION) + ';window.KH_EDITION_CUSTOMER=' + JSON.stringify(EDITION_CUSTOMER) + (reportHub ? ';window.KH_REPORT_HUB=' + JSON.stringify(reportHub) : '') + ';</script>';
    pg2 = pg2.replace('<script src="kh-hap-bridge.js"></script>', flag + '\n<script src="kh-hap-bridge.js"></script>');
    if (!pg2.includes('window.KH_EDITION=')) {
      /* 1.7.165：前端脚本统一切 defer 后锚点变了，老字符串替换会静默失配；
         这里按正则认 `defer src="kh-hap-bridge.js"`，仍然找不到才报错。 */
      pg2 = pg2.replace(/<script\s+(?:defer\s+)?src="kh-hap-bridge\.js"><\/script>/,
        function (m0) { return flag + '\n' + m0; });
    }
    if (!pg2.includes('window.KH_EDITION=')) throw new Error('edition 旗标注入失败');
    fs.writeFileSync(pagePath, pg2);
  }
  log('[edition] 档位 ' + EDITION + (EDITION_CUSTOMER ? '（客户 ' + EDITION_CUSTOMER + '）' : '') + ' · edition.json 已随包');

  // 2) 主程序先签名，再打免安装 zip：否则 zip 里躺的是未签名 exe，解压后照样被 SmartScreen 拦。
  //    未配置证书时 scripts/sign-windows.js 自己写 skipped 且不阻断，报告见 dist/codesign.json。
  signFiles([path.join(UNPACKED, '鸿汇影桌面版.exe')], '免安装主程序');

  // 2) 先打免安装 zip（直接从净化的 win-unpacked 打，最快）
  const zipName = '鸿汇影免安装 ' + VER + SUFFIX + '.zip';
  const zipPath = path.join(OUT, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  if (!fs.existsSync(SEVEN)) throw new Error('7za 不存在');
  /* 1.7.204：zip 顶层目录必须是客户看得懂的名字。
     旧做法只靠 rename，而 rename 要独占目录句柄——electron-builder 刚退出时拿不到，
     重试 5 次仍 EPERM 就退化成 win-unpacked（客户解压看到这名字，会以为是残包）。
     现在：先试改名（快），失败就复制一份副本再打包（只读不独占，稳），打完删副本。 */
  const niceName = '鸿汇影桌面版 ' + VER + SUFFIX;
  const niceRoot = path.join(path.dirname(UNPACKED), niceName);
  let zipRoot = UNPACKED;
  let madeCopy = false;
  try {
    if (fs.existsSync(niceRoot)) fs.rmSync(niceRoot, { recursive: true, force: true });
    let renamed = false;
    for (let i = 0; i < 3; i++) {
      try { fs.renameSync(UNPACKED, niceRoot); renamed = true; break; }
      catch (e) { if (i < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200); }
    }
    if (renamed) {
      zipRoot = niceRoot;
    } else {
      /* 1.7.209 修复：这里原来用 fs.cpSync 复制到中文目标目录，本机实测会「静默失败」——
         cpSync 正常返回，但按正确名字查目标不存在（实际建出的是 UTF-8 被当 GBK 解出来的乱码目录），
         于是紧接着写「先看我-安装说明.txt」必 ENOENT、7za 也找不到源目录，整个免安装 zip 必挂。
         改用系统自带 robocopy 复制：它是 Unicode 程序，中文长路径稳定，退出码 0–7 都算成功。 */
      const rr = spawnSync('robocopy',
        [UNPACKED, niceRoot, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1'],
        { encoding: 'utf8', windowsHide: true });
      const rc = (rr.status === null ? -1 : rr.status);
      if (rc < 0 || rc > 7) throw new Error('robocopy 复制副本失败（exit=' + rc + '）');
      if (!fs.existsSync(niceRoot)) throw new Error('robocopy 复制后目标目录仍不存在：' + niceName);
      zipRoot = niceRoot;
      madeCopy = true;
      log('[3/4] 目录被占用改不了名，已用 robocopy 复制副本打包，zip 顶层目录：' + niceName);
    }
  } catch (e) {
    log('[警告] 顶层目录改名与复制均失败，zip 顶层目录名仍为 ' + path.basename(UNPACKED) + '：' + (e && e.message));
    zipRoot = UNPACKED;
  }
  /* 1.7.85：免安装 zip 根放一份安装说明，客户解压后知道该双击哪个 exe */
  let readmePath = null;
  try {
    const readmeTxt = '\uFEFF' +
      '鸿汇影桌面版 ' + VER + (SUFFIX ? '（ARM64）' : '（x64）') + '\n' +
      '=================================================\n' +
      '1) 安装版：双击「鸿汇影桌面版 Setup ' + VER + SUFFIX + '.exe」，按向导安装。\n' +
      '2) 免安装版：本目录就是程序目录，直接双击「鸿汇影桌面版.exe」运行，不写注册表。\n' +
      '3) 校验：certutil -hashfile "鸿汇影桌面版 Setup ' + VER + SUFFIX + '.exe" SHA256，与下载页哈希对比。\n' +
      '4) 装不上：先跑客户成品夹里的「装机环境自检.cmd」，确认 Windows 10/11 64 位、C 盘 ≥ 500 MB。\n' +
      '5) 更新：设置页「检查更新」认随包清单；公网分发站同步后才提示新版本。\n' +
      '提示：本包不含开发端 / 运维界面；SmartScreen 提示时选「更多信息 → 仍要运行」。\n';
    readmePath = path.join(zipRoot, '先看我-安装说明.txt');
    fs.writeFileSync(readmePath, readmeTxt, 'utf8');
  } catch (e) { readmePath = null; log('[警告] 安装说明写入失败：' + (e && e.message)); }
  let rz;
  try {
    /* 7za 24 对绝对路径会把目录内容平铺到 zip 根；切到父目录传目录名，保持顶层目录。
       1.7.209：不再 stdio:ignore —— 失败时把 7za 的 stderr 打出来，否则永远只看到一句
       「免安装 zip 打包失败」，无法判断是路径、占用还是权限。 */
    rz = spawnSync(SEVEN, ['a', '-tzip', '-mx=5', '-bso0', '-bsp0', zipPath, path.basename(zipRoot)], { cwd: path.dirname(zipRoot), windowsHide: true });
    if (rz.status !== 0) {
      const err = rz.stderr ? rz.stderr.toString().trim().slice(-600) : '';
      log('[错误] 7za exit=' + rz.status + (err ? ' · ' + err : ''));
    }
  } finally {
    if (readmePath) { try { fs.unlinkSync(readmePath); } catch (e) {} }
    if (zipRoot !== UNPACKED) {
      if (madeCopy) { try { fs.rmSync(zipRoot, { recursive: true, force: true }); } catch (e) {} }
      else { try { fs.renameSync(zipRoot, UNPACKED); } catch (e) { throw new Error('zip 打完改名回原失败：' + (e && e.message)); } }
    }
  }
  if (rz.status !== 0 || !fs.existsSync(zipPath)) throw new Error('免安装 zip 打包失败');
  // 断言随包端点是正式站点，不再残留 127.0.0.1 / 隧道域名
  assertBundledEndpoint(dstEp);
  log('[3/4] 免安装包: ' + zipName + ' · ' + fs.statSync(zipPath).size + ' B · ' + sha(zipPath).slice(0, 12));

  // 3) 打安装版 Setup.exe：electron-builder 固定输出 dist/，先备份开发端产物，
  //    打包成功后先把客户版复制到 OUT，再把 dist/ 还原为开发端版
  const ENV = Object.assign({}, process.env, { CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
  const setupName = '鸿汇影桌面版 Setup ' + VER + SUFFIX + '.exe';
  const built = path.join(DIST, setupName);
  const devSetupBak = fs.existsSync(built) ? built + '.dev-backup' : null;
  if (devSetupBak) fs.copyFileSync(built, devSetupBak);
  /* prepackaged 模式必须显式指定目标架构，否则 electron-builder 会按 package.json
     里的默认 x64 出力：arm64 的目录会被打成标着 x64 的包，还因为文件名相同覆盖掉
     x64 客户版。artifactName 也一并显式给，保证带 -arm64 后缀不撞名。 */
  const artTpl = '鸿汇影桌面版 Setup ${version}' + SUFFIX + '.${ext}';
  const rs = spawnSync(process.execPath, [CLI, '--prepackaged', UNPACKED.replace(/\\/g, '/'),
    '--' + ARCH, '-c.win.artifactName=' + artTpl], {
    cwd: ROOT, env: ENV, stdio: 'inherit', timeout: 900000
  });
  if (rs.status !== 0) {
    if (devSetupBak && fs.existsSync(devSetupBak)) { fs.copyFileSync(devSetupBak, built); fs.unlinkSync(devSetupBak); }
    throw new Error('Setup 打包失败 exit=' + rs.status);
  }
  if (!fs.existsSync(built)) {
    // 产物名兜底：electron-builder 对中文 productName 偶有改写，按版本+后缀找最新 exe
    const cands = fs.readdirSync(DIST).filter((f) => f.endsWith('.exe') && f.includes(VER) && f.includes(SUFFIX) &&
      (SUFFIX || !f.includes('-arm64')))
      .map((f) => ({ f, m: fs.statSync(path.join(DIST, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (cands.length && fs.existsSync(path.join(DIST, cands[0].f))) {
      fs.renameSync(path.join(DIST, cands[0].f), built);
      log('[4/4] 产物名兜底命中：' + cands[0].f + ' → ' + setupName);
    }
  }
  if (!fs.existsSync(built)) throw new Error('Setup 产物不存在');
  assertSetupPayload(built);                       // 体积 + PE 头，残包直接中止
  const dest = path.join(OUT, setupName);
  /* 原子落盘：先写 .part 再 rename，中途被打断也不会在 OUT 留下半个安装包 */
  const destTmp = dest + '.part';
  try { if (fs.existsSync(destTmp)) fs.unlinkSync(destTmp); } catch (e) {}
  fs.copyFileSync(built, destTmp);
  if (fs.existsSync(dest)) fs.unlinkSync(dest);
  fs.renameSync(destTmp, dest);                    // 先存客户版
  if (devSetupBak && fs.existsSync(devSetupBak)) { // 再还原开发端
    /* electron-builder 刚写完的 exe 句柄可能尚未释放（杀软索引 / Windows 搜索），
       copyFileSync 会报 UNKNOWN errno -4094 / EPERM。等待 + 重试；客户版已存入 OUT，
       这里失败不该毁掉整条流水线（1.7.121 arm64 实测踩坑）。 */
    const restoreTargets = [built, path.join(DIST, '鸿汇影桌面版 开发端 ' + VER + SUFFIX + '.exe')];
    let restored = false;
    for (let i = 1; i <= 6; i++) {
      try {
        for (const t of restoreTargets) fs.copyFileSync(devSetupBak, t);
        restored = true; break;
      } catch (e) {
        if (i === 6) { log('[警告] 开发端备份还原失败（不影响客户版产物）：' + e.message); }
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      }
    }
    if (restored) {
      try { fs.unlinkSync(devSetupBak); } catch (e) { log('[警告] 备份清理失败：' + e.message); }
      log('[4/4+] 开发端安装版已留存：鸿汇影桌面版 开发端 ' + VER + SUFFIX + '.exe');
    }
  }
  signFiles([dest], '客户版安装包');
  log('[4/4] 安装版: ' + setupName + ' · ' + fs.statSync(dest).size + ' B · ' + sha(dest).slice(0, 12));

  // 5) 把纯净版同步回 dist 根别名，供 maintain 体检 / ship-client 读取真实哈希。
  //    否则 electron-builder 还原后的旧哈希会让"发布校验"误报不一致。
  /* desktop-setup.exe 是 x64 专属别名（服务端下载直链与 verify 都认它），
     arm64 只同步带后缀的文件，绝不能覆盖 x64 别名。 */
  const copyRetry = (src, dst) => {
    for (let i = 1; i <= 8; i++) {
      try { fs.copyFileSync(src, dst); return; } catch (e) {
        if (i === 8) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
      }
    }
  };
  if (EDITION === 'A' && ARCH === 'x64') {
    /* 1.7.176：杀软扫描 / 下载占用会让 dist 根同名 exe 复制偶发 UNKNOWN(-4094)，重试而不是整条出包失败 */
    copyRetry(dest, path.join(DIST, 'desktop-setup.exe'));
    /* 权威哈希随客户版一起落盘：desktop-setup.exe.sha256 此前只在 ship 阶段重算，
       中间任何一步（archive-release / auto-release / 验收）读到的都还是上一版或开发端的旧值，
       会直接导致"归档错包"或"拒绝归档"。这是 1.7.87 归档把开发端 exe 当成客户包的真实原因。 */
    fs.writeFileSync(path.join(DIST, 'desktop-setup.exe.sha256'),
      sha(dest) + '  desktop-setup.exe\n', 'utf8');
  }
  /* 商店变体不碰 dist 根别名 / release.json / archs / 指纹——那些是私发主版的单一真相，
     store 只是附加变体，产物留在 dist/client 带 -store 后缀即可。 */
  if (EDITION === 'A') {
    copyRetry(dest, path.join(DIST, setupName));
    /* 1.7.131：dist 根的免安装别名改成正式口径「鸿汇影免安装 <ver>.zip」。
       过去叫「鸿汇影桌面版 Setup <ver>.zip」，只差一个后缀就和安装包混淆，
       发版和交付时极易把免安装包当成 Setup（1.7.130 已错贴过一次）。 */
    copyRetry(zipPath, path.join(DIST, '鸿汇影免安装 ' + VER + SUFFIX + '.zip'));
    const stamp = clientStamp.write(DIST, ARCH, VER, dest, zipPath);
    log('[5/5] 客户版指纹已写：dist/client/.client-build-' + ARCH + '.json（Setup ' +
        stamp.setup.size + ' B · ' + String(stamp.setup.sha256).slice(0, 12) + '…' +
        (stamp.zip ? ' · zip ' + stamp.zip.size + ' B' : '') + '）');
    syncManifests(dest);
    log('[5/5] dist 根产物已同步为纯净版（体检/清单读真实哈希）');
  } else {
    log('[5/5] ' + EDITION + ' 变体：产物仅留 dist/client（' + SUFFIX + '），不改动私发主版清单/别名');
  }

  log('\n客户版产物目录: ' + OUT + '（dist 根别名亦为纯净版，与交付夹一致）');
  /* 敏感信息门禁：交付包里若混入运行日志、诊断截图、明文 key、旧内网地址或调试入口，直接判出包失败 */
  const secretScan = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-delivery-secrets.js'), zipPath], { cwd: ROOT, stdio: 'inherit', timeout: 180000 });
  if (secretScan.status !== 0) throw new Error('交付包敏感信息扫描未通过，拒绝交付：' + zipName);
} finally {
  // 4) 无论成败都恢复开发端入口
  restore(emPath);
  if (pageBak) restore(pagePath);
  for (const it of pageScriptBaks) if (it.bak) restore(it.path);
  if (updBak) restore(updPath);
  /* edition.json 只属于本次客户包，开发端目录不留 */
  try { const ep2 = path.join(UNPACKED, 'resources', 'app', 'edition.json'); if (fs.existsSync(ep2)) fs.unlinkSync(ep2); } catch (e) {}
  /* 运维页还原：客户包已剥离，开发端目录必须补齐，否则打一次客户包就把开发端运维台弄残 */
  for (const it of adminBaks) {
    try { fs.writeFileSync(path.join(serverDirPacked, it.name), it.buf); } catch (e) { log('[警告] 运维页还原失败：' + it.name + ' · ' + (e && e.message)); }
  }
  if (adminBaks.length) log('[恢复] 运维页已还原 ' + adminBaks.length + ' 个');
  log('[恢复] win-unpacked 入口已还原为开发端版本');
}

/* 清单跟随真实成品：auto-release 写 release.json / archs.json 时用的是「开发端 exe」，
   客户版随后覆盖 desktop-setup.exe —— 两处记录就停在旧哈希，7/8 的下发一致性总检必然报不一致。
   1.7.88 起客户版一落盘就把这两份清单按本次产物改写（x64 写 release.json 的 artifacts.desktop
   与 archs.x64；arm64 只写 archs.arm64，绝不碰 x64 别名）。 */
function syncManifests(dest) {
  const size = fs.statSync(dest).size;
  const hash = sha(dest);
  /* 1.7.202：清单里的版本字段过去只在发布链路里写，单独跑本脚本做客户版时
     release.json / archs.json 会停在旧版本号，门禁 check-artifacts 就会报
     「release.json 版本 ≠ manifest」。这里统一以 manifest 真相源为准补齐。 */
  let mf = {};
  try {
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'manifest.json'), 'utf8'));
    mf = (m && m.release && m.release.latest) || {};
  } catch (e) { mf = {}; }
  /* 1.7.205：真相源脏了不能静默沿用旧版本号，也不能因为被意外覆盖就整包作废。
     8/24 那次 server/manifest.json 停在 1.7.204/1000320，本脚本照它把 release.json
     也写成 1.7.204，产物带着错版本号进了分发目录。谁覆盖的至今没定位到（备份脚本
     是单向、中枢启动也不写），所以这里做成：以本次出包版本（根 package.json）为准，
     就地修正真相源再继续 —— 出包版本永远正确，且日志留痕。 */
  const pkgCode = Number(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).versionCode) || 0;
  if (!mf.versionName || mf.versionName !== VER || (pkgCode && Number(mf.versionCode) !== pkgCode)) {
    log('[警告] 版本真相源与本次出包不一致：server/manifest.json = ' + (mf.versionName || '空') + '/' + (mf.versionCode || '-') +
      ' · 本次出包 = ' + VER + '/' + pkgCode + ' → 以本次出包为准就地修正真相源');
    try {
      const mfPath = path.join(ROOT, 'server', 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      m.release = m.release || {};
      m.release.latest = m.release.latest || {};
      m.release.latest.versionName = VER;
      if (pkgCode) {
        m.release.latest.versionCode = pkgCode;
        if (m.release.hap && typeof m.release.hap === 'object') {
          m.release.hap.versionName = VER;
          m.release.hap.versionCode = pkgCode;
        }
      }
      m.release.generatedAt = new Date().toISOString();
      fs.writeFileSync(mfPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
      mf = m.release.latest;
      log('[0/4] 真相源已修正为 v' + VER + ' / #' + pkgCode);
    } catch (e) {
      log('[FAIL] 真相源修正失败：' + (e && e.message) + '，已中止出包');
      process.exit(1);
    }
  }
  const vName = mf.versionName || VER;
  const vCode = Number(mf.versionCode) || 0;
  /* HAP 与桌面版在同一次发版里可能分开出包，这里顺带把 hap 记录对齐实物，
     避免 archs.json 的 hap 段长期停在上一版哈希。 */
  const hapFile = path.join(DIST, 'honghub-harmony.hap');
  let hapStamp = null;
  if (fs.existsSync(hapFile)) {
    hapStamp = { file: 'honghub-harmony.hap', size: fs.statSync(hapFile).size, sha256: sha(hapFile) };
  }
  const rf = path.join(DIST, 'release.json');
  if (ARCH === 'x64' && fs.existsSync(rf)) {
    try {
      const rel = JSON.parse(fs.readFileSync(rf, 'utf8'));
      rel.artifacts = rel.artifacts || {};
      rel.artifacts.desktop = { file: 'desktop-setup.exe', size: size, sha256: hash };
      if (hapStamp) rel.artifacts.hap = hapStamp;
      rel.versionName = vName;
      if (vCode) { rel.versionCode = vCode; rel.hapVersion = vCode; }
      rel.buildAt = new Date().toISOString();
      fs.writeFileSync(rf, JSON.stringify(rel, null, 2) + '\n', 'utf8');
      log('[5/5] release.json 已对准客户版：' + size + ' B · ' + hash.slice(0, 12) + '… · v' + vName);
    } catch (e) { log('[警告] release.json 同步失败：' + (e && e.message)); }
  }
  const af = path.join(DIST, 'archs.json');
  if (fs.existsSync(af)) {
    try {
      const a = JSON.parse(fs.readFileSync(af, 'utf8'));
      const slot = (a.archs || {})[ARCH];
      if (slot) {
        slot.size = size;
        slot.sha256 = hash;
        slot.customer = true;
        if (ARCH === 'x64') slot.file = 'desktop-setup.exe';
        a.versionName = vName;
        a.generatedAt = new Date().toISOString();
        if (hapStamp) a.hap = Object.assign({ status: 'ready', url: '/download/honghub-harmony.hap' }, hapStamp);
        fs.writeFileSync(af, JSON.stringify(a, null, 2) + '\n', 'utf8');
        log('[5/5] archs.json ' + ARCH + ' 已对准客户版：' + size + ' B · ' + hash.slice(0, 12) + '… · v' + vName);
      }
    } catch (e) { log('[警告] archs.json 同步失败：' + (e && e.message)); }
  }
}
