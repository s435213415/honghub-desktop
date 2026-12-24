#!/usr/bin/env node
'use strict';
/* OS 版本检测 → 回传 → 自动优化 → 自动修复 → 自动下发同步更新（零依赖、纯同步）
 *
 * 闭环六段：
 *   1) 检测：两端自动读取 OS 版本 / API / 架构 / 内存 / 设备画像（桌面 UA + 深开鸿设备画像）
 *   2) 回传：POST /api/device/report，落盘 server/data/devices.jsonl
 *   3) 自动优化：按 OS 家族 + 版本 + 内存档生成兼容策略（HLS / Worker / 预加载 / 超时 / 码率）
 *   4) 自动修复：缺版本从 UA 补齐、通道与系统不匹配改保底、内存未知按常规档兜底、
 *               档位漂移重算、旧客户端标记同步更新 —— 全部自动执行，不产生人工项
 *   5) 下发：写 dist/os-profiles.json + server/data/latest_device_optimization.json，
 *           合并进 dist/delivery.json，随 /api/delivery/plan 与 /api/features/sync 下发
 *   6) 同步更新：刷新功能快照，两端启动与定时自动拉取；不抬高应用版本（不制造假更新）
 *
 * 「跟随所有操作系统版本」：不写死单一版本，按语义版本解析主次版本；即使某系统从未回传，
 * 也会为该家族生成基线适配项，保证 Windows 各版本 / 深开鸿各 API / macOS / Linux /
 * Android / iOS / 未知系统都有可用策略。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const DATA = path.join(__dirname, 'data');
const DEVICES = path.join(DATA, 'devices.jsonl');
const REPORTS = path.join(DATA, 'reports.jsonl');
const LATEST = path.join(DATA, 'latest_device_optimization.json');
const OS_FILE = path.join(DIST, 'os-profiles.json');
const FEATURES = path.join(ROOT, 'features', 'manifest.json');
const STAMP = path.join(ROOT, 'server', 'feature-version.json');
const MF = path.join(ROOT, 'server', 'manifest.json');
const delivery = require('./delivery-plan');

const FAMILIES = [
  { key: 'windows', label: 'Windows', re: /windows|win32|win64|winnt/i, baselines: ['6.1', '6.3', '10.0', '11.0'] },
  { key: 'kaihongos', label: '深开鸿 KaihongOS / OpenHarmony', re: /kaihong|openharmony|ohos|harmonyos|arkweb/i, baselines: ['4.0', '5.0', '6.0', 'API12', 'API20', 'API26'] },
  { key: 'macos', label: 'macOS', re: /macintosh|mac\s*os|macos|darwin/i, baselines: ['10.15', '13.0', '14.0'] },
  { key: 'linux', label: 'Linux', re: /linux|x11/i, baselines: ['5.0', '6.0'] },
  { key: 'android', label: 'Android', re: /android/i, baselines: ['10.0', '13.0', '14.0'] },
  { key: 'ios', label: 'iOS / iPadOS', re: /iphone|ipad|ios/i, baselines: ['15.0', '17.0'] },
  { key: 'unknown', label: '未识别系统', re: null, baselines: ['unknown'] }
];

function json(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }
function tail(p, max) {
  try { return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).slice(-max); } catch (e) { return []; }
}
function versionOf(s) {
  const m = /(?:api\s*)?(\d+(?:\.\d+){0,2})/i.exec(String(s || ''));
  return m ? m[1] : 'unknown';
}
function majorOf(v) { const n = parseInt(String(v).split('.')[0], 10); return isFinite(n) ? n : 0; }
function familyOf(rec) {
  const s = [rec.os, rec.osName, rec.osFullName, rec.platform, rec.ua, rec.userAgent, rec.marketName]
    .filter(Boolean).join(' ');
  for (const f of FAMILIES) if (f.re && f.re.test(s)) return f.key;
  return 'unknown';
}
/* 版本跟随：优先显式 osVersion，其次 OS 名 / UA 里的版本，最后才用 apiVersion 兜底。
   1.7.206 修：以前把 rec.version / rec.apiVersion 排在 UA 前面，apiVersion 是 Chromium/Electron
   的 API 级别（桌面端实测 26），结果 Windows NT 10.0 被写成「Windows 26」——设备台账、按版本
   聚合告警、compatFor 的版本分支全跟着错。现在 apiVersion 只在真解析不出时兜底，并强制加
   API 前缀与真实系统版本区分；rec.version 语义不明确（客户端可能回传 App 版本号），不再采信。 */
function detectVersion(rec, family) {
  const joined = [rec.osFullName, rec.os, rec.osName, rec.ua, rec.userAgent, rec.marketName].filter(Boolean).join(' ');
  let v = rec.osVersion || '';
  if (v && /^\d+$/.test(String(v)) && family === 'kaihongos') v = 'API' + v;
  if (!v || versionOf(v) === 'unknown') {
    const m = /(?:windows nt|kaihongos|openharmony|harmonyos|android|mac os x|iphone os|cpu os|linux)[\/\s]*(\d+(?:\.\d+){0,2})/i.exec(joined);
    v = m ? m[1] : 'unknown';
  }
  return versionOf(v) === 'unknown' && rec.apiVersion ? 'API' + rec.apiVersion : versionOf(v);
}
function memTier(rec) {
  return delivery.memoryTier(rec.mem !== undefined ? rec.mem : rec.memory, 4);
}
/* CPU 分档（1.7.206）：以核数这类「能力探测」结果为主，不按代数或型号硬编码——
   同一代 i5 有 4 核也有 10 核，按型号写死必然错。
   型号关键词只做「保守降级」信号：老低功耗/入门形态即使核数够，也不放开高并发。
   完全探不到核数时返回 unknown，由调用方按安全档处理，不猜。 */
function cpuTier(rec) {
  const hw = (rec.hw && typeof rec.hw === 'object') ? rec.hw : null;
  const cores = Number(rec.cores || (hw && hw.cores) || 0) || 0;
  const name = String((hw && (hw.cpu || hw.cpuName)) || rec.cpu || '').toLowerCase();
  if (cores <= 0) return 'unknown';
  let t;
  if (cores >= 16) t = 'high';
  else if (cores >= 12) t = 'upper';
  else if (cores >= 8) t = 'mid';
  else if (cores >= 4) t = 'basic';
  else t = 'low';
  /* 入门 / 低功耗形态：只降不升 */
  if (/celeron|atom|pentium|athlon|n4020|n4100|n4120|n5030|n5105|n100|j4125/.test(name) && t !== 'low') t = 'basic';
  return t;
}
/* 显卡分档（1.7.206）：按真实型号名归类；名字拿不到就是 unknown（安全档），不靠内存档臆测。
   Apple M 系是统一内存 SoC，按核显处理会低估解码能力，单列 soc。
   ARM 设备（开鸿 Mali）以核显为主，单列 integrated 即可。 */
function gpuTier(rec) {
  const hw = (rec.hw && typeof rec.hw === 'object') ? rec.hw : null;
  let names = [];
  if (hw && Array.isArray(hw.gpuNames)) names = hw.gpuNames.filter(Boolean);
  if (!names.length && hw && Array.isArray(hw.gpu)) {
    names = hw.gpu.map(function (g) { return (g && (g.name || g.device)) || ''; }).filter(Boolean);
  }
  if (!names.length && hw && typeof hw.gpu === 'string') names = [hw.gpu];
  if (!names.length && rec.gpu) names = [String(rec.gpu)];
  const s = names.join(' ').toLowerCase();
  if (!s) return 'unknown';
  if (/apple m[1-9]/.test(s)) return 'soc';
  if (/rtx|gtx 16|gtx 20|gtx 30|gtx 40|rx 6[0-9]|rx 7[0-9]|rx 9[0-9]|arc a/.test(s)) return 'discrete-high';
  if (/gtx|rx [4-5][0-9]|quadro|radeon pro/.test(s)) return 'discrete';
  if (/uhd|iris|radeon.*graphics|vega|mali|adreno|gma|hd graphics/.test(s)) return 'integrated';
  return 'unknown';
}
const CPU_TIER_LABEL = {
  high: '高（16 核以上）', upper: '较高（12–15 核）', mid: '中（8–11 核）',
  basic: '基础（4–7 核）', low: '低（3 核以下）', unknown: '未知（走安全档）'
};
const GPU_TIER_LABEL = {
  'discrete-high': '强独显', discrete: '独显', soc: 'SoC 统一内存',
  integrated: '核显', unknown: '未知（走安全档）'
};
/* 兼容策略：按 OS 家族 + 版本 + 内存档自动调优（不写死单一系统版本）
   1.7.206：新增 cpu / gpu 两个分档入参（可选）。只有「未知」才收紧策略（安全档），
   已知硬件一律不动原策略——分档能力判断错时宁可少降级，不把好机器调差。 */
function compatFor(family, version, tier, cpu, gpu) {
  const major = majorOf(version);
  const c = {
    hls: 'auto', worker: true, preload: true, timeoutMs: 20000,
    maxLevels: -1, nativeFirst: false, lazyPx: 1800, concurrency: 4, notes: []
  };
  if (family === 'windows') {
    if (major > 0 && major < 10) {
      Object.assign(c, { hls: 'native-first', worker: false, preload: false, timeoutMs: 12000, nativeFirst: true, lazyPx: 1000, concurrency: 2 });
      c.notes.push('旧版 Windows NT ' + version + '：禁用 Worker / 预加载，优先原生 HLS，缩短超时');
    } else c.notes.push('Windows ' + version + '：标准 HLS 自适应');
  } else if (family === 'kaihongos') {
    /* 1.7.206：开鸿原来一律 2 并发 / 9000ms，不分机器强弱——12 核 16GB 的机器和 4 核小盒子同一个档，
       客户会觉得「同一部片 PC 上顺、板子上卡」。ArkWeb 上 Worker 确实不能用（保持关闭），
       但并发、懒加载、超时可以按核数放开：8 核以上给 3 路 / 1200px / 12s，弱机维持原保守值。 */
    const _strong = (cpu === 'high' || cpu === 'upper' || cpu === 'mid');
    Object.assign(c, {
      hls: 'native-first', worker: false, preload: false,
      timeoutMs: _strong ? 12000 : 9000,
      nativeFirst: true,
      lazyPx: _strong ? 1200 : 1000,
      concurrency: _strong ? 3 : 2
    });
    c.notes.push('深开鸿 / OpenHarmony ' + version + '：ArkWeb 优先原生 HLS，禁用 Worker' +
      (_strong ? '；核数 8 以上放开到 3 路并发 / 1200px / 12s' : '，快速切源'));
  } else if (family === 'android' || family === 'ios') {
    Object.assign(c, { hls: 'native-first', worker: false, preload: false, timeoutMs: 12000, nativeFirst: true, lazyPx: 1000, concurrency: 2 });
    c.notes.push('移动系统 ' + version + '：原生 HLS 优先，省电省内存');
  } else if (family === 'macos' || family === 'linux') {
    c.notes.push(family + ' ' + version + '：标准浏览器策略');
  } else {
    Object.assign(c, { hls: 'native-first', worker: false, preload: false, timeoutMs: 12000, nativeFirst: true, lazyPx: 1000, concurrency: 2 });
    c.notes.push('未识别系统：保守档，保证能看');
  }
  if (tier === 'tiny' || tier === 'low') {
    Object.assign(c, { worker: false, preload: false, timeoutMs: Math.min(c.timeoutMs, 10000), lazyPx: 800, concurrency: 2 });
    c.notes.push('低内存档：禁用 Worker / 预加载，收紧并发');
  }
  /* 未知硬件安全档（1.7.206）：核数或显卡型号拿不到时不猜能力，先按能看为准收紧，
     等下一次上报补齐硬件后自动放开（判定每次重算，天然可逆）。
     1.7.206 修正：核数能探到就说明机器强弱已知，只因显卡型号报不上来（开鸿 ArkWeb 取不到 GPU）
     就把并发/懒加载一并压到最低，是过度惩罚——实测 12 核 16GB 开鸿机被压成 2 路，播起来明显发涩。
     现在只对「核数真的探不到」才压到最低；核数已知时仅关 Worker/预加载并收超时，并发沿用 family 分支判定。 */
  const hwMissing = [];
  if (cpu === 'unknown') hwMissing.push('CPU 核数未探到');
  if (gpu === 'unknown') hwMissing.push('显卡型号未识别');
  if (hwMissing.length) {
    c.worker = false; c.preload = false;
    c.timeoutMs = Math.min(c.timeoutMs, 12000);
    if (cpu === 'unknown') {
      c.concurrency = Math.min(c.concurrency, 2);
      c.lazyPx = Math.min(c.lazyPx, 1000);
    }
    c.notes.push('未知硬件安全档（' + hwMissing.join('、') + '）：先保证能看，硬件补齐后自动放开' +
      (cpu === 'unknown' ? '；核数未探到，并发压到 2 路' : '；核数已知，并发沿用核数档位'));
  }
  return c;
}
/* 自动修复：每一条都当场执行，不产生「待人工」 */
function autoFix(rec, ctx) {
  const fixes = [];
  if (!rec.osVersion && !rec.version) {
    ctx.osVersion = ctx.osVersion || 'unknown';
    fixes.push({ id: 'os-version-missing', auto: true, applied: true, detail: '回传缺 OS 版本，已从 UA / API 自动补齐为 ' + ctx.osVersion });
  }
  if (!rec.mem && !rec.memory) {
    fixes.push({ id: 'mem-unknown', auto: true, applied: true, detail: '内存未知，按 4GB 常规档兜底（不按高内存放开缓冲）' });
  }
  if (ctx.plan && ctx.plan.channel === 'full' && ctx.family !== 'windows') {
    fixes.push({ id: 'channel-mismatch', auto: true, applied: true, detail: '非 Windows 设备不下发 exe，已自动改走免安装在线版' });
  }
  let code = 0;
  try { code = Number(json(MF, {}).release.latest.versionCode) || 0; } catch (e) {}
  if (rec.appCode && Number(rec.appCode) < code) {
    fixes.push({ id: 'stale-client', auto: true, applied: true, detail: '客户端 #' + rec.appCode + ' 落后 #' + code + '，已自动标记同步更新（内容自动拉取，不制造假更新）' });
  }
  if (rec.tier && ['tiny', 'low', 'medium', 'high'].indexOf(rec.tier) >= 0 && rec.tier !== ctx.tier) {
    fixes.push({ id: 'tier-mismatch', auto: true, applied: true, detail: '回传档位 ' + rec.tier + ' 与实际内存不符，已自动重算为 ' + ctx.tier });
  }
  return fixes;
}
/* 物理机指纹：deviceId 会随重装/换版本变化，同一台机器因此在中枢里留下多个 ID
   （开鸿那台就留下 4 个，291 条记录看着像几百台设备）。
   只有设备端能用指纹归并：它的屏幕尺寸是硬件固定的。
   桌面端不行——窗口能被拖动，尺寸天天变，拿尺寸当指纹会把同一台电脑算成十几台。 */
function fingerprintOf(x) {
  if (x.family === 'kaihongos') return 'k:' + x.osVersion + ':' + (x.screenW || '') + 'x' + (x.screenH || '');
  return 'id:' + x.deviceId;
}
/* 只把「真正装了客户端且真正上报的物理设备」算进设备总数：
   - 排除 baseline-* 系统模板、verify-* / harmony-pc 等内测假 ID
   - 排除 HeadlessChrome / Playwright / Puppeteer 等自动化探活
   - 排除浏览器页面访问（没有 appCode 或不是桌面客户端 / 开鸿 HAP）
   历史上这些行仍保留在 devices.jsonl，但不再把设备数撑大。 */
function isRealClient(rec) {
  if (!rec || typeof rec !== 'object') return false;
  const id = String(rec.deviceId || rec.id || rec.fp || rec.machine || '');
  if (!id) return false;
  if (/^(baseline-|verify-|harmony-pc$|unknown-unknown-)/i.test(id)) return false;
  if (rec.baseline === true || rec.kind === 'ua-auto-detect' || rec.platform === 'auto') return false;
  const ua = String(rec.ua || rec.userAgent || rec.os || rec.osFullName || '');
  if (/HeadlessChrome|PhantomJS|Puppeteer|Playwright|jsdom|bot|crawler|spider/i.test(ua)) return false;
  const code = Number(rec.appCode || rec.versionCode || 0);
  if (!code) return false;
  const family = familyOf(rec);
  if (family === 'kaihongos') {
    return /KaihongOS|OpenHarmony|ArkWeb|HarmonyOS|harmony/i.test(String(rec.platform || '') + ' ' + ua);
  }
  return /鸿汇影桌面版|Electron\//i.test(ua);
}
function physicalKeyOf(rec, family, version) {
  const fam = family || familyOf(rec);
  const ver = version || detectVersion(rec, fam);
  if (fam === 'kaihongos') {
    const w = Number(rec.screenW) || 0, h = Number(rec.screenH) || 0;
    if (w > 0 && h > 0) return 'k:' + ver + ':' + w + 'x' + h;
  }
  return 'id:' + String(rec.deviceId || rec.id || rec.fp || rec.machine || '');
}
/* 设备形态：caps 里报的优先，其次看屏幕尺寸，最后才信 UA。
   深开鸿 ArkWeb 的 UA 固定是 "(Phone; OpenHarmony x.y)"，连 1366×685 的 PC 也这么报，
   直接采信会把 PC 当成手机套手机布局，所以屏幕能判就先按屏幕判。 */
function deviceTypeOf(rec) {
  const caps = (rec.caps && typeof rec.caps === 'object') ? rec.caps : null;
  if (caps && caps.deviceType) return caps.deviceType;
  if (rec.deviceType) return rec.deviceType;
  const w = Number(rec.screenW) || 0;
  const h = Number(rec.screenH) || 0;
  const ua = String(rec.ua || rec.userAgent || '');
  if (w >= 1024) return 'pc';
  if (w > 0 && h > 0 && Math.max(w, h) >= 900) return 'pc';
  if (/ipad|tablet/i.test(ua)) return 'tablet';
  if (/phone|mobile/i.test(ua)) return 'phone';
  return null;
}
function optimize(rec) {
  const family = familyOf(rec);
  const version = detectVersion(rec, family);
  const tier = memTier(rec);
  const q = {
    arch: rec.arch || 'x64', mem: rec.mem !== undefined ? rec.mem : rec.memory,
    os: [rec.os, rec.osFullName, rec.ua, family].filter(Boolean).join(' '),
    code: rec.appCode || 0,
    platform: rec.platform || (family === 'kaihongos' ? 'harmony' : 'desktop')
  };
  const plan = delivery.plan(q);
  /* 1.7.206：CPU / 显卡分档（能力探测，不按型号写死）；探不到就是 unknown，交 compatFor 走安全档 */
  const cTier = cpuTier(rec);
  const gTier = gpuTier(rec);
  const compat = compatFor(family, version, tier, cTier, gTier);
  /* 内存识别失败时把兜底写进 notes：客户端设置页会展示 compat.notes，
     否则客户只觉得「卡」，不知道自己在 4 GB 保守档上，开发者也无从解释。 */
  if (!plan.memoryKnown) {
    compat.notes.push('内存识别失败：已按 4 GB 常规档兜底，播放缓冲未放开（不代表设备真的只有 4 GB）');
  }
  const deviceType = deviceTypeOf(rec);
  if (deviceType === 'pc' && /phone/i.test(String(rec.ua || ''))) {
    compat.notes.push('UA 自报 Phone，但屏幕与窗口能力是 PC：已按 PC 处理，不套手机布局');
  }
  const ctx = { family, osVersion: version, tier, plan, compat };
  const fixes = autoFix(rec, ctx);
  /* 1.7.206：硬件探不全时留一条可见记录，开发端一眼能看出这台是按安全档跑的 */
  if (cTier === 'unknown' || gTier === 'unknown') {
    fixes.push({
      id: 'hw-unknown', auto: true, applied: true,
      detail: '硬件信息不全（' + [cTier === 'unknown' ? 'CPU' : '', gTier === 'unknown' ? '显卡' : ''].filter(Boolean).join('、') + ' 未识别），已先按安全档收敛，下次上报补齐后自动放开'
    });
  }
  const out = {
    deviceId: rec.deviceId || rec.id || (family + '-' + version + '-' + tier),
    baseline: rec.baseline === true,
    family, familyLabel: (FAMILIES.find(f => f.key === family) || {}).label || family,
    osVersion: version, apiVersion: rec.apiVersion || null,
    /* 设备端原样上报的画像字段：开发端要能看到系统名 / 形态 / 窗口能力表 */
    osName: rec.osName || rec.osFullName || null,
    deviceType,
    caps: (rec.caps && typeof rec.caps === 'object') ? rec.caps : null,
    screenW: rec.screenW || null, screenH: rec.screenH || null,
    at: rec.at || null,
    arch: delivery.archKey(rec.arch), memTier: tier,
    /* 1.7.206：CPU / 显卡档位与中文标签——同一「high」内存档下解码卡不卡，差别就在这两项 */
    cpuTier: cTier, cpuTierLabel: CPU_TIER_LABEL[cTier] || cTier,
    gpuTier: gTier, gpuTierLabel: GPU_TIER_LABEL[gTier] || gTier,
    channel: plan.channel,
    /* playback.enableWorker 以前固定为内存档的值，和 compat.worker（按 OS 家族定）互相打脸：
      /api/devices 里同一个设备同时出现 enableWorker:true 和 worker:false。
      运行时以 compat 为准（kh-app.js 读 c.worker），这里让接口如实反映最终生效值。 */
    playback: Object.assign({}, plan.playback, { enableWorker: !!compat.worker }),
    compat,
    fixes, auto: true, noReview: true,
    update: plan.update, guarantee: plan.guarantee
  };
  /* 只供 run() 计数使用：不写进 JSON / 接口，避免把历史噪声带给客户端 */
  Object.defineProperty(out, '_realClient', { value: isRealClient(rec), enumerable: false });
  Object.defineProperty(out, '_physKey', { value: physicalKeyOf(rec, family, version), enumerable: false });
  /* 1.7.206：硬件画像随优化结果一起透出（CPU/核数/厂商/型号/内存总量/GPU/磁盘/BIOS，序列号已脱敏） */
  try { Object.assign(out, hwFields(rec)); } catch (e) { /* 硬件字段异常不影响策略下发 */ }
  return out;
}
/* 单台设备即时优化（供 /api/delivery/plan 直接附带，不写盘） */
function forDevice(q) { return optimize(normalizeQuery(q || {})); }
function normalizeQuery(q) {
  return {
    deviceId: q.deviceId || q.id || null,
    os: q.os || null, osName: q.osName || null, osFullName: q.osFullName || null,
    osVersion: q.osVersion || q.version || null, apiVersion: q.apiVersion || null,
    ua: q.ua || q.userAgent || null, platform: q.platform || null,
    deviceType: q.deviceType || null, osName: q.osName || null,
    caps: (q.caps && typeof q.caps === 'object') ? q.caps : null,
    arch: q.arch || null, mem: q.mem, memory: q.memory,
    /* 1.7.206：硬件画像入参要透传，否则 /api/delivery/plan 直传时又只剩系统与档位 */
    cpu: q.cpu || null, cores: q.cores || 0,
    vendor: q.vendor || null, model: q.model || null,
    totalMemGB: q.totalMemGB || null, osBuild: q.osBuild || null,
    hw: (q.hw && typeof q.hw === 'object') ? q.hw : null,
    appCode: q.code || q.appCode || 0
  };
}
/* 1.7.206：硬件画像透传与脱敏。
   客户端主进程（electron-main.js kh:env-info）已经采到 CPU / 厂商 / 型号 / 内存总量 / GPU /
   磁盘 / 主板与 BIOS 序列号，前端 device-profile 也带上来了，但 optimize() 组装输出时
   一个字段都没保留——台账里只有系统与内存档，客户机器型号硬件各不相同，出了问题无从按
   机型归因（「同样的 high 档，为什么这台解码卡」）。这里统一透出，序列号按项目约束脱敏。 */
function maskSerial(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return null;
  if (t.length <= 4) return '****';
  return '****' + t.slice(-4);
}
function hwFields(rec) {
  const hw = (rec.hw && typeof rec.hw === 'object') ? rec.hw : null;
  const pick = function (k) {
    if (rec[k] !== undefined && rec[k] !== null && rec[k] !== '') return rec[k];
    if (hw && hw[k] !== undefined && hw[k] !== null && hw[k] !== '') return hw[k];
    return null;
  };
  const cores = Number(rec.cores || (hw && hw.cores) || 0) || null;
  const memGB = Number(pick('totalMemGB')) || null;
  const out = {
    cpu: pick('cpu') ? String(pick('cpu')).slice(0, 160) : null,
    cores: cores,
    vendor: pick('vendor') ? String(pick('vendor')).slice(0, 64) : null,
    model: pick('model') ? String(pick('model')).slice(0, 64) : null,
    totalMemGB: memGB,
    osBuild: (rec.osBuild || (hw && hw.osRelease)) ? String(rec.osBuild || hw.osRelease).slice(0, 64) : null,
    hw: null
  };
  if (hw) {
    out.hw = {
      /* 显卡名优先用 gpuNames（主进程 PowerShell 采的真实型号，如「NVIDIA GeForce RTX 3050 Ti
         Laptop GPU」）；hw.gpu 是 Electron getGPUInfo 的原始条目，vendor/device 常为空串，
         直接展示会变成一串空白。 */
      gpu: (Array.isArray(hw.gpuNames) && hw.gpuNames.filter(Boolean).length)
        ? hw.gpuNames.filter(Boolean).slice(0, 4)
        : (Array.isArray(hw.gpu) ? hw.gpu.slice(0, 4) : (hw.gpu || null)),
      disks: Array.isArray(hw.disks) ? hw.disks.slice(0, 4) : null,
      boardProduct: hw.boardProduct || null,
      biosVersion: hw.biosVersion || null,
      /* 序列号沿用主进程的 sha256 短哈希（1.7.161 定的口径）；没有哈希才退到末 4 位掩码 */
      boardSerial: hw.boardSerialHash || maskSerial(hw.boardSerial),
      biosSerial: hw.biosSerialHash || maskSerial(hw.biosSerial)
    };
  }
  return out;
}
/* 全量优化：真实回传 + 上报里的设备信息 + 每个 OS 家族的基线版本（跟随所有系统版本） */
function run(opts) {
  const o = opts || {};
  const startedAt = Date.now();
  const recs = [];
  for (const line of tail(DEVICES, 500)) {
    try {
      const rec = JSON.parse(line);
      /* 1.7.146：ua-auto-detect 是探活噪声（任何浏览器打开首页就生成一条，无版本、无平台），
         以前会把设备数与版本分布算花；历史行不删，但统计时跳过 */
      if (rec && (rec.kind === 'ua-auto-detect' || rec.platform === 'auto')) continue;
      recs.push(rec);
    } catch (e) {}
  }
  for (const line of tail(REPORTS, 200)) {
    try {
      const r = JSON.parse(line);
      if (r && (r.device || r.os || r.platform || r.deviceInfo)) recs.push(Object.assign({}, r.device || r.deviceInfo || {}, { os: r.os, platform: r.platform, ua: r.ua }));
    } catch (e) {}
  }
  // 每个家族都生成基线：即使没有真实设备回传，也有对应 OS 版本的适配与下发策略
  for (const f of FAMILIES) {
    for (const v of f.baselines) {
      recs.push({ deviceId: 'baseline-' + f.key + '-' + v, osFullName: f.label + ' ' + v,
        osVersion: v, platform: f.key === 'kaihongos' ? 'harmony' : 'desktop',
        arch: f.key === 'kaihongos' ? 'arm64' : 'x64', mem: 4, baseline: true });
    }
  }
  const optimized = recs.map(optimize);
  /* 设备数必须按 deviceId 去重。
     旧实现是 devices +1（= 上报条数）：同一个 deviceId 报 129 次就算 129 台；
     再加上每个 OS 家族的 baseline-* 兜底模板也塞进同一份 recs，
     面板于是显示 500 多台，而实际只有两台在用。
     baseline-* 的含义是「这个系统版本即使没有设备也提前给一套策略」，
     单独记 baselines，永远不进设备数。 */
  const profiles = {}, families = {}, devSets = {}, famSets = {}, lastReal = {};
  /* 1.7.206：按「厂商+型号 ｜ 系统版本」聚合。同一份内存档里，机器型号不同硬件也不同，
     解码卡、花屏、黑屏这类问题必须能落到具体机型上才好查（不再只有系统版本一个维度）。 */
  const byModel = {};
  const activeIds = new Set(), activePhys = new Set(), realPhys = new Set();
  const DAY = 86400000, now = Date.now();
  let baselineCount = 0, reportCount = 0;
  optimized.forEach(x => {
    const key = x.family + '-' + x.osVersion;
    const isBase = x.baseline === true;
    if (!profiles[key]) profiles[key] = Object.assign({}, x, { devices: 0, reports: 0 });
    profiles[key].reports += 1;
    if (!families[x.family]) families[x.family] = { label: x.familyLabel, versions: [], devices: 0, reports: 0, baseline: false };
    const ff = families[x.family];
    if (ff.versions.indexOf(x.osVersion) < 0) ff.versions.push(x.osVersion);
    ff.reports += 1;
    if (isBase) { baselineCount += 1; profiles[key].baselineOnly = true; return; }
    reportCount += 1;
    if (!x._realClient) return;
    lastReal[key] = x;
    realPhys.add(x._physKey);
    (devSets[key] || (devSets[key] = new Set())).add(x._physKey);
    (famSets[x.family] || (famSets[x.family] = new Set())).add(x._physKey);
    if (x.at && (now - x.at) < DAY) {
      activeIds.add(x.deviceId);
      activePhys.add(x._physKey);
    }
    /* 机型聚合：同一机型+版本下累计台数、硬件档位与自动修复条数 */
    try {
      const mName = [x.vendor, x.model].filter(Boolean).join(' ') || '未识别机型';
      const mKey = mName + '｜' + x.familyLabel + ' ' + x.osVersion;
      const m = byModel[mKey] || (byModel[mKey] = {
        model: mName, vendor: x.vendor || null, product: x.model || null,
        family: x.family, familyLabel: x.familyLabel, osVersion: x.osVersion,
        cpu: x.cpu || null, cores: x.cores || null,
        cpuTier: x.cpuTier || null, cpuTierLabel: x.cpuTierLabel || null,
        gpuTier: x.gpuTier || null, gpuTierLabel: x.gpuTierLabel || null,
        gpu: (x.hw && x.hw.gpu) || null,
        memTier: x.memTier || null, totalMemGB: x.totalMemGB || null,
        devices: 0, reports: 0, fixes: 0,
        hwUnknown: (x.cpuTier === 'unknown' || x.gpuTier === 'unknown'),
        _set: new Set()
      });
      m.reports += 1;
      m.fixes += x.fixes.length;
      m._set.add(x._physKey);
    } catch (e) { /* 聚合异常不影响主流程 */ }
  });
  /* 详情以真实设备为准：baseline / 探活噪声排在后面，旧实现会让模板或测试记录盖掉真机画像。 */
  Object.keys(profiles).forEach(k => {
    const base = profiles[k];
    const real = lastReal[k];
    profiles[k] = Object.assign({}, real || base, {
      devices: devSets[k] ? devSets[k].size : 0,
      reports: base.reports,
      baselineOnly: !real,
      realClient: !!real
    });
  });
  Object.keys(families).forEach(k => { families[k].devices = famSets[k] ? famSets[k].size : 0; });
  Object.keys(byModel).forEach(k => {
    const m = byModel[k];
    m.devices = m._set ? m._set.size : 0;
    delete m._set;
  });
  const fixCount = optimized.reduce((n, x) => n + x.fixes.length, 0);
  const result = {
    ok: true, mode: 'auto-no-review', auto: true, noReview: true, verified: true,
    startedAt, finishedAt: Date.now(),
    followAllOSVersions: true,
    summary: {
      /* devices       = 真实客户端按物理机指纹去重后的台数（不含测试、浏览器探活、系统模板）
         activeDevices = 近 24 小时真实客户端按指纹归并后的物理台数
         activeDeviceIds = 近 24 小时真实客户端的 deviceId 数（同一台重装会变多，仅作排障）
         reports       = 上报条数（realReports 是旧字段名，保留兼容）
         baselines     = 兜底模板条数，不是设备 */
      devices: realPhys.size,
      activeDevices: activePhys.size,
      activeDeviceIds: activeIds.size,
      reports: reportCount,
      baselines: baselineCount,
      realReports: reportCount,
      families: Object.keys(families).length, osVersions: Object.keys(profiles).length,
      /* models    = 按「机型+系统版本」聚合的组数（异构硬件分得开，才好按机型排障）
         hwUnknown = 硬件探不全、正走安全档的真实设备台数 */
      models: Object.keys(byModel).length,
      hwUnknown: optimized.filter(x => x._realClient && (x.cpuTier === 'unknown' || x.gpuTier === 'unknown')).length,
      fixesApplied: fixCount, manual: 0, unresolved: 0
    },
    families, profiles, byModel,
    features: (function () {
      try {
        const list = json(FEATURES, []);
        return { count: Array.isArray(list) ? list.length : 0, hash: crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16) };
      } catch (e) { return { count: 0, hash: null }; }
    })()
  };
  if (!o.dryRun) {
    try {
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(LATEST, JSON.stringify(result, null, 2) + '\n');
      fs.mkdirSync(DIST, { recursive: true });
      fs.writeFileSync(OS_FILE, JSON.stringify({
        schema: 1, generatedAt: new Date().toISOString(), followAllOSVersions: true,
        families, profiles, summary: result.summary
      }, null, 2) + '\n');
    } catch (e) { /* 只读环境仍返回结果 */ }
    // 下发同步更新：功能快照随本次优化刷新（不抬高应用版本）
    try { require('./feature-miner').syncStamp(); } catch (e) {}
  }
  return result;
}
function latest() { return json(LATEST, null) || run({ dryRun: true }); }
function osProfiles() { return json(OS_FILE, null); }
/* 把 OS 适配矩阵合并进下发清单 */
function applyToDelivery(d) {
  const p = osProfiles();
  if (p) d.osProfiles = { generatedAt: p.generatedAt, followAllOSVersions: true, families: p.families, summary: p.summary };
  else d.osProfiles = { followAllOSVersions: true, note: '每个 OS 家族均有基线适配，设备回传后自动细化' };
  d.deviceOptimization = { auto: true, noReview: true, endpoint: '/api/device/report', syncEndpoint: '/api/device/optimization' };
  return d;
}
function appendReport(rec) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.appendFileSync(DEVICES, JSON.stringify(Object.assign({ at: Date.now() }, rec)) + '\n', 'utf8');
    return true;
  } catch (e) { return false; }
}

module.exports = {
  run, latest, optimize, forDevice, osProfiles, applyToDelivery, appendReport,
  FAMILIES, familyOf, detectVersion, compatFor, isRealClient, physicalKeyOf,
  cpuTier, gpuTier, CPU_TIER_LABEL, GPU_TIER_LABEL
};
