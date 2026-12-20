#!/usr/bin/env node
'use strict';
require('./lib/platform').skipWindowsOnly('一键完整发版 (oneclick-release)');
/* 一键流水线：版本同步 → 页面/平台表重建 → HAP 出包签名 → 桌面端出包
 *            → 客户版 Setup → 免安装 zip → 下发（镜像站/桌面夹/清单） → 验收
 *
 * 用法（在工程根）：
 *   node scripts/oneclick-release.js            # 常规发版（不涨版本号）
 *   node scripts/oneclick-release.js --bump     # 显式涨一位版本号再出包
 *   node scripts/oneclick-release.js --skip-hap # 只重出 Windows 端
 *   node scripts/oneclick-release.js --no-release --no-client  # 只出桌面端主包
 *   node scripts/oneclick-release.js --dry      # 只打印将要执行的步骤
 *
 * 任何一步非 0 退出即中止，并在 logs/oneclick-*.log 里保留完整输出。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
const args = process.argv.slice(2);
const BUMP = args.includes('--bump');
const SKIP_HAP = args.includes('--skip-hap');
const NO_CLIENT = args.includes('--no-client');
const NO_RELEASE = args.includes('--no-release');
const DRY = args.includes('--dry');
const CONTINUE_ON_FAIL = args.includes('--keep-going');

fs.mkdirSync(LOG_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const LOG = path.join(LOG_DIR, 'oneclick-' + stamp + '.log');
const lines = [];
function say(s) { console.log(s); lines.push(s); }
function flush() { try { fs.writeFileSync(LOG, lines.join('\n') + '\n', 'utf8'); } catch (e) {} }

/* 1.7.170：客户版 Setup 剥离后（4/8 开发端包 → 5/8 客户包），dist/remote-manifest.json 里的
   desktopSha256/desktopSize 还停在开发端包，客户机按清单校验会因为「体积不符」拒绝安装/更新。
   客户包定型后按真实文件回写，只改这两个字段 + 时间戳。 */
function refreshManifestDesktop() {
  const mf = path.join(ROOT, 'dist', 'remote-manifest.json');
  const exe = path.join(ROOT, 'dist', 'desktop-setup.exe');
  const hap = path.join(ROOT, 'dist', 'HongHubMovie.hap');
  if (!fs.existsSync(mf)) return;
  try {
    const m = JSON.parse(fs.readFileSync(mf, 'utf8')) || {};
    let dirty = false;
    /* 1.7.171：清单必须带免登录客户下载页 /get；缺了或还指着 WorkBuddy 登录页就按 baseUrl 回写 */
    try {
      const ep = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'public-endpoint.json'), 'utf8')) || {};
      const b = String(ep.baseUrl || '').trim().replace(/\/+$/, '');
      const want = /^https?:\/\//i.test(b) ? b + '/get' : '';
      if (want && (m.downloadPage !== want || /workbuddy\.cn/i.test(String(m.downloadPage || '')))) {
        m.downloadPage = want; dirty = true;
        say('  [清单] downloadPage 已回写 → ' + want);
      }
    } catch (e) {}
    if (fs.existsSync(exe)) {
      const size = fs.statSync(exe).size;
      const sha = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
      if (m.desktopSha256 !== sha || Number(m.desktopSize) !== size) {
        m.desktopSha256 = sha; m.desktopSize = size; dirty = true;
        say('  [清单] 已按客户版 Setup 刷新：' + size + ' B · ' + sha.slice(0, 16) + '…');
      }
    }
    /* HAP 每次重签哈希都会变（哪怕源码没动），清单不同步会让设备端「下载完校验不过」。 */
    if (fs.existsSync(hap)) {
      const hsize = fs.statSync(hap).size;
      const hsha = crypto.createHash('sha256').update(fs.readFileSync(hap)).digest('hex');
      if (m.hapSha256 !== hsha || Number(m.hapSize) !== hsize) {
        m.hapSha256 = hsha; m.hapSize = hsize; dirty = true;
        say('  [清单] 已按 HAP 刷新：' + hsize + ' B · ' + hsha.slice(0, 16) + '…');
      }
    }
    if (!dirty) { say('  [清单] desktop/hap 的 sha256 与体积已与成品一致'); return; }
    m.desktopRefreshedAt = new Date().toISOString();
    fs.writeFileSync(mf, JSON.stringify(m, null, 2));
  } catch (e) { say('  [清单] 刷新失败：' + ((e && e.message) || e)); }
}

const ENV = Object.assign({}, process.env, {
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  PYTHONIOENCODING: 'utf-8',
  ELECTRON_BUILDER_BINARIES_MIRROR: 'https://registry.npmmirror.com/-/binary/electron-builder-binaries/',
  ELECTRON_MIRROR: 'https://registry.npmmirror.com/-/binary/electron/'
});
// 签名口令与 PATH 兜底：仅 Windows 需要 System32 / JRE 前置；POSIX 继承原 PATH
if (process.platform === 'win32') {
  const jre = process.env.OH_JRE_BIN || path.join(require('os').homedir(), 'Desktop', 'command-line-tools', 'tool', 'jre', 'bin');
  ENV.PATH = ['C:\\Windows\\System32', 'C:\\Windows', jre, process.env.PATH || ''].join(';');
} else {
  ENV.PATH = process.env.PATH || '';
}
try { require('./lib/env').apply(); } catch (e) {}
/* ENV 在第 36 行就已快照 process.env，apply() 之后从 .env 新增的键进不来，
   子进程就永远看不到 KH_KAIHONG_PWD —— 8.2 开鸿官方重签会因此告警失败（2026-11-24 实测）。
   这里按「缺则补」全量合并一次；变体变量随后会被下面的隔离闸删掉。 */
for (const k of Object.keys(process.env)) if (ENV[k] === undefined) ENV[k] = process.env[k];
for (const k of ['OH_KEY_PWD', 'PYTHON_BIN', 'KH_HDC', 'KH_DEPLOY_CMD', 'KH_KAIHONG_PWD']) if (process.env[k] && !ENV[k]) ENV[k] = process.env[k];
// 隔离闸：标准发版流水线强制客户纯净，忽略外层 shell 可能残留的开发端 / 诊断变体变量，
// 杜绝客户包被打成 dev 变体（/admin 入口、扩展面板、诊断段不得进入客户成品）。
for (const k of ['KH_DEVUI', 'KH_DIAG', 'KH_HAP_VARIANT']) delete ENV[k];
/* 1.7.170：正式发版链显式关闭「本地自测包」标识。
   hap-sign.js 默认给所有未声明的构建打标（设置页显示「本地自测包 · 勿外发」）；
   走一键发版的成品必须干净，所以在这里统一置 0，并传给所有下游子进程。 */
ENV.KH_LOCAL_BUILD = '0';
process.env.KH_LOCAL_BUILD = '0';

/* --skip-hap 的语义必须传到下游：prebuild-check 2.5 段与 postpack 都会校验「HAP 是否本次产物」，
   传不到就被判成「沿用旧 HAP」直接阻断 —— 于是形成「不重签就出不了包 / 出包又必须重签」的死锁。
   这里是显式声明「本次不重签、沿用已有包」，下游只降级为告警并在 release.json 记 hapReused。 */
if (SKIP_HAP) {
  ENV.KH_HAP_UNCHANGED = '1';
  process.env.KH_HAP_UNCHANGED = '1';
  console.log('[hap] --skip-hap：本次沿用已有 HAP（下游按显式声明处理，release.json 会记 hapReused）');
}

/* ★ python 绝对路径兜底：开机自启 watcher 用系统 node 启动，PATH 里没有 WorkBuddy
   私有 python，裸 `python` 会 ENOENT —— 这是自动发版 4 连败的根因。
   探测到绝对路径后同时注入 PYTHON_BIN（所有子脚本都读它）与 ENV.PATH（兜底裸命令）。 */
const libEnv = require('./lib/env');
const PY = libEnv.findPython();
ENV.PYTHON_BIN = PY;
process.env.PYTHON_BIN = PY;
if (PY !== 'python') {
  const pyDir = require('path').dirname(PY);
  ENV.PATH = pyDir + ';' + ENV.PATH;
  console.log('[python] 采用绝对路径：' + PY);
}

const STEPS = [];
// retry=失败时自动重跑一次（仅给验收这类偶发时序步骤用）；env=该步额外环境变量
function step(label, cmd, argv, retry, soft, env) { STEPS.push({ label, cmd, argv, retry: !!retry, soft: !!soft, env: env || null }); }

step('0/8 环境预检', process.execPath, [path.join(__dirname, 'doctor.js')]);
step('1/8 版本对齐' + (BUMP ? '（+1 位）' : '（不涨版本）'), process.execPath,
  [path.join(__dirname, 'version.js'), BUMP ? '--bump' : '--sync']);
step('2/8 页面频道/平台表重建', process.execPath, [path.join(__dirname, 'repair-page-sources.js')]);
step('2.1/8 平台格子重建（BUILTIN_SITES）', process.execPath, [path.join(__dirname, 'rebuild-builtin-sites.js')]);
if (!SKIP_HAP) {
  step('3/8 深开鸿前端生成', PY, [path.join('harmony', 'build_hap.py')]);
  step('3.1/8 HAP 注入与签名', process.execPath, [path.join(__dirname, 'hap-sign.js')]);
  /* 3.1b/3.1c：另外两个档的 HAP。此前一键发版只出客户版，
     开发端与商店版每次都要手工补跑，容易漏；这里补上并设为软步骤——
     开鸿工程侧（hvigor/证书）出问题只告警，不阻断 Windows 主线发版。 */
  step('3.1b/8 开发端变体 HAP（com.honghub.harmony.dev）',
    process.execPath, [path.join(__dirname, 'hap-cli.js'), 'build', 'dev'], false, true);
  step('3.1c/8 商店版变体 HAP（com.honghub.store · 净化 + 独立重签）',
    process.execPath, [path.join(__dirname, 'hap-cli.js'), 'build', 'store'], false, true);
  /* 3.1d/8 开鸿面板壳 HAP（com.honghub.devtools）：开鸿本机中枢走 18887，
     Windows 桌面端仍是 8787；壳里 loadUrl 是编译期写死的，所以每版都要按端口重出。
     隔离出包目录放纯 ASCII 路径（hvigor 拒绝中文工程路径），产物按版本命名进交付夹。 */
  step('3.1d/8 开鸿面板壳 HAP（com.honghub.devtools · 中枢 18887）',
    process.execPath, [path.join(__dirname, 'build-dev-hap.js')], false, true, {
      KH_HUB_URL: 'http://127.0.0.1:18887/admin',
      KH_DEV_HAP_WORK: process.env.KH_DEV_HAP_WORK || path.join(os.homedir(), 'HongHubServer', 'kh-dev-hap-build'),
      KH_DEV_HAP_DELIVER: '1'
    });
  /* 3.3/8 开鸿开发运维一体包：以 02_产物 上一版分卷为骨架刷新内容，拼 panel/ + src/ + frames/。
     依赖上一步产出的 dev HAP 与交付夹里的面板壳；分卷缺失只告警。 */
  step('3.3/8 开鸿开发运维一体包（分卷刷新 + 拼包）', PY, [path.join('harmony', 'build_bundle.py')], false, true);
  /* 3.2/8 签名链门禁：默认只体检+告警（当前主体包走 OpenHarmony 官方链，这是既定现状），
     设 KH_REQUIRE_SELF_KEY=1 后若产物仍非自持私钥签名，本步非 0 退出、流水线直接中止。 */
  step('3.2/8 签名链门禁（自持私钥检查）', process.execPath, [path.join(__dirname, 'check-sign-chain.js')]);
}
/* 客户版 Setup 到 5/8 才生成，build-exe 内的 5.6/6 归档会读到上一版客户指纹而失败；
   归档由下面的 5.2/8（客户包定型后）补做，这里显式让位。 */
step('4/8 桌面端出包（含内置 HAP / 清单）', process.execPath, [path.join(__dirname, 'build-exe.js'), '--no-bump', '--skip-zip'], false, false, { KH_SKIP_EARLY_ARCHIVE: '1' });
/* 4.1/8：build-exe 带 --skip-zip 时不会产开发端免安装包；后面 5/8 会把 win-unpacked 净化成客户版，
   所以必须趁现在（开发端 win-unpacked 还在）立刻打「鸿汇影免安装 <ver>（开发端）.zip」。
   否则桌面「更新开发端」与热同步都找不到本版 zip，开发端会卡在旧版。 */
step('4.1/8 开发端免安装包（更新开发端 / 热同步用）', process.execPath, [path.join(__dirname, 'pack-dev-zip.js'), '--force']);
if (!NO_CLIENT) {
  step('5/8 客户版 Setup（剥离 /admin 运维入口）', process.execPath, [path.join(__dirname, 'build-client-exe.js')]);
  /* 1.7.170：清单里的 desktopSha256/desktopSize 是 4/8（开发端包）写进去的，
     5/8 客户版剥离后包体变小，清单没跟着改 → 客户机拿到「体积/哈希不符」直接拒绝安装。
     客户包定型后按真实文件回写一次。 */
  refreshManifestDesktop();
  /* 5.1/8 arm64 客户包：只有 build-archs 已产出 win-arm64-unpacked 时才补，
     避免每次都白跑一遍 electron-builder；出了原生包，archs.json 才不会把 arm64 标成 fallback。 */
  const ARM_UNPACKED = path.join(ROOT, 'dist', 'arch-arm64', 'win-arm64-unpacked');
  if (fs.existsSync(ARM_UNPACKED)) {
    step('5.1/8 客户版 Setup（arm64 原生包）', process.execPath,
      [path.join(__dirname, 'build-client-exe.js')], false, false, { KH_CLIENT_ARCH: 'arm64' });
  }
}
/* 归档补做：CI 干净检出时 build-exe 内的归档因客户 Setup 尚未生成而降级跳过，
   客户包定型后在这里补一次（本地已有归档时幂等覆盖为最终成品）。 */
if (!NO_CLIENT) {
  step('5.2/8 版本归档与可回滚索引（客户包定型后）', process.execPath, [path.join(__dirname, 'archive-release.js')]);
}
/* 6/8 去掉了 make-portable-zip：它从开发端 win-unpacked 打包，会把开发端页面下发成客户免安装包。
   客户免安装 zip 由 build-client-exe.js 在净化后直接从 win-unpacked 打，才是正确来源。 */
/* 发版铁律（2026-12-16 定）：设备端没验证通过，一律不外发。
   判定依据 dist/.device-verified.json（只由 scripts/device-verify.js 写）：
   版本号必须等于本版、24 小时内、ok=true。缺任何一条就跳过 7/8 与 7.1/8，成品只留本地。 */
function deviceVerifyState() {
  const f = path.join(ROOT, 'dist', '.device-verified.json');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const v = String(pkg.version || '');
  if (!fs.existsSync(f)) return { ok: false, why: '没有设备验证记录（dist/.device-verified.json）' };
  let s = null;
  try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { ok: false, why: '验证记录读不出来：' + e.message }; }
  if (s.ok !== true) return { ok: false, why: '最近一次设备验证没通过' };
  if (String(s.version || '') !== v) return { ok: false, why: '验证的是 v' + (s.version || '?') + '，本版是 v' + v };
  const age = Date.now() - Date.parse(s.at || 0);
  if (!(age >= 0 && age < 24 * 3600 * 1000)) return { ok: false, why: '验证记录超过 24 小时，需重新验' };
  return { ok: true, why: '设备已验 v' + v + '（' + (s.mode || 'hdc') + ' · ' + String(s.at).replace('T', ' ').slice(0, 16) + '）' };
}
const DEVICE_STATE = deviceVerifyState();
if (NO_RELEASE) {
  /* 只打包不外发，不受设备验证约束 */
} else if (DEVICE_STATE.ok) {
  say('[设备门禁] 放行：' + DEVICE_STATE.why);
} else {
  say('[设备门禁] 拦住外发：' + DEVICE_STATE.why);
  say('[设备门禁] 7/8 与 7.1/8 已跳过。真机验完再跑：node scripts\\device-verify.js');
}
if (!NO_RELEASE && DEVICE_STATE.ok) {
  step('7/8 下发（镜像站 + 桌面夹 + 清单）', process.execPath, [path.join(__dirname, 'auto-release.js')]);
  // 8/8 零积分公网下发：把签发好的成品同步到本机镜像站 8099，经 Cloudflare 隧道
  //      回下验证三件直链并输出公网下载链接。走本机文件+隧道流量，不消耗平台积分。
  step('7.1/8 零积分公网下发（上传+回下验证+链接）', process.execPath, [path.join(__dirname, 'publish-free.js')]);
}
// 验收会起临时中枢做 HTTP 探测，紧接 7.1/8 公网下发时偶发端口/时序抖动；失败自动重跑一次
step('8/8 验收', process.execPath, [path.join(__dirname, 'verify-release.js')], true);
/* 8.1/8 旧公站点只读回验：确认线上清单=本地版本、三件直链可达。
   注意：站点发布能力只能由 WorkBuddy 宿主触发，脚本绝不在这里做发布动作
   （上一轮并发发布争用 dist/ 导致版本错位，教训已固化）。此处只回验，不写不发布。 */
if (!NO_RELEASE) step('8.1/8 旧公站点回验（只读告警）', process.execPath, [path.join(__dirname, 'site-publish.js'), '--verify', '--warn-only']);

/* 8.2/8 开鸿设备端版本自动跟进主线（独立应用 com.kaihong.movie）。
   主线 bump 后对齐设备端版本→官方重签→镜像同步→更新桌面设备夹，旧夹归档。
   该工程在另一工作区且涉及官方签名，失败只告警不阻断 Windows 主线发版
   （设备端另有 key-auto-sync --watch 守护兜底）。 */
/* 开鸿设备端工程根改走环境变量（换机后写死的 WorkBuddy 会话目录不存在）。
   未配置时跳过 8.2 步并保留 soft 告警，不阻断 Windows 主线发版。 */
const KH_PROJECT = process.env.KH_KAIHONG_PROJECT ? String(process.env.KH_KAIHONG_PROJECT).trim() : '';
if (!KH_PROJECT) {
  console.log('  [SKIP] 8.2/8 开鸿设备端版本跟进：未设 KH_KAIHONG_PROJECT（换机后需指向本机 KaihongMovie 工程），跳过设备端跟进');
} else {
  const SYNC_DEV = path.join(KH_PROJECT, 'sync-device-version.py');
  if (fs.existsSync(SYNC_DEV)) {
    const py = (ENV.PYTHON_BIN && ENV.PYTHON_BIN !== 'python') ? ENV.PYTHON_BIN : 'python';
    step('8.2/8 开鸿设备端版本跟进（重签+镜像+桌面夹，失败告警）', py,
      [SYNC_DEV, '--apply'], false, true);
  } else {
    console.log('  [SKIP] 8.2/8 开鸿设备端版本跟进：未找到 ' + SYNC_DEV + '，跳过');
  }
}

/* 8.3/8 交付收拢：build-exe / auto-release 习惯把成品写到桌面
   「鸿汇影·开发端_vX」「鸿汇影·客户成品_vX」，每出一版桌面就多两个夹。
   这里统一收进 鸿汇影项目\交付\（当前版本平铺 / 旧版本进历史版本 / 开发端单独归拢），
   桌面只留入口。失败只告警，不影响已发出去的包。 */
step('8.3/8 交付收拢（桌面不再堆版本夹）', process.execPath, [path.join(__dirname, 'tidy-delivery.js')], false, true);
/* 8.4/8：本机开发端固定目录热同步。开发端开着时脚本会登记 pending 并以 2 退出，属正常，故设软步骤。 */
step('8.4/8 开发端固定目录热同步（运行中登记待生效）', process.execPath, [path.join(__dirname, 'sync-dev-hotdir.js')], false, true);

say('=== 鸿汇影一键流水线 ' + new Date().toLocaleString('zh-CN') + ' ===');
say('工程：' + ROOT);
say('日志：' + LOG);
STEPS.forEach(function (s, i) { say('  ' + (i + 1) + ') ' + s.label); });
if (DRY) { flush(); say('（--dry：以上步骤仅预览，未执行）'); process.exit(0); }

/* 手工出包静默窗口：本流水线会重建页面、生成深开鸿前端、回写清单，
   自动发版守候若此时还以为「文件变了」就会再 bump 一版，出现两条流水线撞车、版本虚涨
   （2026-11-19 实测：手工出 1.7.54 的同时自动再发 1.7.55，验收两条失败）。
   开跑即挂静默标记，成功收尾时把当前内容吸收成基线，异常退出也会摘掉标记。 */
const CH = require('./lib/content-hash');
CH.mute('oneclick' + (BUMP ? ' --bump' : ' --no-bump'));
process.on('exit', () => { try { CH.unmute(); } catch (e) {} });

/* 跨进程文件锁：自动发版(watcher)与手工出包若同时跑，会争用 dist/ 并把开发端包
   写进客户版别名。所有真正的出包都在这里申请同一把磁盘锁；子进程通过环境变量
   KH_DIST_LOCK_OWNER 继承，内部脚本若再申请会命中重入分支，不会自锁。 */
let _distLock = null;
try {
  _distLock = require('./lib/dist-lock').acquire({ label: 'oneclick' + (BUMP ? ' --bump' : '') });
  /* ★ 必须把 owner 写回 ENV 快照：ENV 在文件顶部就 Object.assign 好了，早于 acquire，
     不含 acquire 设置的 KH_DIST_LOCK_OWNER。不写回的话子进程 build-exe 会当成别人持锁
     而等待 15 分钟，与父进程自己死锁（2026-11-18 11:04 实测踩坑）。 */
  ENV[require('./lib/dist-lock').OWNER_ENV] = _distLock.owner;
  say('[锁] 已获取 dist 出包锁（owner ' + _distLock.owner + '）');
} catch (e) {
  say('[锁] 获取 dist 出包锁失败，中止：' + (e && e.message || e));
  flush();
  process.exit(1);
}
process.on('exit', function () { try { if (_distLock) _distLock.release(); } catch (e) {} });

/* 失败回滚保护：--bump 把版本推到新号后，若流水线中途失败，源码会停在「新版本
   + 旧产物」的错位中间态（曾导致体检掉到 15/20）。这里在 bump 前记下 git 里受控
   的版本文件，失败时 checkout 回退，避免留半截。仅对 --bump 且工作区原本干净时生效。 */
const VERSION_FILES = ['package.json', 'app/index.html',
  'harmony/entry/src/main/resources/rawfile/www/index.html',
  'releases/index.json', 'server/feature-version.json', 'server/manifest.json'];
let _preBumpClean = false;
if (BUMP) {
  const st = require('child_process').spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  _preBumpClean = st.status === 0 && !String(st.stdout || '').trim();
  if (_preBumpClean) say('[回滚保护] bump 前工作区干净，失败将自动回滚版本文件');
  else say('[回滚保护] bump 前工作区有改动，跳过自动回滚（避免误伤未提交工作）');
}
function rollbackBump() {
  if (!BUMP || !_preBumpClean) return;
  say('[回滚保护] 流水线失败，回滚版本文件到发版前');
  const r = require('child_process').spawnSync('git', ['checkout', '--'].concat(VERSION_FILES),
    { cwd: ROOT, encoding: 'utf8' });
  say('[回滚保护] ' + (r.status === 0 ? '版本文件已回退' : '回退失败，请人工 git checkout'));
  /* dist/ 被 .gitignore 排除，git checkout 碰不到；失败时必须把 dist 清单也拉回真相源，
     否则下次 doctor 会看到「源码 1.7.84 / 清单 1.7.85」而卡在 HAP 新鲜度误报。 */
  const s = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'version.js'), '--sync'],
    { cwd: ROOT, encoding: 'utf8' });
  say('[回滚保护] ' + (s.status === 0 ? 'dist 版本清单已同步回退' : 'dist 清单回退失败，请人工 npm run version:sync'));
}

const results = [];
for (const s of STEPS) {
  say('\n=== ' + s.label + ' ===');
  const t0 = Date.now();
  let r = spawnSync(s.cmd, s.argv, { cwd: ROOT, stdio: 'inherit', env: s.env ? Object.assign({}, ENV, s.env) : ENV });
  // 偶发时序步骤失败时自动重跑一次（验收起临时中枢，紧跟公网下发易抖动）
  if (r.status !== 0 && s.retry) {
    say('  ↻ ' + s.label + ' 首次失败，3 秒后自动重试一次');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    r = spawnSync(s.cmd, s.argv, { cwd: ROOT, stdio: 'inherit', env: s.env ? Object.assign({}, ENV, s.env) : ENV });
  }
  const ms = Date.now() - t0;
  const ok = r.status === 0;
  results.push({ label: s.label, ok, ms });
  say((ok ? '✔ ' : '✘ ') + s.label + ' · ' + Math.round(ms / 1000) + 's');
  flush();
  if (!ok) {
    if (s.soft) { say('  ⚠ ' + s.label + ' 未通过（告警不阻断主线）'); } else say('\n流水线在此中止：' + s.label);
    say('排查建议：npm run doctor；HAP 签名失败看 logs 与 harmony/signing；电子包失败看 node_modules 是否完整。');
    flush();
    if (!s.soft && !CONTINUE_ON_FAIL) { rollbackBump(); process.exit(r.status || 1); }
  }
}

const fail = results.filter(function (x) { return !x.ok; }).length;
const hardFail = results.filter(function (x, i) { return !x.ok && !STEPS[i].soft; }).length;
say('\n=== 流水线结束：' + (results.length - fail) + ' 步成功 / ' + fail + ' 步失败 ===');
try {
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  say('当前版本 v' + v);
  for (const f of ['dist/鸿汇影桌面版 Setup ' + v + '.exe', 'dist/鸿汇影桌面版 Setup ' + v + '.zip', 'dist/HongHubMovie.hap']) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) {
      const buf = fs.readFileSync(p);
      const sha = require('crypto').createHash('sha256').update(buf).digest('hex');
      say('  ' + path.basename(p) + ' · ' + buf.length.toLocaleString('en-US') + ' B · sha256 ' + sha.slice(0, 16) + '…');
    }
  }
} catch (e) {}

/* 成功收尾：守护 dist 客户版别名=客户正式版（防止任何开发端打包残留污染别名）。
   失败收尾：回滚本次 bump，避免把源码留在「新版本 + 旧产物」的错位中间态。 */
if (fail) {
  rollbackBump();
  say('[自动发版] 本次未全部成功，基线不更新（同内容重跑不会涨版本）');
} else {
  /* 成功即吸收：把此刻（含本流水线自己改过的页面/HAP 前端）记为已发布内容，
     守候进程不会再为这些改动 bump 一版。 */
  try {
    const h = CH.absorb();
    say('[自动发版] 基线已吸收：' + h);
  } catch (e) { say('[自动发版] 基线刷新跳过：' + (e && e.message || e)); }
  try {
    const g = spawnSync(process.execPath, [path.join(__dirname, 'guard-client-alias.js')],
      { cwd: ROOT, stdio: 'inherit', env: ENV });
    say('[别名守护] ' + (g.status === 0 ? 'dist 客户别名正常' : 'dist 客户别名守护未通过（exit=' + g.status + '）'));
  } catch (e) { say('[别名守护] 跳过：' + (e && e.message || e)); }
}
flush();
process.exit(hardFail ? 1 : 0);
