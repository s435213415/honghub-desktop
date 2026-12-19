/* 鸿汇影 · 本机环境自检（1.7.141 · 问题 #64 / #65 / #68 / #78 / #79 / #56）
   ------------------------------------------------------------------
   目的：客户机上「装不上 / 打不开 / 能进界面但一播就报错」这三句报障，
   在 1.7.140 之前我们只能靠反追问才知道原因。这里把能自动判断的那部分
   全部前置成一句中文原因 + 一条处置建议。

   设计约束：
   1) 纯 Node，不 require('electron')，可以直接 `node -e` 跑测试；
   2) 只读探测（读注册表 / 看 System32 里有没有文件 / 看目录能不能写），
      不改系统、不装任何东西、不上报；
   3) 判断结果分三档：ok（能用）/ warn（能用但有隐患）/ block（基本用不了，
      要先把原因说清楚再让用户决定）。

   与 build/installer.nsh 的分工：安装器能在「双击之前」拦住 32 位系统与
   过老 Windows；本模块管安装后运行期才暴露的问题（媒体组件、运行库、
   管控策略、软渲染、包身份）。两边判据保持一致，避免一个说能装一个说不能用。 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

/* Windows 10 1809 = build 17763。Electron 45 所用 Chromium 的 API 下限就在这里，
   低于它的系统即使装上也会在启动阶段崩，所以这是硬门槛而不是建议值。 */
const MIN_WIN_BUILD = 17763;
/* 媒体相关组件：N 版（不含媒体功能包）与 Ghost/装机精简版经常缺这几件，
   表现为「界面能进、一点播放就报错」或「有画面没声音」。 */
const MEDIA_DLLS = ['mfplat.dll', 'mfreadwrite.dll', 'mf.dll', 'evr.dll'];
/* VC++ 2015-2022 运行库：本程序并不依赖（纯 JS + Electron，无 .node 原生模块）。
   这里保留判据只为诊断报告留档，任何界面都不得据此报警 —— 见 evaluate() 内说明。 */
const VC_DLLS = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];

function sys32Dir() {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
}

function hasFile(p) {
  try { return fs.existsSync(p); } catch (e) { return false; }
}

/* Windows 主版本号：os.release() 形如 '10.0.19045'，第三段就是 build。
   非 Windows 或解析失败返回 null（调用方按「未知」处理，不误判成过老）。 */
function winBuildNumber() {
  try {
    const m = String(os.release()).match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!m) return null;
    if (Number(m[1]) !== 10) return null;
    return Number(m[3]);
  } catch (e) { return null; }
}

function sysProfile() {
  const platform = process.platform;
  let osVersion = 'unknown';
  try { osVersion = String(process.getSystemVersion ? process.getSystemVersion() : os.release()); } catch (e) {}
  return {
    platform,
    release: (function () { try { return String(os.release()); } catch (e) { return 'unknown'; } })(),
    osVersion,
    winBuild: platform === 'win32' ? winBuildNumber() : null,
    arch: process.arch,          // 'x64' | 'ia32' | 'arm64'
    osArch: (function () { try { return String(process.env.PROCESSOR_ARCHITECTURE || ''); } catch (e) { return ''; } })(),
    cpuModel: (function () { try { const c = os.cpus()[0]; return c ? String(c.model || '').trim() : ''; } catch (e) { return ''; } })()
  };
}

/* 媒体组件：只看 System32 里的四个 dll 在不在。
   N 版系统装完 Media Feature Pack 后这些文件会回来，所以这个判据是可修复的。 */
function mediaFacts() {
  const dir = sys32Dir();
  const missing = MEDIA_DLLS.filter(function (n) { return !hasFile(path.join(dir, n)); });
  return { ok: missing.length === 0, missing: missing, dir: dir };
}

function vcFacts() {
  const dir = sys32Dir();
  const missing = VC_DLLS.filter(function (n) { return !hasFile(path.join(dir, n)); });
  return { ok: missing.length === 0, missing: missing };
}

/* 管控策略：公司电脑上「双击没反应」最常见的原因是 AppLocker / SRP 拦了未签名程序。
   判据要严：`Safer\CodeIdentifiers` 键在多数 Windows 上本来就有（只有 AuthenticodeEnabled=0），
   拿它当「有管控」会让每台客户机都报一条假警告。真正的信号是「配了规则」：
     · AppLocker → HKLM\...\SrpV2\Exe 存在（不配策略不会建这个键）
     · SRP      → Safer\CodeIdentifiers\0\Paths 存在（有路径规则才会建）
   两个键都不在就当作无管控。 */
function policyFacts() {
  if (process.platform !== 'win32') return { detected: false, source: '' };
  const probes = [
    { key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\SrpV2\\Exe', name: 'AppLocker' },
    { key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Safer\\CodeIdentifiers\\0\\Paths', name: 'SRP 路径规则' }
  ];
  for (let i = 0; i < probes.length; i++) {
    const p = probes[i];
    try {
      const out = cp.execFileSync('reg', ['query', p.key], { timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      /* 空键也会返回 rc=0 且输出为空（本机 Safer\...\Paths 就是这种情况），
         必须要求真的有内容（至少一行键名或值）才算配了策略。 */
      if (String(out || '').trim().length > 0) return { detected: true, source: p.name };
    } catch (e) { /* 键不存在：说明没配这类策略 */ }
  }
  return { detected: false, source: '' };
}

function readPkg(version, appCode) {
  return { version: String(version || ''), appCode: String(appCode || '') };
}

/* 软渲染开关（#56）：把原来只能设环境变量 / 放文件的能力变成设置页开关。
   落点放在 userData（不需要管理员权限，Program Files 下也写得进）。 */
function softGpuFlagPath(userData) {
  try { return path.join(userData, 'soft-gpu.flag'); } catch (e) { return ''; }
}

function softGpuState(opts) {
  const o = opts || {};
  const env = String(process.env.KH_DISABLE_GPU || '') === '1';
  const p = softGpuFlagPath(o.userData || '');
  const flag = !!(p && hasFile(p));
  return { on: env || flag, env: env, flag: flag, path: p };
}

function setSoftGpu(on, opts) {
  const o = opts || {};
  const p = softGpuFlagPath(o.userData || '');
  if (!p) return { ok: false, reason: '拿不到数据目录' };
  try {
    if (on) fs.writeFileSync(p, 'soft-render\r\n' + new Date().toISOString() + '\r\n', 'utf8');
    else if (hasFile(p)) fs.unlinkSync(p);
    return { ok: true, on: !!on, path: p, restart: true };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e).slice(0, 120) };
  }
}

/* 一次性收集所有判据。opts 由主进程传入它自己已经算好的东西（数据目录可写、
   包身份、版本号），避免这里重复探测。 */
function collect(opts) {
  const o = opts || {};
  const sys = sysProfile();
  const pkg = readPkg(o.version, o.appCode);
  return {
    identity: o.clientOnly ? 'client' : 'dev',
    identityName: o.clientOnly ? '客户版' : '开发端',
    version: pkg.version,
    appCode: pkg.appCode,
    sys: sys,
    media: mediaFacts(),
    vc: vcFacts(),
    policy: policyFacts(),
    write: { ok: o.writeOk === undefined ? null : !!o.writeOk, dir: String(o.writeDir || ''), msg: String(o.writeMsg || '') },
    gpu: softGpuState({ userData: o.userData }),
    collectedAt: new Date().toISOString()
  };
}

/* 判据 → 结论。每条都给「客户能看懂的一句原因」+「怎么办」，
   前端与安装器提示文案都从这里取，避免同一件事两套说法。 */
function evaluate(f) {
  const facts = f || {};
  const sys = facts.sys || {};
  const items = [];

  function add(level, code, title, detail, fix) {
    items.push({ level: level, code: code, title: title, detail: detail, fix: fix || '' });
  }

  /* #68 架构：32 位系统装不上 64 位包，这是最高频的「双击没反应」之一。
     注意主进程能跑起来说明已经是 64 位，这条主要给安装器与诊断报告用。 */
  if (sys.arch === 'ia32') {
    add('block', 'ARCH32', '这台电脑是 32 位系统，本程序只提供 64 位版本',
      '32 位 Windows 无法运行 64 位程序，所以安装包双击没反应或提示不兼容，不是你操作错了。',
      '换一台 64 位系统的电脑；或在「设置 → 系统 → 关于」里确认「系统类型」是 64 位。');
  } else if (sys.arch === 'arm64') {
    add('warn', 'ARM64', '这台是 ARM 架构电脑（骁龙 / Surface Pro X 一类），以模拟方式运行',
      '当前只发 x64 包，在 Windows on ARM 上走系统模拟层，能装但启动与播放会偏慢，个别解码器不可用。',
      '可以先用；需要原生 ARM64 包的话把机型发我，单独出。');
  }

  /* #64 系统版本下限 */
  if (sys.platform === 'win32' && sys.winBuild && sys.winBuild < MIN_WIN_BUILD) {
    add('block', 'WINOLD', 'Windows 版本过低（低于 10 的 1809 版）',
      '本程序要求 Windows 10 1809（build 17763）及以上，当前 build ' + sys.winBuild + '。装上也跑不起来。',
      '升级 Windows（推荐 Win10 22H2 或 Win11），或换一台系统较新的电脑。');
  }

  /* #78 媒体组件：N 版 / 精简版系统。能进界面但一播就报错，最容易误判成"播放器坏了"。 */
  if (facts.media && facts.media.ok === false) {
    add('warn', 'MEDIA', '系统缺少媒体组件（常见于 N 版或精简版系统）',
      '缺 ' + facts.media.missing.join('、') + '。表现为界面能打开、一点播放就报错，或有画面没声音。',
      '装一次「媒体功能包」（Media Feature Pack）即可修复；精简版/Ghost 系统建议换原版系统。');
  }

  /* 运行库：1.7.161 起不再作为告警项。
     依据（1.7.160 客户版干净 Win11 实测 + 打包审查）：
       · 包内 .node 原生模块 0 个，纯 JS + Electron；
       · 对 msvcp140 / vcruntime140 / vcruntime140_1 的二进制引用命中数全为 0；
       · 干净安装的 Win11 默认不带这三个 dll，判据必然命中，误报率 100%。
     判据本身保留在 facts.vc 与诊断报告文本里，供排障时参考，不再进 items。 */

  /* #65 管控策略 */
  if (facts.policy && facts.policy.detected) {
    add('warn', 'POLICY', '这台电脑有软件安装管控（' + facts.policy.source + '）',
      '公司电脑常装 AppLocker / 软件限制策略，未签名的程序会被静默拦掉，表现就是双击没反应、什么都不弹。',
      '把安装包交给 IT 加白名单，或用管理员账号安装；也可以先装免安装版到有权限的目录试试。');
  }

  /* 数据目录不可写 */
  if (facts.write && facts.write.ok === false) {
    add('warn', 'NOWRITE', '数据目录写不进去',
      '收藏、历史、设置会存不住，退出后全部丢失。目录：' + (facts.write.dir || '未知') + '。',
      '换一个可写目录安装（比如 D 盘自建文件夹），或右键以管理员身份运行一次。');
  }

  /* 软渲染：开着说明之前遇到过花屏/黑屏 */
  if (facts.gpu && facts.gpu.on) {
    add('info', 'SOFTGPU', '当前是软渲染模式',
      '已关闭硬件加速。画面正常但 4K / 高码率会偏卡，属正常现象。',
      '画面正常就不用管；想恢复硬件加速，在设置里关掉「软渲染兼容模式」后重启。');
  }

  const hasBlock = items.some(function (i) { return i.level === 'block'; });
  const hasWarn = items.some(function (i) { return i.level === 'warn'; });
  return {
    verdict: hasBlock ? 'block' : (hasWarn ? 'warn' : 'ok'),
    items: items,
    /* 一句话结论：给客户看的那句，不要术语 */
    headline: hasBlock
      ? (items.filter(function (i) { return i.level === 'block'; })[0] || {}).title || '这台电脑暂时用不了'
      : (hasWarn ? '能正常使用，但有 ' + items.filter(function (i) { return i.level === 'warn'; }).length + ' 项需要留意' : '本机环境正常')
  };
}

/* 纯文本版：写进诊断包、粘贴给开发者时用。不缩进、不用符号表情，任何终端都不乱码。 */
function report(f, v) {
  const facts = f || {};
  const ev = v || evaluate(facts);
  const L = [];
  L.push('鸿汇影 环境自检 · ' + (facts.identityName || '?') + ' v' + (facts.version || '?') + ' #' + (facts.appCode || '?'));
  L.push('时间 ' + (facts.collectedAt || ''));
  L.push('结论 ' + ev.verdict + ' ' + ev.headline);
  const s = facts.sys || {};
  L.push('系统 ' + (s.osVersion || '?') + ' build ' + (s.winBuild == null ? '?' : s.winBuild) + ' / ' + (s.arch || '?') + (s.cpuModel ? ' / ' + s.cpuModel : ''));
  L.push('媒体组件 ' + (facts.media && facts.media.ok ? '齐' : '缺 ' + ((facts.media && facts.media.missing) || []).join(',')));
  L.push('运行库 ' + (facts.vc && facts.vc.ok ? '齐' : '缺 ' + ((facts.vc && facts.vc.missing) || []).join(',')));
  L.push('管控策略 ' + (facts.policy && facts.policy.detected ? '检测到 ' + facts.policy.source : '未检测到'));
  L.push('数据目录 ' + (facts.write && facts.write.ok === false ? '不可写' : (facts.write && facts.write.ok ? '可写' : '未知')));
  L.push('渲染 ' + (facts.gpu && facts.gpu.on ? '软渲染' : '硬件加速'));
  ev.items.forEach(function (i) {
    L.push('[' + i.level + '] ' + i.title + ' — ' + i.fix);
  });
  return L.join('\n');
}

module.exports = {
  MIN_WIN_BUILD,
  collect,
  evaluate,
  report,
  softGpuState,
  setSoftGpu,
  /* 供单测直接调 */
  _internal: { winBuildNumber, mediaFacts, vcFacts, policyFacts, sysProfile }
};