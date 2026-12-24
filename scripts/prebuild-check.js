#!/usr/bin/env node
'use strict';
/* 打包前自检：脚本语法 / 按钮函数 / 页面元素 / 版本基线 / 运行时执行。
   任何一项失败即 exit(1) 阻断打包 —— 防止「一行括号写错导致所有按钮全废」再次流出。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
/* 前端已模块化：页面壳 + app/kh-*.js 外链。所有「扫页面」断言走聚合视图，否则会扫空假绿。 */
const fe = require('./frontend-source');

const ROOT = path.join(__dirname, '..');
const errs = [];
// 静态模式供 CI / pre-commit 使用：不校验 dist 产物、不改写页面，纯只读断言
const STATIC = process.env.KH_CHECK_STATIC === '1';
/* 显式沿用：本次不重签 HAP（oneclick --skip-hap 会把该变量注入所有子步骤）。
   只有「声明了沿用」才允许包内版本 ≠ 发版号；没声明仍然是硬阻断，不放行任何隐式旧包。 */
const HAP_UNCHANGED = process.env.KH_HAP_UNCHANGED === '1';
const fail = (m) => { errs.push(m); console.error('  [失败] ' + m); };
const pass = (m) => console.log('  [通过] ' + m);
const warn = (m) => console.log('  [告警] ' + m);
const at = (p) => path.join(ROOT, p);

/* 问题上报默认地址口径：
   - 旧口径：字面量 window.KH_UI_CLEAN ? '' : ISSUE_REMOTE_DEFAULT（客户纯净版无默认地址）
   - 1.7.161 口径：issueDefaultUrl() —— 仅桌面端且页面是 http(s) 时，把相对默认 '/api/report'
     补成同源（本机内嵌中枢）绝对地址；非桌面端按 KH_UI_CLEAN 判空。
   - 1.7.212 口径：客户版不再「无地址就空着」，而是回落到随包的出厂上报端点
     ISSUE_REMOTE_FALLBACK（自建服务、界面上可见可改）；商店变体仍然不接受任何预置端点。
     为什么要改：旧口径下客户装完永远「尚未上报 · 今日 0/N」，上报链路等于没接（真机实测）。 */
function clientSafeIssueDefault(cfg) {
  if (cfg.indexOf("window.KH_UI_CLEAN ? '' : ISSUE_REMOTE_DEFAULT") >= 0) return true;
  const fnM = cfg.match(/function issueDefaultUrl\s*\([^)]*\)\s*\{[\s\S]*?\n\}/);
  if (!fnM) return false;
  const body = fnM[0];
  const usesDefault = /:\s*issueDefaultUrl\(\)/.test(cfg);
  const hasLiteralDefault = /ISSUE_REMOTE_DEFAULT\s*=\s*'\/api\/report'/.test(cfg);
  /* 1.7.212 新口径：出厂端点 + 商店硬拦 + 客户版回落 */
  const hasFallback = /var ISSUE_REMOTE_FALLBACK\s*=\s*'https:\/\/[^']+'/.test(cfg);
  const storeGuarded = /if\s*\(window\.KH_STORE\)\s*\{?\s*return '';?/.test(body);
  const cleanFallback = /window\.KH_UI_CLEAN \? fb : ''/.test(body);
  if (hasFallback && storeGuarded && cleanFallback && usesDefault) return true;
  return hasLiteralDefault
    && /window\.KH_DESKTOP/.test(body)
    && /location\.origin/.test(body)
    && /location\.protocol/.test(body)
    && /window\.KH_UI_CLEAN \? '' : d/.test(body)
    && usesDefault;
}

const PAGES = ['app/index.html', 'harmony/entry/src/main/resources/rawfile/www/index.html'];
const MANIFEST = 'server/manifest.json';

function scriptsOf(html) {
  return Array.from(html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g))
    .filter(m => !/application\/json/.test(m[1]) && m[2].trim())
    .map(m => m[2]);
}

function checkSyntax(label, html) {
  const list = scriptsOf(html);
  list.forEach((code, i) => {
    try { new vm.Script(code); }
    catch (e) { fail(label + ' 第 ' + (i + 1) + ' 段脚本语法错误：' + e.message); }
  });
  if (list.length) pass(label + ' ' + list.length + ' 段脚本语法正常');
  return list;
}

console.log('=== 打包前自检 ===');

// 0) 配置合法性收口：.env / public-endpoint.json / manifest.json 非法配置在预检直接拦住
{
  const cr = spawnSync(process.execPath, [at('scripts/check-config-validity.js')], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  if (cr.status !== 0) {
    const tail = String(cr.stderr || cr.stdout || '').trim().split(/\r?\n/).slice(-3).join(' / ');
    fail('配置合法性预检未通过：' + (tail || ('exit ' + cr.status)));
  } else pass('配置合法性预检通过');
}

// 1) 版本基线：客户端 KH_APP_CODE 必须等于中枢 release.versionCode，否则一启动就误报更新
let targetCode = null;
try {
  const m = JSON.parse(fs.readFileSync(at(MANIFEST), 'utf8'));
  targetCode = Number(m.release.latest.versionCode);
  if (!Number.isFinite(targetCode)) throw new Error('versionCode 非法');
} catch (e) { fail('读取中枢版本失败：' + e.message); }

if (targetCode) {
  /* 版本号实际定义位置：桌面端在 app/kh-app.js（模块化后不在壳页），开鸿端仍是 rawfile/www/index.html */
  const CODE_FILES = ['app/kh-app.js', 'harmony/entry/src/main/resources/rawfile/www/index.html'];
  for (const p of CODE_FILES) {
    if (!fs.existsSync(at(p))) continue;
    let s = fs.readFileSync(at(p), 'utf8');
    const m = s.match(/var KH_APP_CODE\s*=\s*(\d+)/);
    if (!m) continue;
    if (Number(m[1]) !== targetCode) {
      if (STATIC) { fail(p + ' 版本基线 ' + m[1] + ' ≠ 中枢 ' + targetCode + '（请重跑发版）'); continue; }
      s = s.replace(/var KH_APP_CODE\s*=\s*\d+/, 'var KH_APP_CODE = ' + targetCode);
      fs.writeFileSync(at(p), s);
      pass('自动同步 ' + p + ' 版本基线 → ' + targetCode);
    } else pass(p + ' 版本基线一致（' + targetCode + '）');
  }
}

// 2) 静态页面脚本语法（影站 + 开鸿端）：按聚合视图检查，拆分出的 kh-*.js 也逐段过 vm
for (const p of PAGES) checkSyntax(p, fe.merged(at(p)));

// 2.5) HAP 新鲜度阻断：包内前端版本必须等于本次发版，防止「版本号升了但沿用旧 HAP」
//      旧包会被 postpack 重新计算 sha256 伪装成新产物，所以必须在打包前从包内读真实内容核对
if (!STATIC) {
  try {
    const zipRead = require('./lib/zip-read');
    const f = at('dist/honghub-harmony.hap');
    if (!fs.existsSync(f)) fail('缺少本次发版 HAP（dist/honghub-harmony.hap）');
    else {
      const html = zipRead.readText(f, 'resources/rawfile/www/index.html');
      /* 前端模块化后 KH_APP_CODE 落在 kh-app.js，不再是壳页内联；两处都要认。 */
      let bundle = html;
      try { bundle += '\n' + zipRead.readText(f, 'resources/rawfile/www/kh-app.js'); } catch (e) { }
      const mm = bundle.match(/var KH_APP_CODE\s*=\s*(\d+)/) ||
                 bundle.match(/versionCode["'\s:=]+(\d{5,})/);
      if (!mm) fail('HAP 包内前端缺少 KH_APP_CODE');
      else if (Number(mm[1]) !== targetCode) {
        /* 声明沿用（--skip-hap）时不阻断，但必须把「包内实际版本」摆明，避免旧包被当真新包。
           真正的记账在 postpack：它会按包内版本写 release.json 的 hapReused / hapVersion。 */
        if (HAP_UNCHANGED) {
          warn('HAP 沿用 #' + mm[1] + '（本次发版 #' + targetCode + ' · 已声明 KH_HAP_UNCHANGED=1 不重签）');
        } else {
          fail('HAP 包内前端 #' + mm[1] + ' ≠ 发版 #' + targetCode + '（疑似沿用旧 HAP）');
        }
      }
      else if (bundle.indexOf('KH_HARMONY') < 0) fail('HAP 包内缺少深开鸿适配标记');
      else pass('HAP 新鲜度一致（#' + targetCode + ' · 包内前端为本次发版）');
    }
  } catch (e) { fail('HAP 新鲜度检查失败：' + e.message); }
}

// 2.6) 页面缓存闸：安装包会把 server/data 整个带进去。若缓存版本低于随包页面，
//      服务端旧逻辑会把旧快照当成「热更新页」盖住随包页面（v1.7.10 前踩过这个坑：
//      版本号升了，打开还是旧频道数据）。这里在打包前强制把缓存对齐到本次页面。
{
  const cache = at('server/data/app.page.html');
  const page = at('app/index.html');
  if (!fs.existsSync(cache)) {
    pass('页面缓存闸：安装包内无本地缓存（不会覆盖随包页面）');
  } else {
    const src = fs.readFileSync(page, 'utf8');
    /* 模块化后版本号在 app/kh-app.js，从聚合视图取；缓存侧若已没有内联版本号，按「需对齐」处理。 */
    const want = (fe.merged(page).match(/var KH_APP_CODE\s*=\s*(\d+)/) || [])[1];
    const got = (fs.readFileSync(cache, 'utf8').match(/var KH_APP_CODE\s*=\s*(\d+)/) || [])[1];
    if (want && got !== want) {
      fs.writeFileSync(cache, src);
      const meta = cache.replace(/\.html$/, '.json');
      try {
        fs.writeFileSync(meta, JSON.stringify({
          hash: require('crypto').createHash('sha256').update(src).digest('hex'),
          size: Buffer.byteLength(src), at: new Date().toISOString(), source: 'prebuild-seed'
        }, null, 2));
      } catch (e) {}
      pass('页面缓存闸：缓存 #' + (got || '无') + ' ≠ 随包 #' + want + '，已强制对齐');
    } else {
      pass('页面缓存闸：缓存与随包页面同为 #' + want);
    }
  }
}

// 2.7) 平台基线闸：页面 BUILTIN_SITES 必须与 server/manifest.json 的 sources.sites 同步，
//      否则断网/无中枢时平台数量会悄悄退回到旧基线（v1.7.13 曾出现 204 → 29 的落差）。
try {
  const man = JSON.parse(fs.readFileSync(at('server/manifest.json'), 'utf8'));
  const want = ((man.sources || {}).sites || []).length;
  const html = fe.merged('app/index.html');
  const m = html.match(/var BUILTIN_SITES = \[[\s\S]*?\n\];/);
  if (!m) fail('页面缺少 BUILTIN_SITES 基线');
  else {
    const got = (m[0].match(/\{name:/g) || []).length;
    if (got !== want) fail('平台基线 ' + got + ' ≠ 清单 ' + want + '（请先跑 npm run sites:sync）');
    else pass('平台基线与清单一致（' + want + ' 条）');
  }
} catch (e) { fail('平台基线检查失败：' + e.message); }

// 3) 起临时中枢，抓真实看板页面做端到端检查
const PORT = 9400 + Math.floor(Math.random() * 200);
const srv = spawn(process.execPath, [at('server/server.js')], {
  cwd: ROOT,
  env: Object.assign({}, process.env, {
    PORT: String(PORT), KH_DEV_MODE: '1', AUTO_RUN_ENABLED: '0', AUTO_OPTIMIZE: '0', AUTO_GOVERN: '0'
  }),
  stdio: 'ignore'
});

function get(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: pathname, timeout: 1500 }, res => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => resolve({ code: res.statusCode, body: b }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

(async () => {
  let healthy = false;
  for (let i = 0; i < 25 && !healthy; i++) {
    try { const r = await get('/health'); healthy = r.code === 200 && /"ok":true/.test(r.body); } catch (e) { /* 等下一轮 */ }
    if (!healthy) await new Promise(r => setTimeout(r, 200));
  }
  if (!healthy) fail('临时中枢未能启动');
  else {
    pass('临时中枢启动正常');
    /* 运维看板已迁到 /admin（客户成品的 / 是影视页），自检要取真实的看板路由 */
    const r = await get('/admin');
    const html = r.body;
    const list = checkSyntax('在线看板', html);
    const js = list[list.length - 1] || '';

    const calls = new Set(Array.from(html.matchAll(/onclick="([A-Za-z_$][\w$]*)\s*\(/g)).map(m => m[1]));
    const defs = new Set(Array.from(js.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)).map(m => m[1]));
    const missing = Array.from(calls).filter(n => !defs.has(n));
    if (missing.length) fail('按钮函数未定义：' + missing.join(', '));
    else pass(calls.size + ' 个按钮函数全部已定义');

    const ids = new Set(Array.from(html.matchAll(/id="([^"]+)"/g)).map(m => m[1]));
    const used = new Set(Array.from(js.matchAll(/getElementById\("([^"]+)"\)/g)).map(m => m[1]));
    const noId = Array.from(used).filter(n => !ids.has(n));
    if (noId.length) fail('页面元素缺失：' + noId.join(', '));
    else pass(used.size + ' 个页面元素引用完整');

    try {
      const mkEl = () => ({ innerHTML: '', textContent: '', value: '', style: {}, disabled: false, checked: false, placeholder: '', querySelectorAll: () => [], focus() {}, closest() { return null; }, getAttribute() { return ''; } });
      const els = {};
      const ctx = {
        document: { getElementById: id => els[id] || (els[id] = mkEl()), querySelector: mkEl },
        window: { open() {}, location: {} },
        fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
        setInterval: () => 0, setTimeout: () => 0, clearInterval: () => {},
        confirm: () => true, prompt: () => '', alert: () => {},
        console, Date, JSON, Math, String, Array, Object, Number, parseInt, isNaN, RegExp
      };
      vm.createContext(ctx);
      new vm.Script(js).runInContext(ctx, { timeout: 3000 });
      const bad = Array.from(calls).filter(n => typeof ctx[n] !== 'function');
      if (bad.length) fail('运行时函数不可用：' + bad.join(', '));
      else pass('看板脚本运行时执行正常');
    } catch (e) { fail('看板脚本运行时异常：' + e.message); }

    // 4) 发版一致性：内嵌 kh-release、功能快照必须与中枢版本一致（否则离线兜底会误报更新）
    let releaseCode = null;
    try {
      const mf = JSON.parse(fs.readFileSync(at(MANIFEST), 'utf8'));
      releaseCode = Number(mf.release.latest.versionCode);
      for (const p of PAGES) {
        const s = fs.readFileSync(at(p), 'utf8');
        const mm = s.match(/<script id="kh-release" type="application\/json">([\s\S]*?)<\/script>/);
        if (!mm) { fail(p + ' 缺少 kh-release 内嵌清单'); continue; }
        const c = Number(JSON.parse(mm[1]).latest.versionCode);
        if (c !== releaseCode) fail(p + ' 内嵌版本 ' + c + ' ≠ 中枢 ' + releaseCode);
      }
      const pkgVer = JSON.parse(fs.readFileSync(at('package.json'), 'utf8')).version;
      const relVer = String(mf.release.latest.versionName || '');
      if (pkgVer !== relVer) fail('package.json.version ' + pkgVer + ' ≠ 发版版本 ' + relVer + '（安装包名会与客户端版本不一致，请重跑发版）');
      else pass('安装包版本与发版版本一致（v' + pkgVer + '）');
      const stamp = JSON.parse(fs.readFileSync(at('server/feature-version.json'), 'utf8'));
      const feats = JSON.parse(fs.readFileSync(at('features/manifest.json'), 'utf8'));
      const h = require('crypto').createHash('sha256').update(JSON.stringify(feats)).digest('hex');
      if (stamp.hash !== h.slice(0, 16) || Number(stamp.versionCode) !== releaseCode) fail('功能快照与当前清单不一致（请重跑发版）');
      else pass('功能快照 v' + stamp.versionName + ' · ' + stamp.count + ' 项与发版一致');
    } catch (e) { fail('发版一致性检查失败：' + e.message); }

    // 5) 功能接口版本 + 中枢自发现能力
    try {
      const f = JSON.parse((await get('/api/features')).body);
      const s = JSON.parse((await get('/api/features/sync')).body);
      if (!f.version || Number(f.version.versionCode) !== releaseCode) fail('/api/features 未带正确版本');
      else if (!s.ok || !s.version || Number(s.version.versionCode) !== releaseCode) fail('/api/features/sync 版本不同步');
      else pass('功能接口版本已随发版同步（#' + releaseCode + '）');
    } catch (e) { fail('功能接口检查失败：' + e.message); }
    try {
      const h = JSON.parse((await get('/health')).body);
      if (!Array.isArray(h.hubs) || !h.hubs.length) fail('/health 未返回中枢候选地址');
      else pass('/health 返回 ' + h.hubs.length + ' 个中枢候选地址');
    } catch (e) { fail('中枢发现检查失败：' + e.message); }

    // 6) 自动下发成品 + OS 版本检测回传闭环 —— 模块、端点、两端前端实现
    for (const m of ['server/delivery-plan.js', 'server/device-optimizer.js']) {
      try { new vm.Script(fs.readFileSync(at(m), 'utf8')); pass(m + ' 脚本语法正常'); }
      catch (e) { fail(m + ' 语法错误：' + e.message); }
    }
    try {
      const d = JSON.parse((await get('/api/delivery')).body);
      const p = JSON.parse((await get('/api/delivery/plan?arch=x64&mem=512MB&os=Windows&code=' + (releaseCode - 1))).body);
      if (!d.ok || !d.delivery || !d.delivery.channels || !d.delivery.memoryTiers) fail('/api/delivery 未返回下发清单');
      else if (!d.delivery.devicePolicy.unrestricted || !d.delivery.autoUpdate.contentAlwaysLatest) fail('下发清单缺「不限设备 / 自动更新」策略');
      else if (p.channel !== 'lite' || p.install !== false || p.playback.maxBufferSize > 6 * 1000 * 1000) fail('低内存设备未自动保底免安装轻量版');
      else if (!p.update || !p.update.autoContentUpdate || !p.device.unrestricted) fail('自动更新 / 不限设备策略缺失');
      else if (!p.osProfile || !p.osProfile.family) fail('/api/delivery/plan 未附带 OS 版本适配结果');
      else pass('不限设备 / 不限内存自动下发与自动更新端点正常（含 OS 适配）');
    } catch (e) { fail('下发端点检查失败：' + e.message); }
    try {
      const o = JSON.parse((await get('/api/device/optimization')).body);
      const dv = JSON.parse((await get('/api/devices')).body);
      const all = o.optimization || {};
      if (!o.ok || !all.followAllOSVersions || Object.keys(all.families || {}).length < 7) fail('OS 版本适配矩阵未覆盖所有系统家族');
      else if (!dv.ok || !dv.followAllOSVersions) fail('/api/devices 未返回设备与系统版本清单');
      else pass('OS 版本检测回传闭环可用：' + Object.keys(all.families).length + ' 个系统家族 / ' +
        (all.summary.osVersions || 0) + ' 个版本 · 人工项 0');
    } catch (e) { fail('OS 版本检测端点检查失败：' + e.message); }
    for (const p of PAGES) {
      const s = fe.merged(at(p));
      const fns = ['khPlayerProfile', 'khHlsConfig', 'khMemoryGuard', 'khApplyDeliveryPlan',
        'khFeatureMemory', 'khFeatureAutoUpdate', 'KH_MEM_TIERS',
        'khReportDevice', 'khDevicePayload', 'khFeatureOS'];
      const miss = fns.filter(n => s.indexOf(n) < 0);
      if (miss.length) fail(p + ' 缺少内存自适应 / 自动更新 / OS 回传实现：' + miss.join(', '));
      else pass(p + ' 内存档、自动下发与 OS 版本回传能力齐备');
    }
  }
  /* 问题收集链路门禁（1.7.108 口径）：私发/客户版默认开启、可点关；商店变体默认关闭；无预置地址不盲发 */
  try {
    const cfg = fs.readFileSync(path.join(ROOT, 'app', 'kh-config.js'), 'utf8');
    const core = fs.readFileSync(path.join(ROOT, 'app', 'kh-core.js'), 'utf8');
    const onDefault = /c\.enabled\s*!==\s*false/.test(cfg);
    const storeOffByDefault = /window\.KH_STORE\s*\?/.test(cfg) && /c\.enabled\s*===\s*true/.test(cfg);
    if (!onDefault) fail('上报默认开启失效（issueRemoteCfg.enabled 应以 c.enabled !== false 为默认）');
    else if (!storeOffByDefault) fail('商店变体默认关闭失效（KH_STORE 分支应要求 c.enabled === true）');
    else if (!clientSafeIssueDefault(cfg)) fail('客户版无预置地址时会盲发（url 回落未拦住）');
    else if (core.indexOf('issue-remote-toggle') < 0) fail('客户版缺少匿名上报开关');
    else if (core.indexOf('默认开启') < 0) fail('隐私文案未声明默认开启');
    else pass('问题收集：默认开启、点关即停（enabled=false 持久化）、无地址不盲发，开关与文案已就位');
  } catch (e) { fail('问题收集链路检查失败：' + e.message); }

  try { srv.kill(); } catch (e) { /* 已退出 */ }
  if (errs.length) {
    console.error('\n打包前自检未通过（' + errs.length + ' 项），已阻断打包。');
    process.exit(1);
  }
  console.log('\n打包前自检全部通过');
  process.exit(0);
})();
